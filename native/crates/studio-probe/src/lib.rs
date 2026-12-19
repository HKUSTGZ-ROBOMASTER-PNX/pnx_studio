mod mock;
mod mock_acquisition;
#[cfg(feature = "hardware")]
mod probe_rs_backend;
mod worker;

pub use mock::MockBackend;
#[cfg(feature = "hardware")]
pub use probe_rs_backend::{ProbeRsBackend, list_probes, list_targets};
#[cfg(feature = "hardware")]
pub use worker::spawn_probe_worker;
pub use worker::{
    Backend, Breakpoint, LocalValue, ProbeConfig, ProbeInfo, RegisterValue, StackEntry, StepKind, WatchSpec, WorkerCommand,
    WorkerEvent, WorkerHandle, WorkerReply, spawn_worker,
};
