import { ReplayView } from '../view.mjs';
import { locateReplay } from '../movie.mjs';

const number = n => n.toLocaleString('en-US');
const arrows = { U: '↑', D: '↓', L: '←', R: '→' };
export const label = room => room?.replace('x', '×');
export function showReviewVersion(version, review) {
  version.hidden = false;
  version.textContent = review.title || review.worldSha256.slice(0, 9);
  version.title = 'World ' + review.worldSha256 + ' · Engine ' + review.wasmSha256;
  if (/\bpreview\b/i.test(review.title)) {
    // Compact layouts hide the version string. Keep experimental runs
    // distinguishable from the normal walkthrough on those screens too.
    const badge = document.createElement('small');
    badge.className = 'preview';
    badge.textContent = review.title.replace(/^Play /, '');
    document.querySelector('.top h1').append(badge);
    version.textContent = review.wasmSha256.slice(0, 9);
    document.title = review.title + ' · ' + document.title;
  }
}

export function entrance(v) {
  if (v.via === 'spiral') return 'Spiral';
  if (v.via === 'room') return (v.locked ? 'Locked jump' : 'Jump') + ' from ' + label(v.from);
  return v.from ? 'From ' + label(v.from) : 'Game start';
}
function result(v) {
  if (v.death) return 'Death in ' + label(v.death);
  if (v.exit) return 'Exit to ' + label(v.exit.room);
  if (v.jump) return 'Jump to ' + label(v.jump);
  return v.pathEnd || 'Run ends';
}

export class Panel {
  constructor(element, world, { pause, toggle, changed, follow, ready, positionChanged, canonical = false }) {
    this.positionChanged = positionChanged;
    this.world = world;
    this.el = element;
    this.el.append(document.getElementById('board').content.cloneNode(true));
    for (const key of ['load', 'name', 'visits', 'single', 'seek', 'command', 'outcome', 'step', 'action', 'marks']) {
      this[key] = element.querySelector('.' + key);
    }
    this.canvas = element.querySelector('canvas');
    this.worker = new Worker(new URL('./worker.mjs', import.meta.url), { type: 'module' });
    this.serial = 0;
    this.worker.postMessage({ source: world, canonical });
    this.worker.onmessage = ({ data }) => {
      if (data.id !== this.serial) return;
      if (data.error) return this.message(data.error);
      if (!data.movie) return this.message('Preparing ' + number(data.done) + ' / ' + number(data.total) + ' moves…');
      try {
        this.movie = data.movie;
        if (!this.view) {
          this.view = new ReplayView(this.canvas, world, this.movie, { isolateRoom: true });
          this.resetView();
        } else this.view.setMovie(this.movie);
        this.seek.max = String(this.duration || 1);
        this.seek.disabled = this.single.disabled = this.command.disabled = !this.duration;
        this.show(0);
        this.load.hidden = true;
        this.el.dataset.loaded = 'true';
        ready();
      } catch (error) {
        this.movie = null;
        console.error(error);
        this.message('Could not draw the room. ' + error.message);
      }
    };
    this.worker.onerror = event => this.message(event.message || 'Unable to load the replay worker.');
    this.visits.onchange = () => changed(this, Number(this.visits.value));
    this.earlier = element.querySelector('.earlier');
    this.later = element.querySelector('.later');
    this.earlier.onclick = () => follow(this, -1);
    this.later.onclick = () => follow(this, 1);
    this.single.onclick = () => toggle(this);
    this.seek.oninput = () => { pause(); this.show(Number(this.seek.value)); };
    this.command.onchange = () => {
      pause();
      this.go(Number(this.command.value) - this.visit.at);
      this.command.value = String(this.visit.at + this.position);
    };
    this.command.onkeydown = event => { if (event.key === 'Enter') this.command.blur(); };
    this.seek.onpointerdown = pause;
    this.pause = pause;
    this.observer = new ResizeObserver(() => this.view?.renderer.resize());
    this.observer.observe(this.canvas.parentElement);
  }

  get duration() { return this.visit?.moves.length ? this.movie?.duration || 0 : 0; }

  message(text) {
    this.load.hidden = false;
    this.load.textContent = text;
  }

