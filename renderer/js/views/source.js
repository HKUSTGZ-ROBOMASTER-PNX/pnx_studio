// Read-only, virtualized source view with breakpoint gutter, PC marker and hover evaluation.
import { h, icon, iconButton, basename, debounce } from '../lib/dom.js';
import { bus } from '../lib/emitter.js';
import { workspace } from '../workspace.js';
import { workbench, notify, menu, modal, showTooltip, hideTooltip } from '../shell.js';
import { openCode } from './build.js';
import { currentCatalog } from './symbols.js';
import { catalogIndex, scalarMembers } from '../lib/variables.js';
import { session } from '../session.js';
import { breakpoints } from '../breakpoints.js';
import { t } from '../i18n.js';
import { SourceHighlighter, escapeHtml } from '../lib/highlight.js';

const host = window.host;
const LINE_HEIGHT = 20;
const OVERSCAN = 30;

const normalize = file => String(file).replaceAll('\\', '/').replace(/^([a-z]):/i, (_, d) => `${d.toLowerCase()}:`);
const resolved = new Map();

function expressionAt(token) {
  let expression = token.textContent;
  let previous = token.previousSibling;
  while (previous?.textContent === '.' && previous.previousSibling?.classList?.contains('id')) {
    expression = previous.previousSibling.textContent + '.' + expression;
    previous = previous.previousSibling.previousSibling;
  }
  return expression;
}

/** Map a DWARF source path (possibly from another machine) to a local file. */
async function resolveSourcePath(file) {
  if (resolved.has(file)) return resolved.get(file);
  const project = workspace.root;
  let result = null;
  if (await host.fs.isFile(file)) result = file;
  else {
    // Windows app + firmware built in WSL: DWARF holds /home/... while the
    // workspace is \\wsl.localhost\<distro>\...; map through that prefix.
    const wsl = project && /^(\/\/wsl(?:\.localhost|\$)\/[^/]+)\//i.exec(normalize(project));
    const posix = normalize(file);
    if (wsl && posix.startsWith('/')) {
      const mapped = `${wsl[1]}${posix}`;
      if (await host.fs.isFile(mapped)) result = mapped;
    }
    if (!result && project && project === workspace.root) {
      const name = basename(file).toLowerCase();
      const matches = (await workspace.files()).filter(path => basename(path).toLowerCase() === name);
      const wanted = normalize(file).split('/').reverse();
      let best = -1;
      for (const candidate of matches) {
        const parts = normalize(candidate).split('/').reverse();
        let score = 0;
        while (score < parts.length && score < wanted.length && parts[score] === wanted[score]) score++;
        if (score > best) { best = score; result = candidate; }
      }
    }
  }
  if (project !== workspace.root) return null;
  if (result) resolved.set(file, result);
  return result;
}

class SourceView {
  constructor(file) {
    this.file = file;
    this.lines = [];
    this.syntax = null;
    this.pcLine = null;
    this.selected = 1;
    this.scroller = h('div', { class: 'code-scroll', onscroll: () => this.paint() });
    this.sizer = h('div', { class: 'code-sizer' });
    this.layer = h('div', { class: 'code-layer mono' });
    this.sizer.append(this.layer);
    this.scroller.append(this.sizer);
    this.observer = new ResizeObserver(() => { if (this.scroller.clientHeight) this.paint(); });
    this.observer.observe(this.scroller);
    this.crumb = h('div', { class: 'code-crumb' }, icon('file'), h('span', { class: 'path' }, file), h('span', { class: 'grow' }),
      iconButton('external', t('Open in VS Code'), () => openCode(this.file, this.selected), { class: 'small' }),
      iconButton('refresh', t('Refresh'), () => this.load(), { class: 'small' }),
      iconButton('folder', t('Reveal in file manager'), () => host.shell.showItem(this.file), { class: 'small' }));
    this.el = h('div', { class: 'source-view' }, this.crumb, this.scroller);
    this.layer.addEventListener('mousedown', event => {
      const row = event.target.closest('.code-line');
      if (!row) return;
      this.layer.querySelector('.selected')?.classList.remove('selected');
      row.classList.add('selected');
      this.selected = Number(row.querySelector('.gutter').dataset.line);
      const gutter = event.target.closest('.gutter');
      if (gutter && event.button === 0) this.toggleBreakpoint();
    });
    this.layer.addEventListener('contextmenu', event => this.contextMenu(event));
    this.layer.addEventListener('mousemove', debounce(event => this.hover(event), 250));
    this.layer.addEventListener('mouseleave', () => hideTooltip());
    this.offs = [
      bus.on('source:refresh', () => { if (this.el.offsetWidth) this.load(); else this.dirty = true; }),
      breakpoints.on('changed', file => { if (file === this.file) this.paint(true); }),
      session.on('frame', frame => this.onFrame(frame)),
      session.on('status', () => { if (!session.halted) this.setPc(null); }),
    ];
    this.load();
  }

