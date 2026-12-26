import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { instantiateMazeBenchEngineV1 } from '../engine/current/engine.mjs';
import { V2_BLOCK_CATALOG } from '../render/v1/voxel-world-v2.mjs';
import { alternativeRoutes, differences, firstDifference, largestCut, mechanismDetail, objectiveForPair, roomCatalog, skippedRooms, targetsForVisit, visitNeighbors } from '../replays/v1/review/comparisons.mjs';
import { packEntry, unpackEntry } from '../replays/v1/review/entry.mjs';
import { visitMovie } from '../replays/v1/review/visit-movie.mjs';
import { reviewRun } from '../scripts/solution-review-data.mjs';
import { compareCanonicalVisits } from '../scripts/audit-canonical-visits.mjs';
import { atCommand, chooseVisit, indexWalkthrough, walkthroughCSV } from '../replays/v1/review/guide-data.mjs';
import { loadNotes, notesKey, saveNote } from '../replays/v1/review/notes.mjs';
import { validateChecks } from '../scripts/review-solutions.mjs';
import { verifyRoomPaths } from '../scripts/verify-room-paths.mjs';
import { choosePath, comparisonPaths, indexRoomPaths, pathQuery, pathsCSV, withApproach } from '../replays/v1/review/room-paths.mjs';
import { portalForRoom } from '../play/current/room-portals.mjs';

const wasm = await readFile(new URL('../engine/current/voxel_physics.wasm', import.meta.url));
const engine = await instantiateMazeBenchEngineV1(wasm);
const cell = (blockId, x, y = 1, z = 0) => ({ blockId, x, y, z });
function twoRooms(gemAt = 3) {
  const columns = ['H', 'I'];
  const rooms = columns.map((letter, columnIndex) => ({
    fileName: letter + '.json', position: [letter, 'I'], columnIndex, rowIndex: 0,
    width: 6, height: 3, objects: [
      ...Array.from({ length: 18 }, (_, i) => cell('floor', i % 6, Math.floor(i / 6))),
      cell('player', 4), ...(columnIndex ? [cell('gem', gemAt)] : [])
    ]
  }));
  return { rooms, columns, rows: ['I'], roomWidth: 6, roomHeight: 3, blocks: V2_BLOCK_CATALOG,
    blockDefinitions: new Map(V2_BLOCK_CATALOG.map(b => [b.id, b])) };
}
const data = (world, commands) => reviewRun(engine, world, commands, 'trial');

test('room paths start at real spirals, replay exact landings and keep the shortest observed prefix per goal', async () => {
  const world = twoRooms();
  for (const r of world.rooms) r.portal = portalForRoom(r);
  const entries = { IxI: [
    { routes: [] },
    { start: 'HxI', approach: 'RR', from: 'HxI', player: [0, 1, 0], routes: ['RLRRRR', 'RRRR', 'L'] },
    { start: 'HxI', approach: 'R', routes: ['R'] },
    { start: 'HxI', approach: 'RR', player: [1, 1, 0], routes: [] }
  ] };
  const report = await verifyRoomPaths(world, wasm, entries);
  assert.equal(report.arrivals, 2);
  assert.deepEqual(report.rejected.map(r => r.reason), ['different landing', 'different landing']);
  assert.deepEqual(report.rooms.IxI[1].routes.map(v => v.moves), ['L', 'RRR', 'RRRR']);
  const index = indexRoomPaths(report), list = index.rooms.get('IxI');
  assert.equal(choosePath(list, 0).visit.pathEnd, 'No local path recorded');
  const goal = choosePath(list, 1);
  assert.equal(goal.visit.moves, 'RRR');
  assert.equal(goal.visit.gems[0].at, 3);
  assert.equal(choosePath(list, 1, 2).visit.portal, 4);
  const complete = withApproach(goal, world.rooms[0]);
  assert.equal(complete.visit.moves, 'RRRRR');
  assert.equal(complete.visit.gems[0].at, 5);
  assert.equal(complete.run.marks[0].at, 2);
  assert.equal(pathQuery(complete).get('approach'), '1');
  const reference = await data(world, 'RRUDRRR');
  const local = comparisonPaths(index, reference);
  const room = roomCatalog({ runs: [reference, local] }).find(row => row.room === 'IxI');
  assert.equal(largestCut(room, 1, 1).gap, 2);
  assert.equal(largestCut(room), undefined);
  assert.deepEqual(skippedRooms(reference, local), ['HxI']);
  assert.equal(local.entries.get(goal.visit).run.goals.length, 1);
  assert.match(pathsCSV(index, 'http://localhost/'), /"RRR","http:\/\/localhost\/\?paths=1&room=IxI&entry=1&path=1"/);
  for (const v of [...list, complete]) {
    await visitMovie(engine, world, v.playRoom || v.room, v.visit, v.run.goals);
  }
  await assert.rejects(verifyRoomPaths(world, wasm, { IxI: [{ routes: ['X'] }] }), /Invalid path/);
});

