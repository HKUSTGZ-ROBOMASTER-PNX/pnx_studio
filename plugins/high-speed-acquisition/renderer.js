const ZH = {
  'High-speed Acquisition': '高速采集',
  'Open High-speed Acquisition': '打开高速采集',
  'Start acquisition': '开始采集',
  'Stop acquisition': '停止采集',
  'Protocol mode': '协议模式',
  'Compact float channels + DWT timestamp': '紧凑 Float 通道 + DWT 时间戳',
  'Legacy float-channel mode (incompatible)': '旧版 Float 通道模式（不兼容）',
  'Phase 1 integer test': 'Phase 1 整数流测试',
  'Ring buffer symbol': 'Ring Buffer 符号',
  'write_count symbol': 'write_count 符号',
  'channel_count symbol': 'channel_count 符号',
  'timestamp_frequency symbol': 'timestamp_frequency 符号',
  'Buffer address (optional)': 'Buffer 地址（可选）',
  'write_count address (optional)': 'write_count 地址（可选）',
  'channel_count address (optional)': 'channel_count 地址（可选）',
  'timestamp_frequency address (optional)': 'timestamp_frequency 地址（可选）',
  'Channel names': '通道名称',
  'Capacity (Phase 1 samples)': '容量（仅 Phase 1 samples）',
  'Batch size (samples)': '批量大小（samples）',
  'Poll period (ms)': '轮询周期（ms）',
  'Nominal sample rate (Hz)': '标称采样率（Hz）',
  'Status': '状态', 'Samples': '累计样本', 'Effective throughput': '有效吞吐量',
  'Backlog': 'Buffer backlog', 'Maximum read latency': '最大读取延迟',
  'Peak backlog': 'Peak backlog', 'Frame layout': '帧布局',
  'Actual sample rate': '实际采样率', 'Sample period mean': '采样周期均值',
  'Sample period min / max': '采样周期最小值 / 最大值', 'Sample period std.dev.': '采样周期标准差',
  'Overflows': 'Overflow 次数', 'Overflow samples': '覆盖样本',
  'Recovery skipped': '恢复时跳过样本',
  'Lost / duplicate / out-of-order': '丢帧 / 重复 / 乱序', 'Check failures': '校验失败',
  'Raw DAP throughput': 'DAP 原始吞吐量', 'Raw / saved bytes': 'DAP 读取 / 有效保存字节',
  'DAP active throughput': 'DAP 活跃读取吞吐量',
  'readMemory calls / time': 'readMemory 调用 / 耗时', 'Counter read time': '计数器读取耗时',
  'Data read time': '数据读取耗时', 'Decode / CSV time': '解码 / CSV 写入耗时',
  'Poll wait time': '轮询等待耗时', 'Discarded batches': '丢弃批次',
  'Connect a target before acquisition.': '开始采集前请先连接目标。',
  'Select CSV output': '选择 CSV 输出文件',
  'Address fields override symbols. Leave them empty to resolve names from the current ELF catalog.':
    '地址字段优先于符号；留空时从当前 ELF 变量目录解析符号名。',
  'Acquisition only reads memory through the active session; it never writes, halts, or resets the MCU.':
    '采集仅通过当前会话读取内存，不会写入、暂停或复位 MCU。',
  'The compact-mode CSV sequence is inferred from the Studio read cursor; it is not stored in MCU frames.':
    '紧凑模式 CSV 的 sequence 由 Studio 读取游标推算，并未存储在 MCU 帧中。',
};

