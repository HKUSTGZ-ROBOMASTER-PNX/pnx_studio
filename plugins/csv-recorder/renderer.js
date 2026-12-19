// CSV Recorder — renderer half: a toolbar toggle and a panel to choose what to record.
// With variables selected, only those become columns and the recorder keeps them
// sampled itself (no plot needed). With none selected, every sampled channel is recorded.
const VAR_MIME = 'application/x-studio-var';
const RATES = [50, 100, 500, 1000, 2000, 5000, 10000, 20000, 50000];

const ZH = {
  'Recorder': '录制', 'Toggle CSV recording': '开始/停止 CSV 录制',
  'Record to CSV': '录制为 CSV', 'Stop recording': '停止录制', 'Start recording': '开始录制',
  'Record samples to…': '录制到…',
  'Add variable': '添加变量', 'Clear list': '清空列表', 'Remove': '移除', 'Rate': '采样率',
  'Recorded variables': '录制的变量',
  'Empty selection records all active channels.': '留空即录制所有采样通道。',
  'Up to 256 channels can be recorded.': '最多可录制 256 个通道。',
  'Not recording.': '未在录制。', 'recording': '录制中', 'stopped': '已停止', '{rows} rows · {columns} columns': '{rows} 行 · {columns} 列',
  'Connect a target before recording selected variables.': '录制所选变量前请先连接目标。',
  'Not in current symbols: {names}': '当前符号中找不到：{names}',
  'Target changed. Select the recording variables again.': '目标已切换，请重新选择录制变量。',
  'Recording armed — samples are written once a target streams plotted channels.': '录制已就绪 —— 目标开始采样后写入数据。',
  'Drop to record this variable': '松开以录制此变量',
};

