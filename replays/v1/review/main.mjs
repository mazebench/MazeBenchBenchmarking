import { loadBrowserWorld } from '../../../ui/browser-world.mjs';
import { differences, firstDifference, largestCut, mechanismDetail, objectiveForPair, roomCatalog, skippedRooms, visitNeighbors } from './comparisons.mjs';
import { label, Panel, showReviewVersion } from './panel.mjs';
import { comparisonGoals, referenceWorld, setComparisonGoals } from './reference.mjs';
import { loadNotes, notesKey, revealInList, saveNote } from './notes.mjs';
import { comparisonPaths, loadPathIndex, pathQuery } from './room-paths.mjs';

const $ = id => document.getElementById(id);
const node = (tag, text, className) => {
  const el = document.createElement(tag);
  if (text != null) el.textContent = text;
  if (className) el.className = className;
  return el;
};
const number = n => n.toLocaleString('en-US');
const gridIndex = s => s.charCodeAt(2) * 26 + s.charCodeAt(0);
const settings = new URLSearchParams(location.search);
let review, catalog, current, objective, panels, visible, selected;
let playing = [], last, frame, notes, activeFilter;
const nameFor = i => i === 0 ? 'Canonical' : (review.runs[i].name || 'Run ' + i).replace(/\.(?:json|txt)$/i, '');
const marksFor = (i, visit) => (review.runs[i].marks || []).filter(m => visit && m.at > visit.at && m.at <= visit.at + visit.moves.length);
const normalize = s => s.toUpperCase().replace(/[×X\s]/g, '');
let locations, historyByRun, checks, trial, pendingStep, localPaths;
const checkFor = visit => checks?.visits?.[visit?.at];
const misses = entry => entry.visits[0].filter(v => checkFor(v)?.objectiveReached === false);
const changed = entry => entry.visits[0].filter(v => checkFor(v) && checkFor(v).status !== 'same');

function objectiveName(item) {
  return item.gem
    ? 'Gem at ' + (locations.get(item.goal) || item.goal)
    : 'Exit to ' + label(item.goal) + ' (' + item.tile.join(', ') + ')';
}

function pause() {
  cancelAnimationFrame(frame);
  playing = [];
  $('play').textContent = 'Play both';
  for (const panel of panels || []) {
    panel.single.textContent = '▶';
    panel.single.setAttribute('aria-label', 'Play this visit');
  }
}

function tick(now) {
  const elapsed = Math.min(240, now - last) * parseFloat($('speed').value);
  last = now;
  for (const panel of playing) if (panel.time < panel.duration) panel.show(panel.time + elapsed);
  if (playing.some(panel => panel.time < panel.duration)) frame = requestAnimationFrame(tick);
  else pause();
}

function toggle(which) {
  const stop = which ? playing.includes(which) : playing.length;
  pause();
  if (stop) return;
  playing = (which ? [which] : panels).filter(p => p.duration);
  if (!playing.length) return;
  if (playing.every(p => p.time === p.duration)) for (const panel of playing) panel.go(0);
  for (const p of playing) {
    p.single.textContent = 'Ⅱ';
    p.single.setAttribute('aria-label', 'Pause playback');
  }
  $('play').textContent = 'Pause';
  last = performance.now();
  frame = requestAnimationFrame(tick);
}

function step(delta) { pause(); for (const p of panels) p.advance(delta); }

function updateTransport() {
  const ready = panels.every(p => !p.visit || p.movie) && panels.some(p => p.duration);
  if (ready && pendingStep != null) {
    for (const panel of panels) panel.go(pendingStep);
    pendingStep = null;
  }
  for (const id of ['home', 'play', 'back', 'forward']) $(id).disabled = !ready;
  const [a,b] = panels;
  const difference = !trial && a.visit && b.visit ? firstDifference(a.visit.moves, b.visit.moves) : null;
  $('difference').disabled = !ready || difference == null;
  $('difference').title = difference == null ? 'No different move to show' : 'Pause after ' + difference + ' shared moves';
  $('finish').disabled = !ready || !panels.some(p => p.target);
  $('reset-view').disabled = !panels.some(p => p.movie);
  $('difference').onclick = () => { pause(); for (const panel of panels) panel.go(difference); };
}

