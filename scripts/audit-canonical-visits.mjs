// Re-run each historical visit in isolation. This does not grant jumps or
// certify a connected playthrough. Inputs are immutable, outputs are plain data.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { engineGenericIdForObject, engineStatesEqualV1 } from '../engine/current/adapter.mjs';
import { instantiateMazeBenchEngineV1 } from '../engine/current/engine.mjs';
import { packEntry, unpackEntry } from '../replays/v1/review/entry.mjs';
import { playerOnPortal } from '../play/current/room-portals.mjs';
import { SolutionsModel } from '../solutions/v1/model.mjs';
import { loadAuditWorld } from './audit-room-routes.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const label = room => room.position.join('x');
const xyz = p => p ? [p.x, p.y, p.z] : null;
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const commands = { U:'up', D:'down', L:'left', R:'right' };
const format = 'mazebench-canonical-visit-audit-v1';

function check(test, message) {
  if (!test) throw new Error(message);
}
function visitList(rooms) {
  return Object.entries(rooms).flatMap(([room, list]) => list.map(w => ({ ...w, room })))
    .sort((a, b) => a.at - b.at);
}
function physicsTuple(model, o) {
  return [o.x, o.y, o.z, o.blockId, model.role(o), engineGenericIdForObject(o, model.blocks)];
}
function signature(model, state, excluded = []) {
  const objects = state.objects.filter(o => !excluded.includes(model.role(o)))
    .map(o => JSON.stringify(physicsTuple(model, o))).sort();
  return hash(JSON.stringify([state.width, state.height, objects]));
}
function context(world, engine) {
  const model = new SolutionsModel(engine, world, null);
  const rooms = Object.fromEntries(model.world.rooms.map(r => [label(r), r]));
  const goals = new Map();
  for (const [room, r] of Object.entries(rooms)) {
    for (const o of r.objects) if (model.role(o) === 'goal') {
      const cell = room + '@' + xyz(o).join(',');
      check(!goals.has(cell), 'Ambiguous goal at ' + cell);
      goals.set(cell, o.solutionObjectId);
    }
  }
  return { model, engine, rooms, goals, position: state => xyz(model.player(state)) };
}
function spawn(env, room, ledger) {
  const state = env.engine.createState(env.rooms[room]);
  state.objects = state.objects.filter(o => !ledger.has(o.solutionObjectId));
  return state;
}
// If a previous room was fixed, the historical approach may stop one tile
// short. Test from a real replacement crossing only when both landings are
// pristine apart from the entering player and the expected collected gems.
// A matching XYZ alone would silently borrow pushed blocks or lifted gates.
function freshLanding(env, room, state, ledger, gained) {
  const authored = spawn(env, room, new Set([...ledger, ...gained]));
  const player = env.model.player(state);
  const start = env.model.player(authored);
  if (!player || !start) return false;
  Object.assign(start, { x: player.x, y: player.y, z: player.z });
  return signature(env.model, authored) === signature(env.model, state);
}
async function move(env, room, state, c, ledger) {
  env.model.physics.collected = ledger;
  const sim = await env.model.physics.simulateCommand(state, env.rooms[room], commands[c]);
  if (sim.cycle) return { state, room, player: env.position(state), kind: 'cycle', gained: [] };
  const to = sim.room ? label(sim.room) : room, player = env.position(sim.final);
  const crossed = to !== room || !!sim.animationFrames?.some(f => label(f.room) !== to);
  const kind = !player ? 'death' : crossed ? 'exit'
    : engineStatesEqualV1(state, sim.final, env.model.blocks) ? 'blocked' : 'move';
  const gained = [];
  if (kind === 'move' || kind === 'exit') {
    for (const id of sim.collected || []) if (id && !ledger.has(id)) {
      gained.push(id);
      ledger.add(id);
    }
  }
  return { state: sim.final, room: to, player, kind, gained: gained.sort() };
}
function observed(step) {
  return { room: step.room, player: step.player, kind: step.kind, gems: step.gained };
}
// Compare the actual transitions, not a static wall added between layouts.
// IDs stay local to one world. Matching uses role, geometry and mechanism state.
function transitions(env, before, after) {
  const old = new Map(before.objects.map(o => [o.solutionObjectId, o]));
  const changes = [];
  for (const next of after.objects) {
    const id = next.solutionObjectId, prev = old.get(id);
    old.delete(id);
    if (['player', 'goal'].includes(env.model.role(next))) continue;
    const a = prev && physicsTuple(env.model, prev), b = physicsTuple(env.model, next);
    if (!a || a.some((v, i) => b[i] !== v)) changes.push({ from:a || null, to:b });
  }
  for (const prev of old.values()) if (!['player', 'goal'].includes(env.model.role(prev))) {
    changes.push({ from: physicsTuple(env.model, prev), to: null });
  }
  return changes.map(v => JSON.stringify(v)).sort();
}
function mechanismDifference(old, current, before, now, after, next) {
  if (engineStatesEqualV1(after, next, old.model.blocks)) return null;
  const a = transitions(old, before, after), b = transitions(current, now, next);
  if (equal(a,b)) return null;
  // Remove common transitions one-for-one. The first unchanged object on a
  // shorter list cannot explain which extra block moved on the other side.
  const left = [], right = [];
  for (let i = 0, j = 0; i < a.length || j < b.length;) {
    if (a[i] === b[j]) { i++; j++; }
    else if (j === b.length || a[i] < b[j]) left.push(JSON.parse(a[i++]));
    else right.push(JSON.parse(b[j++]));
  }
  const sample = left[0] ?? null;
  return { expected: { count: a.length, sample },
    actual: { count: b.length, sample: right.find(v => sample?.from && equal(v.from, sample.from)) ?? right[0] ?? null } };
}
function countBy(values) {
  const result = {};
  for (const v of values) result[v] = (result[v] || 0) + 1;
  return result;
}

