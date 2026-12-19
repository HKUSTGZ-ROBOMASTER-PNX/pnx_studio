//! Cortex-M instructions are 16 or 32 bits wide. Read a bounded range from
//! the target and keep the actual addresses and bytes returned by Capstone.
use std::collections::BTreeMap;

use capstone::{arch::arm, prelude::*};
use serde_json::{Value, json};
use studio_core::SourceIndex;
use studio_probe::{WorkerCommand, WorkerHandle, WorkerReply};

const MAX_INSTRUCTIONS: usize = 512;

fn read(worker: &WorkerHandle, start: u64, length: usize) -> Result<Vec<u8>, String> {
    let mut length = length.min(((1_u64 << 32) - start) as usize);
    loop {
        match worker.call(WorkerCommand::ReadMemory {
            address: start,
            length,
        }) {
            Ok(WorkerReply::Memory(bytes)) => return Ok(bytes),
            Ok(_) => return Err("expected instruction bytes".into()),
            // A read near the end of a flash bank can straddle unmapped memory.
            Err(_) if length > 2 => length = (length / 2) & !1,
            Err(error) => return Err(error),
        }
    }
}

fn decode(
    cs: &Capstone,
    data: &[u8],
    start: u64,
    count: usize,
    sources: &SourceIndex,
) -> Result<Vec<Value>, String> {
    if data.is_empty() || count == 0 {
        return Ok(vec![]);
    }
    let lines = sources
        .executable_lines
        .iter()
        .filter(|row| (start..start + data.len() as u64).contains(&row.address))
        .map(|row| (row.address, row))
        .collect::<BTreeMap<_, _>>();
    let instructions = cs
        .disasm_count(data, start, count)
        .map_err(|err| err.to_string())?;
    Ok(instructions
        .iter()
        .map(|ins| {
            let address = ins.address();
            let bytes = ins
                .bytes()
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<Vec<_>>()
                .join(" ");
            let mnemonic = ins.mnemonic().unwrap_or_default();
            let operands = ins.op_str().unwrap_or_default();
            let mut row = json!({
                "address":format!("0x{address:08x}"),
                "instructionBytes":bytes,
                "instruction":format!("{mnemonic} {operands}").trim_end(),
            });
            if ins.id().0 == 0 {
                row["presentationHint"] = json!("invalid");
            }
            if let Some(line) = lines.get(&address) {
                row["location"] = json!({ "path": line.path });
                row["line"] = json!(line.line);
            }
            row
        })
        .collect())
}

fn invalid(address: u64) -> Value {
    json!({"address":format!("0x{address:08x}"),"instruction":"<unavailable>","presentationHint":"invalid"})
}

