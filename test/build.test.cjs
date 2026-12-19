'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { createBuilder, discover, parseJsonc, diagnostic, codeUri } = require('../electron/core/build.cjs');

function project(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio build '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (file, data) => {
    const name = path.join(root, file);
    fs.mkdirSync(path.dirname(name), { recursive: true });
    fs.writeFileSync(name, typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data));
    return name;
  };
  return { root, put };
}

test('JSONC leaves URLs, escaped strings and path separators intact', () => {
  assert.deepEqual(parseJsonc('\uFEFF{ // comment\n "x":"foo,]//bar", "path":"c:\\\\dir", /* block */ "m":["https://host",],}'),
    { x: 'foo,]//bar', path: 'c:\\dir', m: ['https://host'] });
});

test('discovers inherited presets and structural VS Code builds without running arbitrary tasks', t => {
  const { root, put } = project(t);
  put('CMakeLists.txt', 'message(FATAL_ERROR "must not execute")');
  put('settings/base.json', {
    include: ['../CMakePresets.json'],
    configurePresets: [{ name: 'Base', hidden: true, binaryDir: '$' + '{sourceDir}/arm/$' + '{presetName}' }],
  });
  put('CMakePresets.json', {
    include: ['settings/base.json'],
    configurePresets: [{ name: 'Debug', inherits: 'Base' }, { name: 'Outside', binaryDir: '../other' }],
    buildPresets: [{ name: 'Motor', configurePreset: 'Debug' }, { name: 'Bad', configurePreset: 'Debug', targets: ['flash'] }],
  });
  put('CMakeUserPresets.json', { configurePresets: [{ name: 'Release', inherits: 'Base' }] });
  put('.vscode/tasks.json', { tasks: [
    { label: 'Primary', type: 'process', command: 'cmake', args: ['--build','--preset','Motor'], group: { kind: 'build', isDefault: true } },
    { label: 'CMake Tools', type: 'cmake', command: 'build', preset: 'Motor', targets: ['all'] },
    { label: 'Cube', type: 'shell', command: 'cmake', args: ['--build','$' + '{workspaceFolder}/arm/Debug','--config','Debug','-j4'] },
    { label: 'Ninja', type: 'shell', command: 'ninja', options: { cwd: 'arm/Debug' }, args: ['-j','4'] },
    { label: 'Shell', type: 'shell', command: 'make && echo nope' },
    { label: 'Flash', type: 'process', command: 'cmake', args: ['--build','build','--target','flash'] },
    { label: 'Outside', type: 'process', command: 'make', args: ['-C','../other'] },
    { label: 'Substitution', command: 'make', args: ['$' + '{command:foo}'] },
    { label: 'Complex', command: 'make', dependsOn: 'another task' },
    { label: 'Clean', command: 'make', args: ['clean'] },
  ] });
  const { plans, preferred } = discover(root);
  assert.equal(preferred, 'vscode:Primary');
  assert.deepEqual(plans.map(item => item.id), ['preset:Motor', 'configure:Release','cmake:build','vscode:Primary','vscode:CMake Tools','vscode:Cube','vscode:Ninja']);
  assert.equal(plans[0].directory, 'arm/Debug');
  assert.equal(plans[1].directory, 'arm/Release');
  assert.deepEqual(plans[3].commands, [['cmake','--preset','Debug'],['cmake','--build','--preset','Motor']]);
  assert.deepEqual(plans[5].build, ['cmake','--build','arm/Debug','--config','Debug','-j4']);
  assert.deepEqual(plans[6].build, ['ninja','-C','arm/Debug','-j','4']);
  put('arm/Debug/CMakeCache.txt', '');
  assert.equal(discover(root).plans[0].commands.length, 1);
  assert.equal(fs.existsSync(path.join(root,'build')), false);
});

test('a changed or missing VS Code task cannot be executed using an old plan', async t => {
  const { root, put } = project(t);
  put('.vscode/tasks.json', { tasks: [{ label: 'test', command: 'make' }] });
  const builder = createBuilder(() => assert.fail('no output'));
  const signature = builder.discover(root).plans[0].signature;
  put('.vscode/tasks.json', { tasks: [{ label: 'test', command: 'make', args: ['all'] }] });
  await assert.rejects(builder.run(root, signature), /changed/);
  await assert.rejects(builder.run(root, JSON.stringify(['arbitrary'])), /changed/);
  put('.vscode/tasks.json', '{bad');
  assert.equal(builder.discover(root).warnings.length, 1);
  assert.equal(builder.cancel(), false);
});

