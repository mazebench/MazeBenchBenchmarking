// Offline verification only. Resolve a hash-named, locally installed release.
// Neither paths nor executable code from the downloaded JSON are evaluated.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ACTION_EXPORT, actionDigest } from '../benchmarking/action-export.mjs';
import { openAsciiReplay } from '../benchmarking/ascii-replay-source.mjs';
import { currentRuntimeHashes } from '../benchmarking/v1/integrity.mjs';
import { safeDirectory, safeReadFile } from '../benchmarking/v1/safe-files.mjs';
import { createReplayUndo } from '../benchmarking/storage/action-log.mjs';
import { inventoryHash, readRunVersion } from '../benchmarking/run-version.mjs';
import { releaseHome } from '../benchmarking/runtime-release-store.mjs';

const digestString = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const roomLabel = value => typeof value === 'string' && /^[A-P]x[A-P]$/.test(value);

export async function replayBenchmarkActions(input, { installRoot = releaseHome, runDirectory } = {}) {
  if (input?.format !== ACTION_EXPORT ||
      ![input.release, input.runtime_sha256, input.engine_sha256, input.world_sha256, input.result?.trace_sha256].every(digestString) ||
      !roomLabel(input.start) || !roomLabel(input.result.room) || !Number.isSafeInteger(input.result.gems) ||
      input.camera?.yaw !== 0 || ![1, 2].includes(input.camera.pitch) ||
      (input.world_revision !== undefined && (!Number.isSafeInteger(input.world_revision) || input.world_revision < 1 ||
        !digestString(input.final_world_sha256))) ||
      (input.engine_history !== undefined && !Array.isArray(input.engine_history)) ||
      !Array.isArray(input.commands) || !input.commands.every(command => typeof command === 'string' && command.length <= 128)) {
    throw new Error('Expected a MazeBench benchmark actions JSON file.');
  }
  let root;
  try { root = safeDirectory(installRoot, input.release); }
  catch { throw new Error('The pinned runtime installation is missing or unsafe.'); }
  const release = JSON.parse(safeReadFile(root, 'release.json'));
  const files = await currentRuntimeHashes(root);
  const subset = filter => inventoryHash(Object.fromEntries(Object.entries(files).filter(([name]) => filter.test(name))));
  if (release.key !== input.release || inventoryHash(files) !== input.runtime_sha256 ||
      inventoryHash(release.files) !== input.runtime_sha256 || (release.protocol_version ?? null) !== input.protocol ||
      subset(/^(engine|play)\//) !== input.engine_sha256 ||
      subset(/^level-data\/v2\/main-world\//) !== input.world_sha256) {
    throw new Error('The pinned installation does not match this engine and world.');
  }
  const digest = actionDigest(input);
  let runtime, scratch;
  try {
    if (input.world_revision || input.engine_history) {
      if (!runDirectory) throw new Error('This historical run used updates. Supply its original run directory as the second argument.');
      const metadata = JSON.parse(safeReadFile(runDirectory, 'run.json'));
      const version = readRunVersion(runDirectory, metadata, { world_revision: input.world_revision, action_count: input.commands.length });
      if (version.evidence !== 'manifest' || version.engine.runtime_sha256 !== input.engine_sha256 ||
          version.world.sha256 !== input.world_sha256 || (input.world_revision && version.world.available_sha256 !== input.final_world_sha256) ||
          JSON.stringify(version.engine.history) !== JSON.stringify(input.engine_history))
        throw new Error('The supplied run has different engine or world revisions.');
      const source = await openAsciiReplay(root, runDirectory, metadata);
      runtime = source.runtime;
      for (const [i, command] of input.commands.entries()) {
        if (source.saved.actions[i]?.action !== command) throw new Error('Mismatch at action ' + (i + 1));
        await source.readMove(i + 1);
        digest.add(command, runtime.internal.stateHashes.at(-1));
      }
    } else {
      const { BenchmarkGameRuntime, normalizeBenchmarkAction } = await import(pathToFileURL(path.join(root, 'benchmarking/v1/runtime.mjs')));
      scratch = await mkdtemp(path.join(os.tmpdir(), 'maze-verify-actions-'));
      runtime = await BenchmarkGameRuntime.create(root, scratch, { actionLimit: null, startRoom: input.start });
      runtime.internal.pitch = input.camera.pitch;
      runtime.renderObservation = async () => ({});
      runtime.persist = async () => {};
      runtime.snapshotForUndo = createReplayUndo();
      for (const command of input.commands) {
        if (normalizeBenchmarkAction(command) !== command) throw new Error('Expected normalized actions.');
        await runtime.apply(command);
        digest.add(command, runtime.internal.stateHashes.at(-1));
      }
    }
    const gems = runtime.internal.gemsCollected.length, room = runtime.room.position.join('x');
    if (digest.finish() !== input.result?.trace_sha256 || gems !== input.result.gems || room !== input.result.room)
      throw new Error('Replay diverged from the recorded action history.');
    return { commands: input.commands.length, gems, room };
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) {
  try {
    const [, , file, runDirectory] = process.argv;
    if (!file) throw new Error('Usage: node scripts/replay-benchmark-actions.mjs ACTIONS.json [original-run-directory]');
    const input = JSON.parse(await readFile(file, 'utf8'));
    console.log(await replayBenchmarkActions(input, { runDirectory }));
  } catch (error) {
    console.error(error.code === 'ENOENT' ? 'The action file or its exact runtime installation is missing.' : error.message);
    process.exitCode = 1;
  }
}
