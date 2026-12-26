import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildRuntimeRelease } from '../benchmarking/runtime-release-store.mjs';
import { ACTION_LOG, actionAt, actionBoard, appendAction, createReplayUndo, finishActions, recordAction } from '../benchmarking/storage/action-log.mjs';
import { verifyJournal, readJournalSummary } from '../benchmarking/storage/journal.mjs';
import { readCheckpointJson } from '../benchmarking/v1/checkpoint-json.mjs';
import { readJournalReplayHistory } from '../benchmarking/journal-replay-history.mjs';
import { indexReplay, readReplayWindow } from '../benchmarking/replay-window-index.mjs';
import { openAsciiReplay } from '../benchmarking/ascii-replay-source.mjs';
import { PlaybackReplay } from '../benchmarking/playback-replay.mjs';
import { replayAscii } from '../benchmarking/ui/replay-ascii.mjs';
import { unpackTimeline } from '../replays/v1/movie.mjs';
import { createPlaybackServer } from '../benchmarking/playback-server.mjs';
import { exportBenchmarkActions } from '../benchmarking/action-export.mjs';
import { replayBenchmarkActions } from '../scripts/replay-benchmark-actions.mjs';
import { encodeVoxelRoom } from '../render/v1/voxel-world-v2.mjs';

const root = path.resolve(import.meta.dirname, '..');
const level = (start, gem) => JSON.stringify(encodeVoxelRoom({
  width: 16, height: 16,
  objects: [
    ...Array.from({ length: 256 }, (_, i) => ({ blockId: 'floor', x: i % 16, y: Math.floor(i / 16), z: 0 })),
    { blockId: 'player', x: start, y: 1, z: 0 },
    ...(gem ? [{ blockId: 'gem', x: gem, y: 1, z: 0 }] : [])
  ]
}));

// A private, disposable installation. No model calls or edits to real levels.
async function fixture(t, { update = true, vision = false, incremental = true } = {}) {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'maze-action-log-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const registryPath = path.join(temp, 'versions.mjs');
  await copyFile(path.join(root, 'benchmarking/version-registry.mjs'), registryPath);
  const { root: project } = await buildRuntimeRelease(root, { installRoot: temp, registryPath });
  const load = file => import(path.join(project, 'benchmarking', file + '.mjs'));
  const { createRunIntegrity } = await load('v1/integrity');
  const { BenchmarkGameRuntime, expandBenchmarkSequence: expand } = await load('v1/runtime');
  const Runtime = vision ? (await load('vision/runtime')).VisionRuntime : BenchmarkGameRuntime;
  const { gameCall } = await load('v1/projection');
  const { publishRoomRevision, LIVE_WORLD_POLICY } = await load('storage/live-world');
  const directory = path.join(temp, 'run-2026-12-21T01-02-03-400Z-123abc');
  await mkdir(directory);
  const configuration = {
    world: 'main-world', observation_mode: vision ? 'vision' : 'ascii', start_room: 'HxI',
    tools_enabled: false, protocol_version: 'v1.2', tool_mode: 'off',
    world_updates: LIVE_WORLD_POLICY, storage_format: 'incremental-v1'
  };
  const integrity = await createRunIntegrity(project, directory, configuration);
  await writeFile(path.join(directory, 'run.json'), JSON.stringify({ ...configuration, integrity }));
  const { rooms, blocks } = JSON.parse(await readFile(path.join(project, 'level-data/v2/main-world/world.json')));
  const file = label => Object.keys(rooms).find(name => rooms[name].join('x') === label);
  const edit = (label, start, gem) => publishRoomRevision(directory, file(label), level(start, gem), blocks);
  if (update) {
    await edit('HxI', 15);
    await edit('IxI', 2, 1);
  }
  const game = await Runtime.create(project, directory, { actionLimit: null, incremental });
  const open = () => Runtime.open(project, directory);
  const call = (runtime, name, input) => gameCall({ runtime, directory, configuration, expand }, name, input);
  return { project, directory, game, open, call, edit, file, installRoot: temp };
}

