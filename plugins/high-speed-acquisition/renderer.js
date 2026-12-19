const ZH = {
  'High-speed Acquisition': '高速采集',
  'Open High-speed Acquisition': '打开高速采集',
  'Start acquisition': '开始采集',
  'Stop acquisition': '停止采集',
  'Protocol mode': '协议模式',
  'Compact float channels + DWT timestamp': '紧凑 Float + DWT 时间戳',
  'Legacy float-channel mode (incompatible)': '旧版 Float 通道模式（不兼容）',
  'Phase 1 integer test': 'Phase 1 整数流测试',
  'CSV channel names': 'CSV 通道名称',
  'Integer ring capacity (frames)': '整数模式环形缓冲容量（帧）',
  'Batch size (frames)': '批量大小（帧）',
  'Idle poll interval (ms)': '空闲轮询间隔（ms）',
  'Nominal sample rate (Hz)': '标称采样率（Hz）',
  'Acquisition idle': '待开始',
  'Acquisition starting': '正在启动',
  'Acquisition running': '采集中',
  'Acquisition stopping': '正在停止',
  'Acquisition stopped': '已停止',
  'Acquisition disconnected': '目标已断开',
  'Acquisition error': '采集出错',
  'Connect a target before acquisition.': '开始采集前请先连接目标。',
  'Select a supported protocol mode before acquisition.': '开始采集前请选择受支持的协议模式。',
  'Select CSV output': '选择 CSV 输出文件',
  'CSV output': 'CSV 文件',
  'Saved samples': '已保存帧数',
  'Saved payload rate': '有效吞吐量',
  'Reader lost frames': '读取端丢失帧',
  'MCU actual sample rate': 'MCU 实际采样率',
  'MCU sampling quality': 'MCU 采样质量',
  'MCU longest sample interval': 'MCU 最长采样间隔',
  'Sample interval mean': '采样间隔均值',
  'Sample interval min': '最短采样间隔',
  'Sample interval std. dev.': '采样间隔标准差',
  'DWT timestamp anomalies': 'DWT 时间戳异常',
  'Studio read diagnostics': 'Studio 读取诊断',
  'Studio batch read chain time (max)': 'Studio 单批读取链路耗时（最大）',
  'Includes both write_count reads and the ring data read, plus decoding when the overwrite check passes. CSV writing and idle polling are timed separately.':
    '统计两次 write_count 读取和环形缓冲数据读取，通过覆盖检查的批次还计入解码。CSV 写入及空闲轮询单独计时。',
  'Buffer backlog / peak': '当前积压 / 峰值',
  'Overflows / overwritten frames': '溢出次数 / 覆盖帧',
  'Recovery skipped frames': '恢复时跳过帧',
  'Discarded batches': '覆盖导致丢弃的批次',
  'Raw DAP throughput': 'DAP 原始吞吐量',
  'DAP active / ring data throughput': 'DAP 活跃 / 环形缓冲数据吞吐量',
  'DAP bytes / saved payload': 'DAP 读取字节 / 已保存有效负载',
  'readMemory calls / time': 'readMemory 调用 / 耗时',
  'Counter reads / time': '计数器读取次数 / 耗时',
  'Ring data reads / time': '环形缓冲数据读取次数 / 耗时',
  'Decode / CSV write time': '解码 / CSV 写入耗时',
  'Idle poll waits / time': '空闲轮询等待次数 / 耗时',
  'Integer-stream checks': '整数流校验',
  'Duplicate / out-of-order frames': '重复 / 乱序帧',
  'Check failures': '校验失败',
  'Target information': '目标信息',
  'Advanced acquisition settings': '高级采集设置',
  'Looking up ELF symbols…': '正在解析 ELF 符号…',
  'ELF symbols available': 'ELF 采集符号齐全',
  'Missing ELF symbols: {names}': '当前 ELF 缺少采集符号：{names}',
  'Frame layout': '帧布局',
  '{channels} channels · {bytes} B/frame · {capacity} frames':
    '{channels} 通道 · {bytes} B/帧 · {capacity} 帧',
  '{bytes} B/frame · {capacity} frames': '{bytes} B/帧 · {capacity} 帧',
  'DWT clock': 'DWT 时钟',
  'Symbol': '符号',
  'ELF address': 'ELF 地址',
  'Not found': '未找到',
  'Capture is read-only. Addresses are resolved from the active ELF.':
    '采集只读目标内存，地址由当前 ELF 解析。',
  'Compact CSV sequence values come from the Studio read cursor.':
    '紧凑模式的 CSV 序号由 Studio 读取游标推算。',
  'Batch size limits each read. The idle interval applies only when there is no backlog.':
    '批量大小限制每轮读取的帧数，空闲轮询间隔仅在没有积压时生效。',
};

