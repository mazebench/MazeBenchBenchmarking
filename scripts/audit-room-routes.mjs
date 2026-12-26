// Replay exported commands without activating a benchmark, importing a save,
// or retaining any physics frames. All command numbers in the report are 1-based.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { engineStatesEqualV1 } from '../engine/current/adapter.mjs';
import { instantiateMazeBenchEngineV1 } from '../engine/current/engine.mjs';
import { playerOnPortal, portalForRoom } from '../play/current/room-portals.mjs';
import { decodeVoxelRoom } from '../render/v1/voxel-world-v2.mjs';
import { parseReplay, resolveRoom } from '../replays/v1/import.mjs';
import { SolutionsModel } from '../solutions/v1/model.mjs';

const label = room => room.position.join('x');
const xyz = point => point ? [point.x, point.y, point.z] : null;
const hash = data => createHash('sha256').update(data).digest('hex');

// A previous world can be extracted with git archive without changing the
// working copy. Hash the exact inputs so audits of different edits stay distinct.
export async function loadAuditWorld(directory = path.resolve(import.meta.dirname, '../level-data/v2/main-world'), readAsset = readFile) {
  const digest = createHash('sha256');
  async function read(file) {
    if (path.basename(file) !== file || !file.endsWith('.json')) throw new Error('Invalid room filename.');
    const bytes = await readAsset(path.join(directory, file));
    digest.update(file).update('\0').update(bytes).update('\0');
    return JSON.parse(bytes);
  }
  const { rooms, blocks } = await read('world.json');
  const axis = index => [...new Set(Object.values(rooms).map(pair => pair[index]))].sort();
  const columns = axis(0), rows = axis(1), decoded = [];
  for (const [fileName, position] of Object.entries(rooms)) {
    decoded.push({ ...decodeVoxelRoom(await read(fileName)), fileName, position,
      columnIndex: columns.indexOf(position[0]), rowIndex: rows.indexOf(position[1]) });
  }
  return { rooms: decoded, blocks, sha256: digest.digest('hex') };
}

// Search from the actual crossing outcome, retaining moved objects and gem
// state. An exhausted graph proves only that this landing needs another route
// out of the room. A budget limit says nothing about reachability.
async function probeStart(model, initial, start, limit) {
  const queue = [{ node: initial, moves: '' }], seen = new Set([model.key(initial)]);
  const ledger = model.physics.collected;
  try {
    for (let i = 0; i < queue.length; ++i) {
      const { node, moves } = queue[i];
      queue[i] = null;
      const player = xyz(model.player(node.state));
      if (start.every((v, j) => v === player[j])) return { status: 'found', moves, states: seen.size };
      for (const direction of ['up', 'right', 'down', 'left']) {
        const next = await model.step(node, direction);
        if (!next.changed || next.room !== initial.room || next.crossings.length) continue;
        const key = model.key(next);
        if (seen.has(key)) continue;
        if (seen.size >= limit) return { status: 'limit', states: seen.size };
        seen.add(key);
        queue.push({ node: next, moves: moves + direction[0].toUpperCase() });
      }
    }
    return { status: 'exhausted', states: seen.size };
  } finally {
    model.physics.collected = ledger;
  }
}

