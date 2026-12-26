import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { encodeVoxelRoom, V2_WORLD_FORMAT } from '../render/v1/voxel-world-v2.mjs';
import { startReviewServer } from '../scripts/review-solutions.mjs';

const root = resolve(import.meta.dirname, '..');
const levels = '/level-data/v2/main-world/';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'mazebench-review-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const blocks = ['floor', 'player', 'goal'].map(id => ({ id, roleId: id, visual: { kind: id === 'floor' ? 'floor' : 'cube' } }));
  const manifest = { storageFormat: V2_WORLD_FORMAT, rooms: { 'room.json': ['H', 'I'] }, blocks };
  const room = encodeVoxelRoom({ width: 3, height: 1, objects: [
    ...[0, 1, 2].map(x => ({ x, y: 0, z: 0, blockId: 'floor' })),
    { x: 0, y: 0, z: 0, blockId: 'player' }, { x: 1, y: 0, z: 0, blockId: 'goal' }
  ] });
  const data = join(dir, 'private.json');
  await writeFile(data, JSON.stringify({ runs: ['private'] }));
  await writeFile(join(dir, 'world.json'), JSON.stringify(manifest));
  await writeFile(join(dir, 'room.json'), JSON.stringify(room));
  return { dir, data, room, manifest };
}

async function open(t, ...args) {
  const server = await startReviewServer(['--port', '0', ...args]);
  t.after(() => new Promise(resolve => server.close(resolve)));
  assert.equal(server.address().address, '127.0.0.1');
  return 'http://127.0.0.1:' + server.address().port;
}

test('a saved review reopens with matching levels and keeps its original input snapshot', async t => {
  const { dir, room } = await fixture(t);
  const input = join(dir, 'solution.json'), saved = join(dir, 'saved.json');
  await writeFile(input, JSON.stringify({ start: 'HxI', moves: 'R' }));
  await assert.rejects(startReviewServer(['--port', '0', '--save', input, input]), /separate/);
  await writeFile(saved, 'older cache');
  const first = await open(t, '--world', dir, '--save', saved, input);
  if (process.platform !== 'win32') assert.equal((await stat(saved)).mode & 0o077, 0);
  const result = JSON.parse(await readFile(saved, 'utf8'));
  assert.equal(result.runs[0].goals.length, 1);
  assert.deepEqual(await (await fetch(first + '/review.json')).json(), result);
  const second = await open(t, '--world', dir, '--data', saved);
  assert.deepEqual(await (await fetch(second + '/review.json')).json(), result);
  const wasm = join(dir, 'different.wasm');
  await writeFile(wasm, 'different');
  await assert.rejects(startReviewServer(['--port', '0', '--world', dir, '--wasm', wasm, '--data', saved]), /matching/);
  await writeFile(join(dir, 'room.json'), '{}');
  assert.deepEqual(await (await fetch(second + levels + 'room.json')).json(), room);
  await assert.rejects(startReviewServer(['--port', '0', '--world', dir, '--data', saved]), /matching/);
});

test('verified paths are optional, pinned to the world and WASM, and served from the initial snapshot', async t => {
  const { dir } = await fixture(t);
  const input = join(dir, 'walk.json'), paths = join(dir, 'paths.json');
  await writeFile(input, JSON.stringify({ start: 'HxI', moves: 'R' }));
  const first = await open(t, '--world', dir, input);
  assert.equal((await fetch(first + '/room-paths.json')).status, 404);
  const { worldSha256, wasmSha256 } = await (await fetch(first + '/review.json')).json();
  const report = { format: 'mazebench-room-paths-v1', rooms: { HxI: [] }, worldSha256, wasmSha256 };
  const args = ['--world', dir, '--paths', paths, input];
  await writeFile(paths, JSON.stringify(report));
  const server = await open(t, ...args);
  assert.equal((await (await fetch(server + '/review.json')).json()).hasPaths, true);
  for (const key of ['wasmSha256', 'worldSha256', 'format']) {
    await writeFile(paths, JSON.stringify({ ...report, [key]: 'different' }));
    await assert.rejects(startReviewServer(['--port', '0', ...args]), /same world and engine/);
  }
  assert.deepEqual(await (await fetch(server + '/room-paths.json')).json(), report);
});

