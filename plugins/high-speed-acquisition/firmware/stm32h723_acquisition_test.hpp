#pragma once

#include <cstdint>

namespace pnx::acquisition_test {

constexpr std::uint32_t kCapacity = 4096;

struct Frame {
  std::uint32_t sequence;
  std::uint32_t check;
};

// Call once after reset, before enabling the 1 kHz timer interrupt.
void init();

// Call exactly once from a 1 kHz timer ISR. This function does not use HAL and
// can be integrated with TIM, LPTIM, or an RTOS periodic interrupt.
void sample_1khz_isr();

}  // namespace pnx::acquisition_test

extern "C" {
extern volatile pnx::acquisition_test::Frame g_acq_ring[pnx::acquisition_test::kCapacity];
extern volatile std::uint32_t g_acq_write_count;
}
