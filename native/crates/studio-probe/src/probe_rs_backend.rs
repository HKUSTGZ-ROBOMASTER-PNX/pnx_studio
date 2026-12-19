use std::{
    collections::{BTreeSet, HashMap},
    path::Path,
    time::Duration,
};

use studio_core::{MemoryClass, ReadRequest, ScalarKind, TargetState, plan_reads};
use probe_rs::{
    CoreStatus, HaltReason, MemoryInterface, Session,
    flashing::{BinOptions, DownloadOptions, FlashError, FlashProgress, Format, build_loader},
    probe::{WireProtocol, list::Lister},
};
use probe_rs_debug::{
    DebugInfo, DebugRegisters, StackFrame, SteppingMode, exception_handler_for_core,
    stack_frame::StackFrameInfo,
};

use crate::{Backend, Breakpoint, LocalValue, ProbeConfig, ProbeInfo, RegisterValue, StackEntry, StepKind, WatchSpec};

const MAX_NORMAL_RAM_GAP: usize = 32;
// probe-rs splits at the ARM MEM-AP 1 KiB auto-increment boundary. A bounded
// 4 KiB plan avoids repeated outer calls and allocations across those chunks.
const MAX_NORMAL_RAM_BLOCK: usize = 4096;
// Pointer roots change far less often than their pointee data. Refresh roots at
// an interactive cadence while continuing to sample every resolved member in
// every frame. State-changing operations invalidate the cache immediately.
const POINTER_ROOT_REFRESH: Duration = Duration::from_millis(100);

pub fn list_probes() -> Vec<ProbeInfo> {
    Lister::new()
        .list_all()
        .into_iter()
        .map(|probe| {
            let selector = format!(
                "{},SN:{}",
                probe.identifier,
                probe.serial_number.as_deref().unwrap_or("N/A")
            );
            let probe_type = format!("{:?}", probe.probe_type());
            ProbeInfo {
                selector,
                identifier: probe.identifier,
                serial_number: probe.serial_number,
                probe_type,
            }
        })
        .collect()
}

pub fn list_targets() -> Vec<String> {
    let mut targets = probe_rs::config::Registry::from_builtin_families()
        .families()
        .iter()
        .flat_map(|family| family.variants.iter().map(|variant| variant.name.clone()))
        .collect::<Vec<_>>();
    targets.sort();
    targets.dedup();
    targets
}

#[derive(Default)]
pub struct ProbeRsBackend {
    session: Option<Session>,
    debug_info: Option<DebugInfo>,
    frames: Vec<StackFrame>,
    name: String,
    installed_breakpoints: BTreeSet<u64>,
    read_plans: ReadPlans,
    pointer_cache: PointerCache,
}

#[derive(Default)]
struct PointerCache {
    values: HashMap<u64, Option<u64>>,
    refreshed_at: Option<std::time::Instant>,
}

impl PointerCache {
    fn needs_refresh(&self, addresses: &[u64], now: std::time::Instant) -> bool {
        self.refreshed_at
            .is_none_or(|at| now.saturating_duration_since(at) >= POINTER_ROOT_REFRESH)
            || addresses.iter().any(|address| !self.values.contains_key(address))
    }

    fn replace(&mut self, addresses: &[u64], values: &[u32], now: std::time::Instant) {
        self.values.clear();
        self.values.extend(addresses.iter().zip(values).map(|(&address, &value)| {
            (address, (value != 0).then_some(u64::from(value)))
        }));
        self.refreshed_at = Some(now);
    }

    fn clear(&mut self) {
        self.values.clear();
        self.refreshed_at = None;
    }
}

struct CachedReadBlock {
    address: u64,
    byte_len: usize,
    mappings: Vec<(usize, usize, u8, ScalarKind)>,
    scatter_slot: Option<usize>,
}

struct CachedReadPlan {
    watches: Vec<WatchSpec>,
    blocks: Vec<CachedReadBlock>,
    scatter_addresses: Vec<u64>,
    scatter_values: Vec<u32>,
    scratch: Vec<u8>,
    frame: Vec<f64>,
}

// Fast scope, background channels and the Watch pane use distinct layouts.
// Reuse their scatter lists and scratch buffers when reads alternate. The
// cache stores the read instructions, never a previous target value.
#[derive(Default)]
struct ReadPlans(Vec<CachedReadPlan>);

impl ReadPlans {
    const LIMIT: usize = 4;

    fn take(&mut self, watches: &[WatchSpec]) -> CachedReadPlan {
        match self.0.iter().rposition(|plan| plan.watches == watches) {
            Some(index) => self.0.remove(index),
            None => CachedReadPlan::new(watches),
        }
    }

