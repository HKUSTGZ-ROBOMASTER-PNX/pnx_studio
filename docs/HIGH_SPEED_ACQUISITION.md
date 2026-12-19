# High-speed Acquisition — Phase 1 and Phase 2

## Scope and architecture

The plugin supports the Phase 1 8-byte integer test stream and the Phase 2 timestamped float-channel stream from STM32H723 RAM_D1. It uses the already active debug adapter session and the existing DAP `readMemory` request. It does not create a probe connection, write target memory, halt, resume, or reset the MCU.

The main process owns polling, ring decoding, validation, state, and the CSV stream. It validates the symbols, frame layout, batch size and initial producer counter before opening the output file. The pure `ring-reader.cjs` module is independent of Electron and hardware.

In compact mode, the live preview uses the last 512 saved frames, subject to a 32,768-value memory budget. It updates about five times per second while visible. Switch between groups of four channels without issuing additional DAP reads. A jump in the inferred sequence breaks the line both in the preview and in the recording viewer. Ordinary unsigned 32-bit wrap keeps it continuous.

After stopping a capture with saved samples, use **Open recording** to inspect the CSV with zoom, A/B cursors and PNG export. For Phase 2 the viewer uses `time_s` and skips the `sequence` and `timestamp_cycles` metadata columns. The file itself keeps both columns. Large captures load one page at a time. Review does not subscribe to the target. See the [workflows guide](WORKFLOWS.md) for examples.

The current adapter's `writeMemory` path is deliberately not used: when the target is running, that request calls `with_auto_pause`, halts the core, writes, and resumes it. `readMemory` is not wrapped in `with_auto_pause` and goes directly through the existing worker/backend memory read.

## Try it without hardware

Connect to the simulated target and open **Tools → High-speed Acquisition**. Keep the default compact protocol, start acquisition and choose a CSV path. The simulated target publishes two channels at 1 kHz with a virtual 200 MHz DWT counter. Run for at least three seconds to cross the 2,048-frame ring boundary, then stop and open the recording. The mock is read-only in this SRAM region. Its clock and the rate requested by ordinary plots are independent.

The desktop smoke test checks the saved timestamps, sequences and waveform values while sampling an ordinary trace at 50 kHz. It requires a built native adapter and a graphical session.

```sh
node scripts/smoke.mjs scripts/smoke/acquisition.js acquisition.png --lang zh
```

![Simulated two-channel capture](screenshots/acquisition.png)

## Phase 2 target protocol

All values are little-endian. The ring has a fixed 32 KiB memory budget. The target exposes four ELF symbols:

- `g_acq_ring`
- `g_acq_write_count`
- `g_acq_channel_count`
- `g_acq_timestamp_frequency`

Every frame is one `uint32_t DWT_timestamp` followed by `g_acq_channel_count` contiguous `float32` values. No sequence, names, type descriptors, or offsets are stored in a frame.

```text
frame_size       = 4 + 4 * channel_count
maximum_frames   = floor(32768 / frame_size)
capacity         = largest power of two <= maximum_frames
slot             = write_count & (capacity - 1)
```

The default firmware template uses two channels, so `frame_size = 12`, `capacity = 2048`, and the ring symbol occupies 24576 bytes of the 32 KiB budget. At 1000 Hz the nominal target payload rate is 12000 B/s. Studio reads the channel count and timestamp frequency once when acquisition starts and calculates the same layout. A blank batch size selects `min(1024, capacity)`. Invalid metadata or an explicit batch size larger than the calculated capacity stops startup before opening the CSV.

| Channels | Frame size | Ring slots | Bytes used | Automatic batch limit |
| ---: | ---: | ---: | ---: | ---: |
| 2 | 12 | 2048 | 24576 | 1024 |
| 6 | 28 | 1024 | 28672 | 1024 |
| 16 | 68 | 256 | 17408 | 256 |

The Studio mode identifier for this compact layout is `float-channels-dwt-compact`. The removed-sequence layout is not wire-compatible with the former `float-channels` mode. A saved legacy mode is deliberately rejected instead of being migrated automatically, so an old firmware image cannot silently be decoded as the compact format.

DWT timestamps and `write_count` use modulo-`uint32_t` subtraction, so normal 32-bit wrap is supported. Timestamp intervals greater than `INT32_MAX` cycles and producer-count jumps greater than `INT32_MAX` frames are treated as an anomaly rather than guessed. Consequently, the target must not stop publishing for more than half a DWT wrap between adjacent retained frames, and one polling gap must not span more than `INT32_MAX` produced frames.

The first captured DWT timestamp defines `time_s = 0`. Subsequent timestamps are unwrapped into a continuous time axis using `g_acq_timestamp_frequency`. Period mean, minimum, maximum, and population standard deviation are calculated online with constant memory. The nominal UI sample rate is used only to report actual-rate error; it does not construct the Phase 2 time axis.

Phase 2 CSV schema:

```text
time_s,sequence,timestamp_cycles,<configured channel names...>
```

`sequence` is an inferred sequence number generated from Studio's `read_cursor`; it is not a value read from the MCU frame. It remains continuous modulo `uint32_t` across ordinary counter wrap and advances over frames skipped during overflow recovery. Because it is inferred, it cannot independently prove per-frame sequence integrity. The double `write_count` read and whole-batch overwrite check remain responsible for rejecting a batch that may have been overwritten. Missing channel names default to `channel_0`, `channel_1`, and so on.