test('only local, same-origin readers can reach the report and the selected replay assets', async t => {
  const { dir, data } = await fixture(t);
  const wasm = join(dir, 'selected.wasm');
  await writeFile(wasm, 'test binary');
  const base = await open(t, '--world', dir, '--wasm', wasm, '--data', data);
  const redirect = await fetch(base + '/?room=HxI&visit=3', { redirect: 'manual' });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get('location'), '/replays/v1/review/?room=HxI&visit=3');
  const index = await fetch(base + redirect.headers.get('location'));
  assert.equal(index.status, 200);
  assert.match(index.headers.get('content-type'), /^text\/html/);
  assert.match(index.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  const report = await fetch(base + '/review.json', { headers: { Origin: base, 'Sec-Fetch-Site': 'same-origin' } });
  assert.deepEqual(await report.json(), { runs: ['private'] });
  assert.equal(report.headers.get('cache-control'), 'no-store');
  assert.equal(report.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.equal(report.headers.get('access-control-allow-origin'), null);
  for (const headers of [{ Origin: 'null' }, { Origin: 'https://example.com' }, { 'Sec-Fetch-Site': 'cross-site' },
    { 'Sec-Fetch-Site': 'same-site' }, { Referer: 'https://example.com/' }]) {
    assert.equal((await fetch(base + '/review.json', { headers })).status, 403);
  }
  const spoof = await new Promise((resolve, reject) => {
    request(base + '/review.json', { headers: { Host: 'example.com' } }, response => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject).end();
  });
  assert.equal(spoof, 403);
  assert.equal((await fetch(base + '/review.json', { method: 'POST' })).status, 405);
  for (const path of ['/scripts/review-solutions.mjs', '/package.json', levels + 'private.json',
    '/replays/v1/review/%2e%2e%2fprivate.json', '/.git/config', '/apps/web/public/physics/voxel_physics.wasm']) {
    assert.equal((await fetch(base + path)).status, 404, path);
  }
  for (const path of ['/review-engine.wasm', '/engine/current/voxel_physics.wasm']) {
    const response = await fetch(base + path);
    assert.equal(response.headers.get('content-type'), 'application/wasm');
    assert.equal(await response.text(), 'test binary');
  }
  for (const path of ['/render/v1/assets_3d/gem.glb', '/ui/fonts/mazebench-ascii.woff',
    '/render/v1/visual-effects.css', '/replays/v1/review/styles.css']) {
    assert.equal((await fetch(base + path, { method: 'HEAD' })).status, 200, path);
  }
  // A new import in the movie player must also be on the server allowlist.
  const modules = new Set(['/replays/v1/review/main.mjs', '/replays/v1/review/guide.mjs', '/replays/v1/review/worker.mjs']);
  for (const path of modules) {
    const response = await fetch(base + path);
    assert.equal(response.status, 200, path);
    const imports = /(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|new URL\(\s*)["'](\.[^"']+\.m?js)["']/g;
    for (const [, specifier] of (await response.text()).matchAll(imports)) {
      modules.add(new URL(specifier, response.url).pathname);
    }
  }
});

test('the saved-room check is opt-in, read-only, limited to the recorded runs and bound to their digests', async t => {
  const { dir } = await fixture(t);
  const file = join(dir, 'short.json');
  await writeFile(file, JSON.stringify({ start: 'HxI', moves: 'R' }));
  const route = '/check-saved/HxI/1.json';
  const plain = await open(t, '--guide', file, file);
  const redirect = await fetch(plain + '/?room=HxI', { redirect: 'manual' });
  assert.equal(redirect.headers.get('location'), '/replays/v1/review/guide.html?room=HxI');
  assert.equal((await fetch(plain + route)).status, 404);
  const base = await open(t, '--check-saved', file, file);
  const report = await (await fetch(base + '/review.json')).json();
  assert.equal(report.canCheckSaved, true);
  for (const suffix of ['HxI/0', 'HxI/9', 'ZxR/1', 'HxI/input']) {
    assert.equal((await fetch(base + '/check-saved/' + suffix + '.json')).status, 404);
  }
  assert.equal((await fetch(base + route, { method: 'POST' })).status, 405);
  assert.equal((await fetch(base + route, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  const result = await (await fetch(base + route)).json();
  assert.equal(result.left.sha256, report.runs[0].sha256);
  assert.equal(result.right.sha256, report.runs[1].sha256);
  assert.equal(result.left.visits[0].tested, 1);
  assert.equal(result.left.visits[0].objectiveReached, true);
  assert.equal(result.replayPhysics, undefined);
  assert.deepEqual(result.left, result.right);
  assert.deepEqual(await (await fetch(base + '/review.json')).json(), report);
});

test('a saved layout can be tested against both the running and recorded physics', async t => {
  const { dir } = await fixture(t);
  const file = join(dir, 'short.json'), wasm = join(dir, 'replay.wasm');
  await writeFile(file, JSON.stringify({ start: 'HxI', moves: 'R' }));
  // Give the same ABI a distinct digest with an empty custom section named x.
  const current = await readFile(join(root, 'engine/current/voxel_physics.wasm'));
  await writeFile(wasm, Buffer.concat([current, Buffer.from([0, 2, 1, 120])]));
  const base = await open(t, '--check-saved', '--wasm', wasm, file, file);
  const report = await (await fetch(base + '/review.json')).json();
  const result = await (await fetch(base + '/check-saved/HxI/1.json')).json();
  assert.notEqual(result.engine, report.wasmSha256);
  assert.equal(result.replayPhysics.engine, report.wasmSha256);
  assert.deepEqual(result.left, result.replayPhysics.left);
  assert.deepEqual(result.right, result.replayPhysics.right);
});

test('saving a review cannot replace its level, cached report, canonical input or clips', async t => {
  const { dir, data, room } = await fixture(t);
  const start = (...args) => startReviewServer(['--port', '0', '--world', dir, '--data', data, ...args]);
  for (const target of [data, join(dir, 'room.json'), join(dir, 'world.json')]) {
    await assert.rejects(start('--save', target), /separate/);
  }
  const inputs = ['--canonical-revision', '1234567', '--canonical-data', 'old.json',
    '--checks', 'changes.json', '--clips', 'retry.json'];
  for (const target of ['old.json', 'changes.json', 'retry.json']) {
    await assert.rejects(start(...inputs, '--save', target), /separate/);
  }
  await assert.rejects(start('--clips', 'alone.json'), /review-solutions/);
  await assert.rejects(start('--audit-canonical'), /review-solutions/);
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'room.json'))), room);
});

test('invalid revisions, path escapes and symlinks cannot name arbitrary files', async t => {
  const { dir, data, manifest } = await fixture(t);
  const start = (...args) => startReviewServer(['--port', '0', '--data', data, ...args]);
  for (const revision of ['HEAD', 'abc1234^', '--help', '../other']) {
    await assert.rejects(start('--revision', revision));
  }
  await assert.rejects(start('--world', dir, '--revision', 'abcdef0'));
  manifest.rooms = { '../private.json': ['H', 'I'] };
  await writeFile(join(dir, 'world.json'), JSON.stringify(manifest));
  await assert.rejects(start('--world', dir), /filename/);
  manifest.rooms = { 'link.json': ['H', 'I'] };
  await writeFile(join(dir, 'world.json'), JSON.stringify(manifest));
  await symlink(data, join(dir, 'link.json'));
  await assert.rejects(start('--world', dir), /regular/);
});

test('a Git revision serves its own manifest, rooms and physics without switching branches', async t => {
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  let revision;
  try { revision = git('rev-parse', '--verify', 'HEAD').toString().trim(); }
  catch { return t.skip('No local Git history'); }
  const { data } = await fixture(t);
  const base = await open(t, '--revision', revision.slice(0, 10), '--data', data);
  const original = path => git('show', revision + ':' + path.slice(1));
  const manifest = original(levels + 'world.json');
  const bytes = async path => Buffer.from(await (await fetch(base + path)).arrayBuffer());
  assert.deepEqual(await bytes(levels + 'world.json'), manifest);
  const room = levels + Object.keys(JSON.parse(manifest).rooms)[0];
  assert.deepEqual(await bytes(room), original(room));
  assert.deepEqual(await bytes('/review-engine.wasm'), original('/apps/web/public/physics/voxel_physics.wasm'));
});
