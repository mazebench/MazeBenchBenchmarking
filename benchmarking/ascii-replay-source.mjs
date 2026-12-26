import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifyRunIntegrity, verifyCheckpoint } from './v1/integrity.mjs';
import { readCheckpointJson } from './v1/checkpoint-json.mjs';
import { readWorldRevision } from './storage/live-world.mjs';
import { isIncremental } from './storage/journal.mjs';
import { ACTION_LOG, createReplayUndo } from './storage/action-log.mjs';
import { readJournalReplayHistory } from './journal-replay-history.mjs';

// Execute the signed command history in a private, memory-only runtime. Each
// result must match the authenticated state hash before its frames are exposed.
const readOnlyRuntime = BenchmarkGameRuntime => class extends BenchmarkGameRuntime {
  snapshotForUndo = createReplayUndo();

  async renderObservation() { return {}; }
  async persist({animationFrames, animationCycle} = {}) {
    this.captured = {cycle: animationCycle, frames: animationFrames.map(frame => ({
      room: frame.room.position.join('x'), camera: frame.camera, portal: frame.room.portal ?? null,
      objects: this.assets.engine.roomFromState(frame.state,frame.room).objects
    }))};
  }
};

// Reconstruction needs the authenticated commands, not another complete set
// of saved undo snapshots alongside the replay runtime's own undo history.
export async function readAsciiReplayHistory(directory) {
  const { actions, actionCount, createdAt } = isIncremental(directory)
    ? await readJournalReplayHistory(directory) : await readCheckpointJson(directory);
  return { actions, actionCount, createdAt };
}

export async function replaySeed(directory, head, firstAction) {
  // A revision can have been published between provisioning and the first
  // observation. Use the signed starting board for unedited action streams,
  // including older state-delta generations that started at zero.
  const initial = head && (head.encoding === ACTION_LOG || (head.revision === head.summary.action_count &&
    (!head.historyEpoch || head.historyEpoch === head.generation)))
    ? await readCheckpointJson(directory, `journal/${head.generation}/base-state.json`) : null;
  // A migrated baseline already contains moves. Its board is too late to
  // seed playback. The first action pins the actual starting room revision,
  // even if a newer start was published between spawn and that command.
  const revision = initial?.worldRevision ?? firstAction?.roomRevisionBefore;
  const startingWorld = revision ? readWorldRevision(directory, revision) : null;
  return { initial, startingWorld };
}

export async function openAsciiReplay(root, directory, metadata, window = null) {
  await verifyRunIntegrity(root, directory, metadata.integrity);
  const head = verifyCheckpoint(directory);
  const saved = window || await readAsciiReplayHistory(directory);
  const { initial, startingWorld } = await replaySeed(directory, head, saved.actions[0]);
  const {BenchmarkGameRuntime, BENCHMARK_RUNTIME_VERSION, loadBenchmarkAssets} = await import(pathToFileURL(path.join(root, 'benchmarking/v1/runtime.mjs')));
  const ReadOnlyReplayRuntime = readOnlyRuntime(BenchmarkGameRuntime);
  const assets = await loadBenchmarkAssets(root, directory);
  const live = assets.liveWorld;
  if (live) { live.head = startingWorld ?? live.base;
    live.refresh = () => live.head; assets.rooms = live.rooms();
    assets.roomsByFile = new Map(assets.rooms.map(room=>[room.fileName,room]));
    assets.roomsByLabel = new Map(assets.rooms.map(room=>[room.position.join('x').toUpperCase(),room])); }
  const start = initial ? assets.roomsByFile.get(initial.roomFile)
    : assets.roomsByLabel.get(String(metadata.start_room || 'HxI').replace(/[×X]/g,'x').toUpperCase());
  if (!start) throw new Error('The recorded starting room is unavailable.');
  const state = initial?.state ?? assets.engine.createState(start);
  const unlockedPortals = { ...initial?.unlockedPortals };
  if (!initial && start.portal) {
    const { x, y, z } = start.portal;
    unlockedPortals[start.fileName] = [x, y, z].join(',');
  }
  const camera = { yaw: initial?.yaw ?? 0, pitch: initial?.pitch ?? (metadata.observation_mode === 'vision' ? 2 : 1) };
  const internal = {version:BENCHMARK_RUNTIME_VERSION,actionCount:0,actionLimit:null,createdAt:saved.createdAt,updatedAt:saved.createdAt,
    roomFile:start.fileName,state,roomEntryState:structuredClone(state),history:[],actions:[],...camera,
    gemsCollected:[],visitedRooms:[start.fileName],unlockedPortals,roomEntryStates:{[start.fileName]:structuredClone(state)},
    stateHashes:[],noveltyHashes:[],positions:[],deaths:0,resets:0,undos:0,cameraActions:0,blockedActions:0,
    ...(live ? {roomRevision:start.liveRevision,worldRevision:live.head.revision,roomEntryRevisions:{[start.fileName]:start.liveRevision}} : {})};
  if (window) Object.assign(internal, window.board, {actionCount:window.actionCount,
    visitedRooms:window.board.visitedRooms.slice(), unlockedPortals:{...window.board.unlockedPortals}});
  const runtime = new ReadOnlyReplayRuntime(root,directory,assets,internal);
  // The journal already contains each undo destination. No need to keep
  // another compressed stack when reconstructing an independent window.
  if (window) runtime.snapshotForUndo = () => null;
  return { runtime, saved, startingWorld,
    async readMove(move) {
      if (!move) return {action:{action:'initial',totalGems:0},frames:[{room:start.position.join('x'),camera,objects:assets.engine.roomFromState(state,start).objects}]};
      const expected = this.saved.actions[move-1-(window?.actionCount || 0)];
      if (!expected || move !== runtime.internal.actionCount+1) throw new Error('Replay history is not sequential.');
      if (live && live.head.revision !== (expected.worldRevision ?? 0)) live.head = readWorldRevision(directory,expected.worldRevision ?? 0);
      if (window && expected.action === 'undo') {
        // The signed outcome distinguishes an empty-stack undo from a
        // successful undo which happens to restore identical visible objects.
        const target = window.undos.get(move);
        if (expected.stateChanged && !target) throw new Error('Missing recorded undo destination.');
        runtime.internal.history = target ? [target] : [];
      }
      await runtime.apply(expected.action);
      const actual = runtime.internal.actions.at(-1);
      if (!expected.stateHash || actual.stateHash !== expected.stateHash) throw new Error(`3D reconstruction differs from the saved state at move ${move}. Original ASCII records remain available.`);
      return {action:expected,...runtime.captured};
    }
  };
}
