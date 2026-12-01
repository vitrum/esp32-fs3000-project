#include "iot_upload.h"
#include "env_settings.h"
#include "runtime_log.h"
#include <esp_heap_caps.h>

IotUpload iotUpload;

// https://cacerts.digicert.com/DigiCertGlobalRootG2.crt.pem
static const char azureRoot[] = R"PEM(-----BEGIN CERTIFICATE-----
MIIDjjCCAnagAwIBAgIQAzrx5qcRqaC7KGSxHQn65TANBgkqhkiG9w0BAQsFADBh
MQswCQYDVQQGEwJVUzEVMBMGA1UEChMMRGlnaUNlcnQgSW5jMRkwFwYDVQQLExB3
d3cuZGlnaWNlcnQuY29tMSAwHgYDVQQDExdEaWdpQ2VydCBHbG9iYWwgUm9vdCBH
MjAeFw0xMzA4MDExMjAwMDBaFw0zODAxMTUxMjAwMDBaMGExCzAJBgNVBAYTAlVT
MRUwEwYDVQQKEwxEaWdpQ2VydCBJbmMxGTAXBgNVBAsTEHd3dy5kaWdpY2VydC5j
b20xIDAeBgNVBAMTF0RpZ2lDZXJ0IEdsb2JhbCBSb290IEcyMIIBIjANBgkqhkiG
9w0BAQEFAAOCAQ8AMIIBCgKCAQEAuzfNNNx7a8myaJCtSnX/RrohCgiN9RlUyfuI
2/Ou8jqJkTx65qsGGmvPrC3oXgkkRLpimn7Wo6h+4FR1IAWsULecYxpsMNzaHxmx
1x7e/dfgy5SDN67sH0NO3Xss0r0upS/kqbitOtSZpLYl6ZtrAGCSYP9PIUkY92eQ
q2EGnI/yuum06ZIya7XzV+hdG82MHauVBJVJ8zUtluNJbd134/tJS7SsVQepj5Wz
tCO7TG1F8PapspUwtP1MVYwnSlcUfIKdzXOS0xZKBgyMUNGPHgm+F6HmIcr9g+UQ
vIOlCsRnKPZzFBQ9RnbDhxSJITRNrw9FDKZJobq7nMWxM4MphQIDAQABo0IwQDAP
BgNVHRMBAf8EBTADAQH/MA4GA1UdDwEB/wQEAwIBhjAdBgNVHQ4EFgQUTiJUIBiV
5uNu5g/6+rkS7QYXjzkwDQYJKoZIhvcNAQELBQADggEBAGBnKJRvDkhj6zHd6mcY
1Yl9PMWLSn/pvtsrF9+wX3N3KjITOYFnQoQj8kVnNeyIv/iPsGEMNKSuIEyExtv4
NeF22d+mQrvHRAiGfzZ0JFrabA0UWTW98kndth/Jsw1HKj2ZL7tcu7XUIOGZX1NG
Fdtom/DzMNU+MeKNhJ7jitralj41E6Vf8PlwUHBHQRFXGU7Aj64GxJUTFy8bJZ91
8rGOmaFvE7FBcf6IKshPECBV1/MUReXgRPTqh5Uykw7+U0b6LJ3/iyK5S9kJRaTe
pLiaWN0bfVKfjllDiIGknibVb63dDcY3fe0Dkhvld1927jyNxF1WW6LZZm6zNTfl
MrY=
-----END CERTIFICATE-----
)PEM";

void IotUpload::note(const char *text) {
  AppLog.printf("[IoT] %s\n", text);
  portENTER_CRITICAL(&mux_);
  snprintf(message_, sizeof(message_), "%s", text);
  messageReady_ = true;
  portEXIT_CRITICAL(&mux_);
}

bool IotUpload::takeMessage(char *out, size_t size) {
  portENTER_CRITICAL(&mux_);
  const bool ready = messageReady_;
  if (ready) { snprintf(out, size, "%s", message_); messageReady_ = false; }
  portEXIT_CRITICAL(&mux_);
  return ready;
}