## Phase 1 integer test protocol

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
2. detects backlog overflow and advances to a recent batch with at least half a ring of overwrite headroom;
3. reads up to the configured batch size, using two DAP reads when the range crosses the ring tail;
4. reads `write_count` again;
5. discards the whole batch if producer progress proves any requested slot may have been overwritten;
6. validates sequence order and `check`, then appends rows to CSV.

A backwards/implausible counter jump (more than `INT32_MAX` forward modulo `uint32_t`) is treated as a target reset or counter anomaly and stops acquisition. Overflow loss and sequence-level anomalies are counted separately. The CSV schema is:

```text
time_s,sequence,check
```

`time_s` is the PC reader's logical sample offset divided by the configured sample rate. It is not a target hardware timestamp. CSV writes are awaited in the main process, which applies filesystem backpressure and prevents unbounded Renderer or main-process buffering.

The configured poll period is only used while the observed backlog is zero. If a batch leaves any backlog, the next batch starts immediately. On overflow, the reader deliberately skips older frames that are already unsafe to chase and retries a recent window. The read-before/read-after overwrite check remains strict: a batch that may have been overwritten is discarded in full and counted as `overwritten-during-read`.

## Performance diagnostics

The overview shows saved frames, the actual MCU sample rate for Phase 2, saved payload throughput, and reader losses. Expand **MCU sampling quality** to inspect DWT-based sample intervals and timestamp anomalies.

**Studio read diagnostics** shows the longest batch read chain time. It measures both write-counter reads and ring data reads, plus decoding when the overwrite check passes. CSV writing and idle polling have separate timers. Expanded diagnostics include:

- raw bytes, wall-clock throughput, active DAP throughput, call count, and cumulative `readMemory` time;
- counter-read and ring-data call counts/times;
- decode time, CSV write time and CSV write count;
- idle poll-wait count/time;
- discarded batch count, including the `overwritten-during-read` reason;
- provably overwritten samples and additional recovery-skipped samples as separate counters;
- saved payload bytes and effective saved throughput.

Raw bytes include the Phase 2 metadata reads, counter reads around each batch (and initialization), plus ring bytes even if a later overwrite check discards the batch. Saved bytes count only frame payload whose CSV write completed. These metrics distinguish a slow DAP path, worker contention, decoding, disk backpressure, idle sleeping, and overwrite discards without per-frame logging.

Expand **Target information** to see the read-only acquisition symbols and their addresses from the current ELF. **Advanced acquisition settings** contains the protocol mode, batch size, idle poll interval, nominal sample rate, and capacity for the Phase 1 integer stream. Phase 2 capacity is derived from the firmware channel count and the 32 KiB ring budget.

## STM32H723 integration

The standalone producer, GNU linker fragment, HAL integration example, and MPU/D-Cache notes are in `plugins/high-speed-acquisition/firmware/`.

The recommended layout reserves the final 64 KiB of the 320 KiB RAM_D1 AXI SRAM as `ACQ_RAM` at `0x24040000`. Configure that full region as normal, non-cacheable, non-bufferable, execute-never memory before enabling D-Cache. Both the ring and control word must reside in it. The linker map and the ELF catalog should show:

- `g_acq_ring` in `ACQ_RAM`, 24576 bytes for the default two-channel layout, 32-byte aligned;
- `g_acq_write_count` in `ACQ_RAM`, 4 bytes, 32-byte aligned.

## Phase 2 hardware test procedure

1. Compile only `stm32h723_multichannel_acquisition.cpp`, optionally defining `PNX_ACQ_CHANNEL_COUNT`; do not compile the Phase 1 producer at the same time.
2. Merge `acquisition_ram.ld`, configure the entire `ACQ_RAM` region as non-cacheable, and call `init(SystemCoreClock)` after final clock setup.
3. Publish a fixed-size float array from the sampling ISR. Verify all four symbols in the ELF/map and confirm the reported timestamp frequency matches the DWT core clock.
4. Connect without halting the running target. Use the default **Compact float channels + DWT timestamp** mode, set the CSV channel names, then start a recording. Leave the batch size blank for automatic sizing and adjust the nominal diagnostic rate in **Advanced acquisition settings** if the firmware uses a different sample rate.
5. Confirm the displayed frame size/capacity, actual sample rate, period statistics, peak backlog, and error counters. Independently verify CSV timestamp deltas and float values.

## Phase 1 hardware test procedure

1. Integrate the supplied producer and linker sections. Configure the dedicated MPU region and a timer Update Event at exactly 1000 Hz.
2. Build the ELF and confirm both symbols and addresses in the linker map. Flash using the normal project workflow.
3. Connect PNX Studio in Debug or Monitor mode and leave the MCU running. Open **High-speed Acquisition**.
4. Select **Phase 1 integer test** in **Advanced acquisition settings**. Studio resolves `g_acq_ring` and `g_acq_write_count` from the active ELF. Keep capacity `4096`, sample rate `1000`, batch size `1024`, and idle poll interval `10 ms` for the first run.
5. Choose a local CSV path and start acquisition. Do not invoke pause, reset, flash, variable writes, or peripheral writes during the run.
6. Run for at least 60 seconds, then stop. Confirm about 60000 captured rows (allowing for start/stop timing), effective payload throughput near 8000 B/s, and all of the following at zero: overflow count, lost frames, duplicate frames, out-of-order frames, and check failures.
7. Independently scan the saved CSV: every row must satisfy `check == (~sequence >>> 0)` and consecutive sequences must advance by one modulo `uint32_t`.

Passing automated simulated-target tests is not a hardware validation. Record probe model, SWD clock, build/ELF identity, actual duration, row count, and all displayed counters with the hardware result.