    fn put(&mut self, plan: CachedReadPlan) {
        if self.0.len() >= Self::LIMIT {
            self.0.remove(0);
        }
        self.0.push(plan);
    }
}

impl CachedReadPlan {
    fn new(watches: &[WatchSpec]) -> Self {
        let requests = watches
            .iter()
            .map(|watch| ReadRequest {
                variable_id: watch.id.clone(),
                address: watch.address,
                byte_width: watch.byte_width,
                memory_class: classify_address(watch.address),
            })
            .collect::<Vec<_>>();
        let channels = watches
            .iter()
            .enumerate()
            .map(|(index, watch)| (watch.id.as_str(), (index, watch.scalar_kind)))
            .collect::<HashMap<_, _>>();
        let mut blocks = plan_reads(&requests, MAX_NORMAL_RAM_GAP, MAX_NORMAL_RAM_BLOCK)
            .into_iter()
            .map(|block| CachedReadBlock {
                address: block.address,
                byte_len: block.byte_len,
                mappings: block
                    .variables
                    .into_iter()
                    .filter_map(|mapping| {
                        channels
                            .get(mapping.variable_id.as_str())
                            .map(|(channel, kind)| {
                                (*channel, mapping.offset, mapping.byte_width, *kind)
                            })
                    })
                    .collect(),
                scatter_slot: None,
            })
            .collect::<Vec<_>>();
        let mut scatter_addresses = Vec::new();
        for block in &mut blocks {
            if block.byte_len == 4 {
                block.scatter_slot = Some(scatter_addresses.len());
                scatter_addresses.push(block.address);
            }
        }
        let scatter_values = vec![0; scatter_addresses.len()];
        let scratch = vec![0; blocks.iter().map(|block| block.byte_len).max().unwrap_or(0)];
        Self {
            watches: watches.to_vec(),
            blocks,
            scatter_addresses,
            scatter_values,
            scratch,
            frame: vec![f64::NAN; watches.len()],
        }
    }
}