test('new Main World journals keep exact submissions, portals, gem credits and original frames through revisions', async t => {
  const { project, directory, game, open, call, edit, file } = await fixture(t);
  const player = new PlaybackReplay(project);
  t.after(() => player.close());
  const stale = await open();
  const rejected = () => call(game, 'maze_action', { action: 'room IxI' });
  await call(game, 'maze_action', { action: 'R' });
  await assert.rejects(rejected(), /locked/);
  assert.deepEqual((await open()).internal.submittedCommands, 'R');
  assert.equal(game.internal.actionCount, 1);
  assert.equal(game.internal.visitedRooms.length, 2);
  assert.equal(Object.keys(game.internal.unlockedPortals).length, 1);
  await assert.rejects(stale.apply('left'), /Another writer/);
  const moves = ['right', 'right', 'undo', 'reset', 'room HxI', 'room IxI'];
  await call(game, 'maze_sequence', { actions: moves });
  const oldHead = verifyJournal(directory);
  const playbackBefore = await game.readRecord('move_history/move_3/frame_0001.txt');
  const priorSummary = await readJournalSummary(directory, oldHead);
  assert.equal(priorSummary.gems_collected, 1);
  assert.equal(priorSummary.actions[2].portalUnlocked, 'IxI');
  assert.deepEqual(await readJournalReplayHistory(directory).then(v => v.actions), game.internal.actions);
  const resumed = await open();
  assert.deepEqual(resumed.internal, game.internal);
  assert.deepEqual(resumed.summary(), priorSummary);
  assert.equal(resumed.internal.unlockedPortals[file('IxI')], '2,1,0');
  assert.equal(resumed.internal.submissionStart, 1);
  assert.deepEqual(resumed.internal.submittedCommands, moves);

  await edit('IxI', 3, 1);
  const updated = await call(resumed, 'maze_observe', {});
  assert.equal(JSON.parse(updated.content[0].text).portal_unlocked, false);
  await assert.rejects(resumed.apply('room IxI'), /locked/);
  assert.equal(resumed.room.portal.x, 2);
  assert.equal(resumed.portalStatus().portal_unlocked, false);
  assert.deepEqual(resumed.portalStatus().unlocked_rooms, ['HxI']);
  // On the pinned old board x3 is still plain floor.
  await resumed.apply('right');
  assert.equal(resumed.portalStatus().portal_unlocked, false);
  await resumed.apply('left');
  await resumed.apply('room HxI');
  await assert.rejects(resumed.apply('room IxI'), /locked/);
  await call(resumed, 'maze_sequence', { sequence: 'rrrr' });
  assert.equal(resumed.internal.unlockedPortals[file('IxI')], '3,1,0');
  const reopened = await open();
  assert.deepEqual(reopened.internal, resumed.internal);
  assert.deepEqual(await reopened.readRecord('move_history/move_3/frame_0001.txt'), playbackBefore);
  assert.deepEqual(await readCheckpointJson(directory, 'summary.json'), resumed.summary());
  assert.deepEqual(await readJournalSummary(directory, oldHead), priorSummary);
  for (const playback of [await player.movie(directory), await player.chunk(directory, { window: 'live' })]) {
    assert.equal(playback.action_count, reopened.internal.actionCount);
    assert.deepEqual(playback.world.rooms.find(r => r.fileName === file('HxI')).portal, { x: 15, y: 1, z: 0 });
    assert.deepEqual(playback.world.rooms.find(r => r.fileName === file('IxI')).portal, { x: 2, y: 1, z: 0 });
    const world = { ...playback.world, blockDefinitions: reopened.assets.definitions };
    const last = playback.movie.clips.at(-1);
    const room = unpackTimeline(playback.movie, last, world).rooms.find(r => r.fileName === file('IxI'));
    assert.deepEqual(room.portal, { x: 3, y: 1, z: 0 });
    for (const clip of playback.movie.clips.slice(-4)) {
      const actual = await replayAscii(playback.movie, world, clip, clip.duration);
      const { content } = await reopened.readRecord('move_history/move_' + clip.move + '.txt');
      assert.equal(actual.text, content.slice(content.indexOf('\n') + 1, -1));
    }
  }
  const head = verifyJournal(directory, { full: true });
  assert.equal(head.encoding, ACTION_LOG);
  const log = path.join(directory, 'journal', head.generation, 'entries.jsonl');
  const lines = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(lines.filter(e => 'submission' in e.move).map(e => e.move.submission), ['R', moves, 'rrrr']);
  assert.ok(lines.every(e => !('state' in e) && !('summary' in e) && !('frames' in e.move)));
  assert.equal(lines.length, head.summary.action_count);
  assert.equal((await stat(log)).size, head.bytes);
  const exported = await exportBenchmarkActions(project, directory);
  assert.equal(exported.world_revision, head.summary.world_revision);
  await assert.rejects(replayBenchmarkActions(exported, { installRoot: path.dirname(project) }), /original run/);
  const verified = await replayBenchmarkActions(exported, { installRoot: path.dirname(project), runDirectory: directory });
  assert.equal(verified.commands, lines.length);
  assert.equal(verified.gems, 1);
  await assert.rejects(replayBenchmarkActions({ ...exported, final_world_sha256: '0'.repeat(64) },
    { installRoot: path.dirname(project), runDirectory: directory }), /different engine or world/);

  // Undo the four steps to the new portal and the preceding room command.
  // Touching x2 on that restored board must not revoke access to x3.
  for (let i = 0; i < 5; i++) await reopened.apply('undo');
  assert.equal(reopened.room.portal.x, 2);
  assert.equal(reopened.portalStatus().portal_unlocked, true);
  await reopened.apply('right');
  const obsolete = await reopened.apply('left');
  assert.equal(obsolete.action.portalUnlocked, undefined);
  const restored = await open();
  assert.equal(restored.internal.unlockedPortals[file('IxI')], '3,1,0');
  await restored.apply('room IxI');
  assert.equal(restored.room.portal.x, 3);
  assert.deepEqual((await open()).internal, restored.internal);
});

