// End-to-end check for the compact SRAM protocol. The smoke runner supplies
// a temporary profile. This test always connects to a simulated target.
(async () => {
  const s = window.studioDebug;
  const check = (ok, msg) => { if (!ok) throw new Error(msg); };
  const command = (name, args) => window.host.plugins.execute('high-speed-acquisition:' + name, args);
  const waitFor = async fn => {
    const until = performance.now() + 10000;
    while (!await fn()) {
      if (performance.now() > until) throw new Error('Acquisition did not progress');
      await new Promise(resolve => setTimeout(resolve, 60));
    }
  };
  s.applyTheme('dark');
  await s.session.connect({ mock: true, mode: 'monitor' });
  check(s.session.options.mock && s.session.monitorOnly, 'Expected a read-only simulated target');
  s.showSidebar('symbols');
  const board = s.openPlot(null, { rate: 50000, windowSec: .1 });
  board.addTrace(s.session.variable('mock.sine'));
  await s.executeCommand('high-speed-acquisition:open');
  const mode = 'float-channels-dwt-compact';
  const info = await command('targetInfo', { mode });
  check(info.simulated && info.symbols.every(item => item.address), 'Missing virtual SRAM symbols');
  const file = (await window.host.info()).userData + '/acquisition.csv';
  await command('start', { mode, file });
  await waitFor(() => document.querySelector('.hsa-view')?.dataset.phase === 'running');
  s.workbench.editor.close('high-speed-acquisition.view');
  const indicator = document.querySelector('.hsa-active');
  check(indicator && !indicator.hidden, 'Closed tab hid the running acquisition');
  for (const write of [() => window.host.fs.openCsv(file), () => window.host.plugins.execute('csv-recorder:start', { file })]) {
    let conflict = false;
    try { await write(); } catch (error) { conflict = error.message.includes('Already recording'); }
    check(conflict, 'Another writer could overwrite the live recording');
  }
  indicator.click();
  await waitFor(() => indicator.hidden && document.querySelector('.hsa-view')?.dataset.phase === 'running');
  await waitFor(async () => (await command('state')).samples > 2112);
  await waitFor(() => document.querySelectorAll('.hsa-preview .plot-legend .chip').length === 2);
  const stats = await command('stop');
  const ticket = await window.host.fs.openCsv(file);
  await window.host.fs.closeCsv(ticket, false);
  check(stats.capacity === 2048 && stats.samples > stats.capacity, 'Ring did not wrap');
  check(stats.lostFrames === 0 && stats.timestampAnomalies === 0 && stats.discardedBatches === 0, 'Capture dropped records');
  check(Math.abs(stats.actualSampleRateHz - 1000) < .001, 'Incorrect rate derived from DWT samples');
  check(board.latest > 1 && s.session.status === 'running', 'Acquisition interrupted the plot');
  const csv = (await window.host.fs.readText(file)).text.trim().split('\n');
  check(csv.shift() === 'time_s,sequence,timestamp_cycles,signal.sine_37hz,signal.cosine_11hz', 'Wrong CSV columns');
  check(csv.length === stats.samples, 'Incorrect CSV length');
  csv.forEach((line, index) => {
    const [time, n, tick, sine, cosine] = line.split(',').map(Number);
    const phase = n * 2 * Math.PI / 1000;
    check(tick === (n * 200000 >>> 0) && Math.abs(time - index / 1000) < 1e-8, 'Incorrect timestamp');
    check(Math.abs(sine - Math.sin(37 * phase)) < 1e-6 && Math.abs(cosine - .6 * Math.cos(11 * phase)) < 1e-6, 'Incorrect channel sample');
  });
  document.querySelector('.hsa-view .view-toolbar button:nth-child(2)').click();
  await waitFor(() => s.workbench.editor.get(s.workbench.editor.active)?.plot?.channels.size === 2);
  check(s.session.plan?.ids.length === 1, 'Preview or review added probe reads');
  await s.executeCommand('high-speed-acquisition:open');
  document.querySelector('.hsa-view details').open = true;
  return { rows: stats.samples, rate: stats.actualSampleRateHz, drops: stats.lostFrames };
})()