impl Backend for ProbeRsBackend {
    fn name(&self) -> String {
        self.name.clone()
    }
    fn connect(&mut self, config: &ProbeConfig) -> Result<(), String> {
        self.debug_info = None;
        self.frames.clear();
        self.disconnect();
        let protocol = match config.protocol.to_ascii_lowercase().as_str() {
            "swd" => WireProtocol::Swd,
            "jtag" => WireProtocol::Jtag,
            other => return Err(format!("unsupported protocol: {other}")),
        };
        let probes = Lister::new().list_all();
        let info = match &config.selector {
            Some(selector) if selector != "auto" => probes
                .into_iter()
                .find(|probe| {
                    format!(
                        "{},SN:{}",
                        probe.identifier,
                        probe.serial_number.as_deref().unwrap_or("N/A")
                    ) == *selector
                })
                .ok_or_else(|| "selected probe is no longer connected".to_owned())?,
            _ => probes
                .into_iter()
                .next()
                .ok_or_else(|| "no ST-Link or CMSIS-DAP probe found".to_owned())?,
        };
        self.name = format!(
            "{} ({})",
            info.identifier,
            info.serial_number.as_deref().unwrap_or("no serial")
        );
        let mut probe = info
            .open()
            .map_err(|error| format_open_failure(&self.name, &format!("{error:?}")))?;
        probe
            .select_protocol(protocol)
            .map_err(|error| format!("failed to select {protocol:?}: {error:?}"))?;
        let actual_speed_khz = probe.set_speed(config.speed_khz).map_err(|error| {
            format!(
                "failed to set probe speed to {} kHz: {error:?}",
                config.speed_khz
            )
        })?;
        self.name = format!("{} @ {actual_speed_khz} kHz", self.name);
        let session = if config.connect_under_reset {
            probe.attach_under_reset(config.chip.clone(), Default::default())
        } else {
            probe.attach(config.chip.clone(), Default::default())
        };
        self.session =
            Some(session.map_err(|error| {
                format_attach_failure(config, &self.name, &format!("{error:?}"))
            })?);
        Ok(())
    }
    fn target_state(&mut self) -> Result<TargetState, String> {
        let mut core = self.core()?;
        let mut status = core.status().map_err(|error| error.to_string())?;
        if status == CoreStatus::Unknown {
            status = core.status().map_err(|error| error.to_string())?;
        }
        Ok(map_core_status(status))
    }
    fn disconnect(&mut self) {
        self.frames.clear();
        self.debug_info = None;
        self.installed_breakpoints.clear();
        self.read_plans = ReadPlans::default();
        self.pointer_cache.clear();
        self.session = None;
    }
    fn halt(&mut self) -> Result<(), String> {
        self.frames.clear();
        let result = self.core()?
            .halt(Duration::from_millis(250))
            .map(|_| ())
            .map_err(|error| error.to_string());
        if result.is_ok() {
            self.pointer_cache.clear();
        }
        result
    }
    fn resume(&mut self) -> Result<(), String> {
        self.frames.clear();
        let mut core = self.core()?;
        let status = core
            .status()
            .map_err(|error| format!("failed to read target state before resume: {error:?}"))?;
        let result = match status {
            CoreStatus::Running | CoreStatus::Sleeping => Ok(()),
            _ => core
                .run()
                .map_err(|error| format!("failed to resume target from {status:?}: {error:?}")),
        };
        drop(core);
        if result.is_ok() {
            self.pointer_cache.clear();
        }
        result
    }
    fn reset(&mut self) -> Result<(), String> {
        self.frames.clear();
        let result = self.core()?
            .reset_and_halt(Duration::from_millis(500))
            .map(|_| ())
            .map_err(|error| error.to_string());
        if result.is_ok() {
            self.pointer_cache.clear();
        }
        result
    }
    fn load_debug_info(&mut self, path: &Path) {
        self.frames.clear();
        // Copy the relevant sections instead of holding the ELF mapped. A
        // subsequent Windows build must be able to replace the output file.
        self.debug_info = std::fs::read(path).ok()
            .and_then(|data| DebugInfo::from_raw(&data).ok());
    }
    fn stack_trace(&mut self) -> Result<Vec<StackEntry>, String> {
        self.frames.clear();
        let Some(info) = self.debug_info.as_ref() else { return Ok(Vec::new()); };
        let mut core = self.session.as_mut().ok_or("probe is not connected")?
            .core(0).map_err(|error| error.to_string())?;
        if !matches!(core.status(), Ok(CoreStatus::Halted(_))) { return Ok(Vec::new()); }
        core.spill_registers().map_err(|error| error.to_string())?;
        let registers = DebugRegisters::from_core(&mut core);
        let kind = core.core_type();
        let isa = core.instruction_set().ok();
        self.frames = unwind_frames(info, &mut core, registers, kind, isa)?;
        stack_entries(&self.frames)
    }
    fn read_locals(&mut self, index: usize) -> Result<Vec<LocalValue>, String> {
        let (Some(info), Some(frame)) = (self.debug_info.as_ref(), self.frames.get_mut(index)) else {
            return Ok(Vec::new());
        };
        let mut core = self.session.as_mut().ok_or("probe is not connected")?
            .core(0).map_err(|error| error.to_string())?;
        if !matches!(core.status(), Ok(CoreStatus::Halted(_))) { return Ok(Vec::new()); }
        frame_locals(info, &mut core, frame)
    }
    fn step(&mut self, kind: StepKind) -> Result<(), String> {
        self.frames.clear();
        self.pointer_cache.clear();
        let mut core = self.session.as_mut().ok_or("probe is not connected")?
            .core(0).map_err(|error| error.to_string())?;
        let mode = match kind {
            StepKind::Instruction => SteppingMode::StepInstruction,
            StepKind::In => SteppingMode::IntoStatement,
            StepKind::Over => SteppingMode::OverStatement,
            StepKind::Out => SteppingMode::OutOfStatement,
        };
        if let Some(info) = self.debug_info.as_ref().filter(|_| !matches!(kind, StepKind::Instruction)) {
            let (status, _) = mode.step(&mut core, info).map_err(|error| error.to_string())?;
            if !matches!(status, CoreStatus::Halted(_)) {
                return Err("Core did not halt after the source step".into());
            }
        } else {
            core.step().map_err(|error| error.to_string())?;
        }
        Ok(())
    }
    fn set_breakpoints(&mut self, breakpoints: &[Breakpoint]) -> Result<(), String> {
        let desired: BTreeSet<u64> = breakpoints.iter().map(|item| item.address).collect();
        let removed: Vec<u64> = self
            .installed_breakpoints
            .difference(&desired)
            .copied()
            .collect();
        let added: Vec<u64> = desired
            .difference(&self.installed_breakpoints)
            .copied()
            .collect();
        if removed.is_empty() && added.is_empty() {
            return Ok(());
        }
        // An exhausted FPB unit can reject the last address in a group.
        // Track every successful write so a rollback knows what to undo.
        let mut installed = self.installed_breakpoints.clone();
        let mut core = self.core()?;
        let status = core.status().map_err(|error| {
            format!("failed to read target state before updating breakpoints: {error:?}")
        })?;
        let resume_after_update = matches!(status, CoreStatus::Running | CoreStatus::Sleeping);
        if resume_after_update {
            core.halt(Duration::from_millis(250)).map_err(|error| {
                format!("failed to pause target before updating breakpoints: {error:?}")
            })?;
        }
        let update_result = (|| {
            for address in removed {
                core.clear_hw_breakpoint(address).map_err(|error| {
                    format!("failed to clear hardware breakpoint at 0x{address:08x}: {error:?}")
                })?;
                installed.remove(&address);
            }
            for address in added {
                core.set_hw_breakpoint(address).map_err(|error| {
                    format!("failed to set hardware breakpoint at 0x{address:08x}: {error:?}")
                })?;
                installed.insert(address);
            }
            Ok::<(), String>(())
        })();
        let resume_result = if resume_after_update {
            core.run().map_err(|error| {
                format!("failed to resume target after updating breakpoints: {error:?}")
            })
        } else {
            Ok(())
        };
        drop(core);
        self.installed_breakpoints = installed;
        match (update_result, resume_result) {
            (Ok(()), Ok(())) => {}
            (Err(update), Ok(())) => return Err(update),
            (Ok(()), Err(resume)) => return Err(resume),
            (Err(update), Err(resume)) => {
                return Err(format!("{update}; additionally, {resume}"));
            }
        }
        Ok(())
    }
    fn read_registers(&mut self) -> Result<Vec<RegisterValue>, String> {
        let mut core = self.core()?;
        core.spill_registers().map_err(|error| error.to_string())?;
        Ok(DebugRegisters::from_core(&mut core)
            .0
            .iter()
            .map(|register| RegisterValue {
                name: register.get_register_name(),
                value: register
                    .value
                    .map(|value| value.to_string())
                    .unwrap_or_else(|| "<unavailable>".into()),
            })
            .collect())
    }
    fn read_memory(&mut self, address: u64, data: &mut [u8]) -> Result<(), String> {
        self.core()?
            .read(address, data)
            .map_err(|error| error.to_string())
    }
    fn write_memory(&mut self, address: u64, data: &[u8]) -> Result<(), String> {
        let mut core = self.core()?;
        core.write(address, data)
            .map_err(|error| error.to_string())?;
        // Probe implementations may batch writes. A successful `write` only
        // means the transfer was queued; `flush` guarantees it reached the
        // target before the DAP response is sent.
        core.flush().map_err(|error| error.to_string())?;
        drop(core);
        self.pointer_cache.clear();
        Ok(())
    }
    fn flash(&mut self, path: &Path, verify: bool, reset_after: bool) -> Result<(), String> {
        self.frames.clear();
        self.debug_info = None;
        self.read_plans = ReadPlans::default();
        let session = self
            .session
            .as_mut()
            .ok_or_else(|| "probe is not connected".to_owned())?;
        let extension = path
            .extension()
            .and_then(|value| value.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        let format = match extension.as_str() {
            "elf" | "axf" | "out" => Format::Elf(Default::default()),
            "hex" | "ihex" => Format::Hex,
            "uf2" => Format::Uf2,
            "bin" => {
                let base_address = session
                    .target()
                    .memory_map
                    .iter()
                    .filter_map(|region| region.as_nvm_region())
                    .find(|region| region.is_boot_memory() && !region.is_alias)
                    .or_else(|| {
                        session
                            .target()
                            .memory_map
                            .iter()
                            .filter_map(|region| region.as_nvm_region())
                            .find(|region| !region.is_alias)
                    })
                    .map(|region| region.range.start)
                    .ok_or_else(|| {
                        "target has no writable NVM region for BIN base address".to_owned()
                    })?;
                Format::Bin(BinOptions {
                    base_address: Some(base_address),
                    skip: 0,
                })
            }
            _ => return Err(format!("unsupported program format: .{extension}")),
        };
        // Breakpoint comparators left by a halted debug session must not
        // interfere with the flash algorithm's reset and calls.
        session.clear_all_hw_breakpoints()
            .map_err(|error| format!("failed to clear breakpoints before programming: {error}"))?;
        self.installed_breakpoints.clear();
        let mut options = DownloadOptions::default();
        options.verify = verify;
        let loader = build_loader(session, path, format, None).map_err(|error| error.to_string())?;
        // Compare the actual target contents, never an ELF hash cached on the host.
        // An identical image needs no erase/write cycle. Only a data mismatch
        // permits programming; transport or target errors must abort.
        match loader.verify(session, &mut FlashProgress::empty()) {
            Ok(()) => {}
            Err(FlashError::Verify) => loader.commit(session, options).map_err(|error| error.to_string())?,
            Err(error) => return Err(error.to_string()),
        }
        if reset_after {
            let mut core = session.core(0).map_err(|error| error.to_string())?;
            // Programming must not inherit breakpoint comparators from an old
            // debug session. Fail before resuming if cleanup or reset fails.
            core.clear_all_hw_breakpoints()
                .map_err(|error| format!("failed to clear breakpoints after programming: {error}"))?;
            core.reset_and_halt(Duration::from_millis(500))
                .map_err(|error| format!("failed to reset after programming: {error}"))?;
            self.installed_breakpoints.clear();
        }
        self.pointer_cache.clear();
        Ok(())
    }
    fn sample(&mut self, watches: &[WatchSpec], frames: usize) -> Result<Vec<f64>, String> {
        if watches.iter().all(|watch| watch.pointer_address.is_none()) {
            return self.sample_cached(watches, frames);
        }
        let pointer_addresses = watches
            .iter()
            .filter_map(|watch| watch.pointer_address)
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect::<Vec<_>>();
        let now = std::time::Instant::now();
        if self.pointer_cache.needs_refresh(&pointer_addresses, now) {
            let mut values = vec![0_u32; pointer_addresses.len()];
            let mut core = self.core()?;
            if pointer_addresses.len() == 1 {
                let mut bytes = [0_u8; 4];
                core.read(pointer_addresses[0], &mut bytes)
                    .map_err(|error| error.to_string())?;
                values[0] = u32::from_le_bytes(bytes);
            } else {
                core.read_32_scattered(&pointer_addresses, &mut values)
                    .map_err(|error| error.to_string())?;
            }
            drop(core);
            self.pointer_cache.replace(&pointer_addresses, &values, now);
        }
        let mut resolved = Vec::with_capacity(watches.len());
        let mut channels = Vec::with_capacity(watches.len());
        for (channel, watch) in watches.iter().enumerate() {
            let mut watch = watch.clone();
            if let Some(pointer_address) = watch.pointer_address {
                let Some(base) = self
                    .pointer_cache
                    .values
                    .get(&pointer_address)
                    .copied()
                    .flatten()
                else {
                    continue;
                };
                watch.address = base.saturating_add(watch.pointer_offset);
                watch.pointer_address = None;
                watch.pointer_offset = 0;
            }
            channels.push(channel);
            resolved.push(watch);
        }
        if resolved.is_empty() {
            return Ok(vec![f64::NAN; watches.len() * frames]);
        }
        let values = self.sample_cached(&resolved, frames)?;
        if resolved.len() == watches.len() {
            return Ok(values);
        }
        let mut output = vec![f64::NAN; watches.len() * frames];
        for frame in 0..frames {
            for (resolved_channel, &output_channel) in channels.iter().enumerate() {
                output[frame * watches.len() + output_channel] =
                    values[frame * resolved.len() + resolved_channel];
            }
        }
        Ok(output)
    }
}

impl ProbeRsBackend {
    fn sample_cached(&mut self, watches: &[WatchSpec], frames: usize) -> Result<Vec<f64>, String> {
        let mut plan = self.read_plans.take(watches);
        let result = (|| {
            let mut core = self.core()?;
            let mut output = Vec::with_capacity(watches.len() * frames);
            let CachedReadPlan {
                blocks,
                scatter_addresses,
                scatter_values,
                scratch,
                frame,
                ..
            } = &mut plan;
            for _ in 0..frames {
                frame.fill(f64::NAN);
                if !scatter_addresses.is_empty() {
                    core.read_32_scattered(scatter_addresses, scatter_values)
                        .map_err(|error| error.to_string())?;
                }
                for block in blocks.iter() {
                    if let Some(slot) = block.scatter_slot {
                        let bytes = scatter_values[slot].to_le_bytes();
                        for &(channel, offset, byte_width, kind) in &block.mappings {
                            let width = usize::from(byte_width.min(4));
                            frame[channel] = decode(&bytes[offset..offset + width], kind);
                        }
                        continue;
                    }
                    core.read(block.address, &mut scratch[..block.byte_len])
                        .map_err(|error| error.to_string())?;
                    for &(channel, offset, byte_width, kind) in &block.mappings {
                        let width = usize::from(byte_width.min(8));
                        frame[channel] = decode(&scratch[offset..offset + width], kind);
                    }
                }
                output.extend_from_slice(frame);
            }
            Ok(output)
        })();
        self.read_plans.put(plan);
        result
    }