  async load() {
    this.dirty = false;
    const request = this.request = Symbol();
    try {
      const { text } = await host.fs.readText(this.file);
      if (request !== this.request) return;
      this.lines = text.replace(/\r\n?/g, '\n').split('\n');
      this.selected = Math.min(this.selected, this.lines.length);
      this.syntax = new SourceHighlighter(this.lines);
      this.sizer.style.height = `${this.lines.length * LINE_HEIGHT + 40}px`;
      this.gutterWidth = `${String(this.lines.length).length + 3}ch`;
      this.layer.style.setProperty('--gutter', this.gutterWidth);
      if (session.frame) this.onFrame(session.frame);
      if (this.pendingReveal) { this.reveal(this.pendingReveal); this.pendingReveal = null; }
      else this.paint(true);
    } catch (error) {
      if (request !== this.request) return;
      this.lines = [];
      this.syntax = null;
      this.layer.replaceChildren(h('div', { class: 'tree-msg err-text' }, error.message));
    }
  }

  paint(force = false) {
    if (!this.lines.length) return;
    const top = this.scroller.scrollTop, height = this.scroller.clientHeight || 800;
    const first = Math.max(0, Math.floor(top / LINE_HEIGHT) - OVERSCAN);
    const last = Math.min(this.lines.length, Math.ceil((top + height) / LINE_HEIGHT) + OVERSCAN);
    if (!force && first === this.first && last === this.last) return;
    this.first = first; this.last = last;
    const bps = breakpoints.lines(this.file);
    let html = '';
    for (let i = first; i < last; i++) {
      const number = i + 1;
      const bp = bps.get(number);
      const bpClass = bp ? (bp.verified === false ? ' bp unverified' : ' bp') : '';
      const pc = (number === this.pcLine ? ' pc' : '') + (number === this.selected ? ' selected' : '');
      html += `<div class="code-line${pc}" style="top:${i * LINE_HEIGHT}px"><span class="gutter${bpClass}" data-line="${number}" title="${bp?.message ? escapeHtml(bp.message) : ''}">${number}</span><span class="text">${this.syntax.html(i)}</span></div>`;
    }
    this.layer.innerHTML = html;
  }

  reveal(line) {
    if (!this.lines.length) { this.pendingReveal = line; return; }
    this.selected = line = Math.max(1, Math.min(line, this.lines.length));
    const target = (line - 1) * LINE_HEIGHT;
    const view = this.scroller.clientHeight;
    if (target < this.scroller.scrollTop + 40 || target > this.scroller.scrollTop + view - 60) this.scroller.scrollTop = Math.max(0, target - view / 3);
    this.paint(true);
  }

  toggleBreakpoint() {
    if (this.lines.length) breakpoints.toggle(this.file, this.selected);
  }

  goToLine() {
    if (!this.lines.length) return;
    const input = h('input', { type: 'number', min: 1, max: this.lines.length, value: this.selected });
    const jump = () => { if (input.value && input.reportValidity()) { this.reveal(Number(input.value)); close(); } };
    const close = modal({
      title: t('Go to line') + ' · 1–' + this.lines.length, width: '320px', body: input,
      footer: [h('button', { class: 'btn primary', onclick: jump }, t('Go to line'))],
    });
    input.onkeydown = event => { if (event.key === 'Enter') jump(); };
    input.select();
  }

