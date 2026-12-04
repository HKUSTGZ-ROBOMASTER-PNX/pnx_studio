# STM32H723 acquisition producers

Use exactly one producer implementation:

- `stm32h723_multichannel_acquisition.*` implements the compact Phase 2 protocol. `PNX_ACQ_CHANNEL_COUNT` selects the channel count at compile time; the default is two channels, 12 bytes per frame, and 2048 frames (24 KiB used from the 32 KiB ring budget).
- `stm32h723_acquisition_test.*` retains the Phase 1 `{ sequence, ~sequence }` integer test stream.

For Phase 2, call `pnx::multichannel_acquisition::init(SystemCoreClock)` after clock/MPU setup. From the sample ISR:

```cpp
float channels[pnx::multichannel_acquisition::kChannelCount] = {position, velocity};
pnx::multichannel_acquisition::publish(channels);
```

The template exposes `g_acq_ring`, `g_acq_write_count`, `g_acq_channel_count`, and `g_acq_timestamp_frequency`. Capacity is the largest power of two not exceeding `floor(32768 / sizeof(Frame))`; both firmware and Studio use `write_count & (capacity - 1)`. A frame stores only the raw DWT timestamp and float channels. Studio infers the CSV sequence from its read cursor.

The Phase 1 module remains a standalone integration example. Copy the `.hpp` and `.cpp` files into a Cortex-M7 C++ project and call:

1. `pnx::acquisition_test::init()` after MPU/cache initialization.
2. `pnx::acquisition_test::sample_1khz_isr()` exactly once from a 1 kHz timer ISR.

`stm32h723_hal_integration_example.cpp` shows the corresponding Cube HAL MPU setup and TIM6 callback. Treat it as an integration example: select an unused MPU region number, configure TIM6's Update Event to exactly 1 kHz from the actual timer kernel clock, and merge its callback if the application already defines one.

The producer writes `{ sequence, ~sequence }` to `g_acq_ring[sequence % 4096]`, executes a DMB, and only then publishes `g_acq_write_count = sequence + 1`. The PC never writes a consumer pointer.

## Linker integration

STM32H723 RAM_D1/AXI SRAM is `0x24000000..0x2404ffff` (320 KiB). The supplied fragment reserves its last 64 KiB at `0x24040000`. In the main linker script, reduce the ordinary RAM_D1 length to 256 KiB, add the `ACQ_RAM` memory region, and merge the `.acq_ring` / `.acq_control` output sections. Both sections are `NOLOAD`; `init()` establishes the counter after every reset.

If that address range is already used, choose another power-of-two-aligned 64 KiB range in RAM_D1 and update both the linker script and MPU region base.

## MPU and D-Cache

Configure the complete 64 KiB `ACQ_RAM` region before enabling D-Cache:

- base `0x24040000`, size 64 KiB, full access, execute-never;
- normal memory, non-shareable, **non-cacheable**, non-bufferable;
- enable the region and then enable the MPU using the application's normal background-region policy.

The MPU setup is intentionally not hard-coded here because STM32Cube HAL and CMSIS-only projects use different region numbering and global MPU policies. The critical acceptance check is that both ELF symbols resolve inside the non-cacheable region. Do not configure only `write_count` as non-cacheable while leaving the ring cacheable.

An alternative is explicit 32-byte D-Cache clean operations for every frame and control update, but that adds ISR overhead and is easier to get wrong at cache-line boundaries; the dedicated non-cacheable region is recommended for this validation firmware.