function describePair() {
  const [left, right] = panels;
  const a = left.target, b = right.target;
  let text;
  if (objective && (!a || !b)) {
    text = objectiveName(objective) + ' · ' + (a ? 'missing from this run' : 'missing from canonical');
  } else if (!a || !b) {
    text = 'Individual visits · compare each recorded entrance and exit';
  } else {
    const reasons = differences(a, b);
    if (reasons.length && reasons.every(r => r === 'board' || r === 'exit board')) {
      text = (a.visit.exit && !a.goal.includes(':') ? 'Same entrance and exit tile' : 'Same entrance and pickups') +
        ' · ' + (reasons.length === 2 ? 'both boards changed' : reasons[0] + ' changed');
    } else if (reasons.length) text = 'Different ' + reasons.join(', ') + ' · counts shown separately';
    else {
      const delta = a.distance - b.distance;
      const gap = delta === 0 ? 'same move count' : number(Math.abs(delta)) + (delta > 0 ? ' fewer' : ' more') + ' moves';
      text = 'Same entrance, board and pickups · ' + gap;
    }
  }
  if (activeFilter === 'cuts' && a && b && a.distance > b.distance && a.signature !== b.signature) {
    text = number(a.distance - b.distance) + ' fewer local moves · ' + text;
  }
  if ([left, right].some(p => p.visit?.locked)) text += ' · starts with a locked jump';
  if ([left, right].some(p => p.visit && !review.runs[p.index].local && current.visits[p.index].indexOf(p.visit) > 0)) text += ' · repeat visit';
  if (localPaths) text += ' · local path only';
  $('match').textContent = text;
  $('same-path').hidden = !review.hasPaths || !!localPaths || !a || !!b;
  if (!$('same-path').hidden) $('same-path').href = './?' + new URLSearchParams({
    paths: 1, room: current.room, a: a.visit.at, target: a.objectiveKey
  });
}

function showPanel(panel, i, visit, target) {
  const run = review.runs[i];
  panel.index = i;
  const movie = run.local ? { ...run, goals: run.entries.get(visit)?.run.goals || [] } : run;
  panel.display(current.room, movie, nameFor(i), visit, target, marksFor(i, visit), historyByRun[i].get(visit),
    objective && !visit ? objectiveName(objective) + ' is absent from this run.' : undefined);
}

function changeVisit(panel, visitIndex) {
  const choices = panels.map(p => p === panel ? current.visits[p.index][visitIndex] : p.visit);
  if (trial && panel === panels[0]) choices[1] = null;
  const i = objectiveForPair(current, selected, ...choices, current.objectives.indexOf(objective));
  chooseObjective(i, false, { pair: choices, selectedRun: selected });
}

function follow(panel, direction) {
  const neighbors = historyByRun[panel.index].get(panel.visit);
  const next = direction < 0 ? neighbors.before : neighbors.after;
  if (!next) return;
  const entry = catalog.find(row => row.room === next.room);
  if (!visible.includes(entry)) {
    $('search').value = '';
    $('filter').value = 'all';
  }
  const goal = entry.objectives.findIndex(item => item.choices[panel.index]?.visit === next.visit);
  showRoom(entry, false, { side: panels.indexOf(panel), visit: next.visit, goal });
}

