'use strict';
// Never execute a project just by opening it. Discovery reads files only.
// A build is requested by plan ID, never by a renderer-provided command.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { stripVTControlCharacters } = require('node:util');
const workspace = require('./workspace.cjs');

const jobs = String(Math.min(8, os.availableParallelism()));
const safeName = name => typeof name === 'string' && /^[\w][\w.+ -]{0,127}$/.test(name);
const buildTarget = name => safeName(name) && !/(^|[-_. ])(flash|program|erase|upload|install|clean|deploy|reset|run)([-_. ]|$)/i.test(name);
const portable = name => name.split(path.sep).join('/');
function codeUri(file, line, column) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || /[\r\n\0]/.test(file)) throw new Error('Choose a local file or folder');
  const target = fs.statSync(file);
  const name = portable(path.resolve(file)).split('/').map((part, i) =>
    i === 0 && /^[a-z]:$/i.test(part) ? part : encodeURIComponent(part)).join('/');
  const position = n => Number.isSafeInteger(n) && n > 0 ? ':' + n : '';
  return 'vscode://file' + (name.startsWith('/') ? name : '/' + name)
    + (target.isFile() && position(line) ? position(line) + position(column) : '');
}
function inProject(root, name) {
  if (!name || typeof name !== 'string' || /[\0\r\n$]/.test(name)) return null;
  const file = path.resolve(root, name);
  const rel = path.relative(root, file);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return null;
  return portable(rel || '.');
}

// Handle comments and trailing commas without modifying quoted Windows paths.
function parseJsonc(source) {
  const tokens = /"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g;
  const json = source.replace(/^\uFEFF/, '').replace(tokens, s => s.startsWith('"') ? s : ' ');
  return JSON.parse(json.replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g, s => s === ',' ? '' : s));
}

function presetPlans(root, read) {
  const files = new Set(), configure = new Map(), build = new Map();
  const visit = file => {
    if (files.has(file) || files.size >= 32) return;
    files.add(file);
    const data = read(file);
    if (!data) return;
    for (const include of Array.isArray(data.include) ? data.include : []) {
      if (typeof include !== 'string') continue;
      const rel = inProject(root, path.resolve(root, path.dirname(file), include));
      if (rel?.endsWith('.json')) visit(rel);
    }
    for (const [key, map] of [['configurePresets', configure], ['buildPresets', build]]) {
      for (const entry of Array.isArray(data[key]) ? data[key] : []) {
        if (safeName(entry?.name)) map.set(entry.name, entry);
      }
    }
  };
  visit('CMakePresets.json');
  visit('CMakeUserPresets.json');
  const get = (map, preset, key, seen = new Set()) => {
    if (!preset || seen.has(preset)) return;
    seen.add(preset);
    if (preset[key] != null) return preset[key];
    for (const name of [preset.inherits].flat()) {
      const inherited = get(map, map.get(name), key, seen);
      if (inherited != null) return inherited;
    }
  };
  const plans = [];
  for (const [name, entry] of configure) {
    if (entry.hidden || entry.condition === false) continue;
    // CMake evaluates the entire preset. Only resolve simple binaryDir macros
    // here, to prevent guessing an unrelated firmware path after a build.
    const template = get(configure, entry, 'binaryDir');
    const directory = typeof template === 'string' ? inProject(root, template
      .replaceAll('${sourceDir}', () => root).replaceAll('${sourceDirName}', () => path.basename(root))
      .replaceAll('${presetName}', () => name).replaceAll('${hostSystemName}', os.type())) : null;
    const builds = [...build.values()].filter(item => !item.hidden && item.condition !== false && get(build, item, 'configurePreset') === name);
    if (builds.length) {
      for (const preset of builds) {
        const targets = [get(build, preset, 'targets')].flat().filter(Boolean);
        if (targets.some(target => !buildTarget(target))) continue;
        plans.push({ id: 'preset:' + preset.name, label: 'CMake · ' + (preset.displayName || preset.name),
          directory, configure: ['cmake', '--preset', name], build: ['cmake', '--build', '--preset', preset.name] });
      }
    } else if (directory) {
      plans.push({ id: 'configure:' + name, label: 'CMake · ' + (entry.displayName || name), directory,
        configure: ['cmake', '--preset', name], build: ['cmake', '--build', directory, '--parallel', jobs] });
    }
  }
  return plans;
}

