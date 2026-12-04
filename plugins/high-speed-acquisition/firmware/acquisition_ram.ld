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

  /* Keep control words outside the fixed 32 KiB ring budget. A power-of-two
   * frame capacity can leave unused bytes at the end of that budget. */
  .acq_control ORIGIN(ACQ_RAM) + 32K (NOLOAD) :
  {
    . = ALIGN(32);
    KEEP(*(.acq_control))
    . = ALIGN(32);
  } >ACQ_RAM
}

ASSERT(SIZEOF(.acq_ring) <= 32768, "acquisition ring exceeds the fixed 32 KiB protocol area")
ASSERT(SIZEOF(.acq_ring) > 0, "acquisition ring is empty")
ASSERT((ADDR(.acq_control) + SIZEOF(.acq_control)) <=
       (ORIGIN(ACQ_RAM) + LENGTH(ACQ_RAM)), "ACQ_RAM overflow")