test('room path reports can be checked against fresh boards without trusting saved pieces or gem indices', async () => {
  const initial = await verifyRoomPaths(twoRooms(), wasm, {
    IxI: [{ start: 'HxI', approach: 'RR', routes: ['L', 'RRRR'] }]
  });
  assert.equal(initial.rejected.length, 0);
  assert.deepEqual(Object.values(initial.gemTiles), [['IxI', 3, 1, 0]]);
  const next = twoRooms();
  // Reorder two authored objects so the gem gets a new native ID.
  next.rooms[1].objects.reverse();
  initial.rooms.IxI[0].pieces = [];
  const checked = await verifyRoomPaths(next, wasm, initial);
  assert.deepEqual(checked.rejected, []);
  assert.equal(checked.paths, initial.paths);
  assert.notDeepEqual(checked.gemTiles, initial.gemTiles);
  const changed = structuredClone(initial);
  changed.rooms.IxI[0].routes[0].stop[2]++;
  const result = await verifyRoomPaths(twoRooms(2), wasm, changed);
  assert.deepEqual(result.rejected.map(v => v.reason), [
    'different endpoint', 'no objective at end', 'different spiral or pickups'
  ]);
});

test('seam pickups cost zero local moves and are never awarded twice when including the approach', async () => {
  const world = twoRooms(0);
  for (const r of world.rooms) r.portal = portalForRoom(r);
  const report = await verifyRoomPaths(world, wasm, { IxI: [
    { start: 'HxI', approach: 'RR', routes: ['RRRR', 'LR', 'UU'] }
  ] });
  assert.deepEqual(report.rejected.map(r => r.reason), ['earlier crossing', 'blocked']);
  const list = indexRoomPaths(report).rooms.get('IxI');
  const zero = choosePath(list);
  assert.equal(zero.visit.moves, '');
  assert.deepEqual(zero.visit.gems.map(g => g.at), [0]);
  assert.deepEqual((await verifyRoomPaths(twoRooms(0), wasm, report)).rejected, []);
  const shifted = await verifyRoomPaths(twoRooms(1), wasm, report);
  assert.equal(shifted.rejected[0].reason, 'different spiral or pickups on arrival');
  for (const entry of list) {
    const full = withApproach(entry, world.rooms[0]);
    assert.deepEqual(full.visit.gems.map(g => g.at), [2]);
    assert.equal(full.run.goals.length, 1);
    await visitMovie(engine, world, full.playRoom, full.visit, full.run.goals);
    await visitMovie(engine, world, entry.room, entry.visit, entry.run.goals);
  }
});

