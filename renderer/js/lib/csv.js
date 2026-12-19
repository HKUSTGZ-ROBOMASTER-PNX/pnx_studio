// Merge distinct timestamps across channel buffers. Empty cells represent
// other sampling clocks. Explicit NaNs preserve gaps through CSV review.
export function* csvChunks(series, targetSize = 256 * 1024) {
  const quote = text => /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
  const channels = series.map(item => item.channel);
  const cursors = new Uint32Array(channels.length);
  const times = channels.map(channel => channel.length ? channel.time(0) : Infinity);
  const total = channels.reduce((sum, channel) => sum + channel.length, 0);
  const cells = new Array(channels.length + 1);
  let data = ['time_s', ...series.map(item => quote(item.label))].join(',') + '\n';
  let count = 0;
  while (count < total) {
    let time = Infinity;
    for (let i = 0; i < times.length; i++) if (times[i] < time) time = times[i];
    if (!Number.isFinite(time)) throw new Error('Invalid sample timestamp');
    cells[0] = time.toFixed(9);
    for (let i = 0; i < channels.length; i++) {
      if (times[i] - time > 1e-9) { cells[i + 1] = ''; continue; }
      const channel = channels[i];
      const value = channel.value(cursors[i]++);
      cells[i + 1] = Number.isFinite(value) ? value : 'NaN';
      times[i] = cursors[i] < channel.length ? channel.time(cursors[i]) : Infinity;
      count++;
    }
    data += cells.join(',') + '\n';
    if (data.length >= targetSize) {
      yield { data, progress: count / total };
      data = '';
    }
  }
  if (data) yield { data, progress: 1 };
}

export function channelsToCsv(series) {
  return [...csvChunks(series)].map(chunk => chunk.data).join('');
}
