#include "iot_telemetry.h"
#include <cassert>
#include <chrono>
#include <iostream>
#include <limits>
#include <mutex>
#include <thread>
#include <vector>

static IotTelemetry::Sample sample(uint32_t sequence) {
  return {0x1234, 9, sequence, sequence * 1000, 1792483200u + sequence,
          250, 90, 8, 11.2f, -1, -15, 1.225f, 1, true};
}

int main() {
  std::vector<IotTelemetry::Sample> storage(43200);
  IotTelemetry::Outbox box;
  box.begin(storage.data(), storage.size());
  for (uint32_t i = 1; i <= 43200; ++i) assert(box.push(sample(i)));
  assert(!box.push(sample(43201)));
  assert(box.front()->sequence == 1);
  assert(!box.acknowledge(-1));
  assert(!box.sent(-1));
  assert(box.sent(5));
  assert(!box.sent(6));
  assert(!box.acknowledge(6));
  assert(box.front()->sequence == 1);
  box.retry();
  assert(!box.acknowledge(5));
  assert(box.front()->sequence == 1);
  assert(box.sent(7) && box.acknowledge(7));
  assert(box.push(sample(43201)));
  for (uint32_t i = 2; i <= 43201; ++i) {
    assert(box.front()->sequence == i);
    assert(box.sent(8));
    assert(box.acknowledge(8));
  }
  assert(box.size() == 0 && !box.front());
  auto invalid = sample(1);
  invalid.wind = std::numeric_limits<float>::quiet_NaN();
  assert(!box.push(invalid));
  char json[768];
  assert(!IotTelemetry::format(json, sizeof(json), invalid));
  auto zero = sample(1);
  zero.power = zero.wind = 0;
  assert(IotTelemetry::format(json, sizeof(json), zero));
  assert(strstr(json, "\"power_w\":0,") && strstr(json, "\"airspeed_mps\":0,"));
  assert(strstr(json, "\"utc_trusted\":true"));
  zero.utcTrusted = false;
  assert(IotTelemetry::format(json, sizeof(json), zero));
  assert(strstr(json, "\"utc_trusted\":false"));
  assert(strstr(json, "\"message_id\":\"00001234-00000009-1\""));
  assert(!IotTelemetry::format(json, 20, zero));
  assert(IotTelemetry::endpointValid("demo.azure-devices.net", "device-01"));
  assert(!IotTelemetry::endpointValid("mqtts://demo.azure-devices.net", "device-01"));
  assert(!IotTelemetry::endpointValid("demo.azure-devices.net", "device/#"));
  uint32_t expiry = 0;
  const char *valid = "SharedAccessSignature sr=demo.azure-devices.net%2Fdevices%2Fdevice-01&sig=test&se=1900000000";
  assert(IotTelemetry::sasExpiry(valid, "demo.azure-devices.net", "device-01", expiry));
  assert(expiry == 1900000000);
  assert(!IotTelemetry::sasExpiry(valid, "other.azure-devices.net", "device-01", expiry));
  for (const char *token : {
      "plain-secret",
      "SharedAccessSignature sr=demo.azure-devices.net%2Fdevices%2Fdevice-01&sig=test&se=4294967296",
      "SharedAccessSignature sr=demo.azure-devices.net%2Fdevices%2Fdevice-01&sig=test&se=1&skn=owner",
      "SharedAccessSignature sr=demo.azure-devices.net%2Fdevices%2Fdevice-01&sig=&se=1",
      "SharedAccessSignature sr=demo.azure-devices.net%2Fdevices%2Fdevice-01&sig=test&se=1&se=2",
      "SharedAccessSignature sr=demo.azure-devices.net%2Fdevices%2Fdevice-01%xx&sig=test&se=1"})
    assert(!IotTelemetry::sasExpiry(token, "demo.azure-devices.net", "device-01", expiry));
  std::mutex mutex;
  std::thread producer([&] {
    for (uint32_t i = 1; i <= 40000; ++i) {
      std::lock_guard<std::mutex> guard(mutex);
      assert(box.push(sample(i)));
    }
  });
  uint32_t received = 0;
  const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(5);
  while (received < 40000) {
    assert(std::chrono::steady_clock::now() < deadline);
    std::lock_guard<std::mutex> guard(mutex);
    if (!box.front()) continue;
    assert(box.front()->sequence == ++received);
    assert(box.sent(10) && box.acknowledge(10));
  }
  producer.join();
  assert(box.size() == 0);
  assert(IotTelemetry::format(json, sizeof(json), sample(1)));
  std::cout << json << '\n';
  std::cout << "PASS IoT telemetry: bounded backfill, QoS acknowledgement, retries, units, SAS and concurrent enqueue\n";
}