// Legal route evidence and the historical experiment use separate ledgers.
// A matching coordinate alone does not guarantee matching lifts or blocks.
async function matchedEntries(env, trace) {
  const entries = new Map(), ledger = new Set(), unlocked = new Set([trace.start]);
  const list = visitList(Object.fromEntries(Object.entries(trace.rooms).map(([k, r]) => [k, r.walks])));
  let next, at = 0;
  for (const w of list) {
    if (w.via === 'room') {
      check(unlocked.has(w.room), 'Comparison jumps into a locked room at ' + w.at);
      at++;
    }
    const state = w.via === 'walk' ? next?.state : spawn(env, w.room, ledger);
    check(w.at === at && (w.via !== 'walk' || next?.room === w.room) && state &&
      equal(env.position(state), w.player), 'Invalid comparison landing at ' + w.at);
    const key = JSON.stringify([w.room, w.via, w.via === 'walk' ? w.from : null, w.player]);
    if (!entries.has(key)) entries.set(key, []);
    entries.get(key).push({ at, state, board: signature(env.model, state),
      mechanisms: signature(env.model, state, ['goal']), gained: w.via === 'walk' ? next.gained : [] });
    next = { state, room: w.room };
    for (const [i, c] of [...w.moves].entries()) {
      next = await move(env, w.room, next.state, c, ledger);
      ++at;
      check((next.kind === 'move' || (next.kind === 'exit' && i === w.moves.length - 1)) &&
        equal(next.player, w.stops[i]), 'Invalid comparison command ' + at);
      if (playerOnPortal(env.rooms[next.room], env.model.player(next.state))) unlocked.add(next.room);
    }
  }
  check(at === trace.commands && ledger.size === trace.gems && unlocked.size === trace.portalsReached,
    'Comparison ledger or total differs.');
  return entries;
}