    fn core(&mut self) -> Result<probe_rs::Core<'_>, String> {
        self.session
            .as_mut()
            .ok_or_else(|| "probe is not connected".to_owned())?
            .core(0)
            .map_err(|error| error.to_string())
    }
}

fn unwind_frames(
    info: &DebugInfo,
    memory: &mut impl MemoryInterface,
    registers: DebugRegisters,
    kind: probe_rs::CoreType,
    isa: Option<probe_rs::InstructionSet>,
) -> Result<Vec<StackFrame>, String> {
    let handler = exception_handler_for_core(kind);
    info.unwind(memory, registers, handler.as_ref(), isa, 64)
        .map_err(|error| error.to_string())
}

fn stack_entries(frames: &[StackFrame]) -> Result<Vec<StackEntry>, String> {
    frames.iter().map(|frame| {
        let location = frame.source_location.as_ref();
        Ok(StackEntry {
            name: frame.function_name.clone(),
            pc: frame.pc.try_into().map_err(|_| "invalid PC")?,
            path: location.map(|row| row.path.to_string_lossy().into_owned()),
            line: location.and_then(|row| row.line),
        })
    }).collect()
}

// Local evaluation can touch the target. Defer it until a paused stack
// frame is actually inspected, never during normal sampling.
fn frame_locals(info: &DebugInfo, memory: &mut impl MemoryInterface, frame: &mut StackFrame) -> Result<Vec<LocalValue>, String> {
    let Some(cache) = frame.local_variables.as_mut() else { return Ok(Vec::new()); };
    let mut root = cache.root_variable().clone();
    let state = StackFrameInfo {
        registers: &frame.registers,
        frame_base: frame.frame_base,
        canonical_frame_address: frame.canonical_frame_address,
    };
    info.cache_deferred_variables(cache, memory, &mut root, state)
        .map_err(|error| error.to_string())?;
    Ok(cache.get_children(root.variable_key()).map(|var| LocalValue {
        name: var.name.to_string(),
        value: var.to_string(cache),
        type_name: var.type_name(),
        address: var.memory_location.memory_address().ok(),
    }).collect())
}

