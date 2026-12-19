// Index a catalog once. ELF loads and reconnects replace the array, so the
// previous index is collected when the last view releases that catalog.
const catalogs = new WeakMap();

export function isAggregate(item) { return !!item?.children?.length; }
export function isScalar(item) {
  return !!item && !isAggregate(item) && (item.address != null || item.pointerAddress != null) && [1, 2, 4, 8].includes(item.byteWidth);
}
export function variableKey(item) { return item.expression || item.id || item.name; }

export function scalarMembers(items) {
  const result = new Map();
  function visit(item) {
    if (isScalar(item)) result.set(variableKey(item), item);
    else if (isAggregate(item)) item.children.forEach(visit);
  }
  items.forEach(visit);
  return [...result.values()];
}

export function catalogIndex(catalog) {
  if (catalogs.has(catalog)) return catalogs.get(catalog);
  const entries = [], byKey = new Map(), short = new Map();
  const visit = item => {
    const aggregate = isAggregate(item);
    if (!aggregate && !isScalar(item)) return;
    const key = variableKey(item);
    if (key) {
      entries.push({ item, aggregate, lower: key.toLowerCase() });
      if (item.id) byKey.set(item.id, item);
      byKey.set(key, item);
      if (item.name) short.set(item.name, short.has(item.name) ? null : item);
    }
    if (aggregate) item.children.forEach(visit);
  };
  catalog.forEach(visit);
  const result = { entries, byKey, short };
  catalogs.set(catalog, result);
  return result;
}

// Build a stable length order once on the first non-empty search. A broad
// prefix can then fill the picker without sorting or even walking all symbols.
function byLength(entries) {
  const groups = new Map();
  for (const entry of entries) {
    const length = entry.lower.length;
    if (!groups.has(length)) groups.set(length, []);
    groups.get(length).push(entry);
  }
  return [...groups.keys()].sort((a, b) => a - b).map(length => groups.get(length));
}

export function searchCatalog(catalog, query = '', limit = 300, { aggregates = false } = {}) {
  limit = Math.floor(limit);
  if (!(limit > 0)) return [];
  const index = catalogIndex(catalog);
  const needle = query.trim().toLowerCase();
  if (!needle) {
    const matches = [];
    for (const entry of index.entries) {
      if (entry.aggregate && !aggregates) continue;
      matches.push(entry.item);
      if (matches.length >= limit) break;
    }
    return matches;
  }
  const words = needle.split(/\s+/);
  const prefix = [], suffix = [], other = [], multi = [];
  index.groups ??= byLength(index.entries);
  for (const group of index.groups) for (const { lower: name, item, aggregate } of group) {
    if (aggregate && !aggregates) continue;
    const at = name.indexOf(needle);
    if (at === 0) {
      prefix.push(item);
      if (prefix.length >= limit) return prefix;
    } else if (at > 0 && name.endsWith(needle)) {
      if (suffix.length < limit) suffix.push(item);
    } else if (at >= 0) {
      if (other.length < limit) other.push(item);
    } else if (multi.length < limit && words.length > 1 && words.every(word => name.includes(word))) {
      multi.push(item);
    }
  }
  const result = prefix.concat(suffix, other, multi);
  if (result.length > limit) result.length = limit;
  return result;
}

// Accept an exported CSV header, a list copied from a spreadsheet, or a JSON
// array of names. No expressions in the input are evaluated.
export function parseVariableList(text) {
  const source = text.replace(/^\uFEFF/, '').trim();
  if (!source) return [];
  if (source.startsWith('[')) {
    const names = JSON.parse(source);
    if (!Array.isArray(names) || names.some(name => typeof name !== 'string')) throw new Error('Expected a JSON array of variable names');
    return names.map(name => name.trim()).filter(Boolean);
  }
  const lines = source.split(/\r?\n/);
  const split = line => {
    const fields = [];
    let token = '', quote = false, angle = 0;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === '"') {
        if (quote && line[i + 1] === '"') { token += '"'; i++; }
        else quote = !quote;
      } else if (!quote && !angle && ',;\t，；'.includes(c)) {
        if (token.trim()) fields.push(token.trim());
        token = '';
      } else {
        if (!quote && c === '<') angle++;
        if (!quote && c === '>' && angle) angle--;
        token += c;
      }
    }
    if (token.trim()) fields.push(token.trim());
    return fields;
  };
  const header = split(lines[0]);
  if (/^(?:time(?:stamp)?|时间)(?:_[mun]?s)?$/i.test(header[0])) {
    const start = header[1] === 'sequence' && header[2] === 'timestamp_cycles' ? 3 : 1;
    return header.slice(start);
  }
  if (/^(expression|variable|name|变量名|表达式)$/i.test(header[0]) && lines.length > 1) return lines.slice(1).map(line => split(line)[0]).filter(Boolean);
  return lines.flatMap(split);
}

export function resolveVariableList(catalog, names, { aggregates = false } = {}) {
  const { byKey, short } = catalogIndex(catalog);
  const items = new Map(), missing = [];
  for (const name of new Set(names)) {
    const item = byKey.get(name) || short.get(name);
    if (!item) { missing.push(name); continue; }
    if (aggregates || isScalar(item)) items.set(variableKey(item), item);
    else for (const child of scalarMembers([item])) items.set(variableKey(child), child);
  }
  return { items: [...items.values()], missing };
}
