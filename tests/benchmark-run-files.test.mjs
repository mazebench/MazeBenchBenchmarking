import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createPlaybackServer } from '../benchmarking/playback-server.mjs';
import { useExtraTool } from '../benchmarking/v1.2/condition.mjs';

async function fixture(t, mode) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'maze-files-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = 'run-2026-01-01T00-00-00-000Z-abcdef';
  const directory = path.join(root, id);
  await mkdir(directory);
  await writeFile(path.join(directory, 'run.json'), JSON.stringify({ id, tool_mode: mode, tools_enabled: false }));
  const { server } = createPlaybackServer(process.cwd(), { port: 0, recordsRoot: root, replays: {}, refreshPricing: false });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = 'http://127.0.0.1:' + server.address().port + '/api/benchmark/v1/runs/' + id + '/files?';
  const request = (query, options) => fetch(url + new URLSearchParams(query), options);
  const get = async query => {
    const response = await request(query);
    assert.equal(response.status, 200);
    return response.json();
  };
  return { directory, request, get };
}

test('notebooks follow the room, preserve corrections, and list only agent-created folders', async t => {
  const { directory, get, request } = await fixture(t, 'notes');
  const runtime = { room: { position: ['H', 'I'] } };
  const configuration = { tool_mode: 'notes' };
  const append = (text, path) => useExtraTool('maze_notes', { operation: 'append', path, text }, { directory, configuration, runtime });
  assert.deepEqual((await get()).entries, []);
  await append('one');
  runtime.room.position = ['H', 'J'];
  await append('two');
  runtime.room.position = ['H', 'I'];
  await append('three');
  await append('first', 'misc/solutions.txt');
  await append('second', 'misc/solutions.txt');
  assert.deepEqual((await get()).entries.map(e => e.name), ['misc', 'roomHxI', 'roomHxJ']);
  assert.deepEqual((await get({ folder: 'roomHxI' })).entries.map(e => e.name), ['note-1.txt', 'note-2.txt']);
  for (const [file, text] of [['roomHxI/note-2.txt', 'three'], ['roomHxJ/note-1.txt', 'two'], ['misc/solutions.txt', 'first\nsecond']])
    assert.equal((await get({ file })).text, text);
  configuration.world = 'ice-maze';
  await append('level');
  assert.equal((await get({ file: 'misc/note-1.txt' })).text, 'level');
  await assert.rejects(append('overwrite', 'roomHxI/note-1.txt'));
  await assert.rejects(append('outside', '../notes.txt'));
  await symlink(path.join(directory, 'run.json'), path.join(directory, 'notebook/misc/linked.txt'));
  await assert.rejects(append('no', 'misc/linked.txt'));
  assert.equal((await request({ file: 'misc/linked.txt' })).status, 404);
  assert.equal((await get({ file: 'roomHxI/note-1.txt' })).text, 'one');
});

test('older single-file notebooks are read-only and No Tools grants no files', async t => {
  const { directory, get, request } = await fixture(t, 'notes');
  await writeFile(path.join(directory, 'notes.txt'), 'legacy');
  assert.equal((await get()).entries[0].name, 'notes.txt');
  assert.equal((await get({ file: 'notes.txt' })).text, 'legacy');
  assert.equal((await request({ file: 'run.json' })).status, 404);
  await writeFile(path.join(directory, 'run.json'), '{"tool_mode":"off"}');
  assert.equal((await request({ file: 'notes.txt' })).status, 404);
});

for (const mode of ['python', 'any']) test(mode + ' file previews stay inside the workspace', async t => {
  const { directory, get, request } = await fixture(t, mode);
  const root = path.join(directory, 'workspace');
  await mkdir(path.join(root, 'src'), { recursive: true });
  const text = 'a'.repeat(256 * 1024 - 1) + '🧩\nprint(42)';
  await writeFile(path.join(root, 'src/code.py'), text);
  await writeFile(path.join(root, 'out.bin'), Buffer.from([0, 1, 2]));
  await writeFile(path.join(directory, 'private.txt'), 'private');
  await symlink(directory, path.join(root, 'escape'));
  await symlink(path.join(directory, 'private.txt'), path.join(root, 'soft'));
  await link(path.join(directory, 'private.txt'), path.join(root, 'hard'));
  assert.deepEqual((await get()).entries.map(e => e.name), ['src', 'out.bin']);
  assert.equal((await get({ folder: 'src' })).entries[0].name, 'code.py');
  const file = 'src/code.py', first = await get({ file });
  assert.equal(first.next, 256 * 1024 - 1);
  assert.equal(first.text + (await get({ file, offset: first.next })).text, text);
  assert.equal((await get({ file: 'out.bin' })).binary, true);
  for (const file of ['hard', 'soft', 'escape/private.txt', '../private.txt', 'src/../../private.txt', '..\\run.json', '/etc/passwd'])
    assert.equal((await request({ file })).status, 404, file);
  assert.equal((await request({ folder: 'escape' })).status, 404);
  assert.equal((await request({ file }, { method: 'POST' })).status, 405);
  assert.equal((await request({ file }, { headers: { Origin: 'https://example.org' } })).status, 403);
  assert.equal(await readFile(path.join(directory, 'private.txt'), 'utf8'), 'private');
});