// These files are *historical traces*. Keep following a submitted room command
// even if it was never earned, so later skips are visible too. Never award a
// landing for a jump, a failed command or an intermediate animation frame.
export async function auditRoomRoutes(engine, world, replay, {
  probe = [], probeJumps = false, stateLimit = 512, onEntry
} = {}) {
  const probes = new Set(probe.map(name => label(resolveRoom(world, name))));
  const destinations = new Set();
  if (probeJumps) for (const command of replay.commands) {
    if (command.type === 'room') destinations.add(label(resolveRoom(world, command.room)));
  }
  const root = resolveRoom(world, replay.start);
  const model = new SolutionsModel(engine, world, null, root.fileName);
  const rooms = Object.fromEntries(model.world.rooms.map(room => [label(room), {
    start: xyz(model.player(room)), portal: xyz(portalForRoom(room)),
    firstLanding: null, firstStart: null, firstPortal: null, firstDeath: null,
    walks: [], jumps: [], gems: []
  }]));
  let room = model.root, state = model.current.state;
  const collected = new Set(), jumps = [], deaths = [], blocked = [], cycles = [], inactive = [];
  const info = () => rooms[label(room)];
  const position = () => xyz(model.player(state));
  const land = command => {
    const record = info(), p = position();
    record.firstLanding ??= command;
    if (record.start?.every((v, i) => v === p[i])) record.firstStart ??= command;
    if (record.firstPortal === null && playerOnPortal(room, model.player(state))) record.firstPortal = command;
  };
  const begin = (at, from, via, extra = {}) => {
    const walk = { at, from, via, player: position(), ...extra, moves: '', stops: [] };
    info().walks.push(walk);
    // The comparison player needs the actual landing, including objects pushed
    // across the seam. The authored start cannot reproduce a side entrance.
    onEntry?.(at, room, state, model);
    return walk;
  };
  let walk = begin(0, null, 'start');
  land(0);
  model.physics.collected = collected;
  for (const [index, command] of replay.commands.entries()) {
    const at = index + 1, from = label(room);
    if (command.type === 'room') {
      room = resolveRoom(model.world, command.room);
      const target = info(), to = label(room);
      if (!target.start) throw new Error(`Command ${at} requests ${to} without an authored start.`);
      const jump = { at, from, to, beforeLanding: target.firstLanding === null,
        afterFatalEntry: target.firstLanding === null && target.firstDeath !== null,
        beforeStart: target.firstStart === null, noPortal: !target.portal };
      jump.locked = target.firstPortal === null;
      target.jumps.push(at);
      jumps.push(jump);
      state = engine.createState(room);
      state.objects = state.objects.filter(o => !collected.has(o.solutionObjectId));
      walk = begin(at, from, 'room');
      continue;
    }
    if (!model.player(state)) { inactive.push(at); continue; }
    const before = state;
    const result = await model.physics.simulateCommand(state, room, command.direction);
    walk.moves += command.direction[0].toUpperCase();
    if (result.cycle) {
      cycles.push(at);
      walk.stops.push(position());
      continue;
    }
    room = result.room || room;
    state = result.final;
    const p = position(), to = label(room);
    walk.stops.push(p);
    const record = info();
    if (!p) {
      deaths.push({ at, from, to, direction: command.direction, player: xyz(model.player(before)) });
      record.firstDeath ??= at;
      continue;
    }
    const crossing = from !== to || result.animationFrames?.some(frame => frame.room.fileName !== room.fileName);
    if (crossing) {
      const trace = [];
      let previous = from;
      for (const frame of result.animationFrames || []) {
        if (label(frame.room) === previous) continue;
        previous = label(frame.room);
        trace.push({ room: previous, player: xyz(model.player(frame.state)) });
      }
      walk = begin(at, from, 'walk', { direction: command.direction, trace });
    } else if (engineStatesEqualV1(before, state, model.blocks)) {
      blocked.push(at);
      continue;
    }
    land(at);
    for (const id of result.collected || []) {
      if (!id || collected.has(id)) continue;
      collected.add(id);
      const target = model.rooms.get(id.slice(0, id.lastIndexOf(':')));
      rooms[label(target)].gems.push({ at, id, player: p });
    }
    const beforeFirstJump = destinations.has(to) && !record.jumps.length && record.firstStart === null;
    if (crossing && (probes.has(to) || beforeFirstJump) && record.start) {
      walk.startRoute = await probeStart(model, {
        room: room.fileName, state, collected: [...collected]
      }, record.start, stateLimit);
    }
  }
  const entries = Object.values(rooms);
  const blockedJumps = jumps.filter(jump => jump.locked);
  const approaches = {};
  if (probeJumps) for (const name of destinations) {
    const record = rooms[name];
    if (record.firstStart !== null && record.firstStart < record.jumps[0]) continue;
    const routes = record.walks.filter(w => w.via === 'walk' && w.at < record.jumps[0]);
    const status = !routes.length ? 'noLanding'
      : routes.some(w => w.startRoute?.status === 'found') ? 'found'
      : routes.every(w => w.startRoute?.status === 'exhausted') ? 'exhausted' : 'limit';
    (approaches[status] ??= []).push(name);
  }
  return {
    start: label(root), commands: replay.commands.length, moves: replay.commands.length - jumps.length,
    roomCommands: jumps.length, gems: collected.size, totalGems: [...model.goalIds.values()].flat().length,
    roomsWithLanding: entries.filter(r => r.firstLanding !== null).length,
    startsReached: entries.filter(r => r.firstStart !== null).length,
    portalsReached: entries.filter(r => r.firstPortal !== null).length,
    beforeLanding: jumps.filter(j => j.beforeLanding).length,
    beforeStart: jumps.filter(j => j.beforeStart).length,
    locked: blockedJumps.length, lockedRooms: new Set(blockedJumps.map(j => j.to)).size,
    firstLocked: blockedJumps[0] ?? null, ...(probeJumps ? { approaches } : {}),
    blocked, cycles, deaths, inactive, jumps, rooms
  };
}