function updateLink() {
  const url = new URL(location.href);
  url.search = new URLSearchParams({
    room: current.room, run: selected, goal: current.objectives.indexOf(objective),
    a: panels[0].visit?.at ?? '', b: panels[1].visit?.at ?? ''
  });
  if ($('order').value === 'grid') url.searchParams.set('order', 'grid');
  if ($('filter').value !== 'all') url.searchParams.set('filter', $('filter').value);
  if ($('hide-reviewed').checked) url.searchParams.set('hide', 'reviewed');
  const local = localPaths?.entries.get(panels[1].visit);
  if (localPaths) {
    url.searchParams.delete('b');
    url.searchParams.set('paths', '1');
    if (local) for (const [key, value] of pathQuery(local)) url.searchParams.set(key, value);
  }
  history.replaceState(null, '', url);
  const index = current.visits[selected].indexOf(panels[1].visit);
  $('guide').href = 'guide.html?' + new URLSearchParams({
    room: current.room, run: selected - Number(!!review.hasCanonical), visit: Math.max(0, index)
  });
  $('paths').hidden = !review.hasPaths;
  $('paths').href = 'guide.html?' + (local ? pathQuery(local) : new URLSearchParams({ paths: 1, room: current.room }));
  if (localPaths) {
    $('guide').textContent = 'Full runs ↗';
    $('guide').href = './?' + new URLSearchParams({ room: current.room });
  }
  document.title = label(current.room) + ' · ' + (review.title ? review.title + ' · ' : '') + 'Solution review';
}

function compare(index, overrides = []) {
  pause();
  if (trial) panels[0].go(0);
  trial = pendingStep = null;
  selected = index;
  const options = [...(objective?.choices || [])];
  for (const [side, i] of [0, index].entries()) {
    if (overrides[side]) options[i] = current.all[i].find(t =>
      t.visit === overrides[side] && t.objectiveKey === objective?.objectiveKey);
  }
  const scores = review.runs.map((run, i) => {
    const card = node(i ? 'button' : 'div');
    const choice = options[i], delta = options[0]?.distance - choice?.distance;
    card.title = run.name;
    card.append(node('small', nameFor(i)));
    const n = current.visits[i].length;
    const value = node('strong', choice ? number(choice.distance) : !objective && n ? number(n) : '—');
    if (choice) {
      const reasons = differences(options[0], choice);
      const mismatch = reasons.length;
      const detail = i === 0 || !options[0] ? 'moves' : mismatch ?
        reasons.every(r => r === 'board' || r === 'exit board') ? 'other board' : 'other route' :
        delta === 0 ? 'same' : delta > 0 ? '−' + number(delta) : '+' + number(-delta);
      value.append(node('span', detail, i && mismatch ? 'changed' : delta > 0 ? 'gain' : ''));
    } else value.append(node('span', !n ? 'no visit' : objective ? 'no match' : n === 1 ? 'visit' : 'visits'));
    card.append(value);
    if (i) {
      card.setAttribute('aria-pressed', String(index === i));
      card.onclick = () => compare(i);
    }
    return card;
  });
  $('scores').replaceChildren(...scores);
  for (const [side, i] of [0, index].entries()) {
    const visit = overrides[side] || options[i]?.visit || (!objective ? current.visits[i][0] : undefined);
    const target = current.all[i].find(t => t.visit === visit && t.objectiveKey === objective?.objectiveKey);
    showPanel(panels[side], i, visit, target);
  }
  describePair();
  showCheck();
  updateTransport();
  updateLink();
}

function showCheck() {
  const [left, right] = panels;
  $('check-saved').disabled = !!trial;
  const record = checkFor(left.visit);
  $('check').hidden = !record;
  if (!record) return;
  const retry = checks.clips?.[record.at], diff = record.divergence || record.firstDifference;
  const here = misses(current);
  const problem = record.objectiveReached === false;
  $('check').classList.toggle('miss', problem);
  const text = record.objectiveReached == null ? 'Original landing unavailable for testing' :
    problem ? 'Original moves miss the objective' :
    record.status === 'same' ? 'Original moves still work' : 'Original moves still reach the objective';
  const detail = record.entry.method === 'current-crossing' ? 'entry from the current walkthrough' :
    record.entry.movedStart ? 'start moved' : record.entry.layoutChanged ? 'room edited' :
    !record.entry.sameBoard ? 'landing board changed' : '';
  const change = diff?.offset ? 'move ' + diff.offset + ' · ' + diff.reason.replaceAll('-', ' ') : '';
  $('check-result').textContent = [text, detail, change].filter(Boolean).join(' · ');
  $('check-result').title = 'Each recorded visit is tested separately. Earlier visits may have changed.';
  $('check-next').hidden = here.length < 2;
  $('check-next').onclick = () => {
    const next = here[(here.indexOf(left.visit) + 1) % here.length];
    showRoom(current, false, { side: 0, visit: next, goal: objectiveFor(current, 0, next) });
  };
  $('check-replay').hidden = !retry;
  $('check-replay').textContent = trial ? 'Back to solution' : 'Test original moves';
  $('check-step').hidden = !retry || !diff?.offset;
  const replay = step => {
    pause();
    if (!trial) trial = { visit: right.visit };
    pendingStep = step;
    const run = { name: 'Original moves on edited board', rooms: { [current.room]: [retry.visit] }, goals: retry.goals };
    right.display(current.room, run, 'Retest', retry.visit, null, [], {});
    $('match').textContent = 'Same original commands · left is historical · right uses the edited board and physics';
    showCheck();
    updateTransport();
  };
  $('check-replay').onclick = () => trial ? compare(selected, [left.visit, trial.visit]) : replay(0);
  $('check-step').onclick = () => replay(Math.max(0, diff.offset - 1));
}

