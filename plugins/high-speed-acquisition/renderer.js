const ZH = {
  'High-speed Acquisition': '高速采集',
  'Open High-speed Acquisition': '打开高速采集',
  'Start acquisition': '开始采集',
  'Stop acquisition': '停止采集',
  'Ring buffer symbol': 'Ring Buffer 符号',
  'write_count symbol': 'write_count 符号',
  'Buffer address (optional)': 'Buffer 地址（可选）',
  'write_count address (optional)': 'write_count 地址（可选）',
  'Capacity (samples)': '容量（samples）',
  'Batch size (samples)': '批量大小（samples）',
  'Poll period (ms)': '轮询周期（ms）',
  'Sample rate (Hz)': '采样率（Hz）',
  'Status': '状态', 'Samples': '累计样本', 'Effective throughput': '有效吞吐量',
  'Backlog': 'Buffer backlog', 'Maximum read latency': '最大读取延迟',
  'Overflows': 'Overflow 次数', 'Overflow samples': '覆盖样本',
  'Lost / duplicate / out-of-order': '丢帧 / 重复 / 乱序', 'Check failures': '校验失败',
  'Connect a target before acquisition.': '开始采集前请先连接目标。',
  'Select CSV output': '选择 CSV 输出文件',
  'Address fields override symbols. Leave them empty to resolve names from the current ELF catalog.':
    '地址字段优先于符号；留空时从当前 ELF 变量目录解析符号名。',
  'Acquisition only reads memory through the active session; it never writes, halts, or resets the MCU.':
    '采集仅通过当前会话读取内存，不会写入、暂停或复位 MCU。',
};

const DEFAULT_CONFIG = {
  bufferSymbol: 'g_acq_ring', writeCountSymbol: 'g_acq_write_count',
  bufferAddress: '', writeCountAddress: '', capacity: 4096,
  batchSize: 256, pollPeriodMs: 10, sampleRate: 1000,
};

function flatten(items, output = []) {
  for (const item of items || []) { output.push(item); flatten(item.children, output); }
  return output;
}

function numericInput(h, label, value, onChange, options = {}) {
  const input = h('input', { class: 'input mono', type: 'number', value, min: options.min, max: options.max,
    onchange: event => onChange(Number(event.target.value)) });
  return h('label', { style: { display: 'grid', gap: '4px' } }, h('span', { class: 'faint' }, label), input);
}

