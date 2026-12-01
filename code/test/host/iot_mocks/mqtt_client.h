#pragma once
#include <freertos/queue.h>
#include <atomic>
#include <cassert>
#include <string>
#include <vector>

using esp_event_base_t = const char *;
constexpr int ESP_OK = 0, ESP_FAIL = -1;
enum esp_mqtt_event_id_t {
  MQTT_EVENT_ANY = -1, MQTT_EVENT_CONNECTED, MQTT_EVENT_DISCONNECTED,
  MQTT_EVENT_PUBLISHED, MQTT_EVENT_ERROR,
};
constexpr int MQTT_TRANSPORT_OVER_SSL = 1, MQTT_PROTOCOL_V_3_1_1 = 1;
using esp_event_handler_t = void (*)(void *, esp_event_base_t, int32_t, void *);
struct esp_mqtt_client_config_t {
  const char *host = nullptr, *client_id = nullptr, *username = nullptr, *password = nullptr,
             *cert_pem = nullptr;
  uint32_t port = 0;
  int transport = 0, protocol_ver = 0, keepalive = 0, task_prio = 0, task_stack = 0,
      buffer_size = 0, network_timeout_ms = 0, reconnect_timeout_ms = 0;
  bool disable_clean_session = false;
};
struct esp_mqtt_event_t { int msg_id; };
struct MockMqtt {
  esp_mqtt_client_config_t config;
  esp_event_handler_t handler = nullptr;
  void *context = nullptr;
};
using esp_mqtt_client_handle_t = MockMqtt *;
struct MockPublish { int id; std::string topic, json; };
inline std::mutex mqttMutex;
inline std::vector<MockPublish> mqttPublished;
inline MockMqtt *mqttCurrent = nullptr;
inline std::atomic<int> mqttStarted{0}, mqttDestroyed{0}, mqttNextId{1};
inline std::atomic<bool> mqttFailEnqueue{false}, mqttFailStart{false};
inline void mockEvent(esp_mqtt_event_id_t type, int id = 0) {
  std::lock_guard<std::mutex> guard(mqttMutex);
  assert(mqttCurrent && mqttCurrent->handler);
  esp_mqtt_event_t event{id};
  mqttCurrent->handler(mqttCurrent->context, "MQTT", type, &event);
}
inline esp_mqtt_client_handle_t esp_mqtt_client_init(const esp_mqtt_client_config_t *config) {
  assert(config->port == 8883 && config->transport == MQTT_TRANSPORT_OVER_SSL);
  assert(config->protocol_ver == MQTT_PROTOCOL_V_3_1_1 && config->disable_clean_session);
  assert(config->cert_pem && strstr(config->cert_pem, "BEGIN CERTIFICATE"));
  assert(strcmp(config->username, "demo.azure-devices.net/device-01/?api-version=2021-04-12") == 0);
  std::lock_guard<std::mutex> guard(mqttMutex);
  mqttCurrent = new MockMqtt;
  mqttCurrent->config = *config;
  return mqttCurrent;
}
inline int esp_mqtt_client_register_event(MockMqtt *client, esp_mqtt_event_id_t,
                                          esp_event_handler_t handler, void *context) {
  client->handler = handler; client->context = context; return ESP_OK;
}
inline int esp_mqtt_client_start(MockMqtt *) {
  ++mqttStarted;
  return mqttFailStart ? ESP_FAIL : ESP_OK;
}
inline int esp_mqtt_client_stop(MockMqtt *) { return ESP_OK; }
inline int esp_mqtt_client_destroy(MockMqtt *client) {
  std::lock_guard<std::mutex> guard(mqttMutex);
  assert(client == mqttCurrent);
  mqttCurrent = nullptr;
  delete client;
  ++mqttDestroyed;
  return ESP_OK;
}
inline int esp_mqtt_client_enqueue(MockMqtt *, const char *topic, const char *data,
                                   int length, int qos, int retain, bool store) {
  assert(length == 0 && qos == 1 && retain == 0 && store);
  if (mqttFailEnqueue.exchange(false)) return -1;
  std::lock_guard<std::mutex> guard(mqttMutex);
  const int id = mqttNextId++;
  mqttPublished.push_back({id, topic, data});
  return id;
}
inline void xQueueReset(QueueHandle_t handle) {
  auto *queue = static_cast<HostQueue *>(handle);
  std::lock_guard<std::mutex> guard(queue->mutex);
  queue->items.clear();
}
inline void vTaskSuspend(TaskHandle_t) { assert(false && "unexpected uploader halt"); }
