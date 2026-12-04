# High-speed Acquisition — Phase 1

## Scope and architecture

Phase 1 validates a 1 kHz, 8-byte test stream from STM32H723 RAM_D1. The built-in `high-speed-acquisition` plugin uses the already active debug adapter session and the existing DAP `readMemory` request. It does not create a probe connection, write target memory, halt, resume, or reset the MCU.

The plugin's main-process half owns polling, ring decoding, validation, state, and the CSV stream. Its Renderer half only owns configuration and status. The pure `ring-reader.cjs` module is independent of Electron and hardware.

The current adapter's `writeMemory` path is deliberately not used: when the target is running, that request calls `with_auto_pause`, halts the core, writes, and resumes it. `readMemory` is not wrapped in `with_auto_pause` and goes directly through the existing worker/backend memory read.

## Target protocol

All fields are little-endian.

| Item | Definition |
| --- | --- |
| Ring capacity | 4096 frames |
| Frame | `uint32_t sequence; uint32_t check;` |
| Check | `check == ~sequence` |
| Slot | `sequence % capacity` |
| Published producer position | monotonic modulo-`uint32_t` `write_count` |
| Publication order | write both frame words, memory barrier, then update `write_count` |
| Consumer state | PC-only `read_count`; never written to the target |

Acquisition starts at the current `write_count`, so pre-existing stale SRAM contents are not emitted. For each batch the reader:

1. reads `write_count`;
2. detects backlog overflow and advances to the oldest frame that can still exist;
3. reads up to the configured batch size, using two DAP reads when the range crosses the ring tail;
4. reads `write_count` again;
5. discards the whole batch if producer progress proves any requested slot may have been overwritten;
6. validates sequence order and `check`, then appends rows to CSV.

A backwards/implausible counter jump (more than `INT32_MAX` forward modulo `uint32_t`) is treated as a target reset or counter anomaly and stops acquisition. Overflow loss and sequence-level anomalies are counted separately. The CSV schema is:

```text
time_s,sequence,check
```

`time_s` is the PC reader's logical sample offset divided by the configured sample rate. It is not a target hardware timestamp. CSV writes are awaited in the main process, which applies filesystem backpressure and prevents unbounded Renderer or main-process buffering.

## STM32H723 integration

The standalone producer, GNU linker fragment, HAL integration example, and MPU/D-Cache notes are in `plugins/high-speed-acquisition/firmware/`.

The recommended layout reserves the final 64 KiB of the 320 KiB RAM_D1 AXI SRAM as `ACQ_RAM` at `0x24040000`. Configure that full region as normal, non-cacheable, non-bufferable, execute-never memory before enabling D-Cache. Both the ring and control word must reside in it. The linker map and the ELF catalog should show:

- `g_acq_ring` in `ACQ_RAM`, 32768 bytes, 32-byte aligned;
- `g_acq_write_count` in `ACQ_RAM`, 4 bytes, 32-byte aligned.

## Hardware test procedure

1. Integrate the supplied producer and linker sections. Configure the dedicated MPU region and a timer Update Event at exactly 1000 Hz.
2. Build the ELF and confirm both symbols and addresses in the linker map. Flash using the normal project workflow.
3. Connect PNX Studio in Debug or Monitor mode and leave the MCU running. Open **High-speed Acquisition**.
4. Select `g_acq_ring` and `g_acq_write_count` from the ELF catalog, or enter their addresses manually. Keep capacity `4096`, sample rate `1000`, batch size `256`, and poll period `10 ms` for the first run.
5. Choose a local CSV path and start acquisition. Do not invoke pause, reset, flash, variable writes, or peripheral writes during the run.
6. Run for at least 60 seconds, then stop. Confirm about 60000 captured rows (allowing for start/stop timing), effective payload throughput near 8000 B/s, and all of the following at zero: overflow count, lost frames, duplicate frames, out-of-order frames, and check failures.
7. Independently scan the saved CSV: every row must satisfy `check == (~sequence >>> 0)` and consecutive sequences must advance by one modulo `uint32_t`.

Passing automated simulated-target tests is not a hardware validation. Record probe model, SWD clock, build/ELF identity, actual duration, row count, and all displayed counters with the hardware result.
