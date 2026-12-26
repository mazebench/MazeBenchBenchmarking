// Main World only. Store the accepted input once with the counters needed by
// live reports. Small object edits let a new MCP process recover the undo stack
// and seek without simulating a whole run. No pixels or engine ticks go here.
import { deflateRawSync, inflateRawSync } from 'node:zlib';

export const ACTION_LOG = 'actions-v1';
const histories = new WeakMap();
const compress = value => deflateRawSync(JSON.stringify(value)).toString('base64');
const decompress = bytes => JSON.parse(inflateRawSync(Buffer.from(bytes, 'base64'), { maxOutputLength: 32 * 1024 * 1024 }));
const statuses = ['stateChanged', 'moved', 'blocked', 'died', 'novel'];

// Boards contain immutable objects in engine order. An ordinary step changes
// one object. Changing room, shape or object count can replace the layout.
function edits(before, after) {
  if (before === after) return;
  const { objects: left, ...oldHeader } = before;
  const { objects: right, ...newHeader } = after;
  if (left.length !== right.length || JSON.stringify(oldHeader) !== JSON.stringify(newHeader)) return compress(after);
  const changes = [];
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i] && JSON.stringify(left[i]) !== JSON.stringify(right[i])) {
      changes.push(i, right[i]);
    }
  }
  // Moving a rigid body or pressing a button can edit dozens of objects
  // together. Compress that edit list without repeating the fixed terrain.
  if (changes.length > 32) return compress(changes);
  if (changes.length) return changes;
}

// Bound the number of edit lists required for a random seek. The occasional
// materialized array lives only in RAM and shares unchanged object identities.
function updated(board, changes) {
  if (!changes) return board;
  const node = { previous: board, changes, depth: board.depth + 1 };
  return node.depth < 64 ? node : { base: materialize(node), depth: 0 };
}

function materialize(board) {
  const pending = [];
  while (board.previous) {
    // Retain infrequent large edits in compressed form in the undo stack.
    // A complete replacement layout cuts off the preceding edit chain.
    const changes = typeof board.changes === 'string' ? decompress(board.changes) : board.changes;
    if (!Array.isArray(changes)) {
      board = { base: changes };
      break;
    }
    pending.push(changes);
    board = board.previous;
  }
  if (!pending.length) return board.base;
  const result = { ...board.base, objects: board.base.objects.slice() };
  while (pending.length) {
    const changes = pending.pop();
    for (let i = 0; i < changes.length; i += 2) result.objects[changes[i]] = changes[i + 1];
  }
  return result;
}

export function actionStart(s) {
  return {
    roomFile: s.roomFile, roomRevision: s.roomRevision,
    yaw: s.yaw, pitch: s.pitch,
    gemsCollected: s.gemsCollected.slice(), visitedRooms: s.visitedRooms.slice(),
    unlockedPortals: { ...s.unlockedPortals },
    state: { base: s.state, depth: 0 }, roomEntryState: { base: s.roomEntryState, depth: 0 }
  };
}

export function actionSnapshot(board) {
  return {
    roomFile: board.roomFile,
    ...(board.roomRevision === undefined ? {} : { roomRevision: board.roomRevision }),
    get state() { return materialize(board.state); },
    get roomEntryState() { return materialize(board.roomEntryState); }
  };
}

export function actionBoard(board) {
  return { ...board, ...actionSnapshot(board) };
}

// Offline verification has no journal to consult for undo destinations.
// Keep just the last raw pair for diffing. Only the engine's actual undo
// stack retains earlier sparse snapshots, including across room changes.
export function createReplayUndo() {
  let previous;
  return function snapshotForUndo() {
    const { roomFile, roomRevision, state, roomEntryState } = this.internal;
    const board = previous ? {
      roomFile, roomRevision,
      state: updated(previous.board.state, edits(previous.state, state)),
      roomEntryState: updated(previous.board.roomEntryState, edits(previous.roomEntryState, roomEntryState))
    } : actionStart(this.internal);
    previous = { board, state, roomEntryState };
    return actionSnapshot(board);
  };
}

function history(s) {
  let list = histories.get(s);
  if (!list) {
    if (s.actionCount) throw new Error('Cannot append compact actions to a different journal format.');
    list = [actionStart(s)];
    histories.set(s, list);
  }
  return list;
}

export function actionAt(s, index) {
  const value = history(s)[index];
  if (!value) throw new Error('Action checkpoint is out of sequence.');
  return value;
}

export function advanceAction(before, move) {
  const state = updated(before.state, move.edits);
  const roomFile = move.file ?? before.roomFile;
  return {
    roomFile, roomRevision: move.revisions?.[2],
    yaw: move.camera[0], pitch: move.camera[1],
    gemsCollected: move.gems ?? before.gemsCollected,
    visitedRooms: move.visit ? [...before.visitedRooms, roomFile] : before.visitedRooms,
    unlockedPortals: move.portal ? { ...before.unlockedPortals, [roomFile]: move.portal } : before.unlockedPortals,
    state, roomEntryState: move.entry === true ? state : updated(before.roomEntryState, move.entry)
  };
}

