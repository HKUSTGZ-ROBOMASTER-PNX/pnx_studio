import test from 'node:test';
import assert from 'node:assert/strict';
import { highlightLine, escapeHtml, SourceHighlighter } from '../renderer/js/lib/highlight.js';

test('virtual source highlighting matches a full pass after out-of-order jumps and eviction', () => {
  const lines = Array.from({ length: 200 }, () => [
    'int i = 2; // /* ignored', 'const char *s = "/*";', '/* block', 'still <comment>',
    '*/ int j = 5; /* more', '*/ int f(void) {}', '#define ANY /*x*/ 42',
  ]).flat();
  const syntax = new SourceHighlighter(lines);
  assert.equal(syntax.cache.size, 0);
  let open = false;
  const expected = lines.map(line => {
    const item = highlightLine(line, open);
    open = item.inComment;
    return item.html;
  });
  for (let i = lines.length - 1; i >= 0; i--) assert.equal(syntax.html(i), expected[i]);
  assert.equal(syntax.html(lines.length - 1), expected.at(-1));
  assert.ok(syntax.cache.size <= 512);
});
import { hex, parseNumber, formatValue } from '../renderer/js/lib/dom.js';

test('highlighter tags keywords, numbers, strings and comments', () => {
  const { html, inComment } = highlightLine('static int x = 0x10; // note', false);
  assert.match(html, /<span class="syn-kw">static<\/span>/);
  assert.match(html, /<span class="syn-num">0x10<\/span>/);
  assert.match(html, /<span class="syn-com">\/\/ note<\/span>/);
  assert.equal(inComment, false);
});

test('highlighter carries block comments across lines and escapes html', () => {
  const first = highlightLine('a = 1; /* start <b>', false);
  assert.equal(first.inComment, true);
  assert.match(first.html, /&lt;b&gt;/);
  const second = highlightLine('still */ b', true);
  assert.equal(second.inComment, false);
  assert.match(second.html, /<span class="id">b<\/span>/);
  assert.equal(escapeHtml('"<&>"'), '&quot;&lt;&amp;&gt;&quot;');
});

test('preprocessor lines and strings', () => {
  const { html } = highlightLine('#include "main.h"', false);
  assert.match(html, /syn-pp/);
  assert.match(html, /<span class="syn-str">&quot;main.h&quot;<\/span>|<span class="syn-str">"main.h"<\/span>/);
});

test('number helpers', () => {
  assert.equal(hex(255, 4), '0x00FF');
  assert.equal(hex(-1, 8), '0xFFFFFFFF');
  assert.equal(parseNumber('0x20000000'), 0x20000000);
  assert.equal(parseNumber('-0x10'), -16);
  assert.equal(parseNumber('0b101'), 5);
  assert.equal(parseNumber('1_000'), 1000);
  assert.equal(parseNumber('abc'), null);
  assert.equal(formatValue(0.000012345), '1.234e-5');
  assert.equal(formatValue(3), '3');
});
