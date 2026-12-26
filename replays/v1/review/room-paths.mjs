import { encodeCSV } from './guide-data.mjs';

// Entrances are separate experiments. Preserve their exact pieces and prior
// pickups, but never concatenate two paths just because they share a room.
export function indexRoomPaths(report) {
  const rooms = new Map(), runs = [];
  const grid = Object.keys(report.rooms).sort((a, b) => a[2].localeCompare(b[2]) || a.localeCompare(b));
  for (const room of grid) {
    const entries = [];
    rooms.set(room, entries);
    report.rooms[room].forEach((arrival, landing) => {
      const { start, approach, setupGoals, pieces, player, from } = arrival;
      const pickups = setupGoals.filter(g => g.room === room && g.at === approach.length)
        .map(g => ({ ...g, at: 0 }));
      const routes = arrival.routes.length ? arrival.routes : [{
        moves: '', goals: [], targets: [], portal: arrival.onPortal ? 0 : null, stop: player
      }];
      routes.forEach((path, number) => {
        const { moves, exit, stop, portal } = path;
        const gems = [...pickups, ...path.goals.filter(g => g.room === room)];
        const pathEnd = !arrival.routes.length ? 'No local path recorded'
          : gems.length && gems.at(-1).at === moves.length ? 'Collect gem' : 'Reach spiral';
        const visit = { via: from ? 'walk' : 'spiral', from, pieces, player, at: 0, moves,
          board: arrival.board, exit, stop, portal, gems, pathEnd };
        const run = { name: 'From the ' + start + ' spiral', commands: moves.length,
          goals: [...setupGoals.map(g => ({ ...g, at: 0 })), ...path.goals], rooms: { [room]: [visit] } };
        const entry = { room, visit, arrival, landing, number, run, index: runs.length, order: 0,
          end: moves.length };
        entries.push(entry);
        runs.push([entry]);
      });
    });
  }
  return { grid, rooms, runs };
}

// Optionally include the real walk from a spiral. The ledger then starts
// empty and all commands, including the crossing, play in their original order.
export function withApproach(entry, origin) {
  const { room, arrival, visit, number } = entry;
  const { start, approach, setupGoals } = arrival;
  if (!approach) return entry;
  const shift = g => ({ ...g, at: g.at + approach.length });
  const goals = [...setupGoals, ...(arrival.routes[number]?.goals || []).map(shift)];
  const full = { ...visit, via: 'spiral', from: null, moves: approach + visit.moves,
    gems: goals.filter(g => g.room === room), pieces: [[0, origin.objects.length]],
    player: [origin.portal.x, origin.portal.y, origin.portal.z],
    portal: visit.portal == null ? null : visit.portal + approach.length };
  const run = { ...entry.run, goals, commands: full.moves.length, rooms: { [start]: [full] },
    marks: [{ at: approach.length, title: 'Enter ' + room }] };
  return { ...entry, local: entry, playRoom: start, visit: full, run, end: run.commands };
}

export function choosePath(entries, landing, number) {
  const same = entries.filter(e => e.landing === landing);
  const pool = same.length ? same : entries;
  return same[number] || pool.find(e => e.visit.gems.length)
    || pool.find(e => e.visit.exit && e.visit.exit.room !== e.visit.from)
    || pool.find(e => e.visit.portal > 0) || pool.find(e => e.visit.exit) || pool[0];
}

export function pathQuery(entry) {
  const { room, landing, number } = entry;
  return new URLSearchParams({ paths: 1, room, entry: landing, path: number, ...(entry.local && { approach: 1 }) });
}

export async function loadPathIndex(review) {
  if (!review.hasPaths) throw new Error('No room paths loaded. Open the guide without ?paths=1 to see recorded visits.');
  const response = await fetch('/room-paths.json');
  if (!response.ok) throw new Error('Unable to load the verified room paths.');
  const bytes = await response.arrayBuffer();
  const report = JSON.parse(new TextDecoder().decode(bytes));
  if (report.worldSha256 !== review.worldSha256 || report.wasmSha256 !== review.wasmSha256) {
    throw new Error('The world changed. Reload to see the latest paths.');
  }
  const index = indexRoomPaths(report);
  if (!index.runs.length) throw new Error('No verified landings found.');
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const sha256 = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
  return { index, report, sha256 };
}

// Each independent movie has its own time zero and gem ledger. Index all
// visits for ranking, then hand only the selected ledger to the worker.
export function comparisonPaths(index, reference) {
  const entries = new Map(), rooms = {};
  for (const room of Object.keys(reference.rooms)) {
    const list = index.rooms.get(room) || [];
    rooms[room] = list.map(entry => {
      entries.set(entry.visit, entry);
      return entry.visit;
    });
  }
  return { name: 'Room paths', rooms, entries, local: true };
}

export function pathsCSV(index, base) {
  const rows = [['Room', 'Starting spiral', 'Approach UDLR', 'From', 'Landing XYZ',
    'Local moves', 'Spiral command', 'Gem commands', 'Destination', 'Final XYZ', 'Local UDLR', 'Replay']];
  for (const [entry] of index.runs) {
    const { room, arrival, visit: v } = entry;
    const url = new URL(base);
    url.search = pathQuery(entry);
    rows.push([room, arrival.start, arrival.approach, v.from, v.player.join(', '), v.moves.length,
      v.portal, v.gems.map(g => g.at).join(' / '), v.exit?.room || v.pathEnd,
      v.stop.join(', '), v.moves, url.href]);
  }
  return encodeCSV(rows);
}