test('walkthrough seeks use settled arrivals, not the departing board, and include repeated visits', async () => {
  const world = twoRooms();
  const first = await data(world, 'RRRRR room HxI RR');
  const second = await data(world, 'RRRR');
  const review = { runs: [first, second] };
  const index = indexWalkthrough(review), list = index.runs[0];
  assert.equal(atCommand(list, 1).room, 'HxI');
  assert.equal(atCommand(list, 2).room, 'IxI');
  assert.equal(atCommand(list, 5).room, 'IxI');
  assert.equal(atCommand(list, 6).room, 'HxI');
  assert.equal(atCommand(list, 8).room, 'IxI');
  for (const value of [-1, 9, 1.5, NaN]) assert.equal(atCommand(list, value), undefined);
  assert.equal(chooseVisit(index.rooms.get('IxI'), 0).visit, first.rooms.IxI[0]);
  assert.equal(chooseVisit(index.rooms.get('IxI'), 0, 1).visit, first.rooms.IxI[1]);
  assert.equal(chooseVisit(index.rooms.get('IxI'), 1, 0).visit, second.rooms.IxI[0]);
  const csv = walkthroughCSV(review, 'http://localhost/guide.html?room=AxA');
  assert.match(csv, /room=IxI&run=0&visit=1/);
  assert.equal(csv.trim().split('\r\n').length, 1 + index.runs.flat().length);
});

test('review decisions survive earlier exports, new engines, the guide and cross-tab edits', () => {
  const store = new Map();
  const storage = { get length() { return store.size; }, key: i => [...store.keys()][i],
    getItem: key => store.get(key), setItem: (key, value) => store.set(key, value) };
  store.set('mazebench.solution-review.d1.original', JSON.stringify({ BxI: { done: true, text: 'Valid' } }));
  store.set('mazebench.solution-review.d2.original', JSON.stringify({ DxA: { done: true }, BxI: { flag: true } }));
  store.set('mazebench.solution-review.broken', '{');
  store.set('mazebench.room-guide.notes.v1', JSON.stringify({ LxA: { board: 'older', done: true } }));
  const a = loadNotes(['HxI'], storage), b = loadNotes([], storage);
  assert.deepEqual(a.BxI, { done: true, flag: true, text: 'Valid' });
  assert.ok(a.HxI.done && b.DxA.done && b.LxA.done);
  saveNote(a, 'BxI', { done: false }, storage);
  saveNote(b, 'BxI', { text: 'Try again' }, storage);
  assert.deepEqual(loadNotes(['BxI'], storage).BxI, { done: false, flag: true, text: 'Try again' });
  assert.ok(store.has(notesKey));
  assert.equal(saveNote(b, 'DxA', { flag: true }, {}), false);
  assert.ok(b.DxA.flag);
});

test('a mechanism difference identifies the moved lift even when the player positions agree', () => {
  const lift = (y, z, id = 9) => [2, y, z, 'lift', 'player-lift', id];
  const detail = (a, b) => mechanismDetail({ expected: { sample: a }, actual: { sample: b } });
  const drop = { from: lift(6, 1), to: lift(5, 0) };
  assert.equal(detail(drop, { from: lift(6, 1), to: lift(5, 1) }),
    'lift (2, 6, 1) · recorded (2, 5, 0) · saved (2, 5, 1)');
  assert.match(detail(drop, { ...drop, to: lift(5, 0, 10) }), /type 9.*type 10/);
  assert.match(detail(drop, { ...drop, to: null }), /saved removed/);
  assert.match(detail({ from: null, to: lift(4, 0) }, null), /added lift.*saved no other change/);
  assert.match(detail(drop, { from: lift(7, 1), to: null }), /saved removed lift \(2, 7, 1\)/);
});

