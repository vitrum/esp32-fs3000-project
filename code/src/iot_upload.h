#pragma once

#include <Arduino.h>
#include <atomic>
#include <mqtt_client.h>
#include <freertos/queue.h>
#include "iot_telemetry.h"

class IotUpload {
public:
  bool begin();
  void network(bool connected, uint32_t utc) {
    utc_.store(utc);
    network_.store(connected);
  }
  bool enabled() const { return enabled_; }
  bool enqueue(const IotTelemetry::Sample &sample);
  bool takeMessage(char *out, size_t size);

private:
  struct Event { int kind, id; };
  static void taskEntry(void *context);
  static void mqttEvent(void *context, esp_event_base_t, int32_t eventId, void *data);
  void run();
  bool startClient();
  void stopClient();
  void note(const char *message);
  IotTelemetry::Outbox outbox_;
  portMUX_TYPE mux_ = portMUX_INITIALIZER_UNLOCKED;
  QueueHandle_t events_ = nullptr;
  TaskHandle_t task_ = nullptr;
  esp_mqtt_client_handle_t client_ = nullptr;
  std::atomic<bool> network_{false}, eventOverflow_{false};
  std::atomic<uint32_t> utc_{0};
  bool enabled_ = false, connected_ = false, fullReported_ = false;
  uint32_t expiry_ = 0, sentMs_ = 0;
  char username_[420] = {}, topic_[220] = {};
  const char *password_ = nullptr;
  char message_[160] = {};
  bool messageReady_ = false;
};

extern IotUpload iotUpload;