fn map_core_status(status: CoreStatus) -> TargetState {
    match status {
        CoreStatus::Running => TargetState::Running,
        CoreStatus::Halted(reason) => TargetState::Halted {
            reason: match reason {
                HaltReason::Multiple => "multiple",
                HaltReason::Breakpoint(_) => "breakpoint",
                HaltReason::Exception => "exception",
                HaltReason::Watchpoint => "watchpoint",
                HaltReason::Step => "step",
                HaltReason::Request | HaltReason::External => "pause",
                HaltReason::Unknown => "unknown",
            }
            .into(),
        },
        CoreStatus::Sleeping => TargetState::Sleeping,
        CoreStatus::LockedUp => TargetState::LockedUp,
        CoreStatus::Unknown => TargetState::Unknown,
    }
}

fn decode(bytes: &[u8], kind: studio_core::ScalarKind) -> f64 {
    let mut raw = [0_u8; 8];
    raw[..bytes.len()].copy_from_slice(bytes);
    match kind {
        studio_core::ScalarKind::Float32 if bytes.len() == 4 => {
            f32::from_le_bytes(raw[..4].try_into().unwrap()) as f64
        }
        studio_core::ScalarKind::Float64 if bytes.len() == 8 => f64::from_le_bytes(raw),
        studio_core::ScalarKind::Signed => {
            let shift = (8 - bytes.len()) * 8;
            ((i64::from_le_bytes(raw) << shift) >> shift) as f64
        }
        studio_core::ScalarKind::Boolean => (raw.iter().any(|byte| *byte != 0)) as u8 as f64,
        _ => u64::from_le_bytes(raw) as f64,
    }
}