export function recordAction(s, beforeState, vision) {
  const a = s.actions.at(-1), before = actionAt(s, s.actionCount - 1);
  if (a.index !== s.actionCount || history(s).length !== s.actionCount) throw new Error('Action history is not sequential.');
  const p = a.player;
  const move = {
    action: a.action, at: Date.parse(a.at), rooms: [a.roomBefore, a.roomAfter],
    flags: statuses.reduce((bits, field, i) => a[field] ? bits | (1 << i) : bits, 0),
    counts: [a.gemsCollected, a.totalGems, a.roomsVisited, a.animation.frame_count],
    player: p && [p.localX, p.localY, p.z, p.worldX, p.worldY], camera: [s.yaw, s.pitch],
    hash: a.stateHash, novelty: s.noveltyHashes.at(-1)
  };
  if (vision) move.vision = true;
  if (a.traversedPositions.length) move.path = a.traversedPositions.map(p => [p.worldX, p.worldY]);
  if (a.worldRevision !== undefined) move.revisions = [a.worldRevision, a.roomRevisionBefore, a.roomRevisionAfter, a.roomUpdated];
  if (a.portalUnlocked) move.portal = s.unlockedPortals[s.roomFile];
  if (a.gemsCollected) move.gems = s.gemsCollected;
  if (a.roomsVisited > before.visitedRooms.length) move.visit = true;
  if (s.roomFile !== before.roomFile) move.file = s.roomFile;
  // Keep the exact raw submission once, even if a process stops mid-sequence.
  if (s.submissionStart === s.actionCount - 1) {
    const submitted = s.submittedCommands;
    move.submission = JSON.stringify(submitted).length > 256 ? { deflate: compress(submitted) } : submitted;
  }

  const changes = edits(beforeState, s.state);
  if (changes) move.edits = changes;
  if (a.action === 'undo' && a.stateChanged) {
    const entry = edits(materialize(before.roomEntryState), s.roomEntryState);
    if (entry) move.entry = entry;
  } else if (move.file || a.action.startsWith('room ')) {
    move.entry = true;
  }
  history(s).push(advanceAction(before, move));
  return move;
}

// The same event projects into the runtime, the public summary and operator
// replay. Keep private revision numbers out of the public summary.
export function decodedAction(move, index, { summary = false } = {}) {
  const [roomBefore, roomAfter] = move.rooms;
  const [gemsCollected, totalGems, roomsVisited, frameCount] = move.counts;
  const [localX, localY, z, worldX, worldY] = move.player ?? [];
  const record = {
    index, action: move.action, at: new Date(move.at).toISOString(), roomBefore, roomAfter,
    ...Object.fromEntries(statuses.map((name, i) => [name, Boolean(move.flags & (1 << i))])),
    gemsCollected, totalGems, roomsVisited, ...(move.portal ? { portalUnlocked: roomAfter } : {}),
    stateHash: move.hash, player: move.player && { room: roomAfter, localX, localY, z, worldX, worldY },
    animation: { frame_count: frameCount, index_record: 'move_history/move_' + index + '/index.json' },
    traversedPositions: (move.path ?? []).map(([worldX, worldY]) => ({ worldX, worldY }))
  };
  if (summary) return record;
  if (move.revisions) {
    const [worldRevision, roomRevisionBefore, roomRevisionAfter, roomUpdated] = move.revisions;
    Object.assign(record, { worldRevision, roomRevisionBefore, roomRevisionAfter, roomUpdated });
  }
  if (move.vision) record.visionFrames = [{
    record: 'move_history/move_' + index + '/frame_' + String(frameCount - 1).padStart(4, '0') + '.png'
  }];
  return record;
}

// Called only after the containing journal entry is authenticated. Reuse the
// signed scalar counters in the head instead of storing a second summary.
export function appendAction(value, entry, kind) {
  const { move, revision } = entry;
  if (value.actions.length !== revision - 1) throw new Error('Action history is not sequential.');
  const a = decodedAction(move, revision, { summary: kind === 'summary' });
  value.actions.push(a);
  value.positions.push(a.player);
  if (kind === 'summary') {
    value.novelty.push(a.novel);
    return;
  }
  const list = history(value), previous = list.at(-1), next = advanceAction(previous, move);
  list.push(next);
  if (a.stateChanged) {
    if (a.action === 'undo') {
      if (!value.history.pop()) throw new Error('Invalid undo in action history.');
    } else value.history.push(actionSnapshot(previous));
  }
  if (move.entry === true && !a.died) {
    value.roomEntryStates[next.roomFile] = materialize(next.state);
    if (move.revisions) value.roomEntryRevisions[next.roomFile] = next.roomRevision;
  }
  if (move.submission !== undefined) {
    value.submissionStart = revision - 1;
    value.submittedCommands = move.submission;
  }
  value.actionCount = revision;
  value.updatedAt = a.at;
  value.stateHashes.push(a.stateHash);
  value.noveltyHashes.push(move.novelty);
}

export function finishActions(value, head, kind) {
  const summary = head.summary;
  if (summary.action_count !== value.actions.length) throw new Error('Action count differs from checkpoint.');
  if (kind === 'summary') return Object.assign(value, summary);
  // The model can reread only its latest submission. Inflate that one after
  // the complete committed prefix has been authenticated.
  if (value.submittedCommands?.deflate) value.submittedCommands = decompress(value.submittedCommands.deflate);
  const board = actionBoard(actionAt(value, value.actionCount));
  if (board.roomRevision === undefined) delete board.roomRevision;
  else value.worldRevision = summary.world_revision;
  // The engine appends visits and portal unlocks in place. Its next action
  // cannot mutate the earlier history used to regenerate frames.
  return Object.assign(value, board, {
    visitedRooms: board.visitedRooms.slice(), unlockedPortals: { ...board.unlockedPortals },
    deaths: summary.deaths, resets: summary.resets, undos: summary.undos,
    cameraActions: summary.camera_actions, blockedActions: summary.blocked_actions
  });
}