test('GCC and MSVC diagnostics resolve source files and encode VS Code positions', t => {
  const { root, put } = project(t);
  const file = put('src/a #1.c', 'int a;');
  const d = diagnostic('../src/a #1.c:5:3: fatal error: missing header', root, 'build');
  assert.equal(d.path, file);
  assert.equal(d.severity, 'error');
  assert.equal(d.line, 5);
  assert.equal(d.column, 3);
  assert.match(codeUri(file, 5, 3), /^vscode:\/\/file\/.*\/src\/a%20%231\.c:5:3$/);
  assert.ok(!codeUri(root, 5).endsWith(':5'));
  assert.throws(() => codeUri('not-absolute'));
  assert.equal(diagnostic(file + '(23,9) : warning C4244: loss', root, '.').severity, 'warning');
  assert.equal(diagnostic('Linking application', root), null);
});

const tools = process.platform !== 'win32' && ['cmake','make'].every(command => spawnSync(command, ['--version']).status === 0);
test('configure, build, fail, cancel and rebuild use only the selected output tree', { skip: !tools, timeout: 25000 }, async t => {
  const { root, put } = project(t);
  const lines = [];
  const builder = createBuilder((channel, payload) => {
    assert.equal(channel, 'build:output');
    assert.equal(payload.root, root);
    lines.push(...payload.lines);
  });
  const cmake = command => put('CMakeLists.txt', 'cmake_minimum_required(VERSION 3.15)\nproject(drive NONE)\nadd_custom_target(drive ALL COMMAND "$' + '{CMAKE_COMMAND}" -E ' + command + ' VERBATIM)\n');
  const magic = Buffer.from([127,69,76,70]);
  put('input.bin', magic);
  cmake('copy "../input.bin" "drive.elf"');
  let plan = builder.discover(root).plans[0];
  const configure = await builder.run(root, plan.signature, true);
  assert.equal(configure.success, true);
  assert.deepEqual(configure.artifacts, []);
  await assert.rejects(builder.run(root, plan.signature), /changed/);
  plan = builder.discover(root).plans[0];
  put('build/Other/CMakeCache.txt', '');
  put('build/Other/wrong.elf', magic);
  put('build/CMakeFiles/compiler-test.elf', magic);
  put('build/text.out', 'not an elf');
  put('external.elf', magic);
  const result = await builder.run(root, plan.signature);
  assert.equal(result.success, true, JSON.stringify(lines));
  assert.deepEqual(result.artifacts, [path.join(root, 'build/drive.elf')]);
  cmake('false');
  await builder.run(root, plan.signature, true);
  const failure = await builder.run(root, plan.signature);
  assert.equal(failure.success, false);
  assert.deepEqual(failure.artifacts, []);
  cmake('sleep 15');
  await builder.run(root, plan.signature, true);
  const running = builder.run(root, plan.signature);
  await assert.rejects(builder.run(root, plan.signature), /already running/);
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(builder.cancel(), true);
  const cancelled = await running;
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.success, false);
  assert.deepEqual(cancelled.artifacts, []);
  cmake('echo done');
  assert.ok((await builder.run(root, plan.signature, true)).success);
  assert.equal(builder.cancel(), false);
});

test('imports static VS Code debug targets without inheriting flash, commands or external files', t => {
  const { root, put } = project(t);
  put('.vscode/tasks.json', { tasks: [{ label: 'M7', command: 'make' }] });
  put('.vscode/launch.json', { configurations: [
    { name: 'Motor', type: 'cortex-debug', device: 'STM32H723ZG', request: 'launch', interface: 'SWD',
      executable: '$' + '{workspaceFolder}/build/drive.elf', svdFile: './m7.svd', preLaunchTask: 'M7', preLaunchCommands: ['ignored'] },
    { name: 'Attach', type: 'probe-rs-debug', chip: 'STM32F407VGTx', request: 'attach', speed: 4000,
      coreConfigs: [{ coreIndex: 0, programBinary: 'debug/motor', svdFile: '../outside.svd' }], flashingConfig: { flashingEnabled: true } },
    { name: 'Second', type: 'probe-rs-debug', chip: 'X', request: 'launch', coreConfigs: [{ coreIndex: 1 }] },
    { name: 'Dynamic', type: 'cppdbg', request: 'launch', program: '$' + '{command:custom}' },
  ] });
  const { profiles } = discover(root);
  assert.deepEqual(profiles, [
    { label:'Motor', mode:'launch', chip:'STM32H723ZG', protocol:'swd', elf:path.join(root,'build/drive.elf'), svd:path.join(root,'m7.svd'), task:'vscode:M7' },
    { label:'Attach', mode:'attach', chip:'STM32F407VGTx', speedKHz:4000, elf:path.join(root,'debug/motor') },
  ]);
});