pub(super) fn request(
    worker: &WorkerHandle,
    sources: &SourceIndex,
    args: &Value,
) -> Result<Value, String> {
    let base = args["memoryReference"]
        .as_str()
        .and_then(super::parse_address)
        .ok_or("invalid instruction address")?;
    let offset = args["offset"].as_i64().unwrap_or(0);
    let address = (base & !1)
        .checked_add_signed(offset)
        .filter(|a| *a <= u64::from(u32::MAX) && a % 2 == 0)
        .ok_or("expected a halfword-aligned Cortex-M address")?;
    let count = args["instructionCount"]
        .as_u64()
        .filter(|&n| n <= MAX_INSTRUCTIONS as u64)
        .ok_or("expected 0 to 512 instructions")? as usize;
    let relative = args["instructionOffset"].as_i64().unwrap_or(0);
    if relative.unsigned_abs() > MAX_INSTRUCTIONS as u64 {
        return Err("instruction offset too large".into());
    }
    if count == 0 {
        return Ok(json!({ "instructions": [] }));
    }
    let mut cs = Capstone::new()
        .arm()
        .mode(arm::ArchMode::Thumb)
        .extra_mode([arm::ArchExtraMode::MClass].into_iter())
        .build()
        .map_err(|err| err.to_string())?;
    cs.set_skipdata(true).map_err(|err| err.to_string())?;
    let mut instructions = Vec::with_capacity(count);
    if relative < 0 {
        // A backwards guess can land in the middle of a wide instruction.
        // Decode from a nearby known DWARF boundary if available and verify
        // that the prefix ends exactly at the given instruction reference.
        let back = (-relative) as usize;
        let lower = address.saturating_sub((back * 4) as u64);
        let start = sources
            .executable_lines
            .iter()
            .map(|row| row.address)
            .filter(|a| (lower..address).contains(a))
            .min()
            .unwrap_or(lower);
        let prefix = if start < address {
            read(worker, start, (address - start) as usize).unwrap_or_default()
        } else {
            vec![]
        };
        let mut decoded = decode(&cs, &prefix, start, back * 2, sources)?;
        let consumed: usize = decoded
            .iter()
            .map(|row| {
                row["instructionBytes"]
                    .as_str()
                    .unwrap_or("")
                    .split_whitespace()
                    .count()
            })
            .sum();
        if start + consumed as u64 != address {
            decoded.clear();
        }
        let missing = back.saturating_sub(decoded.len());
        for i in 0..missing.min(count) {
            instructions.push(invalid(start.saturating_sub(((missing - i) * 2) as u64)));
        }
        instructions.extend(
            decoded
                .iter()
                .rev()
                .take(back)
                .rev()
                .take(count - instructions.len())
                .cloned(),
        );
    }
    let skip = relative.max(0) as usize;
    let forward = count - instructions.len() + skip;
    if forward > 0 {
        let bytes = read(worker, address, forward * 4)?;
        let decoded = decode(&cs, &bytes, address, forward, sources)?;
        instructions.extend(decoded.into_iter().skip(skip));
        // DAP requests a fixed row count. Never invent machine instructions.
        let mut next = address + bytes.len() as u64;
        while instructions.len() < count {
            instructions.push(invalid(next));
            next += 2;
        }
    }
    Ok(json!({ "instructions": instructions }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use studio_core::ExecutableLine;
    use studio_probe::{MockBackend, ProbeConfig, spawn_worker};

    #[test]
    fn live_bytes_widths_source_rows_and_signed_offsets() {
        let worker = spawn_worker(MockBackend::default());
        worker
            .call(WorkerCommand::Connect(ProbeConfig {
                chip: "mock".into(),
                selector: None,
                protocol: "swd".into(),
                speed_khz: 4000,
                connect_under_reset: false,
            }))
            .unwrap();
        let address = 0x2000_0000;
        worker
            .call(WorkerCommand::WriteMemory {
                address,
                data: vec![0x01, 0x20, 0xaf, 0xf3, 0x00, 0x80, 0x70, 0x47],
            })
            .unwrap();
        let index = SourceIndex {
            files: vec!["main.c".into()],
            executable_lines: vec![ExecutableLine {
                path: "main.c".into(),
                address,
                line: 42,
            }],
        };
        let mut args = json!({"memoryReference":"0x20000001", "instructionCount":3});
        let response = request(&worker, &index, &args).unwrap();
        let rows = response["instructions"].as_array().unwrap();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0]["line"], 42);
        assert_eq!(rows[0]["instruction"], "movs r0, #1");
        assert_eq!(rows[1]["instructionBytes"], "af f3 00 80");
        assert_eq!(rows[2]["address"], "0x20000006");
        assert_eq!(rows[2]["instruction"], "bx lr");
        args["instructionOffset"] = json!(2);
        assert_eq!(
            request(&worker, &index, &args).unwrap()["instructions"][0],
            rows[2]
        );
        args["offset"] = json!(6);
        args["instructionOffset"] = json!(-2);
        assert_eq!(request(&worker, &index, &args).unwrap(), response);
        args["offset"] = json!(-1);
        assert!(request(&worker, &index, &args).is_err());
        args["instructionCount"] = json!(100000000);
        assert!(request(&worker, &index, &args).is_err());
        worker.call(WorkerCommand::Shutdown).unwrap();
    }
}
