// Measured from the settled entrance to a particular pickup or physical exit.
// A jump has no walking cost and is never itself an exit solution.
const key = value => JSON.stringify(value);
const closest = (entries, weight) => entries.reduce((best, entry) =>
  !best || weight(entry) < weight(best) ? entry : best, null);

// A lift or block can diverge while the player is still on the same tile.
// Samples are sorted separately, so only pair transitions with equal origins.
export function mechanismDetail({ expected, actual }) {
  const a = expected.sample, b = actual.sample;
  const position = cell => '(' + cell.slice(0, 3).join(', ') + ')';
  const describe = cell => cell[3] + ' ' + position(cell);
  if (a?.from && key(a.from) === key(b?.from)) {
    const sameTile = a.to && b.to && position(a.to) === position(b.to);
    const result = cell => !cell ? 'removed' : sameTile ? describe(cell) + ' [type ' + cell[5] + ']'
      : cell[3] === a.from[3] ? position(cell) : describe(cell);
    return describe(a.from) + ' · recorded ' + result(a.to) + ' · saved ' + result(b.to);
  }
  const example = change => !change ? 'no other change' : !change.from ? 'added ' + describe(change.to)
    : !change.to ? 'removed ' + describe(change.from) : describe(change.from) + ' → ' + describe(change.to);
  return 'Recorded ' + example(a) + ' · saved ' + example(b);
}

function target(visit, goal, distance, landing) {
  const pickups = visit.gems.filter(g => g.at <= visit.at + distance).map(g => g.comparisonId ?? g.id).sort();
  // A room command always restores the same authored board. Its source
  // matters for unlock legality, but has no effect on moves after arrival.
  // Keep physical approaches distinct, even at the same coordinates.
  const spiral = visit.via === 'room' || visit.via === 'spiral' || visit.via === 'start';
  const requirements = {
    entrance: key(spiral ? ['spiral', visit.player] : [visit.via, visit.from, visit.player]),
    board: visit.board,
    pickups: key(pickups),
    landing: landing ? key([landing.player, landing.board]) : ''
  };
  // A neighboring room can contain several disconnected corridors. The
  // precise destination, including height, identifies the exit objective.
  const tile = goal.includes(':') ? null : visit.exit?.player;
  const objectiveKey = key([goal, tile]);
  return { visit, goal, tile, objectiveKey, distance, requirements,
    signature: key([objectiveKey, requirements]) };
}

// A link can name two visits without naming their objective. Prefer their
// shared target. A room's highest-ranked gem may belong to a different visit.
export function objectiveForPair(entry, run, left, right, preferred) {
  if (preferred === -1 || (!left && !right)) return preferred;
  const candidates = entry.objectives.map((item, i) => {
    const a = left && entry.all[0].find(t => t.visit === left && t.objectiveKey === item.objectiveKey);
    const b = right && entry.all[run]?.find(t => t.visit === right && t.objectiveKey === item.objectiveKey);
    if ((left && !a) || (right && !b)) return null;
    const standard = item.choices[0];
    const priority = a && standard?.signature === a.signature ? 0 :
      b && standard?.signature === b.signature ? 1 : item.choices[run]?.visit === right ? 2 : 3;
    return { i, priority };
  }).filter(Boolean);
  if (candidates.some(c => c.i === preferred)) return preferred;
  return candidates.sort((a, b) => a.priority - b.priority)[0]?.i ?? -1;
}

export function differences(left, right) {
  if (!left || !right) return ['missing visit'];
  if (left.goal !== right.goal) return ['objective'];
  const reasons = [];
  const a = left.requirements, b = right.requirements;
  if (a.entrance !== b.entrance) reasons.push('entrance');
  if (a.board !== b.board) reasons.push('board');
  if (a.pickups !== b.pickups) reasons.push('pickups');
  if (left.objectiveKey !== right.objectiveKey) reasons.push('exit landing');
  else if (a.landing !== b.landing) reasons.push('exit board');
  return reasons;
}

export function targetsForVisit(visit, next) {
  const targets = visit.gems.map(g => target(visit, g.comparisonId ?? g.id, g.at - visit.at));
  if (visit.exit) targets.push(target(visit, visit.exit.room, visit.moves.length, next));
  return targets;
}

// A changed board can hide the most interesting shortcuts. Rank those
// separately from strict matches. A comparison must retain every pickup
// and, for an exit, the final tile in the next room.
export function alternativeRoutes(all) {
  const best = {};
  for (let index = 1; index < all.length; index++) {
    for (const candidate of all[index]) {
      const eligible = all[0].filter(a => a.objectiveKey === candidate.objectiveKey &&
        a.requirements.pickups === candidate.requirements.pickups);
      const same = eligible.filter(a => a.requirements.entrance === candidate.requirements.entrance);
      if (same.some(a => a.signature === candidate.signature)) continue;
      const original = closest(same.length ? same : eligible, a => a.distance);
      if (!original || original.distance <= candidate.distance) continue;
      const kind = same.length ? 'board' : 'entry';
      const gap = original.distance - candidate.distance;
      if (!best[kind] || best[kind].gap < gap) best[kind] = { original, candidate, index, gap };
    }
  }
  return best;
}

