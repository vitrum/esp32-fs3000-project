#include "iot_upload.h"
#include <esp_heap_caps.h>
#include <cassert>
#include <chrono>
#include <cstdlib>
#include <iostream>

std::atomic<uint32_t> clockOffset{0};
HostSerial Serial;
bool failTaskCreation = false;

template <typename Predicate> void await(Predicate predicate) {
  const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(4);
  while (!predicate()) {
    assert(std::chrono::steady_clock::now() < deadline);
    std::this_thread::yield();
  }
}
static size_t publishes() {
  std::lock_guard<std::mutex> guard(mqttMutex);
  return mqttPublished.size();
}
static MockPublish published(size_t index) {
  std::lock_guard<std::mutex> guard(mqttMutex);
  return mqttPublished.at(index);
}
static IotTelemetry::Sample sample(uint32_t sequence) {
  return {1, 2, sequence, sequence * 1000, 1792483200u + sequence,
          250, 90, 8, 11.2f, -1, -15, 1.225f, 1, true};
}

int main() {
  {
    IotUpload allocationFailure;
    failIotAllocation = true;
    assert(!allocationFailure.begin());
    failIotAllocation = false;
    assert(!allocationFailure.enqueue(sample(1)));
    IotUpload taskFailure;
    failTaskCreation = true;
    assert(!taskFailure.begin());
    failTaskCreation = false;
  }
  assert(iotUpload.begin());
  assert(iotUpload.enqueue(sample(1)));
  assert(iotUpload.enqueue(sample(2)));
  assert(mqttStarted == 0);
  iotUpload.network(true, 0);
  char notice[160];
  // A later connected event is the bounded witness that the preceding offline
  // period did not dequeue either sample.
  iotUpload.network(true, 1792483200);
  await([] { return mqttStarted == 1; });
  mockEvent(MQTT_EVENT_CONNECTED);
  await([] { return publishes() == 1; });
  const auto first = published(0);
  assert(first.topic == "devices/device-01/messages/events/$.ct=application%2Fjson&$.ce=utf-8");
  assert(first.json.find("\"sequence\":1,") != std::string::npos);
  assert(first.json.find("\"power_w\":250,") != std::string::npos);
  mockEvent(MQTT_EVENT_PUBLISHED, first.id + 100);
  iotUpload.network(false, 1792483201);
  await([] { return mqttDestroyed == 1; });
  clockOffset.fetch_add(10000);
  iotUpload.network(true, 1792483201);
  await([] { return mqttStarted == 2; });
  mockEvent(MQTT_EVENT_CONNECTED);
  await([] { return publishes() == 2; });
  assert(published(1).json == first.json);
  assert(published(1).id != first.id);
  mockEvent(MQTT_EVENT_PUBLISHED, published(1).id);
  await([] { return publishes() == 3; });
  assert(published(2).json.find("\"sequence\":2,") != std::string::npos);
  mockEvent(MQTT_EVENT_PUBLISHED, published(2).id);
  mqttFailEnqueue = true;
  assert(iotUpload.enqueue(sample(3)));
  await([] { return mqttDestroyed >= 2; });
  clockOffset.fetch_add(10000);
  await([] { return mqttStarted == 3; });
  mockEvent(MQTT_EVENT_CONNECTED);
  await([] { return publishes() == 4; });
  const auto third = published(3);
  assert(third.json.find("\"sequence\":3,") != std::string::npos);
  clockOffset.fetch_add(31000);
  await([] { return mqttDestroyed >= 3; });
  clockOffset.fetch_add(10000);
  await([] { return mqttStarted == 4; });
  mockEvent(MQTT_EVENT_CONNECTED);
  await([] { return publishes() == 5; });
  assert(published(4).json == third.json);
  iotUpload.network(true, 1900000000);
  await([] { return mqttDestroyed >= 4; });
  await([&] {
    return iotUpload.takeMessage(notice, sizeof(notice)) && strstr(notice, "SAS expired");
  });
  std::cout << "PASS IoT upload: worker, TLS configuration, QoS ACK, reconnect, enqueue failure, timeout and expiry\n";
  std::cout.flush();
  // The firmware worker intentionally lives until power-off.
  std::_Exit(0);
}