test('the installed MCP preserves portal access across restarts, undo and reset', async t => {
  const { project, directory, open, file } = await fixture(t);
  const client = requests => {
    const input = requests.map(([name, args], id) => JSON.stringify({
      jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args }
    })).join('\n') + '\n';
    const child = spawnSync(process.execPath, [path.join(project, 'benchmarking/v1/mcp-server.mjs')], {
      input, encoding: 'utf8', timeout: 30000, env: {
        MAZEBENCH_PROJECT_ROOT: project, MAZEBENCH_RUN_DIRECTORY: directory,
        MAZEBENCH_CAPABILITY_POLICY: 'os-isolated-v4', MAZEBENCH_PYTHON_ENABLED: '0'
      }
    });
    assert.equal(child.status, 0, child.stderr);
    return child.stdout.trim().split('\n').map(line => JSON.parse(line).result);
  };
  const action = action => ['maze_action', { action }];
  const status = result => JSON.parse(result.content[0].text);
  const [arrived, denied, raw] = client([action('R'), action('room IxI'), ['maze_observe', { submission: true }]]);
  assert.deepEqual(status(arrived), { room: 'IxI', gems_collected: '0/100', dead: false, portal_unlocked: false });
  assert.equal(denied.isError, true);
  assert.equal(raw.content[0].text, 'R');
  for (const result of client([['maze_sequence', { sequence: 'RR' }], action('undo'), action('reset')])) {
    assert.deepEqual(status(result), { room: 'IxI', gems_collected: '1/100', dead: false, portal_unlocked: true });
  }
  const [origin, jump] = client([action('room HxI'), action('room IxI')]);
  assert.equal(status(origin).room, 'HxI');
  assert.equal(status(jump).room, 'IxI');
  const resumed = await open();
  assert.equal(resumed.internal.unlockedPortals[file('IxI')], '2,1,0');
  assert.deepEqual(resumed.portalStatus().unlocked_rooms, ['HxI', 'IxI']);

  const rawSequence = 'L' + ' '.repeat(127999);
  const [accepted, invalid, oversized] = client([
    ['maze_sequence', { sequence: rawSequence }],
    ['maze_sequence', { sequence: 'x'.repeat(128000) }],
    ['maze_observe', { step: 'x'.repeat(150000) }]
  ]);
  assert.ok(!accepted.isError);
  assert.ok(invalid.isError && oversized.isError);
  assert.equal((await open()).internal.submittedCommands, rawSequence);
  const activity = await readFile(path.join(directory, 'tool-activity.jsonl'), 'utf8');
  const audit = activity.trim().split('\n').slice(-6).map(line => JSON.parse(line));
  assert.ok(Buffer.byteLength(activity) < 16000);
  assert.equal(audit[0].input_bytes, Buffer.byteLength(JSON.stringify({ sequence: rawSequence })));
  assert.match(audit[0].input_sha256, /^[0-9a-f]{64}$/);
  assert.equal(audit[0].input_sha256, audit[1].input_sha256);
  assert.match(audit[3].error_sha256, /^[0-9a-f]{64}$/);
});

