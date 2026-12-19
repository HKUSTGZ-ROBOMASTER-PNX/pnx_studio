// Call stack and breakpoint list.
import { h, icon, iconButton, basename } from '../lib/dom.js';
import { bus } from '../lib/emitter.js';
import { session } from '../session.js';
import { breakpoints } from '../breakpoints.js';
import { t } from '../i18n.js';

export function createCallStack() {
  const frames = h('div', { class: 'list' });
  const bps = h('div', { class: 'list' });
  const locals = h('div', { class: 'locals-list mono' });
  const scope = h('section', { hidden: true }, h('div', { class: 'section-title' }, t('Locals')), locals);
  let visible = false, generation = 0, selected;

  const readLocals = async () => {
    const request = ++generation;
    scope.hidden = !visible || !session.halted || !selected;
    if (scope.hidden) return;
    locals.replaceChildren(h('div', { class: 'tree-msg muted' }, t('Loading…')));
    try {
      const result = await session.request('scopes', { frameId: selected.id });
      if (request !== generation) return;
      const local = result.scopes?.find(item => item.presentationHint === 'locals' || item.name === 'Locals');
      const values = local ? (await session.request('variables', { variablesReference: local.variablesReference })).variables : [];
      if (request !== generation) return;
      locals.replaceChildren(...(values?.length ? values.map(value => {
        const address = value.memoryReference && Number(value.memoryReference);
        return h('div', { class: 'local-value', title: value.name + ' · ' + (value.type || '') + '\n' + value.value },
          h('span', null, value.name), h('span', null, value.value),
          Number.isSafeInteger(address) ? iconButton('memory', t('Show in memory view'),
            () => bus.emit('memory:show', { address, length: 64 }), { class: 'small' }) : null);
      }) : [h('div', { class: 'tree-msg muted' }, t('No locals available.'))]));
    } catch (error) {
      if (request === generation) locals.replaceChildren(h('div', { class: 'tree-msg err-text' }, error.message));
    }
  };

  const renderFrames = list => {
    selected = session.halted ? list?.[0] : null;
    readLocals();
    if (!selected) {
      frames.replaceChildren(h('div', { class: 'tree-msg muted' }, t(session.halted ? 'No stack frames available.' : session.connected ? 'Target is running.' : 'Not connected.')));
      return;
    }
    frames.replaceChildren(...list.map((frame, index) => h('div', {
      class: `list-row${index === 0 ? ' current' : ''}`,
      title: frame.source?.path ? frame.source.path + ':' + frame.line : t('Disassembly'),
      onclick: event => {
        if (frame !== selected) {
          selected = frame;
          for (const row of frames.children) row.classList.toggle('current', row === event.currentTarget);
          readLocals();
        }
        if (frame.source?.path) bus.emit('source:resolve', { path: frame.source.path, line: frame.line });
        else bus.emit('disassembly:open', index ? frame.instructionPointerReference : undefined);
      },
    }, icon(index === 0 ? 'play' : 'dot'), h('span', { class: 'grow mono' }, frame.name),
    frame.instructionPointerReference && frame.name !== frame.instructionPointerReference
      ? h('span', { class: 'faint mono' }, frame.instructionPointerReference) : null)));
  };

  const renderBreakpoints = () => {
    const list = breakpoints.list();
    if (!list.length && !breakpoints.instructions.size) { bps.replaceChildren(h('div', { class: 'tree-msg muted' }, t('Click the gutter of a source line to add a breakpoint.'))); return; }
    bps.replaceChildren(...list.map(bp => h('div', { class: 'list-row', title: bp.message || bp.file, onclick: () => bus.emit('source:open', { path: bp.file, line: bp.line }) },
      h('span', { class: `bp-dot${bp.verified === false ? ' unverified' : ''}` }),
      h('span', { class: 'grow' }, `${basename(bp.file)}:${bp.line}`),
      bp.verified === false ? h('span', { class: 'faint' }, t('unresolved')) : null,
      iconButton('close', t('Remove'), event => { event.stopPropagation(); breakpoints.toggle(bp.file, bp.line); }, { class: 'small' }))));
    for (const address of breakpoints.instructions) {
      bps.append(h('div', { class: 'list-row', onclick: () => bus.emit('disassembly:open', address) },
        h('span', { class: 'bp-dot' }), h('span', { class: 'grow mono' }, address),
        iconButton('close', t('Remove'), event => { event.stopPropagation(); breakpoints.toggleInstruction(address); }, { class: 'small' })));
    }
  };

  session.on('stack', renderFrames);
  session.on('stopped', () => renderFrames([]));
  session.on('status', () => { if (!session.halted) renderFrames([]); });
  breakpoints.on('changed', renderBreakpoints);
  breakpoints.on('instructions', renderBreakpoints);
  renderFrames([]);
  renderBreakpoints();
  return {
    onShow() { if (!visible) { visible = true; readLocals(); } },
    onHide() { visible = false; generation++; },
    el: h('div', { class: 'inspector-view' },
      h('div', { class: 'section-title row' }, h('span', { class: 'grow' }, t('Call stack')),
        iconButton('console', t('Disassembly'), () => bus.emit('disassembly:open'), { class: 'small' })), frames, scope,
      h('div', { class: 'section-title row' }, h('span', { class: 'grow' }, t('Breakpoints')), iconButton('close', t('Remove all'), () => breakpoints.clearAll(), { class: 'small' })), bps),
  };
}
