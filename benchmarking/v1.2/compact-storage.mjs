import { createHash } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { verifyJournal } from '../storage/journal.mjs';
import { ACTION_LOG, actionAt, actionBoard, actionSnapshot, recordAction } from '../storage/action-log.mjs';
import { readWorldRevision } from '../storage/live-world.mjs';
import { renderAsciiFrameV1 } from '../../render-ascii/v1/ascii-scene.mjs';

const label = room => room.position.join('x');
const digest = text => createHash('sha256').update(text).digest('hex');
const framePath = (move, i, vision) => 'move_history/move_' + move + '/frame_' +
  String(i).padStart(4, '0') + (vision ? '.png' : '.txt');

// Retain just the last animation in memory. A later frame request can replay
// the exact requested command in isolation, with its original camera, room
// revision, irreversible unlocks and gem ledger.
const lastAnimation = new WeakMap();

async function persistMove(runtime, frames, cycle, vision) {
  if (runtime.persistenceError) throw runtime.persistenceError;
  try {
    const s = runtime.internal;
    const move = s.actionCount, action = s.actions.at(-1);
    if (!frames.length) throw new Error('Missing animation frames.');
    action.animation = { frame_count: frames.length, index_record: 'move_history/move_' + move + '/index.json' };
    if (vision) action.visionFrames = [{ record: framePath(move, frames.length - 1, true) }];
    const o = await runtime.renderObservation({ includeColor: true });
    if (o.world === 'ice-maze' || o.world === 'slotski') {
      // These engines supply tiny, already-rendered grids. Preserve the palette
      // without storing the same per-cell color information on every frame.
      const log = s.frameLog ??= [];
      if (log.length !== move - 1) throw new Error('Frame log is out of sequence.');
      const palette = Object.fromEntries(o.colored_level.flat().map(cell => [cell.text, cell.color]));
      log.push(deflateRawSync(JSON.stringify({ frames, palette })).toString('base64'));
      return await commitHead(runtime, vision, o);
    }
    const input = recordAction(s, frames[0].state, vision);
    await commitHead(runtime, vision, o, input);
    lastAnimation.set(runtime, { move, frames, cycle });
  } catch (error) {
    runtime.persistenceError = error;
    throw error;
  }
}

async function commitHead(runtime, vision, observation, move = null) {
  try {
    const o = observation ?? await runtime.renderObservation({ includeColor: true });
    const display = { observation_revision: o.observation_revision, room: o.room, ...(vision
      ? { observation_mode: 'vision', image_record: o.image_record }
      : { world: o.world, level: o.level, colored_level: o.colored_level, ascii_legend: o.ascii_legend }) };
    await runtime.journal.commit(runtime.internal, runtime.summary({ compact: true }), display, { move,
      observation: { ...o, level: undefined, colored_level: undefined, records: undefined }
    });
  } catch (error) {
    runtime.persistenceError = error;
    throw error;
  }
}

async function frameData(runtime, move) {
  const s = runtime.internal;
  const entry = s.frameLog?.[move - 1];
  if (typeof entry === 'string') return JSON.parse(inflateRawSync(Buffer.from(entry, 'base64'), { maxOutputLength: 32 * 1024 * 1024 }));
  const cached = lastAnimation.get(runtime);
  if (cached?.move === move) return cached;
  const expected = s.actions[move - 1];
  const before = actionBoard(actionAt(s, move - 1));
  const assets = { ...runtime.assets };
  if (assets.liveWorld) {
    const live = Object.create(assets.liveWorld);
    if (expected.worldRevision !== live.head.revision) live.head = readWorldRevision(runtime.runDirectory, expected.worldRevision);
    live.refresh = () => live.head;
    assets.liveWorld = live;
  }
  const undo = expected.action === 'undo' && expected.stateChanged;
  const replay = new runtime.constructor(runtime.projectRoot, runtime.runDirectory, assets, {
    ...before, version: s.version, actionLimit: null, actionCount: move - 1,
    visitedRooms: before.visitedRooms.slice(), unlockedPortals: { ...before.unlockedPortals },
    roomEntryStates: {}, roomEntryRevisions: {}, stateHashes: [], noveltyHashes: [], positions: [],
    actions: move === 1 ? [] : [s.actions[move - 2]],
    history: undo ? [actionSnapshot(actionAt(s, move))] : [],
    blockedActions: 0, deaths: 0, resets: 0, undos: 0, cameraActions: 0
  });
  let captured;
  replay.snapshotForUndo = () => null;
  replay.renderObservation = async () => ({});
  replay.persist = async ({ animationFrames, animationCycle }) => {
    captured = { move, frames: animationFrames, cycle: animationCycle };
  };
  await replay.apply(expected.action);
  const after = actionAt(s, move);
  if (replay.internal.stateHashes.at(-1) !== expected.stateHash ||
      replay.internal.yaw !== after.yaw || replay.internal.pitch !== after.pitch ||
      captured?.frames.length !== expected.animation.frame_count) {
    throw new Error('Reconstructed animation differs from the signed action.');
  }
  lastAnimation.set(runtime, captured);
  return captured;
}

function project(runtime, saved) {
  const projected = runtime.assets.engine.roomFromState(saved.state, saved.room);
  return { room: label(saved.room), camera: saved.camera, source: {
    room: { width: projected.width, height: projected.height, objects: projected.objects,
      ...(projected.portal ? { portal: projected.portal } : {}) },
    blocks: runtime.assets.blocks, camera: saved.camera
  }, projected };
}

