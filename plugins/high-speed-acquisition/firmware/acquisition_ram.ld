/* STM32H723: reserve the last 64 KiB of 320 KiB AXI SRAM (RAM_D1).
 * Merge this MEMORY entry and the two output sections into the application's
 * linker script. Shrink the ordinary RAM_D1 region so it ends at 0x24040000.
 */
MEMORY
{
  ACQ_RAM (xrw) : ORIGIN = 0x24040000, LENGTH = 64K
}

SECTIONS
{
  .acq_ring (NOLOAD) :
  {
    . = ALIGN(32);
    KEEP(*(.acq_ring))
    . = ALIGN(32);
  } >ACQ_RAM

  .acq_control (NOLOAD) :
  {
    . = ALIGN(32);
    KEEP(*(.acq_control))
    . = ALIGN(32);
  } >ACQ_RAM
}

ASSERT(SIZEOF(.acq_ring) == 32768, "acquisition ring must contain 4096 8-byte frames")
ASSERT((SIZEOF(.acq_ring) + SIZEOF(.acq_control)) <= LENGTH(ACQ_RAM), "ACQ_RAM overflow")