fn classify_address(address: u64) -> MemoryClass {
    if (0x4000_0000..0x6000_0000).contains(&address) {
        MemoryClass::Peripheral
    } else if address >= 0xE000_0000 {
        MemoryClass::Special
    } else {
        MemoryClass::Ram
    }
}

fn format_attach_failure(config: &ProbeConfig, probe_name: &str, detail: &str) -> String {
    let mode = if config.connect_under_reset {
        " under reset"
    } else {
        ""
    };
    let mut message = format!(
        "failed to attach{mode} {} with {probe_name} at {} kHz: {detail}",
        config.chip, config.speed_khz
    );

    if looks_like_unreachable_target(detail) {
        message.push_str(
            "\nTarget communication checks:\n\
             - Confirm that the target is powered and the probe can sense its reference voltage.\n\
             - Check SWDIO, SWCLK, and GND wiring; retry at a lower SWD speed if needed.\n",
        );
        if config.connect_under_reset {
            message.push_str(
                "- connectUnderReset is enabled; check that NRST is connected and can be driven by the probe.\n",
            );
        } else {
            message.push_str(
                "- If running firmware blocks debug access, connect NRST and retry with probe.connectUnderReset=true.\n",
            );
        }
        message.push_str(
            "- Power-cycle the board and, if possible, hold it in a BOOT-safe state so startup firmware cannot reconfigure debug pins, enter low power, or fault before attach.",
        );
    }
    message
}

