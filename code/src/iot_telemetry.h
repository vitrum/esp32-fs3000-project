#pragma once

#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <cmath>
#include <cctype>
#include <climits>

namespace IotTelemetry {

struct Sample {
  uint32_t boot, session, sequence, milliseconds, utc;
  float power, cadence, speed, wind, yaw, posture, density;
  uint8_t source;
  bool utcTrusted;
};

inline bool valid(const Sample &s) {
  return s.session && s.sequence && s.source && s.utc &&
      std::isfinite(s.power) && std::isfinite(s.cadence) &&
      std::isfinite(s.speed) && s.speed >= 0 && std::isfinite(s.wind) && s.wind >= 0 &&
      std::isfinite(s.yaw) && std::isfinite(s.posture) &&
      std::isfinite(s.density) && s.density > 0;
}

inline bool format(char *out, size_t size, const Sample &s) {
  if (!valid(s)) return false;
  const int count = snprintf(out, size,
      "{\"schema\":1,\"message_id\":\"%08lx-%08lx-%lu\",\"session_id\":\"%08lx-%08lx\","
      "\"sequence\":%lu,\"uptime_ms\":%lu,\"utc_s\":%lu,\"utc_trusted\":%s,"
      "\"power_w\":%.9g,\"cadence_rpm\":%.9g,\"speed_mps\":%.9g,\"airspeed_mps\":%.9g,"
      "\"yaw_deg\":%.9g,\"head_posture_deg\":%.9g,\"air_density_kg_m3\":%.9g,\"power_source\":%u}",
      (unsigned long)s.boot, (unsigned long)s.session, (unsigned long)s.sequence,
      (unsigned long)s.boot, (unsigned long)s.session, (unsigned long)s.sequence,
      (unsigned long)s.milliseconds, (unsigned long)s.utc, s.utcTrusted ? "true" : "false",
      double(s.power), double(s.cadence), double(s.speed), double(s.wind),
      double(s.yaw), double(s.posture), double(s.density), unsigned(s.source));
  return count >= 0 && size_t(count) < size;
}

// The caller serializes access; an unacknowledged head is never overwritten.
class Outbox {
public:
  void begin(Sample *storage, size_t capacity) { storage_ = storage; capacity_ = capacity; }
  bool push(const Sample &sample) {
    if (!storage_ || count_ == capacity_ || !valid(sample)) return false;
    storage_[(head_ + count_) % capacity_] = sample;
    ++count_;
    return true;
  }
  const Sample *front() const { return count_ ? &storage_[head_] : nullptr; }
  bool sent(int id) {
    if (id < 0 || !count_ || pending_ >= 0) return false;
    pending_ = id;
    return true;
  }
  bool acknowledge(int id) {
    if (pending_ < 0 || id != pending_ || !count_) return false;
    head_ = (head_ + 1) % capacity_;
    --count_;
    pending_ = -1;
    return true;
  }
  void retry() { pending_ = -1; }
  bool inFlight() const { return pending_ >= 0; }
  size_t size() const { return count_; }
private:
  Sample *storage_ = nullptr;
  size_t capacity_ = 0, head_ = 0, count_ = 0;
  int pending_ = -1;
};

inline bool endpointValid(const char *host, const char *device) {
  const size_t length = strlen(host);
  const char suffix[] = ".azure-devices.net";
  if (length <= sizeof(suffix) - 1 || length > 253 ||
      strcmp(host + length - (sizeof(suffix) - 1), suffix) != 0 ||
      !*device || strlen(device) > 128) return false;
  for (const char *p = host; *p; ++p)
    if (!(std::isalnum((unsigned char)*p) || *p == '-' || *p == '.')) return false;
  for (const char *p = device; *p; ++p)
    if (!(std::isalnum((unsigned char)*p) || *p == '-' || *p == '_' || *p == '.' || *p == ':')) return false;
  return true;
}

inline int hex(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

inline bool sasExpiry(const char *token, const char *host, const char *device, uint32_t &expiry) {
  const char prefix[] = "SharedAccessSignature ";
  if (strncmp(token, prefix, sizeof(prefix) - 1) != 0) return false;
  bool resource = false, signature = false, expiration = false;
  char expected[400];
  const int length = snprintf(expected, sizeof(expected), "%s/devices/%s", host, device);
  if (length < 0 || size_t(length) >= sizeof(expected)) return false;
  for (const char *p = token + sizeof(prefix) - 1; *p;) {
    const char *end = strchr(p, '&');
    if (!end) end = p + strlen(p);
    if (end - p > 3 && strncmp(p, "sr=", 3) == 0) {
      if (resource) return false;
      const char *value = p + 3;
      size_t index = 0;
      while (value < end) {
        unsigned char c = *value++;
        if (c == '%') {
          if (end - value < 2 || hex(value[0]) < 0 || hex(value[1]) < 0) return false;
          c = uint8_t(hex(value[0]) * 16 + hex(value[1]));
          value += 2;
        }
        if (index >= size_t(length) ||
            std::tolower(c) != std::tolower((unsigned char)expected[index++])) return false;
      }
      if (index != size_t(length)) return false;
      resource = true;
    } else if (end - p > 3 && strncmp(p, "se=", 3) == 0) {
      if (expiration) return false;
      uint32_t seconds = 0;
      for (const char *v = p + 3; v < end; ++v) {
        if (*v < '0' || *v > '9' || seconds > (UINT32_MAX - unsigned(*v - '0')) / 10) return false;
        seconds = seconds * 10 + unsigned(*v - '0');
      }
      expiry = seconds;
      expiration = true;
    } else if (end - p > 4 && strncmp(p, "sig=", 4) == 0) {
      if (signature) return false;
      signature = true;
    } else {
      // Hub-wide policies are deliberately not accepted as device credentials.
      return false;
    }
    p = *end ? end + 1 : end;
  }
  return resource && signature && expiration;
}
}