// A diagnostic trace can reach every gem after taking a forbidden jump.
// Only a clean walk through the final pickup proves the whole layout.
export function completionErrors(report, { allPortals = true } = {}) {
  const issues = [];
  if (report.start !== 'HxI') issues.push('The route must begin at HxI.');
  if (report.locked) issues.push('Locked jump to ' + report.firstLocked.to + ' at command ' + report.firstLocked.at + '.');
  for (const field of ['deaths', 'cycles', 'inactive', 'blocked']) {
    if (report[field].length) issues.push(field + ' at command ' + (report[field][0].at ?? report[field][0]) + '.');
  }
  const missing = Object.keys(report.rooms).filter(name => report.rooms[name].firstPortal === null);
  if (allPortals && missing.length) issues.push('Unreached portals include ' + missing.slice(0, 8).join(', ') + '.');
  if (report.gems !== report.totalGems) issues.push('Collected ' + report.gems + ' of ' + report.totalGems + ' gems.');
  else if (report.totalGems && !Object.values(report.rooms).some(r => r.gems.at(-1)?.at === report.commands)) {
    issues.push('The route continues after the final gem.');
  }
  return issues;
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    world: { type: 'string' }, wasm: { type: 'string' }, probe: { type: 'string', multiple: true },
    'probe-jumps': { type: 'boolean' }, verify: { type: 'boolean' }, 'verify-win': { type: 'boolean' },
    json: { type: 'boolean' }, help: { type: 'boolean' }
  } });
  if (values.help || !positionals.length) {
    console.log('node scripts/audit-room-routes.mjs [--world DIR] [--wasm FILE] [--probe ROOM] [--probe-jumps] [--verify | --verify-win] [--json] SOLUTION ...');
    console.log('--verify requires HxI, every portal and every gem, with no illegal jumps, deaths, cycles, idle or trailing moves.');
    console.log('--verify-win checks the same rules but allows unused portals to stay locked.');
    console.log('--probe ROOM searches each physical entry for a walk to the start. Repeat for other rooms.');
    console.log('--probe-jumps tests entries before each first premature jump. Both use up to 512 states per entry.');
    if (!values.help) process.exitCode = 1;
    return;
  }
  const root = path.resolve(import.meta.dirname, '..');
  const world = await loadAuditWorld(values.world);
  const wasm = await readFile(values.wasm ?? path.join(root, 'engine/current/voxel_physics.wasm'));
  const engine = await instantiateMazeBenchEngineV1(wasm);
  if (!values.json) {
    console.log(`World ${world.sha256}  WASM ${hash(wasm)}`);
    console.log('Diagnostic replay continues after locked jumps. Later results are conditional.');
  }
  for (const file of positionals) {
    const input = await readFile(file, 'utf8');
    const replay = parseReplay(input);
    if (replay.saved) throw new Error('Export a Full solution with commands first.');
    const report = await auditRoomRoutes(engine, world, replay, { probe: values.probe, probeJumps: values['probe-jumps'] });
    const verify = values.verify || values['verify-win'];
    if (verify) {
      report.errors = completionErrors(report, { allPortals: Boolean(values.verify) });
      if (report.errors.length) process.exitCode = 1;
    }
    if (values.json) {
      console.log(JSON.stringify({ file: path.basename(file), inputSha256: hash(input),
        worldSha256: world.sha256, wasmSha256: hash(wasm), ...report }));
    } else {
      const first = report.firstLocked;
      console.log(`${path.basename(file)}  ${report.moves} moves, ${report.roomCommands} jumps, ${report.gems} gems, ` +
        `${report.roomsWithLanding} rooms with living landings, ${report.portalsReached} portals, ${report.deaths.length} deaths, ${report.blocked.length} unchanged moves`);
      if (verify) console.log(report.errors.length ? report.errors.join(' ') : 'Complete route verified.');
      console.log(`  ${report.beforeLanding} before a living landing, ${report.beforeStart} before standing at spawn, ` +
        `${report.locked} locked jumps across ${report.lockedRooms} rooms` +
        (first ? `. First at #${first.at}, ${first.from} → ${first.to}.` : '.'));
      for (const [status, names] of Object.entries(report.approaches ?? {})) {
        console.log(`  ${status} (${names.length})  ${names.join(', ')}`);
      }
      for (const name of values.probe ?? []) {
        const room = label(resolveRoom(world, name)), record = report.rooms[room];
        for (const walk of record.walks) {
          const route = walk.startRoute;
          if (route) console.log(`  #${walk.at} ${walk.from} → ${room} (${walk.player}) to start (${record.start}) ` +
            `${route.status} after ${route.states} states${route.moves ? ' · ' + route.moves : ''}`);
        }
      }
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) await main();