function savedVisit(panel, source) {
  const section = node('section'), record = source.visits[panel.visit?.at];
  section.append(node('strong', nameFor(panel.index)));
  if (!record || record.objectiveReached == null) {
    section.append(node('p', record ? 'Could not reproduce the landing.' : 'No visit in this run.', 'warn'));
    return section;
  }
  const { actual, expected, divergence: diff } = record;
  const tile = outcome => label(outcome.room) + (outcome.player ? ' (' + outcome.player.join(', ') + ')' : '');
  const count = number(record.tested) + ' / ' + number(record.length) + ' moves tested';
  const achieved = record.objectiveReached;
  const verdict = achieved ? 'Reached the recorded objective' : 'Missed the recorded objective';
  section.append(node('p', verdict + ' · ' + count, achieved ? 'ok' : 'warn'));
  const pickup = expected.gems.length ? ' · ' + actual.gems.length + ' of ' + expected.gems.length + ' gems' : '';
  section.append(node('p', 'Ended in ' + tile(actual) + pickup));
  if (record.entry.method === 'historical-snapshot') {
    section.append(node('p', 'Using the recorded landing. The approach could not be confirmed.', 'warn'));
  } else if (record.entry.method === 'current-crossing') {
    section.append(node('p', 'The original approach failed. This test starts at the same tile reached by the other route.'));
  }
  if (diff) {
    const detail = diff.mechanism ? mechanismDetail(diff.mechanism) :
      diff.reason.replaceAll('-', ' ') + ' · expected ' + tile(diff.expected) + ' · got ' + tile(diff.actual);
    const text = 'Move ' + number(diff.offset) + ' (' + diff.move + ') · ' + detail;
    section.append(node('p', text));
    const jump = node('button', 'Show preceding position in recording');
    jump.onclick = () => {
      $('saved-room').close();
      pendingStep = null;
      panel.go(diff.offset - 1);
    };
    jump.disabled = !panel.movie;
    section.append(jump);
  }
  return section;
}

async function checkSavedRoom() {
  pause();
  const room = current.room, run = selected;
  const dialog = $('saved-room'), output = $('saved-outcome');
  $('saved-title').textContent = label(room) + ' · latest save';
  output.replaceChildren(node('p', 'Replaying both approaches on the saved room…'));
  $('check-saved').disabled = true;
  dialog.showModal();
  try {
    const response = await fetch('/check-saved/' + room + '/' + run + '.json');
    if (!response.ok) throw new Error(await response.text() || 'Check unavailable. Reload the player.');
    const data = await response.json();
    const matches = pair => pair.left.sha256 === review.runs[0].sha256 &&
      pair.right.sha256 === review.runs[run].sha256;
    if (!matches(data) || (data.replayPhysics &&
        (!matches(data.replayPhysics) || data.replayPhysics.engine !== review.wasmSha256))) {
      throw new Error('A newer walkthrough is available. Reload this page before checking.');
    }
    if (dialog.open) {
      const results = (title, pair) => {
        const column = node('div');
        column.append(node('h3', title), savedVisit(panels[0], pair.left), savedVisit(panels[1], pair.right),
          node('p', 'Engine ' + pair.engine.slice(0, 12), 'muted'));
        return column;
      };
      const columns = node('div', null, 'saved-results');
      columns.append(results('Current physics', data));
      if (data.replayPhysics) columns.append(results('Replay physics', data.replayPhysics));
      output.replaceChildren(columns, node('p',
        'Each visit uses the same saved layout. The recordings keep their original boards.', 'muted'),
        node('p', 'Saved world ' + data.world.slice(0, 12), 'muted'));
    }
  } catch (error) {
    output.replaceChildren(node('p', error.message, 'warn'));
  } finally { $('check-saved').disabled = !!trial; }
}

