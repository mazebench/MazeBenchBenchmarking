// A physical crossing is one command, shared by the end of the old visit
// and the start of the new one. A jump occupies a separate command.
export function indexWalkthrough(review) {
  const rooms = new Map(), byVisit = new Map();
  const runs = review.runs.map((run, index) => {
    const list = [];
    for (const [room, visits] of Object.entries(run.rooms)) {
      if (!rooms.has(room)) rooms.set(room, []);
      visits.forEach((visit, number) => {
        const entry = { room, visit, number, run, index, end: visit.at + visit.moves.length };
        list.push(entry);
        rooms.get(room).push(entry);
        byVisit.set(visit, entry);
      });
    }
    list.sort((a, b) => a.visit.at - b.visit.at);
    list.forEach((entry, i) => { entry.order = i; });
    return list;
  });
  const grid = [...rooms.keys()].sort((a, b) => a[2].localeCompare(b[2]) || a.localeCompare(b));
  return { rooms, runs, grid, byVisit };
}

export function atCommand(list, at) {
  if (!Number.isInteger(at) || at < 0 || !list.length || at > list.at(-1).end) return;
  let lo = 0, hi = list.length;
  while (lo < hi) {
    const i = (lo + hi) >>> 1;
    if (list[i].visit.at > at) hi = i;
    else lo = i + 1;
  }
  const entry = list[lo - 1];
  return entry && at <= entry.end ? entry : undefined;
}

export function chooseVisit(entries, runIndex, visitIndex) {
  const same = entries.filter(v => v.index === runIndex);
  if (same[visitIndex]) return same[visitIndex];
  const pool = same.length ? same : entries;
  return pool.find(v => v.visit.gems.length) || pool.find(v => v.visit.exit) || pool[0];
}

export function exitText(visit) {
  if (visit.death) return 'Death in ' + visit.death;
  if (visit.exit) return visit.exit.room + ' (' + visit.exit.player.join(', ') + ')';
  if (visit.jump) return 'Jump to ' + visit.jump;
  return visit.pathEnd || 'End of run';
}

export function walkthroughCSV(review, base) {
  const rows = [['Room', 'Run', 'Visit', 'Entry', 'From', 'Landing XYZ', 'Arrival command', 'Spiral command',
    'Moves', 'Gem commands', 'Exit', 'Exit XYZ', 'Next jump', 'Locked arrival', 'UDLR', 'Replay']];
  for (const list of indexWalkthrough(review).runs) {
    for (const { index, room, number, visit: v } of list) {
      const url = new URL(base);
      url.search = new URLSearchParams({ room, run: index, visit: number });
      rows.push([room, index + 1, number + 1, v.via, v.from, v.player.join(', '), v.at,
        v.portal == null ? '' : v.at + v.portal, v.moves.length, v.gems.map(g => g.at).join(' / '),
        v.exit?.room, v.exit?.player.join(', '), v.jump, v.locked ? 'Yes' : '', v.moves, url.href]);
    }
  }
  return encodeCSV(rows);
}

export function encodeCSV(rows) {
  const cell = value => {
    const s = String(value ?? '');
    return '"' + (/^[=+@\-\t\r]/.test(s) ? "'" : '') + s.replaceAll('"', '""') + '"';
  };
  return '\uFEFF' + rows.map(row => row.map(cell).join(',')).join('\r\n') + '\r\n';
}