const COMPACT_MODE = 'float-channels-dwt-compact';
const DEFAULT_CONFIG = {
  mode: COMPACT_MODE, channelNames: '', capacity: 4096, batchSize: 1024, pollPeriodMs: 10,
  sampleRate: 1000,
};
const PHASE_LABEL = {
  idle: 'Acquisition idle', starting: 'Acquisition starting', running: 'Acquisition running',
  stopping: 'Acquisition stopping', stopped: 'Acquisition stopped', disconnected: 'Acquisition disconnected',
  error: 'Acquisition error',
};

const STYLES = `
.hsa-view { display: flex; flex-direction: column; gap: 10px; padding: 14px; overflow: auto; }
.hsa-view .hsa-context { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 12px; }
.hsa-view .hsa-context .faint { overflow-wrap: anywhere; }
.hsa-view .hsa-file { font-size: 12px; overflow-wrap: anywhere; user-select: text; }
.hsa-view .hsa-fields { display: grid; gap: 10px; grid-template-columns: repeat(auto-fit, minmax(min(100%, 175px), 1fr)); }
.hsa-view .hsa-field { display: grid; gap: 4px; }
.hsa-view .hsa-field .input { width: 100%; }
.hsa-view .hsa-metrics { display: grid; gap: 6px; grid-template-columns: repeat(auto-fit, minmax(min(100%, 150px), 1fr)); margin: 0; }
.hsa-view .hsa-metric { border: 1px solid var(--line); border-radius: 6px; background: var(--bg-2); padding: 8px 10px; min-width: 0; }
.hsa-view .hsa-metric dt { font-size: 11px; }
.hsa-view .hsa-metric dd { margin: 3px 0 0; overflow-wrap: anywhere; }
.hsa-view details { border: 1px solid var(--line); border-radius: 6px; }
.hsa-view summary { padding: 8px 10px; cursor: pointer; overflow-wrap: anywhere; }
.hsa-view .hsa-detail { display: grid; gap: 8px; padding: 0 10px 10px; }
.hsa-view .hsa-symbols { width: 100%; border-collapse: collapse; table-layout: fixed; user-select: text; }
.hsa-view .hsa-symbols th, .hsa-view .hsa-symbols td { text-align: left; padding: 5px 3px; overflow-wrap: anywhere; border-bottom: 1px solid var(--line); }
.hsa-view .hsa-symbols th:first-child { width: 64%; }
.hsa-view [hidden] { display: none; }
`;