test('a blocked clone is identified even when the player and another clone still move', async () => {
  const old = { ...twoRooms(), sha256: 'before' };
  old.rooms[0].objects.push({ ...cell('clone', 1, 0), groupId: 1 }, { ...cell('clone', 1, 2), groupId: 2 });
  const current = { ...structuredClone(old), sha256: 'after' };
  current.rooms[0].objects.push(cell('wall', 2, 2));
  const review = { format: 'mazebench-solution-review-v1', worldSha256: old.sha256,
    wasmSha256: createHash('sha256').update(wasm).digest('hex'), runs: [await data(old, 'R')] };
  const result = await compareCanonicalVisits({ review, historicalWorld: old, historicalWasm: wasm,
    currentWorld: current, currentWasm: wasm, onlyRoom: 'HxI' });
  const diff = result.visits[0].divergence;
  assert.equal(diff.reason, 'changed-mechanism');
  assert.deepEqual(diff.expected.player, diff.actual.player);
  assert.equal(diff.mechanism.expected.count, 2);
  assert.equal(diff.mechanism.actual.count, 1);
  assert.equal(diff.mechanism.actual.sample, null);
  assert.match(mechanismDetail(diff.mechanism), /clone \(1, 2, 0\) → clone \(2, 2, 0\)/);
});

test('the saved-room check reproduces the seam and first blocked command, preserving both recordings', async () => {
  const wasm = await readFile(new URL('../engine/current/voxel_physics.wasm', import.meta.url));
  const digest = createHash('sha256').update(wasm).digest('hex');
  const before = { ...twoRooms(), sha256: 'old' };
  const current = structuredClone(before);
  current.sha256 = 'next';
  current.rooms[1].objects.push(cell('wall', 2));
  const run = await data(before, 'RRRRR');
  const history = { format: 'mazebench-solution-review-v1', worldSha256: before.sha256, wasmSha256: digest, runs: [run] };
  const original = structuredClone(history);
  const params = { review: history, historicalWorld: before, historicalWasm: wasm, currentWorld: current,
    currentWasm: wasm, includeClips: true };
  const full = await compareCanonicalVisits(params);
  const one = await compareCanonicalVisits({ ...params, onlyRoom: 'IxI' });
  assert.deepEqual(Object.keys(one.visits), ['2']);
  assert.deepEqual(one.visits[2], full.visits[2]);
  const record = one.visits[2];
  assert.equal(record.entry.method, 'crossing');
  assert.equal(record.entry.layoutChanged, true);
  assert.equal(record.objectiveReached, false);
  assert.equal(record.divergence.offset, 2);
  assert.equal(record.divergence.reason, 'blocked');
  assert.deepEqual(record.divergence.actual.player, [1,1,0]);
  assert.equal(one.clips[2].visit.moves, 'RRR');
  assert.deepEqual(history, original);
  const source = { worldSha256: current.sha256, wasmSha256: digest, runs: [{ sha256: 'walk' }] };
  validateChecks(full, history, source);
  assert.throws(() => validateChecks(one, history, source), /Retest/);
  assert.throws(() => validateChecks(full, history, { ...source, wasmSha256: 'wrong' }), /Retest/);
  assert.throws(() => validateChecks({ ...full, current: { ...full.current, inputSha256: 'other' } }, history, source), /Retest/);
  await assert.rejects(compareCanonicalVisits({ ...params, historicalWasm: Buffer.of(0) }), /Historical assets/);
});

test('a saved-room test preserves previously collected gems and uses a moved spiral for a later jump', async () => {
  const wasm = await readFile(new URL('../engine/current/voxel_physics.wasm', import.meta.url));
  const old = { ...twoRooms(0), sha256: 'before' }, current = structuredClone(old);
  current.rooms[1].objects.find(o => o.blockId === 'player').x = 2;
  const run = await data(old, 'RRR room HxI RRR room IxI L');
  const review = { format: 'mazebench-solution-review-v1', worldSha256: old.sha256,
    wasmSha256: createHash('sha256').update(wasm).digest('hex'), runs: [run] };
  const params = { review, historicalWorld: old, historicalWasm: wasm, currentWorld: current, currentWasm: wasm };
  const report = await compareCanonicalVisits({ ...params, onlyRoom: 'IxI' });
  assert.deepEqual(report.visits[2].actual.gems, [run.goals[0].id]);
  assert.deepEqual(report.visits[6].actual.gems, []);
  assert.equal(report.visits[8].entry.movedStart, true);
  assert.deepEqual(report.visits[8].entry.actual, [2,1,0]);
  assert.equal(report.visits[8].objectiveReached, false);
});

