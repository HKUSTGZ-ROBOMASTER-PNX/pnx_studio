// Launch the app with an isolated profile, run a scenario in the window, save a screenshot.
// Usage: node scripts/smoke.mjs <scenario.js|-> <out.png> [--lang zh]
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [scenario, out, ...rest] = process.argv.slice(2);
if (!out) { console.error('usage: node scripts/smoke.mjs <scenario.js|-> <out.png> [--lang zh]'); process.exit(2); }
const electron = createRequire(import.meta.url)('electron');
const profile = mkdtempSync(path.join(os.tmpdir(), 'studio-smoke-'));
// A failed renderer scenario can still produce exit code 0 from Electron.
// A fresh capture is the completion signal. Never accept an earlier PNG.
const capture = path.join(profile, 'capture.png');
const env = { ...process.env, STUDIO_USER_DATA: profile, STUDIO_SCREENSHOT: capture, STUDIO_SCREENSHOT_DELAY: '800' };
if (scenario && scenario !== '-') env.STUDIO_SMOKE_SCRIPT = path.resolve(scenario);
const lang = rest.includes('--lang') ? rest[rest.indexOf('--lang') + 1] : null;
if (lang) env.STUDIO_SMOKE_LANGUAGE = lang;
try {
  const result = spawnSync(electron, ['.', ...(process.platform === 'linux' && process.env.CI ? ['--no-sandbox'] : [])], { cwd: fileURLToPath(new URL('..', import.meta.url)), env, stdio: 'inherit', timeout: 90000 });
  if (result.error) throw result.error;
  if (result.status || !existsSync(capture)) process.exitCode = result.status || 1;
  else {
    copyFileSync(capture, path.resolve(out));
    console.log('smoke: copied to ' + path.resolve(out));
  }
} finally {
  rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
}
