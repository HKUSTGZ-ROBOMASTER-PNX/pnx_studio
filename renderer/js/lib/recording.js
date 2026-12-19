// Only the header is textual. Studio writes unquoted numeric rows, with
// empty fields for channels sampled on a different clock.
export function recordingHeader(line) {
  const source = line.trim();
  const separator = /[,;\t]/.exec(source)?.[0];
  if (!separator) throw new Error('Expected a time column and signals');
  const fields = [];
  let field = '', quoted = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === '"') {
      if (quoted && source[i + 1] === '"') { field += '"'; i++; }
      else quoted = !quoted;
    } else if (!quoted && c === separator) { fields.push(field.trim()); field = ''; }
    else field += c;
  }
  fields.push(field.trim());
  const unit = /^(?:time|timestamp|时间)(?:_(s|ms|us|ns))?$/i.exec(fields[0]);
  if (quoted || !unit) throw new Error('Expected time_s as the first CSV column');
  const scale = ({ ms: 1e-3, us: 1e-6, ns: 1e-9 })[unit[1]?.toLowerCase()] || 1;
  const first = fields[1] === 'sequence' && fields[2] === 'timestamp_cycles' ? 3 : 1;
  const labels = fields.slice(first);
  if (!labels.length || labels.some(label => !label)) throw new Error('Missing CSV signal name');
  if (labels.length > 256) throw new Error('Too many CSV signals (maximum 256)');
  return { separator, labels, first, scale };
}

/**
 * Keep a single page resident. A checkpoint is a byte position, so stepping
 * back never reparses an entire recording. Yield between chunks via read().
 */
export async function readPage(read, createChannel, checkpoint = {}, rowLimit = 262144) {
  let { offset = 0, header, origin, line = 0, lastTime = -Infinity, sequence } = checkpoint;
  let rows = 0, gaps = 0, slots = 0, start = Infinity, end = -Infinity, channels, next = null;
  for (;;) {
    const part = await read(offset);
    const text = part.text;
    let pos = 0;
    if (!header) {
      const newline = text.indexOf('\n');
      if (newline < 0) throw new Error('Empty recording');
      header = recordingHeader(text.slice(0, newline));
      pos = newline + 1;
      line++;
    }
    const { labels, first, separator, scale } = header;
    channels ??= labels.map(() => createChannel());
    const limit = Math.min(rowLimit, Math.floor(2097152 / labels.length));
    while (pos < text.length) {
      const rowStart = pos;
      let newline = text.indexOf('\n', pos);
      if (newline < 0) newline = text.length;
      const raw = text.slice(pos, newline).trim();
      pos = Math.min(text.length, newline + 1);
      line++;
      if (!raw) continue;
      const fields = raw.split(separator);
      const timestamp = Number(fields[0]) * scale;
      if (!fields[0].trim() || !Number.isFinite(timestamp) || fields.length !== first + labels.length) throw new Error('Invalid CSV row ' + line);
      // Keep relative time_s values intact. Rebase Unix timestamps before
      // plotting so sub-millisecond cursor differences stay well conditioned.
      origin ??= Math.abs(timestamp) > 1e8 ? timestamp : 0;
      const time = timestamp - origin;
      if (Math.abs(time) > 1e9) throw new Error('Invalid time on CSV row ' + line);
      if (time < lastTime) throw new Error('Out-of-order samples on CSV row ' + line);
      if (first === 3) {
        // Compact CSV keeps a uint32 read cursor. A wrap is continuous, a
        // jump skips frames. Leave a visible break just as in live preview.
        const current = Number(fields[1]);
        if (!fields[1].trim() || (current >>> 0) !== current) throw new Error('Invalid sequence on CSV row ' + line);
        if (sequence != null && ((sequence + 1) >>> 0) !== current) {
          if (rows) {
            // Reserve both the gap and its first sample. Never let a marker
            // evict real data from a channel at the end of a full page.
            if (slots + 2 > limit) { pos = rowStart; line--; break; }
            for (const channel of channels) channel.push((lastTime + time) / 2, NaN);
            slots++;
          }
          gaps++;
        }
        sequence = current;
      }
      lastTime = time;
      for (let col = 0; col < channels.length; col++) {
        const cell = fields[first + col].trim();
        if (!cell) continue;
        const value = Number(cell);
        if (Number.isNaN(value) && !/^[-+]?nan$/i.test(cell)) throw new Error('Invalid number on CSV row ' + line);
        channels[col].push(time, value);
        start = Math.min(start, time);
        end = Math.max(end, time);
      }
      rows++;
      if (++slots >= limit) break;
    }
    if (slots >= limit || pos < text.length) {
      const consumed = pos === text.length ? part.next : offset + new TextEncoder().encode(text.slice(0, pos)).length;
      if (consumed < part.size) next = { offset: consumed, header, origin, line, lastTime, sequence };
      break;
    }
    if (part.next >= part.size) break;
    if (part.next <= offset) throw new Error('Recording changed while reading');
    offset = part.next;
  }
  if (!rows || !Number.isFinite(start)) throw new Error('Empty recording');
  return { channels, labels: header.labels, rows, gaps, start, end, next };
}