test('a changed exit board or different entrance stays separate from strict move savings', () => {
  const visit = { via: 'walk', from: 'GxI', board: 'first', player: [0,1,0],
    moves: 'RRRRR', at: 0, gems: [], exit: { room: 'IxI', player: [0,1,0] } };
  const end = { board: 'second', player: [0,1,0] };
  const original = targetsForVisit(visit, end);
  const quicker = { ...visit, moves: 'RRR' };
  const changed = targetsForVisit(quicker, { ...end, board: 'edited' });
  const other = targetsForVisit({ ...quicker, player: [0,2,0] }, end);
  const wrong = targetsForVisit({ ...quicker, exit: { room: 'IxI', player: [0,2,0] } },
    { ...end, player: [0,2,0] });
  assert.deepEqual(differences(original[0], changed[0]), ['exit board']);
  assert.deepEqual(differences(original[0], wrong[0]), ['exit landing']);
  const categories = alternativeRoutes([original, changed, other, wrong]);
  assert.equal(categories.board.gap, 2);
  assert.equal(categories.entry.index, 2);
  assert.deepEqual(alternativeRoutes([original, wrong, targetsForVisit(quicker, end)]), {});
  assert.deepEqual(alternativeRoutes([targetsForVisit({ ...visit, gems: [{ id: 'g:1', at: 1 }] }, end), changed]), {});
});

test('a paired link selects the exit on the requested visits even when a gem ranks first', () => {
  const portal = { via: 'room', from: 'OxA', board: 'same', player: [13, 9, 0], at: 5,
    gems: [], moves: 'LLUDL', exit: { room: 'MxA', player: [15, 5, 1] } };
  const shorter = { ...portal, from: 'NxA', moves: 'LLL' };
  const run = visit => ({ rooms: { NxA: [
    { ...visit, at: 0, moves: 'U', gems: [{ at: 1, id: 'n:1' }], exit: null }, visit
  ], MxA: [{ via: 'walk', player: [15, 5, 1], at: visit.at + visit.moves.length,
    board: 'other', moves: '', gems: [] }] } });
  const [entry] = roomCatalog({ runs: [run(portal), run(shorter)] });
  const gem = entry.objectives.findIndex(o => o.gem);
  const exit = entry.objectives.findIndex(o => !o.gem);
  assert.equal(objectiveForPair(entry, 1, portal, shorter), exit);
  assert.equal(objectiveForPair(entry, 1, portal, shorter, gem), exit);
  assert.equal(objectiveForPair(entry, 1, portal, shorter, -1), -1);
  assert.equal(objectiveForPair(entry, 1, portal, entry.visits[1][0]), -1);
  assert.equal(entry.gain, 2);
  assert.deepEqual(differences(...entry.objectives[exit].choices), []);
});

