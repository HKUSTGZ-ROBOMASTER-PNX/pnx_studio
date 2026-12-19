// Memory Image Viewer — example renderer-only plugin.
// Reads `width * height * bpp` bytes from target memory and draws them on a canvas.

const FORMATS = {
  gray8: { label: 'GRAY8', bytes: 1, decode: (b, i) => [b[i], b[i], b[i]] },
  rgb565: { label: 'RGB565 (LE)', bytes: 2, decode: (b, i) => { const v = b[i] | (b[i + 1] << 8); return [((v >> 11) & 31) * 255 / 31, ((v >> 5) & 63) * 255 / 63, (v & 31) * 255 / 31]; } },
  rgb565be: { label: 'RGB565 (BE)', bytes: 2, decode: (b, i) => { const v = (b[i] << 8) | b[i + 1]; return [((v >> 11) & 31) * 255 / 31, ((v >> 5) & 63) * 255 / 63, (v & 31) * 255 / 31]; } },
  rgb888: { label: 'RGB888', bytes: 3, decode: (b, i) => [b[i], b[i + 1], b[i + 2]] },
  rgba8888: { label: 'RGBA8888', bytes: 4, decode: null },
  mono1: { label: '1-bit (MSB first)', bytes: 1 / 8, decode: null },
  f32: { label: 'float32 heat map', bytes: 4, decode: null },
};

function heat(t) {
  // Perceptual-ish dark-blue → teal → yellow ramp.
  const stops = [[13, 8, 135], [84, 2, 163], [139, 10, 165], [185, 50, 137], [219, 92, 104], [244, 136, 73], [254, 188, 43], [240, 249, 33]];
  const x = Math.min(0.9999, Math.max(0, t)) * (stops.length - 1);
  const i = Math.floor(x), f = x - i;
  return stops[i].map((c, k) => c + (stops[i + 1][k] - c) * f);
}