export function activate(studio) {
  const { h, icon, notify } = studio.ui;
  const { t, addTranslations } = studio.i18n;
  addTranslations('zh', ZH);

  const saved = studio.storage.get('config', {});
  const config = Object.fromEntries(Object.entries(DEFAULT_CONFIG).map(([key, fallback]) => [key, saved[key] ?? fallback]));
  const persist = () => studio.storage.set('config', config);
  let state = { phase: 'idle' };
  let mounted = false;
  let actionPending = false;
  let target = null;
  let targetError = '';
  let targetRequest = 0;
  let connected = studio.session.connected;

  const field = (label, input) => h('label', { class: 'hsa-field' }, h('span', { class: 'faint' }, t(label)), input);
  const editable = [];
  const numberField = (label, key, min) => {
    const input = h('input', { class: 'input mono', type: 'number', value: config[key], min,
      onchange: event => { config[key] = Number(event.target.value); persist(); } });
    editable.push(input);
    return field(label, input);
  };
  const modeLabel = value => ({
    [COMPACT_MODE]: 'Compact float channels + DWT timestamp',
    'integer-test': 'Phase 1 integer test',
    'float-channels': 'Legacy float-channel mode (incompatible)',
  })[value];
  const modeOption = (value, disabled = false) => h('option', { value, disabled,
    selected: config.mode === value }, t(modeLabel(value)));
  const modeSelect = h('select', { class: 'input', onchange: event => {
    config.mode = event.target.value;
    persist();
    void refreshTarget();
  } },
    ...(config.mode === 'float-channels' ? [modeOption('float-channels', true)] : []),
    modeOption(COMPACT_MODE), modeOption('integer-test'));
  const channelNamesInput = h('input', { class: 'input mono', placeholder: 'channel_0, channel_1',
    value: config.channelNames, oninput: event => { config.channelNames = event.target.value; persist(); } });
  const channelNamesField = field('CSV channel names', channelNamesInput);
  const capacityField = numberField('Integer ring capacity (frames)', 'capacity', 2);
  const settingsFields = h('div', { class: 'hsa-fields' }, field('Protocol mode', modeSelect),
    numberField('Batch size (frames)', 'batchSize', 1),
    numberField('Idle poll interval (ms)', 'pollPeriodMs', 1),
    numberField('Nominal sample rate (Hz)', 'sampleRate', 1), capacityField);
  editable.push(modeSelect, channelNamesInput);

  const phase = h('span', { role: 'status' });
  const modeSummary = h('span');
  const targetStatus = h('span', { class: 'faint' });
  const file = h('div', { class: 'hsa-file mono faint' });
  const overview = h('dl', { class: 'hsa-metrics' });
  const mcuSummary = h('span', { class: 'faint' });
  const studioSummary = h('span', { class: 'faint' });
  const mcuMetrics = h('dl', { class: 'hsa-metrics' });
  const studioMetrics = h('dl', { class: 'hsa-metrics' });
  const layout = h('div', { class: 'faint' });
  const dwtClock = h('div', { class: 'faint' });
  const symbols = h('tbody');
  const startButton = h('button', { class: 'btn primary' });
  const detail = (title, summary, ...content) => h('details', null,
    h('summary', null, t(title), summary), h('div', { class: 'hsa-detail' }, ...content));
  const mcuDetails = detail('MCU sampling quality', mcuSummary, mcuMetrics);
  const studioDetails = detail('Studio read diagnostics', studioSummary,
    h('div', { class: 'faint' }, t('Includes both write_count reads and the ring data read, plus decoding when the overwrite check passes. CSV writing and idle polling are timed separately.')),
    studioMetrics);
  const targetDetails = detail('Target information', null, layout, dwtClock,
    h('table', { class: 'hsa-symbols' }, h('thead', null, h('tr', null,
      h('th', { scope: 'col' }, t('Symbol')), h('th', { scope: 'col' }, t('ELF address')))), symbols),
    h('div', { class: 'faint' }, t('Capture is read-only. Addresses are resolved from the active ELF.')));
  const settings = detail('Advanced acquisition settings', null, settingsFields,
    h('div', { class: 'faint' }, t('Batch size limits each read. The idle interval applies only when there is no backlog.')));
  const sequenceNote = h('div', { class: 'faint' }, t('Compact CSV sequence values come from the Studio read cursor.'));

  const active = () => ['starting', 'running', 'stopping'].includes(state.phase);
  startButton.onclick = async () => {
    if (actionPending) return;
    const stopping = active();
    if (!stopping && !studio.session.connected) {
      notify(t('Connect a target before acquisition.'), 'warn');
      return;
    }
    if (!stopping && ![COMPACT_MODE, 'integer-test'].includes(config.mode)) {
      notify(t('Select a supported protocol mode before acquisition.'), 'warn');
      return;
    }
    actionPending = true;
    render();
    try {
      if (stopping) {
        state = await studio.main.invoke('stop');
      } else {
        const output = await studio.host.dialog.saveFile({ title: t('Select CSV output'),
          defaultPath: 'high-speed-acquisition.csv', filters: [{ name: 'CSV', extensions: ['csv'] }] });
        if (output) state = await studio.main.invoke('start', { ...config, file: output });
      }
    } catch (error) {
      notify(error.message, 'error');
    } finally {
      actionPending = false;
      render();
    }
  };

  const count = value => Number(value || 0).toLocaleString();
  const decimal = (value, digits = 1) => Number(value || 0).toFixed(digits);
  const millis = seconds => `${decimal(seconds * 1000, 3)} ms`;
  const rate = value => `${decimal(value)} B/s`;
  const calls = (n, ms) => `${count(n)} / ${decimal(ms)} ms`;
  const cell = (label, value) => h('div', { class: 'hsa-metric' }, h('dt', { class: 'faint' }, t(label)),
    h('dd', { class: 'mono' }, value));

  const render = () => {
    if (!mounted) return;
    const capturing = active();
    startButton.disabled = actionPending || state.phase === 'starting' || state.phase === 'stopping';
    startButton.className = capturing ? 'btn' : 'btn primary';
    startButton.replaceChildren(icon(capturing ? 'stop' : 'play'), t(capturing ? 'Stop acquisition' : 'Start acquisition'));
    for (const input of editable) input.disabled = capturing || actionPending;
    phase.textContent = `${t(PHASE_LABEL[state.phase] || PHASE_LABEL.idle)}${state.error ? ` — ${state.error}` : ''}`;
    phase.style.color = state.error ? 'var(--err)' : '';
    file.hidden = !state.file;
    file.textContent = state.file ? `${t('CSV output')} · ${state.file}` : '';

    const compact = config.mode === COMPACT_MODE;
    const integer = config.mode === 'integer-test';
    const layoutKnown = state.mode === config.mode && state.frameSize;
    const layoutText = layoutKnown ? t(compact ? '{channels} channels · {bytes} B/frame · {capacity} frames' : '{bytes} B/frame · {capacity} frames',
      { channels: state.channelCount, bytes: state.frameSize, capacity: count(state.capacity) }) : '';
    modeSummary.textContent = [t(modeLabel(config.mode) || 'Protocol mode'), layoutText].filter(Boolean).join(' · ');
    channelNamesField.hidden = !compact;
    capacityField.hidden = !integer;
    sequenceNote.hidden = !compact;

    const missing = target?.symbols.filter(symbol => symbol.address == null) || [];
    targetStatus.textContent = targetError || (!studio.session.connected ? t('Connect a target before acquisition.')
      : !target ? t('Looking up ELF symbols…') : missing.length
        ? t('Missing ELF symbols: {names}', { names: missing.map(symbol => symbol.name).join(', ') })
        : t('ELF symbols available'));
    targetStatus.style.color = targetError || (studio.session.connected && missing.length) ? 'var(--err)' : '';
    symbols.replaceChildren(...(target?.symbols || []).map(symbol => h('tr', null,
      h('td', { class: 'mono' }, symbol.name),
      h('td', { class: symbol.address == null ? 'faint' : 'mono' }, symbol.address == null
        ? (target.connected ? t('Not found') : '—') : `0x${symbol.address.toString(16).toUpperCase()}`))));
    layout.textContent = layoutText ? `${t('Frame layout')} · ${layoutText}` : '';
    dwtClock.textContent = layoutKnown && state.timestampFrequency
      ? `${t('DWT clock')} · ${count(state.timestampFrequency)} Hz` : '';

    const capturedCompact = (state.mode || config.mode) === COMPACT_MODE;
    const capturedInteger = (state.mode || config.mode) === 'integer-test';
    const hasPeriods = state.samplePeriodMeanSeconds > 0;
    const mcuRate = hasPeriods ? `${decimal(state.actualSampleRateHz, 3)} Hz (${decimal(state.sampleRateErrorPercent, 3)}%)` : '—';
    const studioPeak = state.maxReadLatencyMs > 0 ? `${decimal(state.maxReadLatencyMs, 3)} ms` : '—';
    overview.replaceChildren(cell('Saved samples', count(state.samples)),
      ...(capturedCompact ? [cell('MCU actual sample rate', mcuRate)] : []),
      cell('Saved payload rate', rate(state.savedThroughputBytesPerSecond)),
      cell('Reader lost frames', count(state.lostFrames)));
    mcuDetails.hidden = !capturedCompact;
    mcuSummary.textContent = hasPeriods ? ` · ${t('MCU longest sample interval')} ${millis(state.samplePeriodMaxSeconds)}` : '';
    mcuMetrics.replaceChildren(cell('MCU longest sample interval', hasPeriods ? millis(state.samplePeriodMaxSeconds) : '—'),
      cell('Sample interval mean', hasPeriods ? millis(state.samplePeriodMeanSeconds) : '—'),
      cell('Sample interval min', hasPeriods ? millis(state.samplePeriodMinSeconds) : '—'),
      cell('Sample interval std. dev.', hasPeriods ? millis(state.samplePeriodStdDevSeconds) : '—'),
      cell('DWT timestamp anomalies', count(state.timestampAnomalies)));
    studioSummary.textContent = ` · ${t('Studio batch read chain time (max)')} ${studioPeak}`;
    studioMetrics.replaceChildren(
      cell('Buffer backlog / peak', `${count(state.backlog)} / ${count(state.peakBacklog)}`),
      cell('Overflows / overwritten frames', `${count(state.overflowCount)} / ${count(state.overflowSamples)}`),
      cell('Recovery skipped frames', count(state.recoverySkippedFrames)),
      cell('Discarded batches', count(state.discardedOverwriteBatches)),
      cell('Raw DAP throughput', rate(state.rawReadThroughputBytesPerSecond)),
      cell('DAP active / ring data throughput', `${rate(state.dapActiveThroughputBytesPerSecond)} / ${rate(state.dataReadThroughputBytesPerSecond)}`),
      cell('DAP bytes / saved payload', `${count(state.rawReadBytes)} / ${count(state.savedPayloadBytes)} B`),
      cell('readMemory calls / time', calls(state.readMemoryCalls, state.readMemoryTimeMs)),
      cell('Counter reads / time', calls(state.counterReadCalls, state.counterReadTimeMs)),
      cell('Ring data reads / time', calls(state.dataReadCalls, state.dataReadTimeMs)),
      cell('Decode / CSV write time', `${decimal(state.decodeTimeMs)} / ${decimal(state.csvWriteTimeMs)} ms`),
      cell('Idle poll waits / time', calls(state.pollWaitCount, state.pollWaitTimeMs)));
    integerChecks.hidden = !capturedInteger;
    integerMetrics.replaceChildren(cell('Duplicate / out-of-order frames', `${count(state.duplicateFrames)} / ${count(state.outOfOrderFrames)}`),
      cell('Check failures', count(state.checkFailures)));
  };

  const refreshTarget = async () => {
    if (!mounted) return;
    const request = ++targetRequest;
    target = null;
    targetError = '';
    connected = studio.session.connected;
    render();
    try {
      const next = await studio.main.invoke('targetInfo', { mode: config.mode });
      if (request === targetRequest) target = next;
    } catch (error) {
      if (request === targetRequest) targetError = error.message;
    }
    if (request === targetRequest) render();
  };
  const integerMetrics = h('dl', { class: 'hsa-metrics' });
  const integerChecks = detail('Integer-stream checks', null, integerMetrics);
  const body = h('div', { class: 'hsa-view' }, h('style', null, STYLES),
    h('div', { class: 'view-toolbar' }, startButton, phase),
    h('div', { class: 'hsa-context' }, modeSummary, targetStatus),
    channelNamesField, file, overview, mcuDetails, studioDetails, integerChecks,
    targetDetails, settings, sequenceNote);

  studio.main.onMessage(message => { if (message.type === 'state') { state = message.state; render(); } });
  studio.session.on('catalog', refreshTarget);
  studio.session.on('status', () => { if (connected !== studio.session.connected) void refreshTarget(); });
  studio.main.invoke('state').then(value => { state = value; render(); }).catch(() => {});
  studio.views.register('view', { title: t('High-speed Acquisition'), icon: 'chip', location: 'editor', render: container => {
    mounted = true;
    container.append(body);
    void refreshTarget();
    return { dispose: () => { mounted = false; targetRequest++; } };
  } });
  studio.commands.register('open', t('Open High-speed Acquisition'), () => studio.views.open('view'));
  studio.ui.addToolbarButton({ title: t('High-speed Acquisition'), icon: 'chip', run: () => studio.views.open('view') });
}