const DEFAULT_CONFIG = {
  mode: 'float-channels-dwt-compact',
  bufferSymbol: 'g_acq_ring', writeCountSymbol: 'g_acq_write_count',
  channelCountSymbol: 'g_acq_channel_count', timestampFrequencySymbol: 'g_acq_timestamp_frequency',
  bufferAddress: '', writeCountAddress: '', capacity: 4096,
  channelCountAddress: '', timestampFrequencyAddress: '', channelNames: '',
  batchSize: 1024, pollPeriodMs: 10, sampleRate: 1000,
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
  const modeSelect = h('select', { class: 'input', onchange: event => { config.mode = event.target.value; persist(); } },
    ...(config.mode === 'float-channels'
      ? [h('option', { value: 'float-channels', selected: true, disabled: true }, t('Legacy float-channel mode (incompatible)'))]
      : []),
    h('option', { value: 'float-channels-dwt-compact', selected: config.mode === 'float-channels-dwt-compact' }, t('Compact float channels + DWT timestamp')),
    h('option', { value: 'integer-test', selected: config.mode === 'integer-test' }, t('Phase 1 integer test')));
  const channelNamesInput = h('textarea', { class: 'input mono', rows: 2, placeholder: 'channel_0, channel_1',
    oninput: event => { config.channelNames = event.target.value; persist(); } }, config.channelNames);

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
    h('label', { style: { display: 'grid', gap: '4px' } }, h('span', { class: 'faint' }, t('Protocol mode')), modeSelect),
    makeTextInput('Ring buffer symbol', 'bufferSymbol', 'high-speed-acquisition-symbols'),
    makeTextInput('write_count symbol', 'writeCountSymbol', 'high-speed-acquisition-symbols'),
    makeTextInput('channel_count symbol', 'channelCountSymbol', 'high-speed-acquisition-symbols'),
    makeTextInput('timestamp_frequency symbol', 'timestampFrequencySymbol', 'high-speed-acquisition-symbols'),
    makeTextInput('Buffer address (optional)', 'bufferAddress'),
    makeTextInput('write_count address (optional)', 'writeCountAddress'),
    makeTextInput('channel_count address (optional)', 'channelCountAddress'),
    makeTextInput('timestamp_frequency address (optional)', 'timestampFrequencyAddress'),
    h('label', { style: { display: 'grid', gap: '4px' } }, h('span', { class: 'faint' }, t('Channel names')), channelNamesInput),
    numericInput(h, t('Capacity (Phase 1 samples)'), config.capacity, setNumber('capacity'), { min: 2 }),
    numericInput(h, t('Batch size (samples)'), config.batchSize, setNumber('batchSize'), { min: 1 }),
    numericInput(h, t('Poll period (ms)'), config.pollPeriodMs, setNumber('pollPeriodMs'), { min: 1 }),
    numericInput(h, t('Nominal sample rate (Hz)'), config.sampleRate, setNumber('sampleRate'), { min: 1 }),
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
      card('Raw DAP throughput', `${Number(state.rawReadThroughputBytesPerSecond || 0).toFixed(1)} B/s`),
      card('DAP active throughput', `${Number(state.dapActiveThroughputBytesPerSecond || 0).toFixed(1)} B/s (data: ${Number(state.dataReadThroughputBytesPerSecond || 0).toFixed(1)} B/s)`),
      card('Raw / saved bytes', `${Number(state.rawReadBytes || 0).toLocaleString()} / ${Number(state.savedPayloadBytes || 0).toLocaleString()} B`),
      card('readMemory calls / time', `${Number(state.readMemoryCalls || 0).toLocaleString()} / ${Number(state.readMemoryTimeMs || 0).toFixed(1)} ms`),
      card('Counter read time', `${Number(state.counterReadTimeMs || 0).toFixed(1)} ms (${Number(state.counterReadCalls || 0).toLocaleString()} calls)`),
      card('Data read time', `${Number(state.dataReadTimeMs || 0).toFixed(1)} ms (${Number(state.dataReadCalls || 0).toLocaleString()} calls)`),
      card('Decode / CSV time', `${Number(state.decodeTimeMs || 0).toFixed(1)} / ${Number(state.csvWriteTimeMs || 0).toFixed(1)} ms`),
      card('Poll wait time', `${Number(state.pollWaitTimeMs || 0).toFixed(1)} ms (${Number(state.pollWaitCount || 0).toLocaleString()} waits)`),
      card('Discarded batches', `${state.discardedBatches || 0} (overwrite: ${state.discardedOverwriteBatches || 0})`),
      card('Backlog', `${state.backlog || 0} samples`),
      card('Peak backlog', `${state.peakBacklog || 0} samples`),
      card('Frame layout', state.frameSize ? `${state.frameSize} B × ${state.capacity} (${state.channelCount ?? 0} ch)` : '—'),
      card('Maximum read latency', `${Number(state.maxReadLatencyMs || 0).toFixed(3)} ms`),
      card('Actual sample rate', state.actualSampleRateHz ? `${Number(state.actualSampleRateHz).toFixed(3)} Hz (${Number(state.sampleRateErrorPercent).toFixed(3)} %)` : '—'),
      card('Sample period mean', state.samplePeriodMeanSeconds ? `${(state.samplePeriodMeanSeconds * 1000).toFixed(6)} ms` : '—'),
      card('Sample period min / max', state.samplePeriodMeanSeconds ? `${(state.samplePeriodMinSeconds * 1000).toFixed(6)} / ${(state.samplePeriodMaxSeconds * 1000).toFixed(6)} ms` : '—'),
      card('Sample period std.dev.', state.samplePeriodMeanSeconds ? `${(state.samplePeriodStdDevSeconds * 1000).toFixed(6)} ms` : '—'),
      card('Overflows', state.overflowCount || 0),
      card('Overflow samples', state.overflowSamples || 0),
      card('Recovery skipped', state.recoverySkippedFrames || 0),
      card('Lost / duplicate / out-of-order', `${state.lostFrames || 0} / ${state.duplicateFrames || 0} / ${state.outOfOrderFrames || 0}`),
      card('Check failures', state.checkFailures || 0));
  };

  const body = h('div', { style: { padding: '14px', display: 'flex', flexDirection: 'column', gap: '14px', overflow: 'auto' } },
    h('div', { class: 'view-toolbar' }, startButton, h('span', { class: 'grow' }), phase),
    h('div', { class: 'faint', style: { fontSize: '12px' } }, t('Address fields override symbols. Leave them empty to resolve names from the current ELF catalog.')),
    form,
    h('div', { class: 'faint', style: { fontSize: '12px' } }, t('Acquisition only reads memory through the active session; it never writes, halts, or resets the MCU.')),
    h('div', { class: 'faint', style: { fontSize: '12px' } }, t('The compact-mode CSV sequence is inferred from the Studio read cursor; it is not stored in MCU frames.')),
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
