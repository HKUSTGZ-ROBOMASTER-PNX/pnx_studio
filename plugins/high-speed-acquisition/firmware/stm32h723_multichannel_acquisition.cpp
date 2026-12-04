#include "stm32h723_multichannel_acquisition.hpp"

#include "stm32h7xx.h"

extern "C" {
__attribute__((section(".acq_ring"), aligned(32), used))
volatile pnx::multichannel_acquisition::Frame
    g_acq_ring[pnx::multichannel_acquisition::kCapacity];

__attribute__((section(".acq_control"), aligned(32), used))
volatile std::uint32_t g_acq_write_count;
__attribute__((section(".acq_control"), used))
volatile std::uint32_t g_acq_channel_count;
__attribute__((section(".acq_control"), used))
volatile std::uint32_t g_acq_timestamp_frequency;
}

namespace pnx::multichannel_acquisition {

void init(std::uint32_t timestamp_frequency_hz) {
  CoreDebug->DEMCR |= CoreDebug_DEMCR_TRCENA_Msk;
  DWT->CYCCNT = 0U;
  DWT->CTRL |= DWT_CTRL_CYCCNTENA_Msk;

  g_acq_write_count = 0U;
  g_acq_channel_count = static_cast<std::uint32_t>(kChannelCount);
  g_acq_timestamp_frequency = timestamp_frequency_hz;
  __asm volatile("dmb 0xF" ::: "memory");
}

void publish(const float (&values)[kChannelCount]) {
  const std::uint32_t sequence = g_acq_write_count;
  volatile Frame& frame = g_acq_ring[sequence & (kCapacity - 1U)];
  frame.timestamp = DWT->CYCCNT;
  for (std::size_t channel = 0; channel < kChannelCount; ++channel) {
    frame.channels[channel] = values[channel];
  }

  // Publish only after the complete frame is visible to the debugger.
  __asm volatile("dmb 0xF" ::: "memory");
  g_acq_write_count = sequence + 1U;
  __asm volatile("dmb 0xF" ::: "memory");
}

}  // namespace pnx::multichannel_acquisition