test('windowed replay preserves empty-stack undo before and after a room crossing', async t => {
  const { project, directory, game } = await fixture(t);
  await game.applySequence(['undo', 'right', 'undo', 'undo']);
  const index = await indexReplay(directory, verifyJournal(directory));
  const window = await readReplayWindow(directory, index, 0);
  assert.deepEqual([...window.undos.keys()], [3]);
  const metadata = JSON.parse(await readFile(path.join(directory, 'run.json')));
  const replay = await openAsciiReplay(project, directory, metadata, window);
  for (const expected of game.internal.actions) {
    await replay.readMove(expected.index);
    const actual = replay.runtime.internal.actions.at(-1);
    assert.equal(actual.stateChanged, expected.stateChanged);
    assert.equal(actual.roomAfter, expected.roomAfter);
  }
});

test('downloaded actions replay offline on the exact installation and omit private run data', async t => {
  const { project, directory, game, call, installRoot } = await fixture(t, { update: false });
  const commands = ['right', 'up', 'undo', 'camera right', 'down', 'reset', 'room HxI'];
  await call(game, 'maze_sequence', { actions: commands });
  const before = verifyJournal(directory);
  const { server } = createPlaybackServer(project, { port: 0, recordsRoot: installRoot, replays: {} });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/api/benchmark/playback/runs/${path.basename(directory)}/actions`;
  const response = await fetch(url);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-disposition'), /-actions.json/);
  const saved = await response.json();
  assert.deepEqual(saved.commands, commands);
  for (const key of ['engine_sha256', 'world_sha256', 'runtime_sha256', 'release']) assert.match(saved[key], /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(saved), /workspace|prompt|integrity-key|\/Users\/|objects|frame|projection/);
  assert.deepEqual(await replayBenchmarkActions(saved, { installRoot }), { commands: commands.length, room: 'HxI', gems: 0 });
  await assert.rejects(replayBenchmarkActions({ ...saved, release: [saved.release] }, { installRoot }), /Expected/);
  await assert.rejects(replayBenchmarkActions({ ...saved, release: '0'.repeat(64) }, { installRoot }), /installation/);
  await assert.rejects(replayBenchmarkActions({ ...saved, world_sha256: '0'.repeat(64) }, { installRoot }), /engine and world/);
  await assert.rejects(replayBenchmarkActions({ ...saved, engine_sha256: '0'.repeat(64) }, { installRoot }), /engine and world/);
  await assert.rejects(replayBenchmarkActions({ ...saved, protocol: null }, { installRoot }), /engine and world/);
  await assert.rejects(replayBenchmarkActions({ ...saved, version: '1.1.987654' }, { installRoot }), /diverged/);
  await assert.rejects(replayBenchmarkActions({ ...saved, camera: { yaw: 0, pitch: 2 } }, { installRoot }), /diverged/);
  await assert.rejects(replayBenchmarkActions({ ...saved, commands: ['left', ...commands.slice(1)] }, { installRoot }), /diverged/);
  assert.equal(verifyJournal(directory).hmac, before.hmac);
  assert.equal((await fetch(url, { method: 'POST' })).status, 405);
  const file = path.join(directory, 'journal', before.generation, 'entries.jsonl');
  await writeFile(file, (await readFile(file, 'utf8')).replace('"action":"right"', '"action":"wrong"'));
  assert.equal((await fetch(url)).status, 400);
});

test('a converted baseline replays the starting revision even after another edit', async t => {
  const { project, directory, game, installRoot, edit, file } = await fixture(t, { incremental: false });
  // Start at x15, then edit the authored room while the original visit stays active.
  await edit('HxI', 8);
  await game.applySequence(['right', 'right']);
  assert.equal(game.internal.gemsCollected.length, 1);
  await game.enableIncremental();
  const exported = await exportBenchmarkActions(project, directory);
  assert.deepEqual(await replayBenchmarkActions(exported, { installRoot, runDirectory: directory }),
    { commands: 2, gems: 1, room: 'IxI' });
  const player = new PlaybackReplay(project);
  t.after(() => player.close());
  const { world } = await player.movie(directory);
  assert.equal(world.rooms.find(room => room.fileName === file('HxI')).portal.x, 15);
});

test('a portal release rejects a legacy checkpoint and an unknown journal encoding', async t => {
  const { project, directory, game, installRoot } = await fixture(t, { update: false });
  const { BenchmarkGameRuntime: Legacy } = await import('../benchmarking/v1/runtime.mjs');
  const older = path.join(installRoot, 'older');
  await Legacy.create(root, older);
  await assert.rejects(game.constructor.open(project, older), /original benchmark runtime/);
  const head = verifyJournal(directory);
  await writeFile(path.join(directory, 'checkpoint.json'), JSON.stringify({ ...head, encoding: 'future-format' }));
  assert.throws(() => verifyJournal(directory), /Unsupported checkpoint encoding/);
});

test('resumes and exports retain moves predating a migrated journal baseline', async t => {
  const { project, directory, game, installRoot, open } = await fixture(t, { update: false, incremental: false });
  await game.apply('left');
  await game.enableIncremental();
  assert.equal(verifyJournal(directory).revision, 0);
  const exported = await exportBenchmarkActions(project, directory);
  assert.deepEqual(exported.commands, ['left']);
  assert.equal((await replayBenchmarkActions(exported, { installRoot })).commands, 1);
  const resumed = await open();
  await resumed.apply('right');
  await resumed.apply('undo');
  const again = await open();
  assert.deepEqual(again.internal, resumed.internal);
  assert.equal(verifyJournal(directory).encoding, undefined);
  for (const move of again.internal.actions) await again.readRecord(move.animation.index_record);
  const extended = await exportBenchmarkActions(project, directory);
  assert.deepEqual(extended.commands, ['left', 'right', 'undo']);
  assert.equal((await replayBenchmarkActions(extended, { installRoot })).commands, 3);
});

test('Vision replays preserve the initial camera and portal without writing per-action scenes', async t => {
  const { project, directory, game, open, installRoot } = await fixture(t, { update: false, vision: true });
  const initial = await exportBenchmarkActions(project, directory);
  assert.deepEqual(initial.commands, []);
  assert.deepEqual(initial.camera, { yaw: 0, pitch: 2 });
  await replayBenchmarkActions(initial, { installRoot });
  const commands = ['camera right', 'right', 'undo', 'room HxI'];
  await game.applySequence(commands);
  const runtime = await open();
  const { frame } = await runtime.readRecord('move_history/move_1/frame_0000.png');
  assert.deepEqual(frame.camera, initial.camera);
  assert.deepEqual(frame.room.portal, game.room.portal);
  assert.ok(frame.room.portal);
  await assert.rejects(stat(path.join(directory, 'vision-source/move_1')), { code: 'ENOENT' });
  const result = await exportBenchmarkActions(project, directory);
  assert.deepEqual(result.commands, commands);
  assert.deepEqual(await replayBenchmarkActions(result, { installRoot }), { commands: commands.length, room: 'HxI', gems: 0 });
});

test('a partial sequence recovers the last accepted action and never publishes an uncommitted tail', async t => {
  const { game, open, call, directory } = await fixture(t);
  const commit = game.journal.commit.bind(game.journal);
  game.journal.commit = (s, summary, display, options) => commit(s, summary, display, {
    ...options,
    onPhase(phase) {
      if (phase === 'append' && s.actionCount === 3) throw new Error('simulated interruption');
    }
  });
  const sequence = 'RR' + ' '.repeat(100000) + 'RR';
  await assert.rejects(call(game, 'maze_sequence', { sequence }), /simulated interruption/);
  await assert.rejects(game.renderObservation(), /simulated interruption/);
  const head = verifyJournal(directory, { full: true });
  const journal = path.join(directory, 'journal', head.generation, 'entries.jsonl');
  assert.ok((await stat(journal)).size > head.bytes);
  const resumed = await open();
  assert.equal(resumed.internal.actionCount, 2);
  assert.equal(resumed.internal.submittedCommands, sequence);
  assert.ok(head.bytes < 16000);
  await assert.rejects(call(resumed, 'maze_observe', { step: 3 }), /Unavailable step/);
  assert.equal(resumed.internal.gemsCollected.length, 1);
  await call(resumed, 'maze_action', { action: 'undo' });
  assert.equal((await stat(journal)).size, verifyJournal(directory).bytes);
  assert.deepEqual((await open()).internal, resumed.internal);
});

test('large mechanism changes and long sequences never repeat the raw submission or accumulate old boards', () => {
  const board = { width: 16, height: 16, objects: Array.from({ length: 256 }, (_, i) =>
    ({ x: i % 16, y: Math.floor(i / 16), z: 0, blockId: 'orange-wall', mechanismDepth: 0 })) };
  const s = { actionCount: 0, roomFile: 'a.json', roomEntryState: board, state: board, visitedRooms: ['a.json'],
    unlockedPortals: {}, gemsCollected: [], actions: [], noveltyHashes: ['a'.repeat(64)], yaw: 0, pitch: 1 };
  const reader = { ...structuredClone(s), history: [], positions: [], stateHashes: [] };
  const replay = { internal: s, snapshotForUndo: createReplayUndo() }, snapshots = [];
  actionAt(s, 0);
  let bytes = 0, submissions = 0;
  const count = 4000;
  for (let n = 0; n < count; n++) {
    snapshots.push(replay.snapshotForUndo());
    const before = s.state;
    if (n % 1000 === 0) {
      s.submissionStart = n;
      s.submittedCommands = Array(1000).fill(n === 3000 ? 'R' : 'right');
    }
    const depth = (n + 1) % 2;
    s.state = { ...before, objects: before.objects.map((o, i) => i < 35 ? { ...o, mechanismDepth: depth } : o) };
    s.actions.push({ index: ++s.actionCount, action: 'right', at: new Date(n).toISOString(),
      roomBefore: 'AxA', roomAfter: 'AxA', stateChanged: true, roomsVisited: 1, totalGems: 0, gemsCollected: 0,
      stateHash: 'b'.repeat(64), animation: { frame_count: 100 }, traversedPositions: [] });
    const move = recordAction(s, before, false);
    appendAction(reader, { revision: n + 1, move }, 'state');
    if (move.submission) submissions++;
    bytes += Buffer.byteLength(JSON.stringify(move));
  }
  assert.equal(submissions, 4);
  finishActions(reader, { summary: { action_count: count } }, 'state');
  assert.equal(reader.submissionStart, 3000);
  assert.deepEqual(reader.submittedCommands, s.submittedCommands);
  assert.deepEqual(reader.state, s.state);
  assert.equal(reader.history.length, count);
  assert.ok(bytes < count * 900, String(bytes));
  for (const i of [0, 1, 63, 64, 65, 2251, count - 1]) {
    assert.deepEqual(snapshots[i].state, reader.history[i].state);
    assert.deepEqual(snapshots[i].roomEntryState, reader.history[i].roomEntryState);
  }
  for (const i of [1, 63, 64, 65, 2251, count]) {
    const state = actionBoard(actionAt(s, i)).state;
    assert.equal(state.objects[0].mechanismDepth, i % 2);
    assert.equal(state.objects[35].mechanismDepth, 0);
  }
});