// Compare routes to the same gem or exact exit, including approaches on
// edited boards. A different exit is a separate route, never a move saving.
export function largestCut(entry, run = 1, minimum = 200) {
  let best;
  const originals = new Map();
  for (const target of entry.all[0]) {
    const other = originals.get(target.signature);
    if (!other || target.distance < other.distance) originals.set(target.signature, target);
  }
  for (const original of originals.values()) {
    if (original.distance < minimum) continue;
    for (const candidate of entry.all[run] || []) {
      if (original.objectiveKey !== candidate.objectiveKey ||
          original.requirements.pickups !== candidate.requirements.pickups) continue;
      const gap = original.distance - candidate.distance;
      if (gap <= 0 || gap < (best?.gap || 0)) continue;
      const reasons = differences(original, candidate);
      if (best && gap === best.gap && reasons.length >= best.reasons.length) continue;
      best = { room: entry.room, index: run, original, candidate, gap, reasons,
        goal: entry.objectives.findIndex(o => o.choices[0] === original) };
    }
  }
  return best;
}

export function skippedRooms(reference, run) {
  return Object.keys(reference.rooms).filter(room => reference.rooms[room].length && !run.rooms[room]?.length)
    .sort((a, b) => a[2].localeCompare(b[2]) || a.localeCompare(b));
}

export function roomCatalog(review) {
  const runs = review.runs.map(run => {
    const visits = Object.values(run.rooms).flat();
    const arrivals = run.local ? null : new Map(visits.map(visit => [visit.at, visit]));
    return Object.fromEntries(Object.entries(run.rooms).map(([room, walks]) => [room,
      walks.flatMap(visit => targetsForVisit(visit, run.local ? visit.exit : arrivals.get(visit.at + visit.moves.length)))]));
  });
  return Object.keys(runs[0]).map(room => {
    const visits = review.runs.map(run => run.rooms[room]);
    const all = runs.map(run => run[room]);
    const objectives = [], used = new Set();
    // Keep separate canonical approaches to the same exit. A longer detour
    // that picked up a gem must never lose to a visit that skipped that gem.
    for (const reference of all.flat()) {
      if (used.has(reference.signature)) continue;
      const alternatives = all.map(options => options.filter(option => option.objectiveKey === reference.objectiveKey));
      if (!all[0].includes(reference) && alternatives[0].length) continue;
      used.add(reference.signature);
      const choices = alternatives.map(list => {
        const matching = list.filter(o => o.signature === reference.signature);
        const approach = list.filter(o => o.requirements.entrance === reference.requirements.entrance &&
          o.requirements.pickups === reference.requirements.pickups);
        return closest(matching.length ? matching : approach.length ? approach : list, o => o.distance);
      });
      const canonical = choices[0];
      const peers = choices.slice(1).filter(Boolean);
      const matches = peers.filter(o => o.signature === canonical?.signature);
      const best = closest(matches.length ? matches : peers, o => o.distance);
      const saved = best && canonical ? canonical.distance - best.distance : null;
      objectives.push({
        goal: reference.goal, tile: reference.tile, objectiveKey: reference.objectiveKey,
        gem: reference.goal.includes(':'), choices,
        matched: !!matches.length, saved, selected: best ? choices.indexOf(best) : 1,
        otherEntry: !!canonical && peers.some(p => p.signature !== canonical.signature)
      });
    }
    const priority = o => o.matched && o.saved > 0 ? 0 : o.gem ? 1 : o.otherEntry ? 2 : 3;
    objectives.sort((a, b) => priority(a) - priority(b) || (b.saved || 0) - (a.saved || 0));
    const gain = Math.max(0, ...objectives.filter(o => o.matched).map(o => o.saved));
    return {
      room, visits, all, objectives, gain, alternatives: alternativeRoutes(all),
      hasGems: objectives.some(o => o.gem),
      hasAlternative: objectives.some(o => o.otherEntry || o.choices[0] === null),
      hasEarlyJump: visits.slice(1).flat().some(visit => visit.locked)
    };
  });
}

export function firstDifference(a, b) {
  let step = 0;
  while (step < a.length && a[step] === b[step]) ++step;
  return step === a.length && step === b.length ? null : step;
}

export function visitNeighbors(run) {
  const ordered = Object.entries(run.rooms)
    .flatMap(([room, visits]) => visits.map(visit => ({ room, visit })))
    .sort((a, b) => a.visit.at - b.visit.at);
  return new Map(ordered.map(({ visit }, i) => [visit, { before: ordered[i - 1], after: ordered[i + 1] }]));
}
