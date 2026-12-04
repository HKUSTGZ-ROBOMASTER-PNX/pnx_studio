# STM32H723 1 kHz acquisition test producer

This directory is a standalone integration module; it does not assume an existing target firmware tree. Copy the `.hpp` and `.cpp` files into a Cortex-M7 C++ project and call:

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
