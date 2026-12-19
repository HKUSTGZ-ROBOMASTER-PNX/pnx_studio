// Line-oriented C/C++/Rust/asm syntax highlighter producing escaped HTML.

const KEYWORDS = new Set(('auto break case char const continue default do double else enum extern float for goto if inline int long register restrict return short signed sizeof static struct switch typedef union unsigned void volatile while bool true false nullptr class namespace template typename public private protected virtual override constexpr static_assert using new delete this operator try catch throw noexcept explicit friend mutable '
  + 'fn let mut impl pub use mod trait where match loop as ref self Self crate super dyn unsafe async await move').split(' '));
const TOKEN = /(\/\/.*)|(\/\*)|("(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?)|(\b0[xX][0-9a-fA-F]+[uUlL]*\b|\b\d+(?:\.\d*)?(?:[eE][+-]?\d+)?[uUlLfF]*\b)|([A-Za-z_]\w*)/g;

export function escapeHtml(text) { return text.replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]); }

/** Returns html for one line, plus whether a block comment is still open at its end. */
export function highlightLine(line, inComment) {
  let html = '', index = 0;
  if (inComment) {
    const end = line.indexOf('*/');
    if (end < 0) return { html: `<span class="syn-com">${escapeHtml(line)}</span>`, inComment: true };
    html += `<span class="syn-com">${escapeHtml(line.slice(0, end + 2))}</span>`;
    index = end + 2;
  }
  if (/^\s*#\s*\w+/.test(line) && index === 0) {
    const match = /^(\s*#\s*\w+)/.exec(line);
    html += `<span class="syn-pp">${escapeHtml(match[1])}</span>`;
    index = match[1].length;
  }
  TOKEN.lastIndex = index;
  let match;
  while ((match = TOKEN.exec(line))) {
    html += escapeHtml(line.slice(index, match.index));
    const [text, lineComment, blockStart, string, number, ident] = match;
    if (lineComment) html += `<span class="syn-com">${escapeHtml(text)}</span>`;
    else if (blockStart) {
      const end = line.indexOf('*/', match.index + 2);
      if (end < 0) { html += `<span class="syn-com">${escapeHtml(line.slice(match.index))}</span>`; return { html, inComment: true }; }
      html += `<span class="syn-com">${escapeHtml(line.slice(match.index, end + 2))}</span>`;
      TOKEN.lastIndex = end + 2;
      index = end + 2;
      continue;
    } else if (string) html += `<span class="syn-str">${escapeHtml(text)}</span>`;
    else if (number) html += `<span class="syn-num">${text}</span>`;
    else if (ident) {
      const cls = KEYWORDS.has(ident) ? 'syn-kw' : /_t$|^[A-Z][A-Za-z0-9]*_TypeDef$|^__[IO]+$/.test(ident) ? 'syn-type' : 'id';
      html += `<span class="${cls}">${ident}</span>`;
    }
    index = TOKEN.lastIndex;
  }
  html += escapeHtml(line.slice(index));
  return { html: html || ' ', inComment: false };
}

// Keep one byte of block-comment state per line, plus a small window of
// highlighted HTML. Jumping into the middle of a large file then costs only
// the visible lines and a scan for possible multi-line delimiters.
export class SourceHighlighter {
  constructor(lines) {
    this.lines = lines;
    this.comments = new Uint8Array(lines.length);
    this.cache = new Map();
    let open = false;
    for (let i = 0; i < lines.length; i++) {
      this.comments[i] = Number(open);
      // Reuse the tokenizer for ambiguous delimiters in strings and comments.
      if (lines[i].includes(open ? '*/' : '/*')) open = highlightLine(lines[i], open).inComment;
    }
  }

  html(index) {
    if (!this.cache.has(index)) {
      if (this.cache.size >= 512) this.cache.delete(this.cache.keys().next().value);
      const line = this.lines[index];
      // Minified / generated blobs can contain millions of tokens on one line.
      this.cache.set(index, line.length > 32768 ? escapeHtml(line) : highlightLine(line, !!this.comments[index]).html);
    }
    return this.cache.get(index);
  }
}