test('ExO gem and normal corridors have independent scores, even though both lead to DxO', () => {
  const walk = (count, player, at = 0) => ({
    via: 'walk', from: 'ExN', board: 'a', player: [3, 0, 5], at, gems: [], moves: 'L'.repeat(count),
    exit: { room: 'DxO', player, board: 'b' }
  });
  const low = walk(460, [15, 15, 0]), high = walk(75, [15, 2, 1]);
  const sameXY = walk(20, [15, 15, 1]), shorter = walk(284, [15, 15, 0]);
  const compare = (...list) => roomCatalog({ runs: [
    { local: true, rooms: { ExO: [low] } }, { local: true, rooms: { ExO: list } }
  ] })[0];
  const unrelated = compare(high, sameXY);
  assert.equal(unrelated.gain, 0);
  assert.equal(unrelated.objectives.length, 3);
  assert.equal(largestCut(unrelated), undefined);
  assert.equal(objectiveForPair(unrelated, 1, low, high), -1);
  assert.equal(unrelated.objectives.find(o => o.choices[0]).choices[1], null);
  const entry = compare(high, shorter);
  const exact = largestCut(entry);
  assert.equal(exact.gap, 176);
  assert.deepEqual(exact.reasons, []);
  assert.equal(exact.candidate.visit, shorter);
  assert.equal(entry.objectives[exact.goal].choices[1].visit, shorter);
  const skippedGem = { ...shorter, moves: 'L', gems: [{ id: 'd:1', at: 1 }] };
  assert.equal(largestCut(compare(skippedGem)), undefined);
});

test('after consecutive edits a physical replacement crossing can isolate the second room', async () => {
  const wasm = await readFile(new URL('../engine/current/voxel_physics.wasm', import.meta.url));
  const before = { ...twoRooms(), sha256: 'old' }, current = structuredClone(before);
  current.sha256 = 'new';
  // The direct approach starts on a removed floor. A detour around the hole
  // supplies the same crossing without carrying any extra pieces.
  before.rooms[0].objects.find(o => o.blockId === 'player').x = 2;
  current.rooms[0].objects.find(o => o.blockId === 'player').x = 2;
  current.rooms[0].objects = current.rooms[0].objects.filter(o => o.x !== 3 || o.y !== 1);
  current.rooms[1].objects.push(cell('wall', 1, 0));
  const run = await data(before, 'RRRRRRR');
  const history = { format: 'mazebench-solution-review-v1', worldSha256: before.sha256,
    wasmSha256: createHash('sha256').update(wasm).digest('hex'), runs: [run] };
  const params = { review: history, historicalWorld: before, historicalWasm: wasm,
    currentWorld: current, currentWasm: wasm, onlyRoom: 'IxI', includeClips: true };
  const untested = await compareCanonicalVisits(params);
  assert.equal(untested.visits[4].status, 'untested');
  const alternate = await data(current, 'URRDRRRRR');
  const entries = new Map();
  await compareCanonicalVisits({ ...params, review: { ...history, worldSha256: current.sha256, runs: [alternate] },
    historicalWorld: current, onCrossing: (key, entry) => entries.set(key, [entry]) });
  const report = await compareCanonicalVisits({ ...params, verifiedCrossings: entries });
  assert.equal(report.visits[4].entry.method, 'current-crossing');
  assert.equal(report.visits[4].entry.sameBoard, false);
  assert.equal(report.visits[4].objectiveReached, true);
  assert.equal(report.clips[4].visit.moves, 'RRR');
  // Same coordinates with a different mechanism configuration are unsafe.
  const [landing] = [...entries.values()][0];
  landing.state.objects.push(cell('crate', 1, 2));
  const changed = await compareCanonicalVisits({ ...params, verifiedCrossings: entries });
  assert.equal(changed.visits[4].status, 'untested');
});

test('review preserves every visit, including a locked jump followed immediately by another jump', async () => {
  const world = twoRooms();
  const run = await data(world, 'RR room IxI room HxI');
  const visits = run.rooms.IxI;
  assert.equal(run.locked, 1);
  assert.deepEqual(visits.map(v => [v.at, v.via, v.player, v.moves]),
    [[2, 'walk', [0,1,0], ''], [3, 'room', [4,1,0], '']]);
  assert.equal(visits[1].locked, true);
  assert.equal(visits[1].jump, 'HxI');
  const history = visitNeighbors(run);
  assert.equal(history.get(visits[0]).before.room, 'HxI');
  assert.equal(history.get(visits[0]).after.visit, visits[1]);
  assert.equal(history.get(visits[1]).after.visit, run.rooms.HxI[1]);
  assert.equal(history.get(run.rooms.HxI[1]).after, undefined);
  const still = await visitMovie(engine, world, 'IxI', visits[0], run.goals);
  assert.equal(still.startRoom, 'I.json');
  assert.equal(still.gems.length, 0);
  assert.equal(run.rooms.HxI[0].portal, 0);
  assert.equal(run.rooms.HxI[1].locked, false);
});