// Import only structural build tasks. Shell text, substitutions, compound
// tasks, environment overrides and deploy tasks are never passed to a shell.
function vscodePlan(root, task, plans) {
  if (!task || typeof task.label !== 'string' || task.dependsOn || task.options?.env || task.windows || task.linux || task.osx) return;
  if (task.type && !['shell', 'process', 'cmake'].includes(task.type)) return;
  const id = 'vscode:' + task.label;
  const label = 'VS Code · ' + task.label;
  const expand = arg => typeof arg === 'string' ? arg.replaceAll('${workspaceFolder}', () => root) : null;
  const cwd = inProject(root, expand(task.options?.cwd || '.'));
  if (!cwd || !Array.isArray(task.args ?? [])) return;
  const args = (task.args || []).map(expand);
  if (args.some(arg => arg === null)) return;
  if (task.type === 'cmake' && task.command === 'build' && !args.length) {
    const base = plans.find(item => item.id === 'preset:' + task.preset)
      || (!task.preset && plans.find(item => item.build[0] === 'cmake'));
    const targets = task.targets || [];
    if (!base || !Array.isArray(targets) || targets.some(target => !buildTarget(target))) return;
    return { ...base, id, label, build: [...base.build, ...(targets.length ? ['--target', ...targets] : [])] };
  }
  const tool = String(task.command || '').replace(/\.exe$/i, '');
  if (!['cmake','make','ninja'].includes(tool)) return;
  const cmake = tool === 'cmake';
  if (cmake && args.shift() !== '--build') return;
  if (cmake && args[0] === '--preset' && args.length === 2) {
    const base = plans.find(plan => plan.id === 'preset:' + args[1]);
    return base && { ...base, id, label };
  }
  let folder = '.';
  if (cmake) folder = args.shift();
  else if (args[0] === '-C') { args.shift(); folder = args.shift(); }
  if (!folder || folder.startsWith('-')) return;
  const directory = inProject(root, path.resolve(root, cwd, folder));
  if (!directory || directory.startsWith('-')) return;
  const build = cmake ? [tool, '--build', directory] : [tool, '-C', directory];
  while (args.length) {
    const arg = args.shift();
    if (cmake && ['--config','--target'].includes(arg) && buildTarget(args[0])) build.push(arg, args.shift());
    else if (arg === '-j' || (cmake && arg === '--parallel')) {
      build.push(arg, /^[1-9]\d?$/.test(args[0]) ? args.shift() : jobs);
    } else if (/^-j[1-9]\d?$/.test(arg) || (!cmake && buildTarget(arg))) build.push(arg);
    else return;
  }
  const base = plans.find(plan => plan.directory === directory && plan.build[0] === tool);
  return { id, label, directory, build, configure: base?.configure };
}