function objectiveFor(entry, side, visit) {
  return entry.objectives.findIndex(item => item.choices[side]?.visit === visit);
}

function chooseObjective(i, initial = false, follow) {
  objective = current.objectives[i];
  $('goal').value = String(i);
  const run = follow ? follow.selectedRun ?? selected : initial && Number(settings.get('run'));
  const first = current.visits.findIndex((v, j) => j > 0 && v.length);
  const selectedRun = run > 0 && Number.isInteger(run) && run < review.runs.length ? run :
    objective?.selected || (first > 0 ? first : 1);
  const overrides = [0, selectedRun].map((j, side) => {
    if (follow?.pair) return follow.pair[side];
    if (follow?.side === side) return follow.visit;
    if (initial && side && localPaths && settings.has('entry')) {
      const landing = Number(settings.get('entry')), number = Number(settings.get('path') || 0);
      return current.visits[j].find(v => {
        const entry = localPaths.entries.get(v);
        return entry.landing === landing && entry.number === number;
      });
    }
    const at = initial && settings.get(side ? 'b' : 'a');
    return at && current.visits[j].find(v => String(v.at) === at);
  });
  if (initial && !follow && overrides.some(Boolean)) {
    const requested = current.objectives.findIndex(o => o.objectiveKey === settings.get('target'));
    const choice = objectiveForPair(current, selectedRun, ...overrides,
      requested >= 0 ? requested : settings.has('goal') ? i : undefined);
    objective = current.objectives[choice];
    $('goal').value = String(choice);
  }
  compare(selectedRun, overrides);
}

function showRoom(entry, initial = false, follow) {
  if (!entry) return;
  current = entry;
  $('room').textContent = label(entry.room);
  const opts = entry.objectives.map((item, i) => {
    let title = objectiveName(item);
    if (entry.objectives.some(other => other !== item && other.objectiveKey === item.objectiveKey)) {
      const visit = item.choices.find(Boolean).visit;
      title += ' · ' + visit.player.join(',') + ' #' + number(visit.at);
    }
    return new Option(title, String(i));
  });
  $('goal').replaceChildren(...opts, new Option('All visits', '-1'));
  $('note').value = notes[entry.room]?.text || '';
  updateStatus();
  const requested = initial && Number(settings.get('goal'));
  if (!follow && !(initial && (settings.has('a') || settings.has('goal') || (localPaths && settings.has('entry'))))) {
    const filter = $('filter').value;
    const special = filter === 'missed' ? misses(entry)[0] : filter === 'changed' ? changed(entry)[0] :
      filter === 'skips' && entry.visits[0].length ? entry.visits[0].reduce((a, b) => a.moves.length >= b.moves.length ? a : b) : null;
    const alternative = entry.alternatives[filter];
    if (alternative && !(initial && settings.has('b'))) {
      const { original, candidate, index } = alternative;
      follow = { pair: [original.visit, candidate.visit], selectedRun: index,
        goal: entry.objectives.findIndex(item => item.choices[0] === original) };
    } else if (special) follow = { side: 0, visit: special, goal: objectiveFor(entry, 0, special),
      ...(filter === 'skips' && { selectedRun: 1 }) };
    else if (initial && settings.has('b')) {
      const side = Number(settings.get('run')) || 1;
      const visit = entry.visits[side]?.find(v => String(v.at) === settings.get('b'));
      if (visit) follow = { side: 1, visit, goal: objectiveForPair(entry, side, null, visit), selectedRun: side };
    }
  }
  const i = initial && settings.has('goal') && (requested === -1 || entry.objectives[requested])
    ? requested : opts.length ? 0 : -1;
  chooseObjective(follow?.goal ?? i, initial, follow);
  renderList(true);
}

