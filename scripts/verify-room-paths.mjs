// Replay a collection of local paths. Every physical entrance needs a walk
// from a real spiral, including the seam command. Never relocate a player to
// an arbitrary tile to turn an editor experiment into a verified route.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { engineStatesEqualV1 } from '../engine/current/adapter.mjs';
import { instantiateMazeBenchEngineV1 } from '../engine/current/engine.mjs';
import { playerOnPortal, portalForRoom } from '../play/current/room-portals.mjs';
import { packEntry } from '../replays/v1/review/entry.mjs';
import { SolutionsModel } from '../solutions/v1/model.mjs';
import { loadAuditWorld } from './audit-room-routes.mjs';
import { boardKey } from './solution-review-data.mjs';

const name = room => room.position.join('x');
const xyz = p => [p.x, p.y, p.z];
const directions = { U: 'up', D: 'down', L: 'left', R: 'right' };
const isWalk = value => typeof value === 'string' && /^[UDLR]*$/.test(value);
const format = 'mazebench-room-paths-v1';

// A room save can renumber the gems. Compare their authored cells, keeping
// the original IDs only for older reports that have no coordinate table.
function pickups(goals, tiles) {
  return JSON.stringify(goals.map(g => tiles?.[g.id] ?? g.id).sort());
}

