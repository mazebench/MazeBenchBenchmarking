import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { engineGenericIdForObject } from '../engine/current/adapter.mjs';
import { instantiateMazeBenchEngineV1 } from '../engine/current/engine.mjs';
import { parseReplay } from '../replays/v1/import.mjs';
import { packEntry } from '../replays/v1/review/entry.mjs';
import { auditRoomRoutes, completionErrors, loadAuditWorld } from './audit-room-routes.mjs';

const hash = input => createHash('sha256').update(input).digest('hex');

// The same actor can arrive from different rooms, with different source IDs.
// Compare physical objects and mechanism state, never the actor's filename.
export function boardKey(state, model) {
  const objects = state.objects.map(o => JSON.stringify([
    o.x, o.y, o.z, o.blockId, model.role(o), engineGenericIdForObject(o, model.blocks)
  ])).sort();
  return hash(JSON.stringify([state.width, state.height, objects]));
}

export async function reviewRun(engine, world, input, name, { onReport } = {}) {
  const replay = parseReplay(input);
  if (replay.saved) throw new Error(name + ' needs an exported full solution with commands.');
  const entries = new Map();
  const report = await auditRoomRoutes(engine, world, replay, {
    onEntry(at, room, state, model) {
      entries.set(at, { board: boardKey(state, model), pieces: packEntry(room, state) });
    }
  });
  onReport?.(report);
  const jumps = new Map(report.jumps.map(j => [j.at, j]));
  const deaths = new Map(report.deaths.map(d => [d.at, d]));
  const arrivals = new Map(), goals = [];
  for (const [label, record] of Object.entries(report.rooms)) {
    for (const walk of record.walks) arrivals.set(walk.at, { room: label, player: walk.player });
    for (const { at, id } of record.gems) goals.push({ room: label, at, id });
  }
  goals.sort((a, b) => a.at - b.at);
  const rooms = {};
  for (const [label, record] of Object.entries(report.rooms)) {
    rooms[label] = record.walks.map(walk => {
      const { at, via, from, player, moves } = walk, end = at + moves.length;
      const jump = jumps.get(at), next = jumps.get(end + 1), death = deaths.get(end);
      // A seam command belongs to the room it departs. A gem picked up on
      // arrival also belongs to the new room and costs zero moves from there.
      const exit = moves.length ? arrivals.get(end) : null;
      const gems = goals.filter(g => g.room === label && g.at >= at && g.at <= end);
      return {
        at, via, from, player, moves, ...entries.get(at), gems,
        ...(walk.trace?.length > 1 ? { trace: walk.trace } : {}),
        ...(jump ? { locked: jump.locked, early: jump.beforeStart } : {}),
        ...(death ? { death: death.to } : exit ? { exit } : next ? { jump: next.to } : {}),
        ...(record.firstPortal !== null && record.firstPortal >= at && record.firstPortal <= end
          ? { portal: record.firstPortal - at } : {})
      };
    });
  }
  return {
    name, sha256: hash(input), commands: report.commands, moves: report.moves,
    portals: report.portalsReached, landings: report.roomsWithLanding,
    winErrors: completionErrors(report, { allPortals: false }),
    jumps: report.roomCommands, locked: report.locked, beforeStart: report.beforeStart,
    deaths: report.deaths.length, inactive: report.inactive, cycles: report.cycles, blocked: report.blocked,
    goals, rooms
  };
}

export async function buildReview({ worldDirectory, wasmPath, files }) {
  const world = await loadAuditWorld(worldDirectory);
  const wasm = await readFile(wasmPath);
  const engine = await instantiateMazeBenchEngineV1(wasm);
  const runs = [];
  for (const file of files) {
    const name = basename(file);
    console.log('Replaying ' + name);
    const run = await reviewRun(engine, world, await readFile(file, 'utf8'), name);
    runs.push(run);
    console.log(name, run.commands, 'commands,', run.goals.length, 'gems,', run.locked, 'locked jumps');
  }
  const wasmSha256 = hash(wasm), worldSha256 = world.sha256;
  return {
    format: 'mazebench-solution-review-v1', worldSha256, wasmSha256,
    key: hash(JSON.stringify([worldSha256, wasmSha256, runs.map(run => run.sha256)])),
    runs
  };
}