test('visits compare the same gem from the same board and count only commands after landing', async () => {
  const world = twoRooms(), before = structuredClone(world);
  const a = await data(world, 'RRUDRRR');
  const b = await data(world, 'RRRRR');
  const c = await data(world, 'room IxI L');
  const review = JSON.parse(JSON.stringify({ runs: [a,b,c] }));
  const item = roomCatalog(review).find(row => row.room === 'IxI');
  const gem = item.objectives.find(o => o.gem);
  assert.equal(item.gain, 2);
  assert.equal(gem.selected, 1);
  assert.deepEqual(gem.choices.map(t => t.distance), [5, 3, 1]);
  assert.deepEqual(differences(...gem.choices), []);
  assert.deepEqual(differences(gem.choices[0], gem.choices[2]), ['entrance','board']);
  assert.ok(item.hasEarlyJump && item.hasAlternative);
  assert.equal(item.visits[1][0].at, 2);
  const movie = await visitMovie(engine, world, item.room, item.visits[1][0], b.goals);
  assert.equal(movie.clips.length, 3);
  assert.equal(movie.gems[0].command, 2);
  assert.deepEqual(world, before);
});

test('a gem collected on entry has distance zero and stays absent when replaying a later visit', async () => {
  const world = twoRooms(0);
  const run = await data(world, 'RRR room HxI RRRL');
  const visit = run.rooms.IxI[0];
  assert.equal(visit.gems[0].at, visit.at);
  assert.equal(run.rooms.IxI[1].gems.length, 0);
  assert.equal(run.goals.length, 1);
  const movie = await visitMovie(engine, world, 'IxI', run.rooms.IxI[1], run.goals);
  assert.equal(movie.gems.length, 1);
  assert.equal(movie.gems[0].at, 0);
  assert.equal(movie.gems[0].command, -1);
});

test('matching an exit also requires the destination board and all earlier pickups', async () => {
  const world = twoRooms();
  const run = await data(world, 'RUDR');
  const short = await data(world, 'RR');
  function compare(other) {
    return roomCatalog({ runs: [run, other] }).find(r => r.room === 'HxI').gain;
  }
  assert.equal(compare(short), 2);
  const altered = structuredClone(short);
  altered.rooms.IxI[0].board = 'moved box';
  assert.equal(compare(altered), 0);
  const skipping = structuredClone(short);
  skipping.rooms.HxI[0].gems.push({ at: 1, id: 'H.json:1' });
  assert.equal(compare(skipping), 0);
  assert.equal(firstDifference('LLR', 'LLD'), 2);
  assert.equal(firstDifference('LLR', 'LL'), 2);
  assert.equal(firstDifference('LLR', 'LLR'), null);
});

test('entry compression preserves object order, incoming actors, extra fields and missing objects', () => {
  const room = twoRooms().rooms[0];
  room.objects = room.objects.map((o, i) => ({ ...o, solutionObjectId: 'H.json:' + i }));
  const incoming = { ...cell('player', 5), solutionObjectId: 'I.json:18' };
  const state = { width: room.width, height: room.height, objects: [
    incoming, ...room.objects.slice(0, 3), ...room.objects.slice(5, 9),
    { ...room.objects[9], z: 3, genericId: 7 }
  ] };
  const parts = JSON.parse(JSON.stringify(packEntry(room, state)));
  assert.equal(parts.length, 4);
  assert.deepEqual(unpackEntry(room, parts), state);
  assert.throws(() => unpackEntry(room, [[0, 999]]), /landing/);
});