fn format_open_failure(probe_name: &str, detail: &str) -> String {
    let mut message = format!("failed to open {probe_name}: {detail}");
    if looks_like_busy_probe(detail) {
        message.push_str(
            "\nThe probe was listed but does not answer over USB. It is usually owned by something else:\n\
             - Close other debug tools using it (STM32CubeIDE, ST-Link Utility, OpenOCD, another Embedded Studio window).\n\
             - With WSL: a probe attached to WSL (`usbipd attach --wsl`) cannot be used by the Windows build; run `usbipd detach --busid <id>` or use the build inside WSL.\n\
             - Otherwise unplug and replug the probe.",
        );
    }
    message
}

fn looks_like_busy_probe(detail: &str) -> bool {
    let detail = detail.to_ascii_lowercase();
    ["timedout", "timed out", "busy", "access denied", "accessdenied", "permissiondenied"]
        .iter()
        .any(|needle| detail.contains(needle))
}

fn looks_like_unreachable_target(detail: &str) -> bool {
    let detail = detail.to_ascii_lowercase();
    [
        "jtagdbgpowererror",
        "jtaggetidcodeerror",
        "target unreachable",
        "targetunreachable",
        "target not found",
        "failed to read dpidr",
        "no debug access port",
        "no access port",
    ]
    .iter()
    .any(|needle| detail.contains(needle))
}

#[cfg(test)]
mod attach_diagnostics_tests {
    use super::*;

    #[test]
    fn cortex_m7_unwinds_thumb_link_register_and_dwarf_call_site() {
        use probe_rs::{CoreDump, CoreType, InstructionSet, RegisterId, RegisterValue};
        let image = include_bytes!("../tests/fixtures/stack.elf");
        let info = DebugInfo::from_raw(image).unwrap();
        let mut registers = (0..=16).map(|id| (RegisterId(id), RegisterValue::U32(0))).collect::<HashMap<_, _>>();
        // main has pushed R7 and LR. PC is at rotate(), LR is the Thumb
        // return address in main. Zero saved LR terminates this test stack.
        for (id, value) in [(0, 21), (7, 0x2000_0100), (13, 0x2000_0100), (14, 0x0800_010b),
                            (15, 0x0800_0000), (16, 0x0100_0000)] {
            registers.insert(RegisterId(id), RegisterValue::U32(value));
        }
        let kind = CoreType::Armv7em;
        let isa = InstructionSet::Thumb2;
        let mut dump = CoreDump {
            registers, data: vec![(0x2000_0000..0x2000_0200, vec![0;512])],
            instruction_set: isa, core_type: kind, supports_native_64bit_access: false,
            fpu_support: false, floating_point_register_count: None,
        };
        let state = DebugRegisters::from_coredump(&dump);
        let mut raw = unwind_frames(&info, &mut dump, state, kind, Some(isa)).unwrap();
        let frames = stack_entries(&raw).unwrap();
        assert!(frames.len() >= 2, "{frames:#?}");
        assert_eq!(frames[0].name, "rotate");
        assert_eq!(frames[1].name, "main");
        assert!(frames[0].path.as_ref().unwrap().ends_with("stack.c"));
        assert_eq!(frames[1].line, Some(5), "{frames:#?}");
        let locals = frame_locals(&info, &mut dump, &mut raw[0]).unwrap();
        assert!(locals.iter().any(|item| item.name == "value" && item.value == "21"), "{locals:#?}");
    }

    fn config(connect_under_reset: bool) -> ProbeConfig {
        ProbeConfig {
            chip: "ExampleTarget".into(),
            selector: Some("auto".into()),
            protocol: "swd".into(),
            speed_khz: 1_000,
            connect_under_reset,
        }
    }

    #[test]
    fn appends_wiring_help_without_hiding_jtag_power_cause() {
        let detail = "Arm(DebugPort(JtagDbgPowerError))";
        let message = format_attach_failure(&config(false), "ST-Link", detail);
        assert!(message.contains(detail));
        assert!(message.contains("target is powered"));
        assert!(message.contains("SWDIO, SWCLK, and GND"));
        assert!(message.contains("probe.connectUnderReset=true"));
        assert!(message.contains("BOOT-safe"));
    }

    #[test]
    fn usb_timeout_on_open_explains_probe_ownership() {
        let detail = r#"ProbeSpecific(BoxedProbeError(Usb(Custom { kind: TimedOut, error: "bulk write timed out" })))"#;
        let message = format_open_failure("STLink V2-1 (0027)", detail);
        assert!(message.contains(detail));
        assert!(message.contains("usbipd detach"));
        assert!(!format_open_failure("STLink", "NotFound").contains("usbipd"));
    }

    #[test]
    fn under_reset_failure_calls_out_nrst() {
        let message = format_attach_failure(
            &config(true),
            "CMSIS-DAP",
            "Target unreachable while reading DPIDR",
        );
        assert!(message.contains("failed to attach under reset"));
        assert!(message.contains("NRST is connected"));
        assert!(!message.contains("probe.connectUnderReset=true"));
    }