export function activate(studio) {
  const { h, icon, notify } = studio.ui;
  const { t, addTranslations } = studio.i18n;
  addTranslations('zh', ZH);
  const config = { ...DEFAULT_CONFIG, ...studio.storage.get('config', {}) };
  let state = { phase: 'idle' };
  let mounted = false;

  const persist = () => studio.storage.set('config', config);
  const makeTextInput = (label, key, list) => h('label', { style: { display: 'grid', gap: '4px' } },
    h('span', { class: 'faint' }, t(label)),
    h('input', { class: 'input mono', value: config[key], list,
      oninput: event => { config[key] = event.target.value.trim(); persist(); } }));

  const symbols = h('datalist', { id: 'high-speed-acquisition-symbols' });
  const refreshSymbols = () => {
    const values = flatten(studio.session.catalog).filter(item => item.address != null);
    symbols.replaceChildren(...values.map(item => h('option', { value: item.expression || item.name || item.id }, `0x${Number(item.address).toString(16)}`)));
  };

  const phase = h('div', { class: 'mono' });
  const file = h('div', { class: 'mono faint', style: { overflowWrap: 'anywhere', fontSize: '12px' } });
  const metrics = h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '8px' } });
  const startButton = h('button', { class: 'btn primary' });

  const stop = async () => {
    try { state = await studio.main.invoke('stop'); render(); }
    catch (error) { notify(error.message, 'error'); }
  };
  const start = async () => {
    if (!studio.session.connected) { notify(t('Connect a target before acquisition.'), 'warn'); return; }
    const output = await studio.host.dialog.saveFile({ title: t('Select CSV output'), defaultPath: 'high-speed-acquisition.csv', filters: [{ name: 'CSV', extensions: ['csv'] }] });
    if (!output) return;
    try {
      state = await studio.main.invoke('start', { ...config, file: output });
      render();
    } catch (error) { notify(error.message, 'error'); render(); }
  };
  startButton.onclick = () => ['starting', 'running', 'stopping'].includes(state.phase) ? stop() : start();

  const setNumber = key => value => { config[key] = value; persist(); };
  const form = h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '10px' } },
    makeTextInput('Ring buffer symbol', 'bufferSymbol', 'high-speed-acquisition-symbols'),
    makeTextInput('write_count symbol', 'writeCountSymbol', 'high-speed-acquisition-symbols'),
    makeTextInput('Buffer address (optional)', 'bufferAddress'),
    makeTextInput('write_count address (optional)', 'writeCountAddress'),
    numericInput(h, t('Capacity (samples)'), config.capacity, setNumber('capacity'), { min: 2 }),
    numericInput(h, t('Batch size (samples)'), config.batchSize, setNumber('batchSize'), { min: 1 }),
    numericInput(h, t('Poll period (ms)'), config.pollPeriodMs, setNumber('pollPeriodMs'), { min: 1 }),
    numericInput(h, t('Sample rate (Hz)'), config.sampleRate, setNumber('sampleRate'), { min: 1 }),
    symbols);

  const card = (label, value) => h('div', { style: { padding: '9px 10px', border: '1px solid var(--line)', borderRadius: '6px', background: 'var(--bg-2)' } },
    h('div', { class: 'faint', style: { fontSize: '11px' } }, t(label)), h('div', { class: 'mono', style: { marginTop: '3px' } }, value));
  const render = () => {
    if (!mounted) return;
    const active = ['starting', 'running', 'stopping'].includes(state.phase);
    startButton.className = active ? 'btn' : 'btn primary';
    startButton.replaceChildren(icon(active ? 'stop' : 'record'), active ? t('Stop acquisition') : t('Start acquisition'));
    phase.textContent = `${t('Status')}: ${state.phase || 'idle'}${state.error ? ` — ${state.error}` : ''}`;
    phase.style.color = state.error ? 'var(--err)' : '';
    file.textContent = state.file || '';
    metrics.replaceChildren(
      card('Samples', Number(state.samples || 0).toLocaleString()),
      card('Effective throughput', `${Number(state.throughputBytesPerSecond || 0).toFixed(1)} B/s`),
      card('Backlog', `${state.backlog || 0} samples`),
      card('Maximum read latency', `${Number(state.maxReadLatencyMs || 0).toFixed(3)} ms`),
      card('Overflows', state.overflowCount || 0),
      card('Overflow samples', state.overflowSamples || 0),
      card('Lost / duplicate / out-of-order', `${state.lostFrames || 0} / ${state.duplicateFrames || 0} / ${state.outOfOrderFrames || 0}`),
      card('Check failures', state.checkFailures || 0));
  };

  const body = h('div', { style: { padding: '14px', display: 'flex', flexDirection: 'column', gap: '14px', overflow: 'auto' } },
    h('div', { class: 'view-toolbar' }, startButton, h('span', { class: 'grow' }), phase),
    h('div', { class: 'faint', style: { fontSize: '12px' } }, t('Address fields override symbols. Leave them empty to resolve names from the current ELF catalog.')),
    form,
    h('div', { class: 'faint', style: { fontSize: '12px' } }, t('Acquisition only reads memory through the active session; it never writes, halts, or resets the MCU.')),
    metrics, file);

  studio.main.onMessage(message => { if (message.type === 'state') { state = message.state; render(); } });
  studio.session.on('catalog', refreshSymbols);
  studio.session.on('status', render);
  refreshSymbols();
  studio.main.invoke('state').then(value => { state = value; render(); }).catch(() => {});
  studio.views.register('view', { title: t('High-speed Acquisition'), icon: 'record', location: 'editor', render: container => {
    mounted = true; container.append(body); render(); return { dispose: () => { mounted = false; } };
  } });
  studio.commands.register('open', t('Open High-speed Acquisition'), () => studio.views.open('view'));
  studio.ui.addToolbarButton({ title: t('High-speed Acquisition'), icon: 'record', run: () => studio.views.open('view') });
}