function updateStatus() {
  const record = notes[current.room];
  $('flag').setAttribute('aria-pressed', String(!!record?.flag));
  $('flag').textContent = record?.flag ? '⚑ Flagged' : '⚑ Flag';
  $('done').textContent = record?.done ? '✓ Reviewed' : 'Review & next';
  const count = catalog.filter(row => notes[row.room]?.done).length;
  $('count').textContent = count + ' / ' + catalog.length + ' reviewed';
  $('progress').max = catalog.length;
  $('progress').value = count;
}

function save(patch) {
  $('saved').textContent = saveNote(notes, current.room, patch)
    ? 'Saved locally' : 'Browser storage unavailable · export notes';
  updateStatus();
}

function passes(row, filter) {
  const note = notes[row.room];
  if ($('hide-reviewed').checked && note?.done) return false;
  switch (filter) {
    case 'cuts': return !!row.alternatives.cuts;
    case 'skips': return row.skipped;
    case 'matched': return row.gain > 0;
    case 'board': case 'entry': return !!row.alternatives[filter];
    case 'missed': return misses(row).length > 0;
    case 'changed': return changed(row).length > 0;
    case 'other': return row.hasAlternative;
    case 'gems': return row.hasGems;
    case 'early': return row.hasEarlyJump;
    case 'marks': return row.visits.some((visits, i) => visits.some(v => marksFor(i, v).length));
    case 'todo': return !note?.done;
    case 'flags': return !!note?.flag;
    case 'done': return !!note?.done;
    default: return true;
  }
}

function renderList(reveal = false) {
  const needle = normalize($('search').value);
  activeFilter = $('filter').value;
  visible = catalog.filter(r => passes(r, activeFilter) && normalize(r.room).includes(needle));
  const alternative = ['board', 'entry', 'cuts'].includes(activeFilter);
  const rank = row => alternative ? row.alternatives[activeFilter].gap : activeFilter === 'skips' ? 0 : row.gain;
  $('comparison-hint').textContent = activeFilter === 'cuts'
    ? 'Largest cuts in ' + nameFor(1) + ' from 200+ original moves. Same gem or exact exit tile. Check the entrance.'
    : activeFilter === 'skips' ? 'Canonical rooms with no settled landing in ' + nameFor(1) + '. A launch can pass through without stopping.'
    : activeFilter === 'board'
    ? 'Same entrance and pickups. The room or exit board changed. Counts are shown separately.'
    : activeFilter === 'entry' ? 'Same pickups and exit tile. Compare the approach before judging the difference.'
      : 'Savings compare matching entrances, boards, pickups and exits.';
  if (activeFilter === 'cuts') visible = visible.sort((a, b) => rank(b) - rank(a) || gridIndex(a.room) - gridIndex(b.room)).slice(0, 10);
  visible.sort((a, b) => ($('order').value === 'gain' ? rank(b) - rank(a) : 0) || gridIndex(a.room) - gridIndex(b.room));
  $('total').textContent = visible.length;
  const items = visible.map(row => {
    const record = notes[row.room];
    const button = node('button');
    if (row === current) button.setAttribute('aria-current', 'page');
    button.append(node('span', record?.flag ? '⚑' : record?.done ? '✓' : '○',
      'state ' + (record?.flag ? 'flagged' : record?.done ? 'checked' : '')), node('strong', label(row.room)));
    if (row.hasGems) button.append(node('span', '◆', 'gem'));
    if (misses(row).length) button.append(node('span', '!', 'flagged'));
    const pair = row.alternatives[activeFilter];
    if (alternative) button.append(node('span', number(pair.original.distance) + ' → ' +
      number(pair.candidate.distance), 'extra different'));
    else if (activeFilter === 'skips') button.append(node('span', 'Skipped', 'extra different'));
    else button.append(node('span', row.gain ? '−' + number(row.gain) + ' moves' :
      row.hasAlternative ? 'Other route' : row.hasEarlyJump ? 'Locked jump' : '', 'extra' + (row.gain ? ' gain' : '')));
    button.onclick = () => showRoom(row);
    return button;
  });
  $('rooms').replaceChildren(...(items.length ? items : [node('p', 'No matching rooms', 'hint')]));
  if (reveal) revealInList($('rooms'), $('rooms').querySelector('[aria-current]'));
  for (const id of ['previous','next']) $(id).disabled = !visible.length;
}