// Reuse target data, never VS Code extension commands, GDB server arguments,
// scripts, reset sequences or erase/flash flags. Only core 0 is supported.
function launchProfiles(root, data) {
  const localFile = name => {
    if (typeof name !== 'string') return;
    const rel = inProject(root, name.replace(/\$\{workspace(?:Root|Folder)\}/g, () => root));
    if (!rel) return;
    return path.resolve(root, rel);
  };
  const profiles = [];
  for (const config of Array.isArray(data?.configurations) ? data.configurations : []) {
    if (!['launch','attach'].includes(config?.request)) continue;
    if (!['cortex-debug','probe-rs-debug','cppdbg'].includes(config.type)) continue;
    const core = Array.isArray(config.coreConfigs) ? config.coreConfigs.find(c => c && (c.coreIndex ?? 0) === 0) : null;
    if (config.type === 'probe-rs-debug' && config.coreConfigs && !core) continue;
    const elf = localFile(core?.programBinary ?? config.executable ?? config.program);
    const svd = localFile(core?.svdFile ?? config.svdFile);
    const chip = config.chip || config.device;
    const protocol = String(config.wireProtocol || config.interface || '').toLowerCase();
    const profile = { label: String(config.name || config.type), mode: config.request };
    if (elf) profile.elf = elf;
    if (svd && /\.(?:svd|xml)$/i.test(svd)) profile.svd = svd;
    if (typeof chip === 'string' && /^[a-zA-Z0-9][\w.+-]{0,127}$/.test(chip)) profile.chip = chip;
    if (!profile.elf && !profile.chip) continue;
    if (['swd', 'jtag'].includes(protocol)) profile.protocol = protocol;
    if (Number.isInteger(config.speed) && config.speed > 0 && config.speed <= 100000) profile.speedKHz = config.speed;
    if (typeof config.preLaunchTask === 'string') profile.task = 'vscode:' + config.preLaunchTask;
    profiles.push(profile);
  }
  return profiles;
}

function discover(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || !fs.statSync(root).isDirectory()) throw new Error('Open a project folder first');
  const has = file => workspace.isFile(path.join(root, file));
  const warnings = [];
  const read = file => {
    if (!has(file)) return;
    try { return parseJsonc(workspace.readText(path.join(root, file)).text); }
    catch (error) { warnings.push(file + ' · ' + error.message); }
  };
  const plans = [];
  if (has('CMakeLists.txt')) {
    plans.push(...presetPlans(root, read));
    const folders = new Set(['build']);
    for (const dir of ['build', 'out/build', '.']) {
      let entries;
      try { entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (!entry.isDirectory() || !safeName(entry.name)) continue;
        const folder = portable(path.join(dir, entry.name));
        if (has(path.join(folder,'CMakeCache.txt'))) folders.add(folder);
      }
    }
    for (const directory of folders) {
      if (plans.some(p => p.directory === directory)) continue;
      plans.push({ id: 'cmake:' + directory, label: 'CMake · ' + directory, directory,
        configure: ['cmake','-S','.', '-B',directory], build: ['cmake','--build',directory,'--parallel',jobs] });
    }
  }
  if (has('Makefile') || has('makefile') || has('GNUmakefile')) plans.push({ id:'make', label:'Makefile', directory:'.', build:['make','-j',jobs] });
  if (has('build.ninja')) plans.push({ id:'ninja', label:'Ninja', directory:'.', build:['ninja','-j',jobs] });
  const tasks = read('.vscode/tasks.json')?.tasks;
  let preferred;
  for (const task of Array.isArray(tasks) ? tasks : []) {
    const plan = vscodePlan(root, task, plans);
    if (!plan || plans.some(item => item.id === plan.id)) continue;
    plans.push(plan);
    if (task.group?.kind === 'build' && task.group.isDefault) preferred = plan.id;
  }
  for (const plan of plans) {
    const needsConfigure = plan.configure && (!plan.directory || !has(path.join(plan.directory, 'CMakeCache.txt')));
    plan.commands = needsConfigure ? [plan.configure, plan.build] : [plan.build];
    // The cache determines whether CMake also executes a configure step.
    // Revalidate the exact command sequence displayed in the preview.
    plan.signature = JSON.stringify([root, plan.id, plan.configure, plan.commands, plan.directory]);
  }
  const profiles = launchProfiles(root, read('.vscode/launch.json'));
  for (const profile of profiles) {
    if (!plans.some(plan => plan.id === profile.task)) delete profile.task;
  }
  if (!preferred && profiles.length === 1) preferred = profiles[0].task;
  return { plans, preferred, warnings, profiles };
}

