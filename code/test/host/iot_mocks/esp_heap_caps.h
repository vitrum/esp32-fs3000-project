#pragma once
#include <cstdlib>
constexpr int MALLOC_CAP_SPIRAM = 1, MALLOC_CAP_8BIT = 2;
inline bool failIotAllocation = false;
inline void *heap_caps_malloc(size_t size, int) {
  return failIotAllocation ? nullptr : malloc(size);
}
inline void heap_caps_free(void *memory) { free(memory); }