function neighbor(delta, unreviewed = false) {
  if (!visible.length) return;
  let pos = visible.indexOf(current);
  if (pos < 0) pos = delta > 0 ? -1 : 0;
  for (let i = 1; i <= visible.length; ++i) {
    const item = visible[(pos + visible.length + i * delta) % visible.length];
    if (!unreviewed || !notes[item.room]?.done) return item;
  }
}

function setUpControls() {
  $('check-saved').hidden = !review.canCheckSaved;
  $('check-saved').onclick = checkSavedRoom;
  $('search').oninput = () => renderList();
  $('search').onkeydown = event => { if (event.key === 'Enter') showRoom(visible[0]); };
  $('order').onchange = () => renderList(true);
  $('hide-reviewed').onchange = $('filter').onchange = () => {
    if ($('filter').value === 'done') $('hide-reviewed').checked = false;
    renderList(true);
    if (!visible.includes(current)) showRoom(visible[0]);
    else if (['missed', 'changed', 'board', 'entry', 'matched', 'cuts', 'skips'].includes(activeFilter)) showRoom(current);
    if (current) updateLink();
  };
  $('previous').onclick = () => showRoom(neighbor(-1));
  $('next').onclick = () => showRoom(neighbor(1));
  $('goal').onchange = () => chooseObjective(Number($('goal').value));
  $('note').oninput = () => save({ text: $('note').value });
  $('flag').onclick = () => { save({ flag: !notes[current.room]?.flag }); renderList(); };
  $('done').onclick = () => {
    const done = !notes[current.room]?.done;
    save({ done });
    const next = done && neighbor(1, true);
    if (next) showRoom(next);
    else renderList();
  };
  $('export').onclick = () => {
    const data = { format: 'mazebench-review-notes-v1', comparison: review.key,
      world: review.worldSha256, engine: review.wasmSha256,
      runs: review.runs.map(({ name, sha256 }) => ({ name, sha256 })), rooms: notes };
    const link = node('a');
    link.download = 'solution-review-notes.json';
    link.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  };
  $('home').onclick = () => { pause(); for (const p of panels) p.go(0); };
  $('back').onclick = () => step(-1);
  $('forward').onclick = () => step(1);
  $('play').onclick = () => toggle();
  $('finish').onclick = () => { pause(); for (const p of panels) if (p.target) p.go(p.target.distance); };
  $('reset-view').onclick = () => { for (const p of panels) p.resetView(); };
  $('info').onclick = () => { pause(); $('sources').showModal(); };
  document.addEventListener('visibilitychange', () => { if (document.hidden) pause(); });
  document.addEventListener('keydown', event => {
    if (event.ctrlKey || event.metaKey || event.altKey || $('sources').open || $('saved-room').open ||
      event.target.closest('input,textarea,select,[contenteditable]')) return;
    if (event.code === 'Space' && !event.target.closest('button')) { event.preventDefault(); toggle(); }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      step(event.key === 'ArrowRight' ? 1 : -1);
    }
  }, true);
}