export function activate(studio) {
  const { h, icon, iconButton, notify, parseNumber, hex, pickVariable } = studio.ui;
  const { t, addTranslations } = studio.i18n;
  addTranslations('zh', {
    'Memory Image': '内存图像', 'Open Memory Image viewer': '打开内存图像',
    'Frame width': '图像宽度', 'Frame height': '图像高度', 'Pixel format': '像素格式',
    'Zoom': '缩放', 'Fit': '适应窗口', 'Manual': '手动刷新', 'Save PNG': '保存 PNG',
    '1-bit (MSB first)': '1 位（高位优先）', 'float32 heat map': '浮点热力图',
    'Frame larger than 4 MiB': '单帧不能超过 4 MiB', 'Incomplete frame': '帧数据不完整',
    'Invalid frame size': '宽、高须为 1 至 2048 的整数', 'No finite values': '无有效数值',
  });

  studio.views.register('viewer', {
    title: t('Memory Image'), icon: 'image', location: 'editor',
    render(container) {
      const saved = studio.storage.get('config', { address: '0x20010000', width: 64, height: 48, format: 'rgb565', scale: 0 });
      const label = key => ({ title: t(key), 'aria-label': t(key) });
      const address = h('input', { type: 'text', class: 'mono', value: saved.address, style: { width: '114px' }, ...label('Address or symbol') });
      const size = (value, name) => h('input', { type: 'number', value, min: 1, max: 2048, style: { width: '60px' }, ...label(name) });
      const width = size(saved.width, 'Frame width'), height = size(saved.height, 'Frame height');
      const format = h('select', { ...label('Pixel format'), style: { width: '121px' } }, Object.entries(FORMATS).map(([key, value]) => h('option', { value: key, selected: key === saved.format }, t(value.label))));
      const scale = h('select', label('Zoom'), [0, 1, 2, 3, 4, 6, 8].map(value => h('option', { value, selected: value === saved.scale }, value ? value + '×' : t('Fit'))));
      const fps = h('select', label('Auto refresh'), [0, 1, 2, 5, 10, 20].map(value => h('option', { value }, value ? value + ' fps' : t('Manual'))));
      const canvas = h('canvas', { hidden: true, style: { imageRendering: 'pixelated', flex: 'none', margin: 'auto', background: 'var(--bg-0)' } });
      const stage = h('div', { style: { flex: '1', minHeight: '0', overflow: 'auto', padding: '16px', display: 'flex', background: 'var(--bg-0)' } }, canvas);
      const info = h('div', { class: 'muted mono', style: { padding: '7px 12px', fontSize: '12px', userSelect: 'text' } });
      let timer, busy = false, pending = false, visible = false, generation = 0;

      const resize = () => {
        const fit = Math.min((stage.clientWidth - 32) / canvas.width, (stage.clientHeight - 32) / canvas.height);
        const zoom = Number(scale.value) || Math.max(0.01, fit);
        canvas.style.width = Math.max(1, Math.floor(canvas.width * zoom)) + 'px';
        canvas.style.height = Math.max(1, Math.floor(canvas.height * zoom)) + 'px';
      };
      let resizeFrame;
      const observer = new ResizeObserver(() => {
        cancelAnimationFrame(resizeFrame);
        if (visible) resizeFrame = requestAnimationFrame(resize);
      });
      observer.observe(stage);

      const resolveAddress = () => {
        const text = address.value.trim();
        const base = text && (parseNumber(text) ?? studio.session.variable(text)?.address);
        if (!Number.isInteger(base) || base < 0 || base > 0xffffffff) throw new Error(t('Unknown address or symbol: {text}', { text }));
        return base;
      };

      const draw = async () => {
        clearTimeout(timer);
        if (!visible) return;
        if (!studio.session.connected) { info.textContent = t('Connect to read memory.'); return; }
        if (busy) { pending = true; return; }
        const request = generation;
        busy = true;
        try {
          const w = Number(width.value), hgt = Number(height.value);
          if (![w, hgt].every(n => Number.isInteger(n) && n > 0 && n <= 2048)) throw new Error(t('Invalid frame size'));
          const spec = FORMATS[format.value];
          const length = Math.ceil(w * hgt * spec.bytes);
          if (length > 4 * 1024 * 1024) throw new Error(t('Frame larger than 4 MiB'));
          const base = resolveAddress();
          const started = performance.now();
          const bytes = await studio.session.readMemory(base, length);
          if (request !== generation) return;
          if (bytes.length !== length) throw new Error(t('Incomplete frame'));
          const image = new ImageData(w, hgt);
          const px = image.data;
          let range = '';
          if (format.value === 'mono1') {
            for (let p = 0; p < w * hgt; p++) {
              const value = (bytes[p >> 3] >> (7 - (p & 7))) & 1 ? 230 : 20;
              px[p * 4] = px[p * 4 + 1] = px[p * 4 + 2] = value;
              px[p * 4 + 3] = 255;
            }
          } else if (format.value === 'f32') {
            const floats = new Float32Array(bytes.buffer, bytes.byteOffset, w * hgt);
            let lo = Infinity, hi = -Infinity;
            for (const v of floats) if (Number.isFinite(v)) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
            const span = hi - lo || 1;
            floats.forEach((v, p) => {
              if (!Number.isFinite(v)) return;
              const [r, g, b] = heat((v - lo) / span);
              px.set([r, g, b, 255], p * 4);
            });
            range = ' · ' + (Number.isFinite(lo) ? 'min ' + lo.toPrecision(4) + ' · max ' + hi.toPrecision(4) : t('No finite values'));
          } else if (format.value === 'rgba8888') {
            px.set(bytes);
          } else {
            for (let p = 0; p < w * hgt; p++) {
              const [r, g, b] = spec.decode(bytes, p * spec.bytes);
              px[p * 4] = r; px[p * 4 + 1] = g; px[p * 4 + 2] = b; px[p * 4 + 3] = 255;
            }
          }
          if (canvas.width !== w) canvas.width = w;
          if (canvas.height !== hgt) canvas.height = hgt;
          canvas.getContext('2d').putImageData(image, 0, 0);
          canvas.hidden = saveButton.disabled = false;
          resize();
          info.textContent = `${hex(base)} · ${w}×${hgt} ${t(spec.label)} · ${length} B · ${(performance.now() - started).toFixed(1)} ms${range}`;
        } catch (error) {
          if (request === generation) { info.textContent = error.message; canvas.hidden = saveButton.disabled = true; }
        } finally {
          busy = false;
          if (pending) { pending = false; draw(); }
          else if (visible && Number(fps.value) && studio.session.connected) timer = setTimeout(draw, 1000 / Number(fps.value));
        }
      };
      const persist = () => studio.storage.set('config', { address: address.value, width: Number(width.value), height: Number(height.value), format: format.value, scale: Number(scale.value) });
      const reload = () => { generation++; persist(); draw(); };
      for (const input of [address, width, height, format]) input.addEventListener('change', reload);
      scale.addEventListener('change', () => { persist(); resize(); });
      fps.addEventListener('change', () => { clearTimeout(timer); if (Number(fps.value)) draw(); });

      const saveButton = iconButton('download', t('Save PNG'), async () => {
        try {
          const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
          const file = await studio.host.dialog.saveFile({ title: t('Save PNG'), defaultPath: 'frame.png', filters: [{ name: 'PNG', extensions: ['png'] }] });
          if (!file) return;
          await studio.host.fs.writeBinary(file, new Uint8Array(await blob.arrayBuffer()));
          notify(file, 'ok');
        } catch (error) { notify(error.message, 'error'); }
      }, { disabled: true });
      const choose = iconButton('symbol', t('Variables'), event => pickVariable(event.currentTarget, item => {
        address.value = item.expression || item.id;
        reload();
      }, { aggregates: true }));

      container.append(
        h('div', { class: 'view-toolbar' }, h('div', { class: 'row' }, address, choose),
          h('div', { class: 'row' }, width, h('span', { class: 'faint' }, '×'), height), format, scale,
          h('div', { class: 'row' }, h('button', { class: 'btn small primary', onclick: draw }, icon('refresh'), t('Read')), fps, saveButton)),
        stage, info);
      const hide = () => { visible = pending = false; generation++; clearTimeout(timer); cancelAnimationFrame(resizeFrame); };
      const offs = [studio.session.on('stopped', draw), studio.session.on('connected', draw), studio.session.on('status', () => {
        if (studio.session.connected) return;
        generation++;
        clearTimeout(timer);
        canvas.hidden = saveButton.disabled = true;
        fps.value = '0';
        info.textContent = t('Connect to read memory.');
      })];
      return {
        dispose: () => { hide(); observer.disconnect(); offs.forEach(off => off()); },
        onHide: hide, onShow: () => { if (!visible) { visible = true; draw(); } },
      };
    },
  });

  studio.commands.register('open', t('Open Memory Image viewer'), () => studio.views.open('viewer'));
}