function mapWorld(old, current) {
  const ids = new Map(), changed = new Set(), starts = new Set();
  for (const [cell, id] of old.goals) {
    check(current.goals.has(cell), 'Goal missing or moved at ' + cell);
    ids.set(id, current.goals.get(cell));
  }
  check(current.goals.size === ids.size, 'Current world has additional goals.');
  for (const [name, r] of Object.entries(old.rooms)) {
    const next = current.rooms[name];
    check(next, 'No current room for ' + name);
    if (!equal(old.position(r), current.position(next))) starts.add(name);
    if (signature(old.model, r, ['player']) !== signature(current.model, next, ['player'])) changed.add(name);
  }
  return { ids, changed, starts };
}
// Only the gem IDs carry durable gameplay significance. Leave the original
// mechanism state and order intact when the source geometry is unchanged.
function reidentify(state, ids) {
  return { ...state, objects: state.objects.map(o => ids.has(o.solutionObjectId)
    ? { ...o, solutionObjectId: ids.get(o.solutionObjectId) } : { ...o }) };
}

// In a single-room check, replay the preceding physical approach from its
// recorded landing. A room can have different movable objects at identical
// coordinates. Moving a fresh player to the edge would lose that evidence.
async function priorSeam(old, run, visit) {
  check(visit?.exit && visit.moves.length, 'Missing physical approach.');
  let state = unpackEntry(old.rooms[visit.room], visit.pieces);
  check(signature(old.model, state) === visit.board, 'Unexpected approach board.');
  const ledger = new Set(run.goals.filter(g => g.at <= visit.at).map(g => g.id));
  for (const [i, c] of [...visit.moves].entries()) {
    const last = i === visit.moves.length - 1;
    const previous = last && [...ledger];
    const result = await move(old, visit.room, state, c, ledger);
    if (last) {
      check(result.kind === 'exit', 'Approach no longer matches its original crossing.');
      return { before: state, ledger: previous, c, old: result };
    }
    check(result.kind === 'move' || result.kind === 'blocked', 'Invalid recorded approach.');
    state = result.state;
  }
}