  display(room, run, name, visit, target, marks, neighbors, emptyMessage) {
    this.name.textContent = name;
    this.name.title = run.name;
    this.target = target;
    this.earlier.disabled = !neighbors?.before;
    this.later.disabled = !neighbors?.after;
    const describe = v => label(v.room) + ' · #' + number(v.visit.at) + (v.visit.locked ? ' · locked jump' : '');
    this.earlier.title = neighbors?.before ? 'Previous visit · ' + describe(neighbors.before) : 'Start of run';
    this.later.title = neighbors?.after ? 'Next visit · ' + describe(neighbors.after) : 'End of run';
    this.later.classList.toggle('locked', !!neighbors?.after?.visit.locked);
    this.visits.replaceChildren(...run.rooms[room].map((v, i, all) => {
      const numberOfVisit = all.length > 1 ? (i + 1) + '/' + all.length + ' · ' : '';
      const details = (run.local ? ' · ' + v.moves.length + ' moves' : ' · #' + number(v.at)) +
        ' · ' + result(v) + (v.exit ? ' (' + v.exit.player.join(', ') + ')' : '');
      const text = numberOfVisit + entrance(v) + ' · ' + v.player.join(', ') + details;
      return new Option(text, String(i), false, v === visit);
    }));
    if (!visit && run.rooms[room].length) {
      const none = new Option('No match · show another visit…', '', true, true);
      none.disabled = true;
      this.visits.prepend(none);
      this.visits.value = '';
    }
    this.visits.classList.toggle('locked', !!visit?.locked);
    this.visits.title = this.visits.selectedOptions[0]?.text || '';
    this.marks.replaceChildren();
    if (visit) for (const { at, title, note } of marks) {
      const button = document.createElement('button');
      button.textContent = title + ' · ' + number(at);
      button.title = note || 'Show the position just before command ' + number(at);
      button.onclick = () => { this.pause(); this.go(at - visit.at - 1); };
      this.marks.append(button);
    }
    if (this.visit === visit && this.movie) return;
    this.visit = visit;
    this.el.dataset.loaded = 'false';
    this.movie = null;
    this.time = this.position = 0;
    this.serial++;
    this.seek.value = '0';
    this.seek.disabled = this.single.disabled = this.command.disabled = true;
    this.command.value = this.action.textContent = this.step.textContent = this.outcome.textContent = '';
    this.visits.disabled = !run.rooms[room].length;
    if (!visit) {
      this.worker.postMessage({ id: this.serial });
      this.message(emptyMessage || 'No recorded visit in this run.');
      return;
    }
    this.command.min = String(visit.at);
    this.command.max = String(visit.at + visit.moves.length);
    this.command.title = 'Jump to a submitted command in this file';
    this.outcome.textContent = [
      visit.portal != null ? 'Spiral +' + visit.portal : '',
      visit.gems.length ? visit.gems.map(g => '◆ +' + (g.at - visit.at)).join(' ') : '',
      result(visit)
    ].filter(Boolean).join(' · ');
    this.message('Preparing visit…');
    this.worker.postMessage({ id: this.serial, room, visit, goals: run.goals });
  }

  resetView() {
    if (!this.view || !this.movie) return;
    const renderer = this.view.renderer;
    renderer.resetView();
    renderer.pitch = 1.15;
    renderer.target.y = 1.8;
    renderer.distance = renderer.fitDistance() * .77;
    this.view.center();
  }

  show(time) {
    if (!this.movie) return;
    this.time = Math.max(0, Math.min(time, this.duration));
    const { index, local, clip } = this.view.show(this.time);
    this.position = !this.time ? 0 : index + Number(local > 0);
    this.seek.value = String(this.time);
    const global = this.visit.at + this.position;
    if (document.activeElement !== this.command) this.command.value = String(global);
    this.seek.setAttribute('aria-valuetext', 'Command ' + global);
    this.step.textContent = number(this.position) + ' / ' + number(this.visit.moves.length);
    this.action.textContent = this.position ? arrows[this.visit.moves[this.position - 1]] || '' : '';
    this.action.title = this.position && local ? clip.label : 'Landing';
    this.positionChanged?.();
  }

  go(step) {
    if (!this.movie || !this.duration) return;
    if (step <= 0) this.show(0);
    else this.show(this.movie.clips[Math.round(step)]?.start ?? this.duration);
  }

  advance(delta) {
    if (!this.movie || !this.duration) return;
    const { index, local } = locateReplay(this.movie, this.time);
    if (this.time >= this.duration) this.go(this.visit.moves.length + delta);
    else this.go(index + (delta < 0 && local > 0 ? 0 : delta));
  }
}
