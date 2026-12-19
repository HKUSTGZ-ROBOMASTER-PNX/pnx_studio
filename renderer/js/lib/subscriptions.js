// The adapter supports two acquisition schedules. A consumer (e.g. the IMU
// plugin) needs its axes in the SAME frame. Keep overlapping sets together,
// promoting only the connected component of a high-rate request.
export const MAX_CHANNELS = 256;

export function planSubscriptions(entries, index, { mixed = true } = {}) {
  const rates = new Map();
  const neighbors = new Map();
  let rate = 1;
  for (const entry of entries) {
    const hz = Math.min(100000, Math.max(1, Math.floor(entry.rate) || 1000));
    let first;
    for (const key of entry.ids) {
      const item = index.get(key);
      if (!item?.id || item.children?.length) continue;
      const id = item.id;
      rate = Math.max(rate, hz);
      rates.set(id, Math.max(rates.get(id) || 0, hz));
      if (!neighbors.has(id)) neighbors.set(id, new Set());
      if (first && first !== id) {
        neighbors.get(id).add(first);
        neighbors.get(first).add(id);
      }
      first ??= id;
    }
  }
  const fast = new Set();
  for (const [id, hz] of rates) {
    if (!mixed || hz > 1000 || hz * 2 > rate) fast.add(id);
  }
  // Set iteration also visits nodes discovered during traversal.
  for (const id of fast) for (const neighbor of neighbors.get(id)) fast.add(neighbor);
  const ids = [], backgroundIds = [];
  let backgroundRate = 1;
  for (const [id, hz] of rates) {
    if (fast.has(id)) ids.push(id);
    else { backgroundIds.push(id); backgroundRate = Math.max(backgroundRate, hz); }
  }
  return { ids, rate, backgroundIds, backgroundRate };
}
