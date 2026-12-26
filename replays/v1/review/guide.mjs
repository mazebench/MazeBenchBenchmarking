import { loadBrowserWorld } from '../../../ui/browser-world.mjs';
import { atCommand, chooseVisit, exitText, indexWalkthrough, walkthroughCSV } from './guide-data.mjs';
import { entrance, label, Panel, showReviewVersion } from './panel.mjs';
import { loadNotes, notesKey, revealInList, saveNote } from './notes.mjs';
import { choosePath, loadPathIndex, pathQuery, pathsCSV, withApproach } from './room-paths.mjs';

const $ = id => document.getElementById(id);
const fmt = value => value.toLocaleString('en-US');
const normalize = name => name?.toUpperCase().replace(/[X×\s]/g, '');
const el = (tag, text, type) => {
  const node = document.createElement(tag);
  node.textContent = text;
  if (type) node.className = type;
  return node;
};
const point = p => p && [p.x, p.y, p.z].join(', ');
const slides = new Map(), buttons = new Map();
const query = new URLSearchParams(location.search);
const paths = query.get('paths') === '1';
let current, index, review, panel, visible, notes = {}, pieces, pending, running, frame, last;
const chooseRoom = room => paths ? choosePath(index.rooms.get(room)) : chooseVisit(index.rooms.get(room), current.index);
function save(fields) {
  $('saved').textContent = saveNote(notes, current.room, fields) ? 'Saved' : 'In memory only';
}

function reviewed(room) {
  return !!notes[room]?.done;
}