    #[test]
    fn unrelated_attach_error_stays_concise() {
        let detail = "PermissionDenied";
        let message = format_attach_failure(&config(false), "CMSIS-DAP", detail);
        assert!(message.contains(detail));
        assert!(!message.contains("Target communication checks"));
    }

    #[test]
    fn maps_probe_status_without_assuming_attach_halts() {
        assert_eq!(map_core_status(CoreStatus::Running), TargetState::Running);
        assert_eq!(map_core_status(CoreStatus::Sleeping), TargetState::Sleeping);
        assert_eq!(map_core_status(CoreStatus::LockedUp), TargetState::LockedUp);
        assert_eq!(map_core_status(CoreStatus::Unknown), TargetState::Unknown);
        assert_eq!(
            map_core_status(CoreStatus::Halted(HaltReason::Breakpoint(
                probe_rs::BreakpointCause::Hardware
            ))),
            TargetState::Halted {
                reason: "breakpoint".into()
            }
        );
    }

    fn watch(id: &str, address: u64, byte_width: u8, scalar_kind: ScalarKind) -> WatchSpec {
        WatchSpec {
            id: id.into(),
            address,
            pointer_address: None,
            pointer_offset: 0,
            byte_width,
            scalar_kind,
        }
    }

    #[test]
    fn reuses_alternating_read_plans_and_bounds_cache_size() {
        let mut plans = ReadPlans::default();
        let fast = [watch("fast", 0x2000_0000, 4, ScalarKind::Float32)];
        let slow = [watch("slow", 0x2000_0100, 4, ScalarKind::Float32)];
        let plan = plans.take(&fast);
        let original = plan.frame.as_ptr();
        plans.put(plan);
        let plan = plans.take(&slow);
        plans.put(plan);
        let plan = plans.take(&fast);
        assert_eq!(original, plan.frame.as_ptr());
        plans.put(plan);
        for n in 1..20 {
            let moved = [watch("fast", 0x2000_0000 + 4 * n, 4, ScalarKind::Float32)];
            let plan = plans.take(&moved);
            assert_eq!(plan.watches, moved);
            plans.put(plan);
        }
        assert_eq!(plans.0.len(), ReadPlans::LIMIT);
    }

    #[test]
    fn caches_disjoint_words_as_one_scatter_transaction() {
        let plan = CachedReadPlan::new(&[
            watch("first", 0x2000_0000, 4, ScalarKind::Unsigned),
            watch("second", 0x2000_1000, 4, ScalarKind::Float32),
            watch("third", 0x4000_0010, 4, ScalarKind::Unsigned),
        ]);

        assert_eq!(
            plan.scatter_addresses,
            [0x2000_0000, 0x2000_1000, 0x4000_0010]
        );
        assert_eq!(plan.scatter_values, [0, 0, 0]);
        assert_eq!(
            plan.blocks
                .iter()
                .map(|block| block.scatter_slot)
                .collect::<Vec<_>>(),
            [Some(0), Some(1), Some(2)]
        );
    }

    #[test]
    fn leaves_contiguous_and_wide_blocks_on_normal_memory_reads() {
        let plan = CachedReadPlan::new(&[
            watch("left", 0x2000_0000, 4, ScalarKind::Unsigned),
            watch("right", 0x2000_0004, 4, ScalarKind::Unsigned),
            watch("wide", 0x2000_1000, 8, ScalarKind::Float64),
        ]);

        assert!(plan.scatter_addresses.is_empty());
        assert_eq!(
            plan.blocks
                .iter()
                .map(|block| (block.address, block.byte_len, block.scatter_slot))
                .collect::<Vec<_>>(),
            [(0x2000_0000, 8, None), (0x2000_1000, 8, None),]
        );
    }

    #[test]
    fn pointer_cache_refreshes_on_deadline_new_root_and_clear() {
        let start = std::time::Instant::now();
        let mut cache = PointerCache::default();
        let roots = [0x2000_0000, 0x2000_1000];
        assert!(cache.needs_refresh(&roots, start));
        cache.replace(&roots, &[0x2000_2000, 0], start);
        assert_eq!(cache.values[&roots[0]], Some(0x2000_2000));
        assert_eq!(cache.values[&roots[1]], None);
        assert!(!cache.needs_refresh(
            &roots,
            start + POINTER_ROOT_REFRESH - Duration::from_millis(1)
        ));
        assert!(cache.needs_refresh(&roots, start + POINTER_ROOT_REFRESH));
        assert!(cache.needs_refresh(&[roots[0], 0x2000_3000], start));
        cache.clear();
        assert!(cache.needs_refresh(&roots, start));
    }
}