bool IotUpload::begin() {
  if (strcmp(EnvSettings::iotUploadEnabled(), "1") != 0) return true;
  const char *host = EnvSettings::iotEndpoint(), *device = EnvSettings::iotDeviceId();
  password_ = *EnvSettings::iotToken() ? EnvSettings::iotToken() : EnvSettings::iotPassword();
  if (!IotTelemetry::endpointValid(host, device) ||
      !IotTelemetry::sasExpiry(password_, host, device, expiry_)) {
    note("Invalid Azure device host, ID or device-scoped SAS; upload disabled.");
    return false;
  }
  snprintf(username_, sizeof(username_), "%s/%s/?api-version=2021-04-12", host, device);
  if (*EnvSettings::iotUsername() && strcmp(username_, EnvSettings::iotUsername()) != 0) {
    note("Azure MQTT username does not match device configuration; upload disabled.");
    return false;
  }
  snprintf(topic_, sizeof(topic_), "devices/%s/messages/events/$.ct=application%%2Fjson&$.ce=utf-8", device);
  constexpr size_t capacity = 12 * 60 * 60;
  auto *storage = static_cast<IotTelemetry::Sample *>(
      heap_caps_malloc(capacity * sizeof(IotTelemetry::Sample), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
  if (!storage) { note("12-hour IoT PSRAM allocation failed; local recording is unaffected."); return false; }
  events_ = xQueueCreate(16, sizeof(Event));
  if (!events_) {
    heap_caps_free(storage);
    note("IoT event queue unavailable; local recording is unaffected.");
    return false;
  }
  outbox_.begin(storage, capacity);
  if (xTaskCreate(taskEntry, "azureUpload", 6144, this, 1, &task_) != pdPASS) {
    vQueueDelete(events_); events_ = nullptr;
    heap_caps_free(storage);
    note("IoT worker unavailable; local recording is unaffected.");
    return false;
  }
  enabled_ = true;
  AppLog.println("[IoT] Azure upload enabled; 43200-record volatile backfill cache ready");
  return true;
}

bool IotUpload::enqueue(const IotTelemetry::Sample &sample) {
  if (!enabled_) return false;
  portENTER_CRITICAL(&mux_);
  const bool accepted = outbox_.push(sample);
  portEXIT_CRITICAL(&mux_);
  if (!accepted && !fullReported_) {
    fullReported_ = true;
    note("IoT cache full/invalid sample: cloud sample dropped; local recording continues.");
  } else if (accepted && fullReported_) {
    fullReported_ = false;
    note("IoT cache accepting new data again; earlier dropped cloud samples are not recoverable.");
  }
  return accepted;
}

void IotUpload::mqttEvent(void *context, esp_event_base_t, int32_t id, void *data) {
  auto &self = *static_cast<IotUpload *>(context);
  auto *event = static_cast<esp_mqtt_event_t *>(data);
  if (id != MQTT_EVENT_CONNECTED && id != MQTT_EVENT_DISCONNECTED &&
      id != MQTT_EVENT_PUBLISHED && id != MQTT_EVENT_ERROR) return;
  const Event message{int(id), event->msg_id};
  if (xQueueSend(self.events_, &message, 0) != pdTRUE) self.eventOverflow_.store(true);
}

bool IotUpload::startClient() {
  esp_mqtt_client_config_t config{};
  config.host = EnvSettings::iotEndpoint();
  config.port = 8883;
  config.transport = MQTT_TRANSPORT_OVER_SSL;
  config.protocol_ver = MQTT_PROTOCOL_V_3_1_1;
  config.client_id = EnvSettings::iotDeviceId();
  config.username = username_;
  config.password = password_;
  config.cert_pem = azureRoot;
  config.disable_clean_session = true;
  config.keepalive = 240;
  config.task_prio = 1;
  config.task_stack = 6144;
  config.buffer_size = 3072;
  config.network_timeout_ms = 5000;
  config.reconnect_timeout_ms = 10000;
  client_ = esp_mqtt_client_init(&config);
  if (!client_) { note("Azure MQTT initialization failed; retaining backlog."); return false; }
  if (esp_mqtt_client_register_event(client_, MQTT_EVENT_ANY, mqttEvent, this) != ESP_OK ||
      esp_mqtt_client_start(client_) != ESP_OK) {
    esp_mqtt_client_destroy(client_); client_ = nullptr;
    note("Azure MQTT start failed; retaining backlog.");
    return false;
  }
  return true;
}

void IotUpload::stopClient() {
  if (client_) {
    esp_mqtt_client_stop(client_);
    esp_mqtt_client_destroy(client_);
    client_ = nullptr;
  }
  connected_ = false;
  xQueueReset(events_);
  eventOverflow_.store(false);
  portENTER_CRITICAL(&mux_);
  outbox_.retry();
  portEXIT_CRITICAL(&mux_);
}

void IotUpload::taskEntry(void *context) { static_cast<IotUpload *>(context)->run(); }

void IotUpload::run() {
  uint32_t lastStart = millis() - 10000;
  bool expiredReported = false;
  for (;;) {
    const uint32_t now = millis(), utc = utc_.load();
    const bool expired = utc && (uint64_t(utc) + 60 >= expiry_);
    if (expired && !expiredReported) {
      note("Azure SAS expired/expiring; update ENV token and rebuild. Backlog retained in RAM.");
      expiredReported = true;
    }
    if (!network_.load() || !utc || expired) {
      if (client_) stopClient();
      vTaskDelay(pdMS_TO_TICKS(100));
      continue;
    }
    Event event;
    while (xQueueReceive(events_, &event, 0) == pdTRUE) {
      if (event.kind == MQTT_EVENT_CONNECTED) {
        connected_ = true;
        note("Azure MQTT connected; QoS 1 backfill active.");
      } else if (event.kind == MQTT_EVENT_DISCONNECTED) {
        connected_ = false;
        note("Azure MQTT disconnected; backlog retained for retry.");
      } else if (event.kind == MQTT_EVENT_ERROR) {
        note("Azure MQTT/TLS error; check network, trusted UTC and device SAS. Backlog retained.");
      } else if (event.kind == MQTT_EVENT_PUBLISHED) {
        portENTER_CRITICAL(&mux_);
        outbox_.acknowledge(event.id);
        portEXIT_CRITICAL(&mux_);
      }
    }
    IotTelemetry::Sample sample{};
    portENTER_CRITICAL(&mux_);
    const bool pending = outbox_.inFlight();
    const bool available = outbox_.front() != nullptr;
    if (available) sample = *outbox_.front();
    portEXIT_CRITICAL(&mux_);
    if (eventOverflow_.exchange(false) || (pending && now - sentMs_ >= 30000)) {
      note("Azure acknowledgement timeout/event overflow; retrying unacknowledged sample.");
      stopClient();
      lastStart = now;
    } else if (!client_ && available && now - lastStart >= 10000) {
      lastStart = now;
      startClient();
    } else if (connected_ && available && !pending) {
      char json[768];
      if (!IotTelemetry::format(json, sizeof(json), sample)) {
        note("IoT serialization failed; backlog retained, upload halted.");
        stopClient();
        vTaskSuspend(nullptr);
      }
      const int id = esp_mqtt_client_enqueue(client_, topic_, json, 0, 1, 0, true);
      if (id < 0) {
        note("Azure enqueue failed; retaining sample for retry.");
        stopClient();
        lastStart = now;
      } else {
        portENTER_CRITICAL(&mux_);
        outbox_.sent(id);
        portEXIT_CRITICAL(&mux_);
        sentMs_ = now;
      }
    }
    vTaskDelay(pdMS_TO_TICKS(50));
  }
}
