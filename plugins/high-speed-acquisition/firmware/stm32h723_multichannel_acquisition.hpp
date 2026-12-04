#pragma once

#include <cstddef>
#include <cstdint>

#ifndef PNX_ACQ_CHANNEL_COUNT
#define PNX_ACQ_CHANNEL_COUNT 2
#endif

namespace pnx::multichannel_acquisition {

constexpr std::size_t kRingBytes = 32U * 1024U;
constexpr std::size_t kChannelCount = PNX_ACQ_CHANNEL_COUNT;
static_assert(kChannelCount > 0, "at least one acquisition channel is required");

constexpr std::size_t powerOfTwoCapacity(std::size_t maximum) {
  std::size_t value = 1U;
  while (value <= maximum / 2U) value *= 2U;
  return value;
}

struct Frame {
  std::uint32_t timestamp;
  float channels[kChannelCount];
};

constexpr std::size_t kCapacity = powerOfTwoCapacity(kRingBytes / sizeof(Frame));
static_assert(sizeof(Frame) == 4U + 4U * kChannelCount, "unexpected frame padding");
static_assert(kCapacity >= 2, "acquisition frame is too large for the ring");
static_assert((kCapacity & (kCapacity - 1U)) == 0U,
              "acquisition capacity must be a power of two");

// Call after clock setup. On STM32H723 the DWT counter frequency is normally
// SystemCoreClock. This function enables and clears DWT CYCCNT.
void init(std::uint32_t timestamp_frequency_hz);

// Call from the sampling ISR after producing all channel values.
void publish(const float (&values)[kChannelCount]);

}  // namespace pnx::multichannel_acquisition

extern "C" {
extern volatile pnx::multichannel_acquisition::Frame
    g_acq_ring[pnx::multichannel_acquisition::kCapacity];
extern volatile std::uint32_t g_acq_write_count;
extern volatile std::uint32_t g_acq_channel_count;
extern volatile std::uint32_t g_acq_timestamp_frequency;
}
