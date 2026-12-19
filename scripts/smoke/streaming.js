// Exercise two synchronized subplots, a live watch and single-edge capture.
(async () => {
  const s = window.studioDebug;
  const zh = document.documentElement.lang.startsWith('zh');
  const waitFor = async predicate => {
    const deadline = performance.now() + 6000;
    while (!predicate()) {
      if (performance.now() > deadline) throw new Error('No trigger capture from the simulated target');
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
  s.applyTheme('dark');
  await s.session.connect({ mock: true, mode: 'attach' });
  const board = s.openPlot(null, { title: zh ? '信号对比' : 'Signal comparison', rate: 10000, windowSec: .2 });
  const top = board.focusedPlot();
  top.addTrace(s.session.variable('mock.sine'));
  const bottom = board.addPane();
  bottom.addTrace(s.session.variable('mock.cosine'), { color: 'var(--plot-2)' });
  board.el.querySelector('.board-layout').click();
  document.querySelectorAll('[role=menuitem]')[1].click();
  board.focus([...board.plots.keys()][0]);
  s.showSidebar('symbols');
  for (const name of ['imu', 'signal']) document.querySelector('.var-row[title^="' + name + '"]')?.click();
  s.bus.emit('watch:add-many', ['mock.signal', 'mock.imu', 'mock.ramp', 'mock.noise'].map(id => s.session.variable(id)).filter(Boolean));
  await waitFor(() => board.latest > .75 && bottom.channels.size);
  if (!board.scope.arm({ key: top.traces[0].key, edge: 'rising', threshold: 0, pretrigger: .5 })) throw new Error('Trigger failed');
  await waitFor(() => board.scope.trigger?.captured);
  const edge = board.scope.trigger.time;
  board.scope.cursorButton.click();
  board.scope.mark(top, edge + .25 / 37);
  board.scope.mark(top, edge + 1.25 / 37);
  if (!top.paused || !bottom.paused || !s.session.connected) throw new Error('Trigger did not freeze both plots');
  return { status: s.session.status, channels: board.traces.map(trace => trace.key), latest: board.latest.toFixed(2), time: edge };
})()
