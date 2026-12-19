// Cortex-M disassembly follows the current PC or a pinned address. Read only
// on request, while visible. No implicit pause or resume of a live target.
import { h, icon, iconButton, basename, hex } from '../lib/dom.js';
import { bus } from '../lib/emitter.js';
import { session } from '../session.js';
import { breakpoints } from '../breakpoints.js';
import { workbench, notify, menu } from '../shell.js';
import { t } from '../i18n.js';

const currentPC = () => session.frame?.instructionPointerReference;
function canonical(value) {
  const text = String(value ?? '').trim();
  return /^(?:0x)?[\da-f]{1,8}$/i.test(text) ? hex(parseInt(text, 16) & ~1).toLowerCase() : null;
}

function createDisassembly() {
  let pinned = null, visible = false, request = 0, instructions = [], stepping = false;
  const list = h('div', { class: 'asm-list mono' });
  const address = h('input', { type: 'text', class: 'mono', placeholder: '0x08000000', spellcheck: false,
    'aria-label': t('Instruction address'), onkeydown: event => {
      if (event.key === 'Enter') show(address.value);
      if (event.key === 'Escape') address.value = pinned || currentPC() || '';
    } });
  const follow = h('button', { class: 'btn small', title: t('Follow program counter'), onclick: () => show() }, icon('play'), 'PC');
  const step = h('button', { class: 'btn small ghost', onclick: async () => {
    if (!session.halted || session.monitorOnly || stepping) return;
    pinned = null;
    stepping = true;
    controls();
    try { await session.request('stepIn', { threadId: 1, granularity: 'instruction' }, 30000); }
    catch (error) { notify(error.message, 'error'); }
    finally { stepping = false; controls(); }
  } }, icon('stepInto'), t('Step instruction'));
  const refresh = iconButton('refresh', t('Refresh'), () => load());
  const go = iconButton('chevronRight', t('Go to address'), () => show(address.value));
  const el = h('div', { class: 'disassembly' },
    h('div', { class: 'view-toolbar' }, address, go, follow, h('span', { class: 'grow' }), step, refresh), list);

  function controls() {
    step.disabled = !session.halted || session.monitorOnly || stepping;
    step.hidden = session.monitorOnly;
    follow.classList.toggle('active', !pinned);
    follow.setAttribute('aria-pressed', String(!pinned));
    go.disabled = !session.connected;
    refresh.disabled = !session.connected || (!pinned && !currentPC());
  }

  function show(value) {
    const target = value == null ? null : canonical(value);
    if (value != null && !target) { notify(t('Enter a 32-bit hexadecimal address.'), 'warn'); address.select(); return; }
    pinned = target;
    load();
  }

  function render() {
    if (!instructions.length || !visible) return;
    const pc = canonical(currentPC());
    list.replaceChildren(...instructions.map(item => {
      const { address: at, instruction, instructionBytes, location, line } = item;
      const valid = item.presentationHint !== 'invalid';
      const active = canonical(at) === pc;
      const [mnemonic, ...operands] = instruction.split(/\s+/);
      const toggle = () => breakpoints.toggleInstruction(at);
      const source = () => bus.emit('source:resolve', { path: location.path, line });
      const button = h('button', { class: 'asm-bp' + (breakpoints.instructions.has(at) ? ' set' : ''),
        title: t('Toggle instruction breakpoint'), disabled: !valid || session.monitorOnly,
        'aria-pressed': String(breakpoints.instructions.has(at)), onclick: toggle }, icon('dot'));
      return h('div', {
        class: 'asm-row' + (active ? ' pc' : '') + (valid ? '' : ' faint'), dataset: { address: at },
        oncontextmenu: event => {
          event.preventDefault();
          menu({ x: event.clientX, y: event.clientY }, [
            valid && !session.monitorOnly && { label: t('Toggle instruction breakpoint'), icon: 'dot', run: toggle },
            location?.path && { label: t('Open source'), icon: 'file', run: source },
            { label: t('Show in memory view'), icon: 'memory', run: () => bus.emit('memory:show', { address: Number(at), length: 128 }) },
            { label: t('Copy address'), icon: 'link', run: () => navigator.clipboard.writeText(at) },
          ].filter(Boolean));
        },
      }, button, h('span', { class: 'asm-address' }, at), h('span', { class: 'asm-bytes' }, instructionBytes),
      h('b', null, mnemonic), h('span', null, operands.join(' ')),
      location?.path ? h('button', { class: 'asm-source', title: location.path, onclick: source }, basename(location.path) + ':' + line) : null);
    }));
  }

  async function load() {
    const pending = ++request;
    if (!visible) return;
    controls();
    const at = pinned || currentPC();
    address.value = at || '';
    instructions = [];
    if (!session.connected || !at) {
      list.replaceChildren(h('div', { class: 'tree-msg muted' }, t(session.connected ? 'Pause to follow PC or enter an address.' : 'Not connected.')));
      return;
    }
    try {
      const result = await session.request('disassemble', { memoryReference: at, instructionCount: 96, resolveSymbols: true });
      if (pending !== request) return;
      instructions = result.instructions || [];
      render();
      list.scrollTop = 0;
      if (!instructions.length) list.replaceChildren(h('div', { class: 'tree-msg muted' }, t('No instructions.')));
    } catch (error) {
      if (pending === request) list.replaceChildren(h('div', { class: 'tree-msg err-text' }, error.message));
    }
  }

  const offs = [
    session.on('frame', () => { if (!pinned) load(); else { controls(); render(); } }),
    session.on('status', state => {
      if (state === 'connecting' || state === 'disconnected') { pinned = null; load(); }
      else controls();
    }),
    breakpoints.on('instructions', render),
  ];
  return {
    el, show,
    onShow: () => { if (!visible) { visible = true; load(); } },
    onHide: () => { visible = false; request++; },
    dispose: () => { request++; offs.forEach(off => off()); },
  };
}

export function openDisassembly(address) {
  const view = workbench.editor.open({ id: 'disassembly', title: t('Disassembly'), icon: 'console', create: createDisassembly });
  if (address != null) view.show(address);
}
