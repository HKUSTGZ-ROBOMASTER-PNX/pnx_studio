import test from 'node:test';
import assert from 'node:assert/strict';
import { catalogIndex, parseVariableList, resolveVariableList, scalarMembers, searchCatalog } from '../renderer/js/lib/variables.js';

const scalar = (expression, address = 0) => ({
  id: 'dwarf:' + expression, name: expression.split('.').pop(), expression, address, byteWidth: 4,
});
const x = scalar('drive.x'), y = scalar('drive.y');
const drive = { id: 'drive', expression: 'drive', children: [x, y] };
const speed = scalar('axis.speed'), other = scalar('motor.speed');
const pointer = { ...scalar('imu.angle'), address: undefined, pointerAddress: 32 };
const catalog = [drive, speed, other, pointer, { ...scalar('invalid'), byteWidth: 3 }];

test('catalog search indexes address zero, pointers, nested and multi-word names', () => {
  assert.strictEqual(catalogIndex(catalog), catalogIndex(catalog));
  assert.notStrictEqual(catalogIndex(catalog), catalogIndex(catalog.slice()));
  assert.deepEqual(searchCatalog(catalog, 'SpEed AX'), [speed]);
  assert.deepEqual(searchCatalog(catalog, 'DRIVE'), [x,y]);
  assert.deepEqual(searchCatalog(catalog, 'drive', 1, { aggregates: true }), [drive]);
  assert.deepEqual(searchCatalog(catalog, 'imu'), [pointer]);
  assert.deepEqual(scalarMembers([x, drive, y, catalog.at(-1), undefined]), [x,y]);
});

test('name import supports pasted lists, CSV, high-speed CSV and explicit JSON', () => {
  const names = ['drive.x','axis.speed'];
  assert.deepEqual(parseVariableList('drive.x \t axis.speed；drive.y，imu.angle\n'), [...names, 'drive.y','imu.angle']);
  assert.deepEqual(parseVariableList('﻿time_s,"drive.x","axis.speed"\n0,1,2\n'), names);
  assert.deepEqual(parseVariableList('"时间_ms"\tdrive.x\taxis.speed\n42\t1\t2'), names);
  assert.deepEqual(parseVariableList('time_s,sequence,timestamp_cycles,drive.x,axis.speed\n1,1,12,3,4'), names);
  assert.deepEqual(parseVariableList('name,unit\n"drive.x",rad\naxis.speed,m/s'), names);
  assert.deepEqual(parseVariableList('time_ms;"std::array<T, 2>.x";"quoted""name"'), ['std::array<T, 2>.x','quoted"name']);
  assert.deepEqual(parseVariableList('std::pair<A, B>.x,drive.x'), ['std::pair<A, B>.x','drive.x']);
  assert.deepEqual(parseVariableList(JSON.stringify(names)), names);
  assert.throws(() => parseVariableList('[1]'), /variable names/);
});

test('bounded catalog searches retain stable prefix, suffix, substring and multi-word priority', () => {
  const names = ['x.imu.y','x.imu','imu.long','imu','imu.x','imu.z','x.imu.z','imu.axis.z','y.imu'];
  const items = names.map(name => scalar(name));
  const expected = ['imu','imu.x','imu.z','imu.long','imu.axis.z','x.imu','y.imu','x.imu.y','x.imu.z'];
  for (const limit of [0, 1, 2, 4, 6, 8, 100, Infinity]) {
    assert.deepEqual(searchCatalog(items, 'IMU', limit).map(item => item.expression), expected.slice(0, limit));
  }
  assert.deepEqual(searchCatalog(items, 'z imu', 2), [items[5], items[6]]);
  assert.deepEqual(searchCatalog(items, '', 2), items.slice(0, 2));
  assert.deepEqual(searchCatalog(items, '', 0), []);
});

test('importing a structure flattens plots but preserves groups and skips ambiguous matches', () => {
  assert.deepEqual(resolveVariableList(catalog, ['drive','x',x.id,'missing','speed','angle','speed']),
    { items: [x, y, pointer], missing: ['missing','speed'] });
  assert.deepEqual(resolveVariableList(catalog, ['drive','drive'], { aggregates: true }), { items: [drive], missing: [] });
  assert.deepEqual(resolveVariableList([other], ['speed']), { items: [other], missing: [] });
});