export async function verifyRoomPaths(world, wasm, candidates, onProgress) {
  const previous = candidates.format === format ? candidates : null;
  const engine = await instantiateMazeBenchEngineV1(wasm);
  const model = new SolutionsModel(engine, world, null);
  const byName = new Map(model.world.rooms.map(r => [name(r), r]));
  const goalRooms = new Map();
  const gemTiles = {};
  for (const r of model.world.rooms) {
    for (const id of model.goalIds.get(r.fileName)) goalRooms.set(id, name(r));
    for (const o of r.objects) {
      if (goalRooms.has(o.solutionObjectId)) gemTiles[o.solutionObjectId] = [name(r), ...xyz(o)];
    }
  }
  const samePickups = (before, after) => pickups(before, previous.gemTiles) ===
    pickups(after, previous.gemTiles && gemTiles);
  const rooms = {}, rejected = [];
  let tested = 0, paths = 0, arrivals = 0;

  async function step(node, c) {
    model.physics.collected = new Set(node.collected);
    const result = await model.physics.simulateCommand(node.state, node.room, directions[c]);
    ++tested;
    const state = result.final, player = model.player(state);
    if (result.cycle || !player) return { error: result.cycle ? 'cycle' : 'death' };
    const room = result.room || node.room;
    const crossed = node.room !== room || result.animationFrames?.some(f => f.room !== node.room);
    if (!crossed && engineStatesEqualV1(state, node.state, model.blocks)) return { error: 'blocked' };
    const gained = (result.collected || []).filter(id => id && !node.collected.has(id));
    return {
      room, state, player: xyz(player), from: name(node.room), crossed,
      collected: new Set([...node.collected, ...gained]), gained,
      portal: playerOnPortal(room, player)
    };
  }

  for (const [label, list] of Object.entries(previous ? previous.rooms : candidates)) {
    if (!byName.has(label) || !Array.isArray(list)) throw new Error('Unknown room or invalid entries for ' + label);
    rooms[label] = [];
    for (const [i, entry] of list.entries()) {
      const { start = label, approach = '' } = entry;
      const routes = previous ? entry.routes.map(route => route.moves) : entry.routes;
      if (!byName.has(start) || !isWalk(approach) || !Array.isArray(routes) || !routes.every(isWalk)) {
        throw new Error('Invalid path data for ' + label + ' entry ' + (i + 1));
      }
      const reject = (reason, offset, route) => rejected.push({ room: label, entry: i, route, offset, reason });
      const origin = byName.get(start), portal = portalForRoom(origin);
      if (!portal) { reject('no starting spiral', 0); continue; }
      const collected = new Set(), setupGoals = [];
      let node = { room: origin, state: engine.createState(origin), collected, player: xyz(portal), portal: true };
      for (const [index, c] of [...approach].entries()) {
        node = await step(node, c);
        if (node.error) { reject('approach ' + node.error, index + 1); break; }
        for (const id of node.gained) setupGoals.push({ id, room: goalRooms.get(id), at: index + 1 });
      }
      if (node.error) continue;
      if (name(node.room) !== label || (approach && (!node.crossed || node.from === label)) ||
          (entry.from && entry.from !== node.from) ||
          (entry.player && String(entry.player) !== String(node.player))) {
        reject('different landing', approach.length);
        continue;
      }
      const landing = node;
      if (previous && (entry.onPortal !== landing.portal || !samePickups(entry.setupGoals, setupGoals))) {
        reject('different spiral or pickups on arrival', approach.length);
      }
      const best = new Map();
      function record(target, path) {
        if (!best.has(target) || best.get(target).moves.length > path.moves.length) best.set(target, path);
      }
      // A seam can award a gem before the first local input. Keep the pickup
      // on the crossing command instead of requiring a second step here.
      for (const goal of setupGoals) {
        if (goal.room === label && goal.at === approach.length) {
          record('gem ' + goal.id, { moves: '', goals: [], portal: landing.portal ? 0 : null,
            stop: landing.player });
        }
      }
      for (const [j, moves] of routes.entries()) {
        let here = landing, spiral = landing.portal ? 0 : null;
        const goals = [];
        const errorsBefore = rejected.length;
        for (let k = 0; k < moves.length; ++k) {
          here = await step(here, moves[k]);
          if (here.error) { reject(here.error, k + 1, j); break; }
          const targets = [], to = name(here.room);
          for (const id of here.gained) {
            goals.push({ id, room: goalRooms.get(id), at: k + 1 });
            if (goalRooms.get(id) === label) targets.push('gem ' + id);
          }
          if (spiral == null && here.portal && to === label) {
            spiral = k + 1;
            targets.push('spiral');
          }
          if (to !== label) targets.push('exit ' + to + ' ' + here.player);
          if (targets.length) {
            const path = { moves: moves.slice(0, k + 1), goals: goals.slice(), portal: spiral,
              stop: here.player, ...(to !== label ?
                { exit: { room: to, player: here.player, board: boardKey(here.state, model) } } : {}) };
            for (const target of targets) record(target, path);
          }
          if (here.crossed) {
            if (k + 1 !== moves.length || to === label) reject('earlier crossing', k + 1, j);
            break;
          }
          if (k + 1 === moves.length && !targets.length) reject('no objective at end', k + 1, j);
        }
        // Check every original walk before dropping redundant prefixes.
        // Reaching another door into the same room can skip the puzzle.
        if (previous && rejected.length === errorsBefore) {
          const expected = entry.routes[j];
          const to = expected.exit?.room ?? label;
          if (name(here.room) !== to || String(here.player) !== String(expected.stop)) {
            reject('different endpoint', moves.length, j);
          } else if (!samePickups(expected.goals, goals) || (expected.portal != null && spiral == null)) {
            reject('different spiral or pickups', moves.length, j);
          }
        }
      }
      const unique = new Map();
      for (const [target, path] of best) {
        if (!unique.has(path.moves)) unique.set(path.moves, { ...path, targets: [] });
        unique.get(path.moves).targets.push(target);
      }
      const verified = [...unique.values()].sort((a, b) => a.moves.length - b.moves.length);
      rooms[label].push({
        start, approach, setupGoals, from: landing.from || null, player: landing.player,
        onPortal: landing.portal, board: boardKey(landing.state, model),
        pieces: packEntry(landing.room, landing.state), routes: verified
      });
      paths += verified.length;
      ++arrivals;
    }
    onProgress?.({ room: label, arrivals, tested, paths });
  }
  return {
    format, worldSha256: world.sha256, gemTiles,
    wasmSha256: createHash('sha256').update(wasm).digest('hex'),
    arrivals, paths, tested, rooms, rejected
  };
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const { values } = parseArgs({ options: {
    world: { type: 'string' }, wasm: { type: 'string' }, input: { type: 'string' }, output: { type: 'string' },
    room: { type: 'string', multiple: true }, strict: { type: 'boolean' }
  } });
  if (!values.input || !values.output) throw new Error('Provide --input FILE and --output FILE.');
  const world = await loadAuditWorld(values.world);
  const wasm = await readFile(values.wasm || new URL('../engine/current/voxel_physics.wasm', import.meta.url));
  const candidates = JSON.parse(await readFile(values.input, 'utf8'));
  if (values.room) {
    const entries = candidates.format === format ? candidates.rooms : candidates;
    for (const room of values.room) if (!Object.hasOwn(entries, room)) throw new Error('No paths for ' + room);
    for (const room of Object.keys(entries)) if (!values.room.includes(room)) delete entries[room];
  }
  let count = 0;
  const report = await verifyRoomPaths(world, wasm, candidates, progress => {
    if (++count % 16 === 0) console.log(progress);
  });
  await writeFile(values.output, JSON.stringify(report) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(report.paths, 'paths from', report.arrivals, 'entries.', report.rejected.length, 'rejected.');
  if (report.rejected.length) {
    console.table(report.rejected.slice(0, 20));
    if (values.strict) process.exitCode = 1;
  }
}