function download(name, data, type) {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function renderList(scroll = false) {
  const term = normalize($('search').value), filter = $('filter').value;
  const history = index.runs[current.index];
  const order = filter === 'route' ? [...new Set(history.map(e => e.room))] : index.grid;
  visible = order.filter(room => {
    if (!normalize(room).includes(term)) return false;
    const all = index.rooms.get(room);
    if (filter === 'flags') return notes[room]?.flag;
    if (filter === 'unseen') return !reviewed(room);
    if (filter === 'gems') return slides.get(room).gems;
    if (filter === 'skips') return !all.some(v => v.run === current.run);
    if (filter === 'returns') return new Set(all.map(({ visit: v }) => v.player.join(','))).size > 1;
    return true;
  });
  $('total').textContent = fmt(visible.length);
  $('reviews').textContent = index.grid.filter(reviewed).length + ' checked';
  buttons.clear();
  const fragment = document.createDocumentFragment();
  for (const [i, room] of visible.entries()) {
    const all = index.rooms.get(room);
    const button = el('button', '');
    button.disabled = !all.length;
    const flagged = notes[room]?.flag, done = reviewed(room);
    button.append(el('span', flagged ? '⚑' : done ? '✓' : '·',
      'state ' + (flagged ? 'flagged' : done ? 'checked' : '')));
    if (filter === 'route') button.append(el('span', i + 1, 'room-index'));
    button.append(el('strong', label(room)));
    const count = slides.get(room).gems;
    if (count) button.append(el('span', '◆' + (count > 1 ? ' ' + count : ''), 'gem'));
    const exits = new Set(all.filter(e => e.visit.exit).map(e => e.visit.exit.room));
    const skip = !paths && !all.some(e => e.index === current.index);
    button.append(el('span', !all.length ? 'No visit' : skip ? 'Other run' : exits.size ? '↗ ' + exits.size : '', 'extra'));
    if (current.room === room) button.setAttribute('aria-current', 'page');
    button.onclick = () => select(chooseRoom(room));
    button.title = [...exits].map(label).join(' · ') || 'No physical exit recorded';
    buttons.set(room, button);
    fragment.append(button);
  }
  if (!visible.length) fragment.append(el('p', 'No matching rooms', 'hint'));
  $('rooms').replaceChildren(fragment);
  if (scroll) revealInList($('rooms'), buttons.get(current.room));
}

function renderRoutes() {
  const { visit, room, index: active } = current;
  const entries = index.rooms.get(room);
  const all = paths ? entries.filter(e => e.landing === current.landing) : entries;
  $('route-count').textContent = paths ? current.arrival.routes.length + ' found'
    : all.length + (all.length === 1 ? ' visit' : ' visits');
  $('landing').textContent = (current.local ? label(current.playRoom) + ' spiral' : entrance(visit))
    + ' · (' + visit.player.join(', ') + ')';
  $('destination').textContent = visit.exit ? 'Exit to ' + exitText(visit) : exitText(visit);
  $('route-note').textContent = [
    visit.locked ? 'Starts with an unearned jump.' : '',
    visit.portal != null ? 'Spiral at +' + visit.portal : '',
    ...visit.gems.map(g => '◆ ' + slides.get(room).positions.get(g.id) + ' at +' + (g.at - visit.at))
  ].filter(Boolean).join(' · ');
  $('sequence').replaceChildren();
  $('copy').disabled = !visit.moves.length;
  const list = [];
  for (let i = 0; i < visit.moves.length; i += 10) {
    const block = el('span', visit.moves.slice(i, i + 10));
    block.title = 'Command ' + (visit.at + i + 1);
    list.push(block);
  }
  pieces = { list, active: -1 };
  if (list.length) $('sequence').append(...list);
  else $('sequence').textContent = 'No walking moves';
  $('sequence').scrollTop = 0;
  const cards = all.map(entry => {
    const v = entry.visit;
    const card = el('button', '');
    card.setAttribute('aria-current', String(entry === (current.local || current)));
    const row = el('span', '', 'section');
    const title = paths ? (v.exit ? 'Exit to ' + label(v.exit.room) : v.pathEnd) : entrance(v);
    row.append(el('strong', title), el('span', fmt(v.moves.length) + (v.moves.length === 1 ? ' move' : ' moves'), 'badge'));
    card.append(row, el('small', '(' + v.player.join(', ') + ') → ' +
      (paths ? '(' + v.stop.join(', ') + ')' : exitText(v))));
    const prizes = v.gems.map(g => '◆ ' + slides.get(room).positions.get(g.id) + ' · +' + (g.at - v.at));
    if (v.portal != null) prizes.push('Spiral +' + v.portal);
    if (prizes.length) card.append(el('small', prizes.join(' · '), 'reward'));
    if (!paths) card.append(el('small', entry.run.name.replace(/\.json$/i, '') + ' · #' + fmt(v.at)));
    card.onclick = () => select(current.local ? includeApproach(entry) : entry);
    return card;
  });
  $('routes').replaceChildren(...cards);
  revealInList($('routes'), $('routes').querySelector('[aria-current=true]'));
  $('comparison').hidden = !review.hasCanonical && review.runs.length < 2;
  $('comparison').textContent = paths ? 'Compare local path with canonical ↗' :
    review.hasCanonical ? 'Compare this visit with canonical ↗' : 'Compare runs ↗';
  const params = paths ? pathQuery(current.local || current) :
    review.hasCanonical ? { room, run: active + 1, b: visit.at } : { room, run: Math.max(1, active) };
  $('comparison').href = './?' + new URLSearchParams(params);
  $('paths').href = 'guide.html?' + new URLSearchParams(paths ? { room } : { paths: 1, room });
}

function includeApproach(entry) {
  return withApproach(entry, slides.get(entry.arrival.start).room);
}

function landingControls(entry) {
  const { arrival, room, local } = entry;
  const landings = index.rooms.get(room).filter(e => !e.number);
  $('run').replaceChildren(...landings.map(({ visit: v, landing, arrival: a }) =>
    new Option(entrance(v) + ' · ' + v.player.join(', ') + ' · ' + a.routes.length + ' found', String(landing))));
  $('run').value = String(entry.landing);
  $('approach').hidden = !arrival.approach;
  $('approach').textContent = local ? 'Local path only' : 'Include approach (+' + arrival.approach.length + ')';
  $('approach').setAttribute('aria-pressed', String(!!local));
  $('visit-title').textContent = local ? 'Approach + path' : 'Local path';
  $('certainty').textContent = 'Checked from the ' + label(arrival.start) + ' spiral. ' +
    (arrival.approach ? 'The approach takes ' + arrival.approach.length + ' moves. ' : '') +
    'Other paths may exist.';
}

function sync() {
  if (!current || !panel?.movie) return;
  const { run, visit } = current;
  const at = visit.at + panel.position;
  $('timeline').value = String(at);
  $('progress-label').textContent = fmt(at) + ' / ' + fmt(run.commands);
  const goals = paths ? visit.gems : run.goals;
  $('progress-gems').textContent = '◆ ' + goals.filter(g => g.at <= at).length + ' / ' + goals.length;
  $('back').disabled = !at;
  $('forward').disabled = at >= run.commands;
  const k = panel.position - 1;
  if (k === pieces.active) return;
  const lastBlock = Math.floor(pieces.active / 10);
  if (lastBlock >= 0) pieces.list[lastBlock].textContent = visit.moves.slice(lastBlock * 10, lastBlock * 10 + 10);
  pieces.active = k;
  if (k < 0) return;
  const from = k - k % 10, node = pieces.list[from / 10];
  if (!node) return;
  node.replaceChildren(visit.moves.slice(from, k), el('mark', visit.moves[k]), visit.moves.slice(k + 1, from + 10));
  const host = $('sequence'), y = node.getBoundingClientRect().top - host.getBoundingClientRect().top;
  if (y < 0 || y > host.clientHeight - 19) host.scrollTop += y - host.clientHeight / 2;
}

function pause() {
  cancelAnimationFrame(frame);
  running = false;
  $('play').textContent = paths ? 'Play path' : 'Play through';
  panel.single.textContent = '▶';
  panel.single.setAttribute('aria-label', 'Play this visit');
}

function tick(now) {
  if (!running || !panel.movie) return;
  if (panel.time >= panel.duration) {
    const next = index.runs[current.index][current.order + 1];
    if (!next || running === 'one') return pause();
    return select(next, 0, true);
  }
  panel.show(panel.time + Math.min(180, now - last) * parseFloat($('speed').value));
  last = now;
  frame = requestAnimationFrame(tick);
}

function play(onlyHere) {
  if (running) return pause();
  if (!panel.movie || (paths && !panel.duration)) return;
  if ((onlyHere || paths) && panel.time >= panel.duration) panel.go(0);
  if (!onlyHere && current.end === current.run.commands && panel.time >= panel.duration) {
    return select(index.runs[current.index][0], 0, true);
  }
  running = onlyHere ? 'one' : 'all';
  $('play').textContent = 'Pause';
  panel.single.textContent = 'Ⅱ';
  panel.single.setAttribute('aria-label', 'Pause playback');
  last = performance.now();
  frame = requestAnimationFrame(tick);
}

function ready() {
  const { offset, resume } = pending;
  $('play').disabled = paths && !panel.duration;
  panel.go(offset);
  sync();
  if (resume && !document.hidden) play(false);
}

function select(entry, offset = 0, resume = false) {
  if (!entry) return;
  pause();
  const changedRun = current?.index !== entry.index;
  const changedRoom = current?.room !== entry.room;
  current = entry;
  const { room, visit, run, index: runId, order, number } = entry;
  const list = index.runs[runId];
  if (paths) landingControls(entry);
  else $('run').value = String(runId);
  $('room').textContent = label(room);
  $('portal').textContent = 'Spiral · ' + (slides.get(room).start || 'unavailable');
  $('flag').setAttribute('aria-pressed', String(Boolean(notes[room]?.flag)));
  $('done').textContent = reviewed(room) ? '✓ Reviewed' : 'Review & next';
  $('note').value = notes[room]?.text || '';
  $('saved').textContent = '';
  $('timeline').max = String(run.commands);
  $('timeline').disabled = !run.commands;
  if (changedRun && !paths) {
    $('summary').textContent = [fmt(run.commands) + ' commands', run.goals.length + ' gems',
      (run.portals ?? list.filter(e => e.visit.portal != null).length) + ' spirals', run.locked + ' locked jumps'].join(' · ');
    $('certainty').textContent = run.winErrors?.length === 0
      ? 'Verified win. Other entrances or shorter solutions may exist.'
      : 'Recorded visits only. ' + (run.winErrors?.[0] || 'This recording has no win verification.');
    $('gems').replaceChildren(new Option('Jump to gem…', ''), ...run.goals.map((g, i) =>
      new Option((i + 1) + ' · ' + label(g.room) + ' · #' + fmt(g.at), String(g.at))));
  }
  if ((changedRun && !paths) || changedRoom) renderList(true);
  renderRoutes();
  const url = new URL(location.href);
  url.search = paths ? pathQuery(entry) : new URLSearchParams({ room, run: runId, visit: number });
  if (offset) url.searchParams.set(paths ? 'at' : 'step', offset);
  history.replaceState(null, '', url);
  const marks = (run.marks || []).filter(m => m.at > visit.at && m.at <= entry.end);
  const same = panel.visit === visit && panel.movie;
  pending = { offset, resume };
  $('play').disabled = $('back').disabled = $('forward').disabled = true;
  const heading = paths ? (entry.local ? label(entry.playRoom) + ' spiral → ' + label(room) : entrance(visit))
    + ' · ' + exitText(visit) : 'Visit ' + (order + 1) + ' / ' + list.length;
  panel.display(entry.playRoom || room, run, heading, visit, null, marks,
    { before: list[order - 1], after: list[order + 1] });
  if (same) ready();
}

function go(at) {
  if (paths) return panel.go(Math.max(0, Math.min(at, current.end)));
  const target = atCommand(index.runs[current.index], at);
  if (target) select(target, at - target.visit.at);
}

function step(delta) {
  pause();
  if (!panel.movie) return;
  if (panel.position + delta < 0 || panel.position + delta > current.visit.moves.length) {
    go(current.visit.at + panel.position + delta);
  } else panel.advance(delta);
}

function controls() {
  $('run').onchange = () => {
    const id = Number($('run').value);
    if (paths) return select(choosePath(index.rooms.get(current.room), id));
    const sameRoom = index.rooms.get(current.room).filter(e => e.index === id);
    select(chooseVisit(sameRoom, id) || index.runs[id][0]);
  };
  $('approach').onclick = () => select(current.local || includeApproach(current));
  $('start').onclick = () => select(paths ? current : index.runs[current.index][0]);
  $('play').onclick = () => play(false);
  $('back').onclick = () => step(-1);
  $('forward').onclick = () => step(1);
  $('reset-view').onclick = () => panel.resetView();
  $('timeline').oninput = () => { pause(); $('progress-label').textContent = '#' + fmt(Number($('timeline').value)); };
  $('timeline').onchange = () => go(Number($('timeline').value));
  $('gems').onchange = () => {
    if (!$('gems').value) return;
    go(Number($('gems').value));
    $('gems').value = '';
  };
  $('filter').onchange = $('search').oninput = () => renderList();
  $('search').onkeydown = event => {
    if (event.key !== 'Enter') return;
    const first = visible.find(room => index.rooms.get(room).length);
    if (first) { select(chooseRoom(first)); $('search').select(); }
  };
  $('flag').onclick = () => {
    save({ flag: !notes[current.room]?.flag });
    $('flag').setAttribute('aria-pressed', String(notes[current.room].flag));
    renderList();
  };
  $('done').onclick = () => {
    const next = visible.indexOf(current.room) + 1;
    const queue = [...visible.slice(next), ...visible.slice(0, next)];
    const done = !reviewed(current.room);
    save({ done });
    $('done').textContent = done ? '✓ Reviewed' : 'Review & next';
    renderList();
    const room = queue.find(n => !reviewed(n) && index.rooms.get(n).length);
    if (done && room) select(chooseRoom(room));
  };
  $('note').oninput = () => save({ text: $('note').value });
  $('copy').onclick = async () => {
    try {
      await navigator.clipboard.writeText(current.visit.moves);
      $('copy').textContent = 'Copied';
      setTimeout(() => { $('copy').textContent = 'Copy moves'; }, 1400);
    } catch { $('saved').textContent = 'Select the sequence to copy.'; }
  };
  $('csv').onclick = () => download(paths ? 'room-paths.csv' : 'room-routes.csv',
    paths ? pathsCSV(index, location.href) : walkthroughCSV(review, location.href), 'text/csv;charset=utf-8');
  $('export').onclick = () => download('room-notes.json', JSON.stringify({ world: review.worldSha256, notes }, null, 2), 'application/json');
  document.addEventListener('visibilitychange', () => { if (document.hidden) { pause(); if (pending) pending.resume = false; } });
  document.addEventListener('keydown', event => {
    if (event.ctrlKey || event.altKey || event.metaKey || event.target.closest('input,textarea,select')) return;
    if (event.code === 'Space' && !event.target.closest('button')) { event.preventDefault(); play(false); }
    if (['ArrowLeft','ArrowRight'].includes(event.key)) {
      event.preventDefault();
      step(event.key === 'ArrowRight' ? 1 : -1);
    }
  });
}

async function boot() {
  const response = await fetch('/review.json');
  if (!response.ok) throw new Error('Start the local solution review server to open the guide.');
  review = await response.json();
  if (review.format !== 'mazebench-solution-review-v1' || !review.runs?.length) throw new Error('No recorded walkthroughs.');
  $('paths').hidden = !review.hasPaths;
  $('cuts').hidden = !review.hasCanonical;
  $('paths').textContent = paths ? 'Walkthrough ↗' : 'Room paths ↗';
  if (paths) {
    const data = await loadPathIndex(review);
    index = data.index;
    const { report } = data;
    document.body.classList.add('paths-view');
    document.title = 'Room paths · MazeBench';
    document.querySelector('h1').textContent = 'Room paths';
    $('run').setAttribute('aria-label', 'Choose entrance');
    $('gems').hidden = true;
    $('start').title = 'Start of path';
    $('start').setAttribute('aria-label', 'Start of path');
    $('timeline').setAttribute('aria-label', 'Path position');
    $('filter').querySelectorAll('[value=route],[value=skips]').forEach(node => node.remove());
    $('summary').textContent = fmt(report.arrivals) + ' landings · ' + fmt(report.paths) + ' verified paths';
    $('list-title').querySelector('strong').textContent = 'From this entrance';
    $('legend').textContent = '◆ Gem room · ↗ Neighbor rooms reached from any entrance';
  } else index = indexWalkthrough(review);
  const world = await loadBrowserWorld((done, total, phase) => {
    $('loading').textContent = phase + ' · ' + Math.round(100 * done / total) + '%';
  });
  for (const room of world.rooms) {
    const positions = new Map();
    room.objects.forEach((o, i) => {
      if (o.blockId === 'gem') positions.set(room.fileName + ':' + i, point(o));
    });
    slides.set(room.position.join('x'), { room, start: point(room.portal), positions, gems: positions.size });
  }
  $('run').replaceChildren(...review.runs.map((r, i) => new Option(r.name.replace(/\.json$/i, ''), String(i))));
  showReviewVersion($('version'), review);
  notes = loadNotes(review.reviewed);
  window.addEventListener('storage', event => {
    if (event.key !== notesKey || !current) return;
    notes = loadNotes(review.reviewed);
    const room = current.room;
    $('flag').setAttribute('aria-pressed', String(!!notes[room]?.flag));
    $('done').textContent = reviewed(room) ? '✓ Reviewed' : 'Review & next';
    if (document.activeElement !== $('note')) $('note').value = notes[room]?.text || '';
    renderList();
  });
  $('loading').hidden = true;
  document.querySelector('main').hidden = false;
  panel = new Panel($('screen'), world, { pause, toggle: () => play(true), ready, positionChanged: sync,
    follow: (_, dir) => select(index.runs[current.index][current.order + dir]),
    changed: (_, i) => select(index.byVisit.get(current.run.rooms[current.room][i])) });
  controls();
  const q = query;
  const r = Number(q.get('run')) || 0, list = index.runs[r] || index.runs[0];
  const room = index.grid.find(n => normalize(n) === normalize(q.get('room')));
  const at = q.has('at') ? Number(q.get('at')) : null;
  if (paths) {
    const entry = choosePath(index.rooms.get(room) || [], Number(q.get('entry') ?? -1), Number(q.get('path') ?? -1)) || list[0];
    return select(q.get('approach') === '1' ? includeApproach(entry) : entry, at || 0);
  }
  const target = atCommand(list, at);
  if (target) return select(target, at - target.visit.at);
  const entry = chooseVisit(index.rooms.get(room) || [], r, Number(q.get('visit') ?? -1));
  const offset = Number(q.get('step'));
  select(entry || list[0], entry && Number.isInteger(offset) && offset >= 0 && offset <= entry.visit.moves.length ? offset : 0);
}

boot().catch(error => {
  console.error(error);
  $('loading').hidden = false;
  $('loading').textContent = error.message;
});
