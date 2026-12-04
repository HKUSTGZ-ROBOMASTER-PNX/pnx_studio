#include "stm32h723_acquisition_test.hpp"

#if defined(__CORTEX_M) && (__CORTEX_M != 7U)
#error "This test module is intended for a Cortex-M7 target such as STM32H723."
#endif

extern "C" {
__attribute__((section(".acq_ring"), aligned(32), used))
volatile pnx::acquisition_test::Frame g_acq_ring[pnx::acquisition_test::kCapacity];

__attribute__((section(".acq_control"), aligned(32), used))
volatile std::uint32_t g_acq_write_count;
}

namespace pnx::acquisition_test {

void init() {
  g_acq_write_count = 0;
  // Publish initialization before the timer starts. The dedicated ACQ_RAM MPU
  // region must already be configured as non-cacheable (see README.md).
  __asm volatile("dmb 0xF" ::: "memory");
}

void sample_1khz_isr() {
  const std::uint32_t sequence = g_acq_write_count;
  volatile Frame& destination = g_acq_ring[sequence % kCapacity];
  destination.sequence = sequence;
  destination.check = ~sequence;

  // The frame must be globally visible before write_count advertises it.
  __asm volatile("dmb 0xF" ::: "memory");
  g_acq_write_count = sequence + 1U;
  __asm volatile("dmb 0xF" ::: "memory");
}

}  // namespace pnx::acquisition_test