export async function compareCanonicalVisits({ review, runIndex = 0, historicalWorld, historicalWasm,
  currentWorld, currentWasm, comparison, includeClips = false, onlyRoom, onProgress,
  onCrossing, verifiedCrossings }) {
  const run = review.runs[runIndex];
  check(run && review.format === 'mazebench-solution-review-v1', 'Expected a solution review and canonical run.');
  check(review.worldSha256 === historicalWorld.sha256 && review.wasmSha256 === hash(historicalWasm),
    'Historical assets do not match the canonical recording.');
  check(!comparison || (comparison.worldSha256 === currentWorld.sha256 && comparison.wasmSha256 === hash(currentWasm)),
    'Comparison assets do not match the current layout.');
  check(!run.deaths && !run.cycles.length && !run.inactive.length, 'Canonical run has interrupted visits.');
  const old = context(historicalWorld, await instantiateMazeBenchEngineV1(historicalWasm));
  const current = context(currentWorld, await instantiateMazeBenchEngineV1(currentWasm));
  const { ids, changed, starts } = mapWorld(old, current);
  const mapped = arr => arr.map(id => ids.get(id)).sort();
  const matches = comparison ? await matchedEntries(current, comparison) : verifiedCrossings || new Map();
  if (comparison) onProgress?.('Checked current comparison route.');
  const visits = {}, clips = {}, original = visitList(run.rooms), oldLedger = new Set();
  const needed = new Set();
  if (onlyRoom) {
    check(Object.hasOwn(run.rooms, onlyRoom), 'No such room.');
    for (let i = 0; i < original.length; i++) {
      if (original[i].room !== onlyRoom) continue;
      needed.add(i);
      // Reconstruct edited approaches too, until a stable crossing or
      // authored start supplies the first entry in the chain.
      let j = i;
      while (j && original[j].via === 'walk' && changed.has(original[j].from)) needed.add(--j);
    }
  }
  const goalRoom = new Map([...current.goals].map(([cell, id]) => [id, cell.split('@')[0]]));
  let seam, total = 0;

  for (const [index, w] of original.entries()) {
    const room = w.room, previous = original[index - 1], end = w.at + w.moves.length;
    check(!visits[w.at] && /^[UDLR]*$/.test(w.moves), 'Invalid visit at ' + w.at);
    if (w.via === 'room') ++total;
    check(total === w.at && (!previous || w.from === previous.room), 'Broken command sequence at ' + w.at);
    if (onlyRoom && !needed.has(index)) {
      total = end;
      seam = null;
      for (const g of run.goals) if (g.at <= end) oldLedger.add(g.id);
      continue;
    }
    if (onlyRoom && w.via === 'walk' && !seam) seam = await priorSeam(old, run, previous);
    let historical = unpackEntry(old.rooms[room], w.pieces);
    check(signature(old.model, historical) === w.board && equal(old.position(historical), w.player),
      'Recorded landing does not match historical board at ' + w.at);
    const prior = new Set(mapped(w.via === 'walk' ? seam.ledger : [...oldLedger]));
    const lookup = (p) => matches.get(JSON.stringify([room, w.via, w.via === 'walk' ? w.from : null, p])) || [];
    let landing, method, incoming;
    if (w.via !== 'walk') {
      method = w.via === 'start' ? 'start' : 'spawn';
      landing = { state: spawn(current, room, prior), room, gained: [] };
    } else {
      check(seam?.old.room === room && equal(seam.old.player, w.player) &&
        signature(old.model, seam.old.state) === w.board, 'Historical crossing mismatch at ' + w.at);
      if (!changed.has(w.from)) {
        incoming = await move(current, w.from, reidentify(seam.before, ids), seam.c, new Set(mapped(seam.ledger)));
        if (incoming.room === room && incoming.kind === 'exit') {
          landing = incoming;
          method = 'crossing';
        }
      }
      if (!landing && seam.current?.kind === 'exit' && seam.current.room === room) {
        method = 'predecessor';
        landing = seam.current;
      }
      if (!landing) {
        const equivalent = lookup(w.player).find(e => equal(e.gained, mapped(seam.old.gained))
          && signature(current.model, e.state) === w.board);
        if (equivalent) {
          method = 'comparison';
          landing = { ...equivalent, room };
        } else if (changed.has(room) && freshLanding(old, room, historical, seam.ledger, seam.old.gained)) {
          const replacement = lookup(w.player).find(e => equal(e.gained, mapped(seam.old.gained))
            && freshLanding(current, room, e.state, prior, e.gained));
          if (replacement) {
            method = 'current-crossing';
            landing = { ...replacement, room };
          }
        }
      }
      if (!landing && !changed.has(room)) {
        method = 'historical-snapshot';
        landing = { state: reidentify(historical, ids), room, gained: mapped(seam.old.gained) };
      }
    }
    const player = landing && current.position(landing.state);
    const board = landing && signature(current.model, landing.state);
    const same = landing ? lookup(player) : [];
    const mechanisms = landing && signature(current.model, landing.state, ['goal']);
    if (onCrossing && (method === 'crossing' || method === 'predecessor')) {
      onCrossing(JSON.stringify([room, 'walk', w.from, player]), {
        at: w.at, state: landing.state, gained: landing.gained, board, mechanisms
      });
    }
    const entry = {
      method: method || 'unavailable', expected: w.player, actual: player || null,
      layoutChanged: changed.has(room), movedStart: w.via !== 'walk' && starts.has(room),
      samePosition: equal(w.player, player), sameBoard: board === w.board,
      ...(incoming && method !== 'crossing' ? { attempted: observed(incoming) } : {}),
      matchingAt: same.map(e => e.at), exactAt: same.filter(e => e.board === board).map(e => e.at),
      mechanismAt: landing ? same.filter(e => e.mechanisms === mechanisms).map(e => e.at) : [],
      portalAt: comparison?.rooms[room].firstPortal ?? null
    };
    const row = { at: w.at, room, from: w.from, via: w.via, length: w.moves.length, entry,
      ...(w.via === 'room' ? { historicallyLocked: !!w.locked } : {}) };
    if (!onlyRoom || room === onlyRoom) visits[w.at] = row;
    let currentState = landing, firstDifference = null, divergence = null, tested = 0;
    const blocked = [], goals = [...(landing?.gained || [])], ledger = new Set(prior);
    let expected = { room, state: historical, player: w.player }, live = !!landing;
    if (!landing || !entry.sameBoard) firstDifference = {
      at: w.at, offset: 0, move: null, reason: !landing ? 'entry-unavailable' : entry.movedStart
        ? 'moved-start' : !entry.samePosition ? 'changed-landing' : changed.has(room) ? 'layout-changed' : 'entry-state',
      expected: w.player, actual: player || null
    };
    for (const id of goals) ledger.add(id);
    const pickupMatches = [];
    const localGoals = (at, gains) => gains.map(id => ({ room: goalRoom.get(id), id, at }));
    const clipGoals = includeClips && landing ? [
      ...run.goals.filter(g => g.at < w.at).map(g => ({ ...g, id:ids.get(g.id) })),
      ...localGoals(w.at, landing.gained)
    ] : null;
    seam = null;
    for (const [i, c] of [...w.moves].entries()) {
      const at = ++total, before = historical, last = at === end;
      const beforeLedger = last && w.exit ? [...oldLedger] : null;
      expected = await move(old, room, historical, c, oldLedger);
      historical = expected.state;
      check(expected.kind === (run.blocked.includes(at) ? 'blocked' : last && w.exit ? 'exit' : 'move'),
        'Historical outcome differs at ' + at);
      if (live) {
        const now = currentState.state;
        const actual = await move(current, room, now, c, ledger);
        currentState = actual;
        ++tested;
        goals.push(...actual.gained);
        if (clipGoals && actual.gained.length) clipGoals.push(...localGoals(at, actual.gained));
        if (actual.kind === 'blocked') blocked.push(at);
        const oldGoals = mapped(expected.gained);
        if (oldGoals.length || actual.gained.length) pickupMatches.push({ at, expected:oldGoals, actual:actual.gained });
        let reason = actual.kind === 'cycle' || actual.kind === 'death' ? actual.kind
          : actual.kind === 'blocked' && expected.kind !== 'blocked' ? 'blocked'
          : actual.kind === 'exit' && expected.kind !== 'exit' ? 'early-exit'
          : actual.kind !== 'exit' && expected.kind === 'exit' ? 'missed-exit'
          : actual.room !== expected.room ? 'different-room'
          : !equal(actual.player, expected.player) ? 'different-position'
          : actual.kind !== expected.kind ? 'changed-movement'
          : !equal(actual.gained, oldGoals) ? 'changed-gem' : null;
        const mechanism = !reason && !divergence && actual.kind === 'move'
          ? mechanismDifference(old, current, before, now, expected.state, actual.state) : null;
        if (mechanism) reason = 'changed-mechanism';
        if (reason && !divergence) {
          divergence = { at, offset: i + 1, move: c, reason, expected: observed(expected), actual: observed(actual), ...(mechanism ? {mechanism} : {}) };
          firstDifference ??= divergence;
        }
        if (['cycle', 'death', 'exit'].includes(actual.kind)) live = false;
      }
      if (last && w.exit) seam = { before, ledger: beforeLedger, c, old: expected, current: tested === w.moves.length ? currentState : null };
    }
    check(!w.exit || (expected.room === w.exit.room && equal(expected.player, w.exit.player)), 'Wrong historical exit ' + end);
    const expectedGoals = mapped(w.gems.map(g => g.id));
    const currentGoals = [...new Set(goals)].filter(id => id.startsWith(current.rooms[room].fileName + ':')).sort();
    const final = landing && { room: currentState.room, player: current.position(currentState.state), gems:currentGoals };
    const full = !!landing && tested === w.moves.length && !['cycle','death'].includes(currentState.kind);
    const reached = full && final.room === expected.room && equal(final.player, expected.player);
    const got = expectedGoals.every(id => currentGoals.includes(id));
    const objective = got && (w.exit || !expectedGoals.length ? reached : true);
    Object.assign(row, {
      tested, blocked, firstDifference, divergence,
      expected: { room: expected.room, player: expected.player, gems: expectedGoals }, actual: final || null,
      endpointReached: landing ? reached : null, objectiveReached: landing ? objective : null,
      finalBoardMatches: full && reached ? signature(old.model, expected.state) === signature(current.model, currentState.state) : null,
      status: !landing ? 'untested' : !objective ? 'missed' : !reached ? 'objective-only'
        : divergence ? 'different-path' : firstDifference ? 'changed-entry' : 'same',
      ...(pickupMatches.length ? { pickups: pickupMatches } : {})
    });
    // A clip is a separate experiment on the edited board. A premature exit
    // includes the crossing command, then stops even if further input exists.
    if (clipGoals && row.status !== 'same' && (!onlyRoom || room === onlyRoom)) {
      check(signature(current.model, landing.state) === board, 'Mutated landing at ' + w.at);
      const visit = {
        at: w.at, via: w.via, from: w.from, player,
        moves: w.moves.slice(0, tested), board,
        pieces: packEntry(current.rooms[room], landing.state),
        gems: clipGoals.filter(g => g.room === room && g.at >= w.at)
      };
      if (tested && currentState.kind === 'exit') visit.exit = { room: final.room, player: final.player };
      if (tested && currentState.kind === 'death') visit.death = final.room;
      clips[w.at] = { room, visit, goals: clipGoals };
    }
    if (index % 100 === 99) onProgress?.('Checked ' + (index + 1) + ' historical visits.');
  }
  check(total === run.commands && equal([...oldLedger].sort(), run.goals.map(g => g.id).sort()),
    'Historical command count or gem ledger differs.');
  const rows = Object.values(visits);
  return { format,
    historical: { worldSha256: review.worldSha256, wasmSha256: review.wasmSha256, inputSha256: run.sha256 },
    current: { worldSha256: currentWorld.sha256, wasmSha256: hash(currentWasm), inputSha256: comparison?.inputSha256 },
    ...(onlyRoom ? { onlyRoom } : {}),
    changedRooms: [...changed], movedStarts: [...starts], reindexedGoals: Object.fromEntries([...ids].filter(([a,b]) => a !== b)),
    summary: { count: rows.length, methods: countBy(rows.map(r => r.entry.method)), statuses: countBy(rows.map(r => r.status)),
      endpointReached: rows.filter(r => r.endpointReached).length, objectiveReached: rows.filter(r => r.objectiveReached).length,
      withDivergence: rows.filter(r => r.divergence).length, tested: rows.reduce((n,r) => n + r.tested, 0) },
    visits, ...(includeClips ? { clips } : {}) };
}
async function main() {
  const names = ['review','comparison','historical-world','historical-wasm','world','wasm','output'];
  const { values } = parseArgs({ options: Object.fromEntries([...names,'clips'].map(n => [n,{ type:'string' }])) });
  check(names.every(n => values[n]), 'Required ' + names.map(n => '--'+n).join(' '));
  const json = async path => JSON.parse(await readFile(path, 'utf8'));
  check(!values.clips || resolve(values.clips) !== resolve(values.output), 'Provide separate report and clip paths.');
  const { clips, ...report } = await compareCanonicalVisits({
    includeClips: !!values.clips,
    review: await json(values.review), comparison: await json(values.comparison),
    historicalWorld: await loadAuditWorld(values['historical-world']), historicalWasm: await readFile(values['historical-wasm']),
    currentWorld: await loadAuditWorld(values.world), currentWasm: await readFile(values.wasm),
    onProgress: message => console.log(message)
  });
  if (clips) {
    const encoded = JSON.stringify(clips) + '\n';
    report.clipsSha256 = hash(encoded);
    report.summary.clips = Object.keys(clips).length;
    await writeFile(values.clips, encoded, { flag: 'wx', mode: 0o600 });
  }
  await writeFile(values.output, JSON.stringify(report)+'\n', { flag: 'wx', mode: 0o600 });
  console.log(report.summary);
}
if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) await main();
