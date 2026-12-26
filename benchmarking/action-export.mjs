// Read-only operator export. The JSON is a reproducible input, not a signed
// checkpoint. Never include provider logs, workspace files or operator paths.
import { createHash } from 'node:crypto';
import path from 'node:path';
import { verifyCheckpoint, verifyRunIntegrity } from './v1/integrity.mjs';
import { readCheckpointJson } from './v1/checkpoint-json.mjs';
import { safeReadFile } from './v1/safe-files.mjs';
import { inventoryHash, readRunVersion } from './run-version.mjs';
import { readJournalReplayHistory, scanReplayEntries } from './journal-replay-history.mjs';

export const ACTION_EXPORT = 'mazebench-benchmark-actions-v1';

export function actionDigest(input) {
  // State hashes intentionally omit the camera. Bind all starting conditions
  // and version identifiers to this replay, independently of JSON key order.
  const header = { ...input, camera: [input.camera.yaw, input.camera.pitch] };
  delete header.commands;
  delete header.result;
  if (header.engine_history) header.engine_history = header.engine_history.map(inventoryHash);
  const hash = createHash('sha256').update(inventoryHash(header) + '\n');
  return {
    add(action, stateHash) {
      if (typeof action !== 'string' || !/^[a-f0-9]{64}$/.test(stateHash)) throw new Error('Invalid action or missing state hash.');
      hash.update(JSON.stringify([action, stateHash]) + '\n');
    },
    finish: () => hash.digest('hex')
  };
}

export async function exportBenchmarkActions(root, directory) {
  const metadata = JSON.parse(safeReadFile(directory, 'run.json'));
  let release;
  try { release = JSON.parse(safeReadFile(root, 'release.json')); }
  catch { throw new Error('Actions JSON requires the run’s original versioned installation.'); }
  const manifest = await verifyRunIntegrity(root, directory, metadata.integrity);
  if (path.basename(root) !== release.key || !/^[a-f0-9]{64}$/.test(release.key) ||
      inventoryHash(release.files) !== inventoryHash(manifest.files))
    throw new Error('The run does not match the selected installation.');
  const config = manifest.configuration;
  if ((config.world ?? 'main-world') !== 'main-world') throw new Error('Only Main World replays support this export.');
  const head = verifyCheckpoint(directory);
  const summary = head?.summary ?? await readCheckpointJson(directory, 'summary.json');
  const version = readRunVersion(directory, metadata, summary);
  if (version.evidence !== 'manifest') throw new Error('Cannot determine the recorded engine and world.');
  const header = {
    format: ACTION_EXPORT, version: version.exact_version, release: release.key,
    runtime_sha256: inventoryHash(manifest.files), engine_sha256: version.engine.runtime_sha256,
    world_sha256: version.world.sha256, protocol: config.protocol_version ?? null,
    ...(version.world.observed_revision ? {
      world_revision: version.world.observed_revision, final_world_sha256: version.world.available_sha256
    } : {}),
    ...(version.engine.history ? { engine_history: version.engine.history } : {}),
    start: (config.start_room ?? 'HxI').trim().toUpperCase().replace(/[×X]/, 'x'),
    camera: { yaw: 0, pitch: config.observation_mode === 'vision' ? 2 : 1 }
  };
  const commands = [], digest = actionDigest(header);
  function add(command, hash) {
    digest.add(command, hash);
    commands.push(command);
  }
  if (head && head.revision === summary.action_count && (!head.historyEpoch || head.historyEpoch === head.generation)) {
    // The signed prefix stays fixed even if a running agent submits another
    // sequence. Scan one row at a time, including older multi-GB journals.
    await scanReplayEntries(directory, null, head, entry => {
      if (entry.move) return add(entry.move.action, entry.move.hash);
      const action = entry.state.arrays.actions?.append[0];
      if (action?.index !== entry.revision) throw new Error('Nonsequential action record.');
      add(action.action, action.stateHash);
    });
  } else {
    // A previously migrated generation can include actions in the baseline
    // and operator revisions without a move. Read only its command history.
    const state = head ? await readJournalReplayHistory(directory) : await readCheckpointJson(directory);
    if (head && verifyCheckpoint(directory).hmac !== head.hmac) throw new Error('The run changed during export. Retry.');
    for (const action of state.actions) add(action.action, action.stateHash);
  }
  if (commands.length !== summary.action_count) throw new Error('The run changed during export. Retry.');
  return { ...header, commands, result: { gems: summary.gems_collected, room: summary.room, trace_sha256: digest.finish() } };
}