function diagnostic(line, root, directory) {
  const match = /^(.+?):(\d+)(?::(\d+))?:\s*(fatal error|error|warning|note):\s*(.*)$/i.exec(line)
    || /^(.+?)\((\d+)(?:,(\d+))?\)\s*:\s*(fatal error|error|warning)(?:\s+\w+)?:\s*(.*)$/i.exec(line);
  if (!match) return null;
  const [,file,number,column,level,message] = match;
  const candidates = [path.resolve(root,directory || '.',file), path.resolve(root,file)];
  const source = candidates.find(name => workspace.isFile(name));
  return { path: source, file, line: Number(number), column: Number(column || 1), severity: level.toLowerCase().includes('error') ? 'error' : level.toLowerCase(), message };
}

async function findArtifacts(root, plan) {
  if (!plan.directory) return [];
  const output = path.resolve(root, plan.directory);
  // Presets often share a parent (build/Debug and build/Release). Do not
  // select an image from a sibling or a nested, unrelated CMake build tree.
  return (await workspace.findElfs(output)).filter(file => {
    let folder = path.dirname(file);
    while (folder !== output) {
      if (path.basename(folder) === 'CMakeFiles' || workspace.isFile(path.join(folder, 'CMakeCache.txt'))) return false;
      folder = path.dirname(folder);
    }
    return true;
  });
}

function createBuilder(send) {
  let active;
  function cancel() {
    if (!active) return false;
    const job = active;
    job.cancelled = true;
    const child = job.child;
    if (!child?.pid || child.exitCode !== null) return true;
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/PID',String(child.pid),'/T','/F'], { windowsHide:true, stdio:'ignore' });
      killer.on('error', () => child.kill());
    } else {
      const stop = signal => { try { process.kill(-child.pid, signal); } catch { /* already stopped */ } };
      stop('SIGTERM');
      job.force = setTimeout(() => stop('SIGKILL'), 1500);
    }
    return true;
  }

  async function run(root, signature, configureOnly = false) {
    if (active) throw new Error('A build is already running');
    const plan = discover(root).plans.find(item => item.signature === signature);
    if (!plan || (configureOnly && !plan.configure)) throw new Error('Build configuration changed. Refresh the build list.');
    const job = active = { root, cancelled: false };
    const start = Date.now();
    let code = 0, pending = [], timer;
    const flush = () => {
      clearTimeout(timer);
      timer = undefined;
      if (pending.length) send('build:output', { root, lines: pending });
      pending = [];
    };
    const output = text => {
      const line = stripVTControlCharacters(text).slice(0, 8192);
      pending.push({ text: line, diagnostic: diagnostic(line, root, plan.directory) });
      if (pending.length >= 100) flush();
      else if (!timer) timer = setTimeout(flush, 40);
    };
    try {
      for (const [tool, ...args] of configureOnly ? [plan.configure] : plan.commands) {
        if (job.cancelled) break;
        output('› ' + [tool, ...args].join(' '));
        code = await new Promise((resolve, reject) => {
          const child = job.child = spawn(tool, args, {
            cwd: root, windowsHide: true, shell: false, detached: process.platform !== 'win32',
            stdio: ['ignore','pipe','pipe'], env: { ...process.env, NO_COLOR:'1', TERM:'dumb' },
          });
          for (const input of [child.stdout,child.stderr]) createInterface({ input, crlfDelay: Infinity }).on('line', output);
          child.once('error', reject);
          child.once('close', status => resolve(status ?? -1));
        });
        if (code !== 0) break;
      }
      const artifacts = code === 0 && !job.cancelled && !configureOnly ? await findArtifacts(root, plan) : [];
      const success = code === 0 && !job.cancelled;
      return { success, cancelled:job.cancelled, code, artifacts: success ? artifacts : [], duration:Date.now() - start };
    } finally {
      clearTimeout(job.force);
      flush();
      active = null;
    }
  }
  return { discover, run, cancel };
}

module.exports = { discover, createBuilder, parseJsonc, diagnostic, codeUri };