async function ascii(runtime, entry, i, colors) {
  const frame = entry.frames[i];
  if (entry.palette) return { room: frame.room, level: frame.level,
    ...(colors ? { colored_level: frame.level.split('\n').map(row => [...row].map(text => ({ text, color: entry.palette[text] }))) } : {}) };
  const { room, projected, camera } = project(runtime, frame);
  const value = await renderAsciiFrameV1(projected, runtime.assets.blocks, { ...runtime.assets.asciiOptions, ...camera });
  return { room, camera, level: value.text, ascii_legend: value.legend,
    ...(colors ? { colored_level: colors(value.pixels) } : {}) };
}

async function readMove(runtime, record, match, vision) {
  const move = Number(match[1]), entry = await frameData(runtime, move);
  const action = runtime.internal.actions[move - 1]?.action;
  const count = entry.frames.length;
  const unknown = () => { throw new Error('Unknown animation frame.'); };
  if (!match[2]) {
    if (vision) unknown();
    const last = await ascii(runtime, entry, count - 1);
    return { record, content: '# move ' + move + ' · ' + action + ' · ' + last.room + '\n' + last.level + '\n' };
  }
  const describe = async i => {
    const kind = i === 0 ? 'before' : i === count - 1 ? 'final' : 'animation';
    const data = vision ? project(runtime, entry.frames[i]) : await ascii(runtime, entry, i);
    const header = '# move ' + move + ' · ' + action + ' · frame ' + i + '/' + (count - 1) + ' · ' + kind + ' · ' + data.room;
    const content = vision ? undefined : header + '\n' + data.level + '\n';
    return { frame: data.source, content, info: { index: i, record: framePath(move, i, vision), kind, room: data.room,
      ...(data.camera ? { camera: data.camera } : {}), ...(vision ? {} : { sha256: digest(content) }) } };
  };
  if (match[2] === 'index.json') {
    const frames = [];
    for (let i = 0; i < count; i++) frames.push((await describe(i)).info);
    return { record, content: JSON.stringify({ schema_version: 1, action_index: move, action,
      frame_count: count, final_frame: count - 1, cycle: entry.cycle ?? null, frames }, null, 2) + '\n' };
  }
  const i = Number(match[3]);
  if (!Number.isSafeInteger(i) || i >= count || framePath(move, i, vision) !== record) unknown();
  const data = await describe(i);
  return vision ? { record, frame: data.frame } : { record, content: data.content };
}

// A conversion can start with moves already in its baseline. Those moves
// have no compact board index or frame log. Preserve the original delta
// writer for that whole generation, including all later opens and undos.
function compactGeneration(runtime) {
  const head = runtime.journal?.head;
  return head?.encoding === ACTION_LOG || Array.isArray(runtime.internal.frameLog) ||
    (head?.revision === 0 && head.summary.action_count === 0);
}

// Only installed in new releases. Keep initial snapshots and legacy checkpoints
// on their original paths. The engine still supplies the actual animation steps.
export function installCompactStorage(Runtime, { vision = false, colors } = {}) {
  const proto = Runtime.prototype;
  const { persist, readRecord } = proto;
  if (colors) {
    const original = proto.snapshotForUndo;
    proto.snapshotForUndo = function () {
      return compactGeneration(this) ? actionSnapshot(actionAt(this.internal, this.internal.actionCount)) : original.call(this);
    };
  }
  proto.persist = async function (options = {}) {
    if (this.persistenceError) throw this.persistenceError;
    if (this.journal && !compactGeneration(this)) return persist.call(this, options);
    if (this.journal && options.animationFrames) return persistMove(this, options.animationFrames, options.animationCycle, vision);
    if (this.journal && (colors || vision)) {
      // Every command is already durable. A redundant save must never rewrite
      // the history or introduce a spurious, non-action revision.
      const head = verifyJournal(this.runDirectory);
      if (head.hmac !== this.journal.head.hmac || head.summary.action_count !== this.internal.actionCount)
        throw new Error('Checkpoint changed. Reopen before saving.');
      return;
    }
    if (this.journal && this.internal.frameLog) return commitHead(this, vision);
    return persist.call(this, options);
  };
  proto.readRecord = async function (requested) {
    if (this.persistenceError) throw this.persistenceError;
    const record = String(requested || '').trim();
    const match = /^move_history\/move_([1-9]\d*)(?:\.txt|\/(index\.json|frame_(\d{4,})\.(?:txt|png)))$/.exec(record);
    if (match && Number(match[1]) <= this.internal.actionCount &&
        (this.journal?.head.encoding === ACTION_LOG || this.internal.frameLog)) return readMove(this, record, match, vision);
    return readRecord.call(this, requested);
  };
  proto.compactDisplay = async function (move) {
    if (!Number.isSafeInteger(move) || move < 1 || move > this.internal.actionCount) throw new Error('Invalid display frame.');
    const entry = await frameData(this, move);
    if (!entry) throw new Error('Frame unavailable.');
    const last = entry.frames.length - 1;
    if (vision) return { observation_revision: move, room: project(this, entry.frames[last]).room,
      observation_mode: 'vision', image_record: framePath(move, last, true) };
    const frame = await ascii(this, entry, last, colors || true);
    const display = verifyJournal(this.runDirectory).display;
    return { observation_revision: move, room: frame.room, level: frame.level, colored_level: frame.colored_level,
      ascii_legend: frame.ascii_legend ?? display.ascii_legend, ...(display.world ? { world: display.world } : {}) };
  };
}