async function boot() {
  const response = await fetch('/review.json');
  if (!response.ok) throw new Error('Run the local solution review server to load a comparison.');
  review = await response.json();
  if (review.title) showReviewVersion($('version'), review);
  const reference = review.hasCanonical ? await (await fetch('/canonical.json')).json() : null;
  if (reference) review.runs.unshift(reference.run);
  if (settings.get('paths') === '1' && review.runs?.length) {
    const { index, report, sha256 } = await loadPathIndex(review);
    localPaths = comparisonPaths(index, review.runs[0]);
    localPaths.sha256 = sha256;
    localPaths.pathCount = report.paths;
    $('filter').querySelector('option[value="skips"]').remove();
    review.runs = [review.runs[0], localPaths];
    review.canCheckSaved = false;
    $('right').setAttribute('aria-label', 'Verified local path');
  }
  if (review.format !== 'mazebench-solution-review-v1' || review.runs.length < 2) {
    throw new Error('Choose a canonical run and at least one comparison run.');
  }
  notes = loadNotes(review.reviewed);
  window.addEventListener('storage', event => {
    if (event.key !== notesKey || !current) return;
    notes = loadNotes(review.reviewed);
    if (document.activeElement !== $('note')) $('note').value = notes[current.room]?.text || '';
    updateStatus();
    renderList();
  });
  const world = await loadBrowserWorld((done, total, phase) => {
    $('loading').textContent = phase + ' · ' + Math.round(done / total * 100) + '%';
  });
  locations = new Map();
  const original = reference ? referenceWorld(world, reference.rooms) : world;
  const liveGoals = comparisonGoals(world, locations);
  const firstGoals = reference ? comparisonGoals(original, locations) : liveGoals;
  review.runs.forEach((run, i) => setComparisonGoals(run, i ? liveGoals : firstGoals));
  catalog = roomCatalog(review);
  const skipped = new Set(skippedRooms(review.runs[0], review.runs[1]));
  for (const entry of catalog) {
    entry.alternatives.cuts = largestCut(entry);
    entry.skipped = skipped.has(entry.room);
  }
  historyByRun = review.runs.map(run => run.local ? new Map() : visitNeighbors(run));
  if (reference && review.checks?.historical?.inputSha256 === reference.run.sha256 &&
      review.checks.historical.wasmSha256 === reference.wasmSha256 &&
      review.checks.historical.worldSha256 === reference.worldSha256 &&
      review.checks.current?.wasmSha256 === review.wasmSha256 &&
      review.checks.current.worldSha256 === review.worldSha256) {
    checks = review.checks;
    for (const value of ['missed', 'changed']) $('filter').querySelector('[value=' + value + ']').hidden = false;
  }
  for (const run of review.runs) {
    const p = node('p');
    p.append(node('strong', run.name), node('br'), run.local
      ? number(run.pathCount) + ' independent paths. Each physical entrance was replayed from a spiral. Open Room paths to include that approach.'
      : number(run.commands) + ' commands · ' + run.goals.length + ' gems · ' + run.locked + ' of ' + run.jumps + ' jumps locked');
    $('runs').append(p);
  }
  $('hashes').textContent = 'World ' + review.worldSha256 + ' · WASM ' + review.wasmSha256;
  if (reference) $('hashes').prepend('Original world ' + reference.worldSha256 +
    ' · Original WASM ' + reference.wasmSha256 + ' · ');
  $('loading').hidden = true;
  document.querySelector('main').hidden = false;
  const callbacks = { pause, toggle, changed: changeVisit, follow, ready: updateTransport };
  panels = [new Panel($('left'), original, { ...callbacks, canonical: !!reference }), new Panel($('right'), world, callbacks)];
  setUpControls();
  if (settings.get('order') === 'grid') $('order').value = 'grid';
  $('hide-reviewed').checked = settings.get('hide') === 'reviewed';
  if ([...$('filter').options].some(option => option.value === settings.get('filter'))) $('filter').value = settings.get('filter');
  renderList();
  showRoom(catalog.find(r => normalize(r.room) === normalize(settings.get('room') || '')) || visible[0] || catalog[0], true);
}

boot().catch(error => {
  console.error(error);
  $('loading').hidden = false;
  $('loading').textContent = error.message;
});