export function activate(studio) {
  const { h, icon, iconButton, notify, pickVariable } = studio.ui;
  const { t, addTranslations } = studio.i18n;
  addTranslations('zh', ZH);

  let state = { recording: false };
  let pending = false;
  const config = { keys: [], rate: 1000, ...studio.storage.get('config', {}) };
  const persist = () => studio.storage.set('config', config);

  const start = async () => {
    let columns = null;
    const catalog = studio.session.catalog;
    if (config.keys.length) {
      if (!studio.session.connected) { notify(t('Connect a target before recording selected variables.'), 'warn'); return; }
      const resolved = config.keys.map(key => ({ key, variable: studio.session.variable(key) }));
      const missing = resolved.filter(entry => !entry.variable?.id).map(entry => entry.key);
      if (missing.length) { notify(t('Not in current symbols: {names}', { names: missing.join(', ') }), 'warn'); return; }
      columns = [...new Map(resolved.map(({ key, variable }) => [variable.id, { id: variable.id, label: key }])).values()];
      if (studio.session.canSubscribe?.(columns.map(column => column.id)) === false) return;
    }
    const file = await studio.host.dialog.saveFile({ title: t('Record samples to…'), defaultPath: 'recording.csv', filters: [{ name: 'CSV', extensions: ['csv'] }] });
    if (!file) return;
    if (columns && (!studio.session.connected || catalog !== studio.session.catalog)) {
      notify(t('Target changed. Select the recording variables again.'), 'warn');
      return;
    }
    if (columns && studio.session.canSubscribe?.(columns.map(column => column.id)) === false) return;
    state = await studio.main.invoke('start', { file, columns });
    if (columns && state.recording) studio.session.subscribe(state.columns, config.rate);
    else if (!studio.session.connected) notify(t('Recording armed — samples are written once a target streams plotted channels.'), 'info');
  };
  const stop = async () => {
    state = await studio.main.invoke('stop');
    studio.session.unsubscribe();
  };
  const toggle = async () => {
    if (pending) return;
    pending = true;
    render();
    try { await (state.recording ? stop() : start()); }
    catch (error) { notify(t(error.message), 'error'); }
    finally { pending = false; render(); }
  };

  const button = studio.ui.addToolbarButton({ title: t('Record to CSV'), icon: 'record', run: toggle });

  // ------------------------------------------------ panel
  const add = item => {
    if (state.recording || pending) return;
    const root = studio.session.variable(item.expression || item.id) || item;
    const keys = new Set(config.keys);
    const collect = variable => {
      if (variable.children?.length) { variable.children.forEach(collect); return; }
      if ((variable.address != null || variable.pointerAddress != null) && [1, 2, 4, 8].includes(variable.byteWidth)) {
        const key = variable.expression || variable.id;
        if (key) keys.add(key);
      }
    };
    collect(root);
    if (keys.size > 256) { notify(t('Up to 256 channels can be recorded.'), 'warn'); return; }
    if (keys.size === config.keys.length) return;
    config.keys = [...keys];
    persist(); render();
  };
  const list = h('div', { class: 'recorder-list' });
  const status = h('div', { class: 'mono faint', style: { userSelect: 'text', whiteSpace: 'pre-wrap', fontSize: '12px' } });
  const startButton = h('button', { class: 'btn small primary', onclick: toggle });
  const addButton = h('button', { class: 'btn small', onclick: event => {
    const options = { aggregates: true, exclude: config.keys };
    if (studio.ui.pickVariables) studio.ui.pickVariables(event.currentTarget, items => add({ children: items }), options);
    else pickVariable(event.currentTarget, add, options);
  } }, icon('plus'), t('Add variable'));
  const review = h('button', { class: 'btn small', hidden: true, onclick: () => studio.ui.openRecording(state.file) }, icon('waves'), t('Open recording'));
  const clearButton = h('button', { class: 'btn small', onclick: () => { if (state.recording) return; config.keys = []; persist(); render(); } }, t('Clear list'));
  const rateSelect = h('select', { title: t('Rate'), onchange: event => { config.rate = Number(event.target.value); persist(); if (state.recording && config.keys.length) studio.session.subscribe(state.columns, config.rate); } },
    RATES.map(value => h('option', { value, selected: value === config.rate }, value >= 1000 ? `${value / 1000} kHz` : `${value} Hz`)));
  const panel = h('div', { style: { display: 'flex', flexDirection: 'column', minHeight: '0', flex: '1' } },
    h('div', { class: 'view-toolbar' },
      startButton,
      review,
      addButton,
      h('span', { class: 'faint' }, t('Rate')), rateSelect,
      h('span', { class: 'grow' }),
      clearButton),
    h('div', { style: { padding: '8px 12px', display: 'flex', flexDirection: 'column', gap: '8px', overflow: 'auto', flex: '1' } }, status, list));
  panel.addEventListener('dragover', event => { if (!state.recording && event.dataTransfer.types.includes(VAR_MIME)) { event.preventDefault(); panel.style.boxShadow = 'inset 0 0 0 2px var(--accent)'; } });
  panel.addEventListener('dragleave', event => { if (!panel.contains(event.relatedTarget)) panel.style.boxShadow = ''; });
  panel.addEventListener('drop', event => {
    panel.style.boxShadow = '';
    const data = event.dataTransfer.getData(VAR_MIME);
    if (data) { event.preventDefault(); add(JSON.parse(data)); }
  });

  let visible = false;
  const render = () => {
    button.hidden = !studio.session.connected && !state.recording;
    button.title = state.recording ? t('Stop recording') : t('Record to CSV');
    button.setAttribute?.('aria-label', button.title);
    button.classList.toggle('active', !!state.recording);
    button.style.color = state.recording ? 'var(--err)' : '';
    button.disabled = startButton.disabled = pending;
    addButton.disabled = pending || !!state.recording;
    clearButton.disabled = pending || !!state.recording || !config.keys.length;
    rateSelect.disabled = pending || !config.keys.length;
    review.hidden = !studio.ui.openRecording || state.recording || !state.file || !state.rows;
    // Keep controls in sync while the panel is closed, but don't construct
    // up to 256 channel chips for a view nobody can see.
    if (!visible) return;
    startButton.replaceChildren(icon(state.recording ? 'stop' : 'record'), state.recording ? t('Stop recording') : t('Start recording'));
    startButton.className = state.recording ? 'btn small' : 'btn small primary';
    status.textContent = state.file
      ? `${state.recording ? `● ${t('recording')}` : `■ ${t('stopped')}`}  ${t('{rows} rows · {columns} columns', { rows: state.rows ?? 0, columns: state.columns?.length ?? 0 })}\n${state.file}`
      : t('Not recording.');
    list.replaceChildren(config.keys.length
      ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
        h('div', { class: 'faint', style: { width: '100%', fontSize: '11px' } }, `${t('Recorded variables')} (${config.keys.length})`),
        ...config.keys.map(key => h('span', { class: 'chip mono', style: { display: 'inline-flex', alignItems: 'center', gap: '4px', padding: '2px 4px 2px 8px', borderRadius: '6px', border: '1px solid var(--line-strong)', background: 'var(--bg-2)', fontSize: '12px', opacity: studio.session.connected && !studio.session.variable(key) ? 0.5 : 1 } },
          key, state.recording || pending ? null : iconButton('close', t('Remove'), () => { config.keys = config.keys.filter(entry => entry !== key); persist(); render(); }, { class: 'small' }))))
      : h('div', { class: 'faint' }, t('Empty selection records all active channels.')));
  };

  const update = value => {
    if (state.recording && !value.recording) {
      studio.session.unsubscribe();
      if (value.error) notify(value.error, 'error');
    }
    state = value;
    render();
  };
  studio.main.onMessage(message => { if (message.type === 'state') update(message.state); });
  studio.main.invoke('state').then(value => {
    update(value);
    if (state.recording && state.fixed) studio.session.subscribe(state.columns, config.rate);
  }).catch(() => {});
  studio.session.on('catalog', render);
  studio.session.on('status', render);
  studio.views.register('status', { title: t('Recorder'), icon: 'record', location: 'panel', render: container => {
    container.append(panel);
    render();
    return {
      onShow() { visible = true; render(); },
      onHide() { visible = false; },
    };
  } });
  studio.commands.register('toggle', t('Toggle CSV recording'), toggle);
}