  contextMenu(event) {
    if (!event.target.closest('.code-line')) return;
    event.preventDefault();
    hideTooltip();
    const token = event.target.closest('.id');
    const text = getSelection()?.toString().trim() || (token && expressionAt(token));
    const { byKey, short } = catalogIndex(currentCatalog());
    const item = text && (byKey.get(text) || short.get(text));
    menu({ x: event.clientX, y: event.clientY }, [
      ...(item ? [
        { label: t('Add to watch'), icon: 'eye', run: () => bus.emit('watch:add', item) },
        { label: t('Plot in active chart'), icon: 'chart', run: () => bus.emit('plot:add-many', scalarMembers([item])) },
        '-',
      ] : []),
      { label: t('Toggle breakpoint'), hint: 'F9', run: () => this.toggleBreakpoint() },
      { label: t('Go to line'), hint: 'Ctrl+G', run: () => this.goToLine() },
      { label: t('Open in VS Code'), icon: 'external', run: () => openCode(this.file, this.selected) },
    ]);
  }

  setPc(line) {
    if (this.pcLine === line) return;
    this.pcLine = line;
    this.paint(true);
  }

  onFrame(frame) {
    const path = frame?.source?.path;
    if (!path) { this.setPc(null); return; }
    const same = normalize(path) === normalize(this.file) || resolved.get(path) === this.file;
    this.setPc(same ? frame.line : null);
    if (same) this.reveal(frame.line);
  }

  async hover(event) {
    if (!session.halted) return;
    const token = event.target.closest('.id');
    if (!token) { hideTooltip(); return; }
    const line = event.target.closest('.code-line');
    const expression = expressionAt(token);
    if (!line) return;
    try {
      const result = await session.request('evaluate', { expression, context: 'hover' }, 4000);
      if (token.matches(':hover') && session.halted) showTooltip(event.clientX, event.clientY, `${expression} = ${result.result}${result.type ? `  (${result.type})` : ''}`);
    } catch { hideTooltip(); }
  }

  onShow() { if (this.dirty) this.load(); requestAnimationFrame(() => this.paint(true)); }
  dispose() { this.request = null; this.observer.disconnect(); this.offs.forEach(off => off()); hideTooltip(); }
}

export async function openSource(file, line) {
  const id = `src:${file}`;
  const view = workbench.editor.open({ id, title: basename(file), tooltip: file, icon: 'file', create: () => new SourceView(file) });
  if (line) view.reveal(line);
  return view;
}

export function initSourceRouting() {
  workspace.on('opened', () => resolved.clear());
  bus.on('source:refresh', () => { workspace.fileIndex = null; resolved.clear(); });
  window.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || document.querySelector('#overlay .backdrop, #overlay .picker, #overlay .menu')) return;
    const source = workbench.editor.items.get(workbench.editor.active)?.view;
    if (!(source instanceof SourceView) || event.target.matches?.('input,textarea,select,[contenteditable]')) return;
    if (event.key === 'F9') { event.preventDefault(); source.toggleBreakpoint(); }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'g') { event.preventDefault(); source.goToLine(); }
  });
  bus.on('source:open', ({ path, line }) => openSource(path, line));
  bus.on('source:resolve', async ({ path, line }) => {
    const folder = workspace.root, generation = session.generation;
    const local = await resolveSourcePath(path);
    if (folder !== workspace.root || generation !== session.generation) return;
    if (local) openSource(local, line);
    else notify(t('Source not found locally: {path}', { path }), 'warn');
  });
  breakpoints.on('error', error => notify(error.message, 'error'));
  session.on('frame', async frame => {
    const path = frame?.source?.path;
    if (!path || workbench.editor.active === 'disassembly') return;
    const local = await resolveSourcePath(path);
    if (frame !== session.frame || workbench.editor.active === 'disassembly') return;
    if (!local) { session.emit('log', { level: 'warn', text: t('Source not found locally: {path}', { path }), time: Date.now() }); return; }
    resolved.set(path, local);
    const view = await openSource(local, frame.line);
    view.onFrame({ ...frame, source: { path: local } });
  });
  session.on('stopped', body => {
    if (body?.reason && !['step', 'entry', 'pause'].includes(body.reason)) notify(t('Target halted: {reason}', { reason: body.reason }), 'warn', 2500);
  });
}
