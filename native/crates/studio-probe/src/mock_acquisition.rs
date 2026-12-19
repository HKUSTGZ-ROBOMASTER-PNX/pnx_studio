//! Compact, read-only two-channel target in simulated SRAM. Derive slots
//! from the mock's run time so no extra producer thread or timer is needed.
use studio_core::{ScalarKind, VariableDescriptor};

const RATE: u32 = 1000;
const DWT_HZ: u32 = 200_000_000;
const FRAME: u64 = 12;
const CAPACITY: u64 = 2048;
const BASE: u64 = 0x2404_0000;
const COUNT: u64 = BASE + 32768;
const CHANNELS: u64 = COUNT + 4;
const CLOCK: u64 = COUNT + 8;
const END: u64 = CLOCK + 4;

pub fn catalog() -> VariableDescriptor {
    let symbol = |name: &str, address, size, kind: &str| VariableDescriptor {
        id: format!("mock.{name}"),
        name: name.into(),
        expression: name.into(),
        type_name: kind.into(),
        address: Some(address),
        pointer_address: None,
        pointer_offset: None,
        byte_width: size,
        scalar_kind: ScalarKind::Unsigned,
        writable: false,
        children: Vec::new(),
    };
    VariableDescriptor {
        children: vec![
            symbol("g_acq_ring", BASE, 0, "Frame[2048]"),
            symbol("g_acq_write_count", COUNT, 4, "uint32_t"),
            symbol("g_acq_channel_count", CHANNELS, 4, "uint32_t"),
            symbol("g_acq_timestamp_frequency", CLOCK, 4, "uint32_t"),
        ],
        ..symbol("acquisition", BASE, 0, "CompactStream")
    }
}

pub fn overlaps(address: u64, len: usize) -> bool {
    address < END && address.saturating_add(len as u64) > BASE
}

fn produced(seconds: f64) -> u64 {
    (seconds * f64::from(RATE)) as u64
}

pub fn metadata(address: u64, seconds: f64) -> Option<u32> {
    match address {
        COUNT => Some(produced(seconds) as u32),
        CHANNELS => Some(2),
        CLOCK => Some(DWT_HZ),
        _ => None,
    }
}

fn frame(slot: u64, count: u64) -> [u8; FRAME as usize] {
    let mut bytes = [0; FRAME as usize];
    // Slot n holds the newest published sequence equal to n modulo capacity.
    if slot >= count {
        return bytes;
    }
    let sequence = slot + (count - slot - 1) / CAPACITY * CAPACITY;
    let tick = (sequence as u32).wrapping_mul(DWT_HZ / RATE);
    let phase = sequence as f64 * std::f64::consts::TAU / f64::from(RATE);
    bytes[..4].copy_from_slice(&tick.to_le_bytes());
    bytes[4..8].copy_from_slice(&((phase * 37.0).sin() as f32).to_le_bytes());
    bytes[8..].copy_from_slice(&(((phase * 11.0).cos() * 0.6) as f32).to_le_bytes());
    bytes
}

// A single DAP read observes a consistent publication count, including
// unaligned memory-view reads starting in the middle of a frame or word.
pub fn read(address: u64, data: &mut [u8], seconds: f64) {
    let count = produced(seconds);
    let mut pos = address.max(BASE);
    let end = address.saturating_add(data.len() as u64).min(END);
    while pos < end {
        let offset = (pos - address) as usize;
        let at = pos - BASE;
        if at < CAPACITY * FRAME {
            let bytes = frame(at / FRAME, count);
            let first = (at % FRAME) as usize;
            let len = (bytes.len() - first).min((end - pos) as usize);
            data[offset..offset + len].copy_from_slice(&bytes[first..first + len]);
            pos += len as u64;
        } else {
            let word = metadata(pos & !3, seconds).unwrap_or(0);
            data[offset] = word.to_le_bytes()[(pos % 4) as usize];
            pos += 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn published_slots_change_only_after_wrap_and_support_partial_reads() {
        let mut buf = [0xff; 17];
        read(BASE + 2, &mut buf, 0.001);
        assert_eq!(&buf[..10], &frame(0, 1)[2..]);
        assert_eq!(&buf[10..], &[0; 7]);
        assert_eq!(&buf[6..10], &0.6f32.to_le_bytes());
        read(BASE, &mut buf, 2.0495);
        assert_eq!(&buf[..4], &(2048_u32 * (DWT_HZ / RATE)).to_le_bytes());
        assert_eq!(&buf[12..16], &(DWT_HZ / RATE).to_le_bytes());
        let mut meta = [0; 12];
        read(COUNT, &mut meta, 2.0495);
        assert_eq!(&meta[..4], &2049_u32.to_le_bytes());
        assert_eq!(&meta[4..8], &2u32.to_le_bytes());
        assert_eq!(&meta[8..], &DWT_HZ.to_le_bytes());
    }

    #[test]
    fn timestamp_and_producer_counters_wrap_like_uint32_firmware() {
        let count = u64::from(u32::MAX) + 2;
        assert_eq!(
            metadata(COUNT, (count as f64 + 0.5) / f64::from(RATE)),
            Some(1)
        );
        let tick = |slot| u32::from_le_bytes(frame(slot, count)[..4].try_into().unwrap());
        assert_eq!(tick(0), 0);
        assert_eq!(tick(0).wrapping_sub(tick(CAPACITY - 1)), DWT_HZ / RATE);
    }
}
