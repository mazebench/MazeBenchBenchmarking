// Recover a rejected read of a nonexistent observation, never an actual read
// outside the benchmark or a changed image. Signed assets stay untouched.
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { readFile, writeFile, mkdir, open, rename, rm, lstat } from 'node:fs/promises';
import path from 'node:path';
import { boundaryValidator, digest, VERIFIED_VERSIONS } from './antigravity/policy.mjs';
import { boardDirectory, checkExpiredBoardStep, unavailableBoard, verifiedBoardIndex, verifyBoard } from './v1.2/gemini-boards.mjs';
import { POLICY, imageViewPath, providerVisionHashes, visionBoundaryValidator } from './vision-providers/policy.mjs';
import { verifyRunIntegrity, assertRunConfiguration, verifyCheckpoint } from './v1/integrity.mjs';
import { readCheckpointJson } from './v1/checkpoint-json.mjs';
import { safeReadFile } from './v1/safe-files.mjs';
import { atomicJson } from './providers/claude-runner.mjs';

export function missingObservationRead(error) {
  return /^ENOENT: no such file or directory, lstat '([^'\n]+\/vision-images\/[a-f0-9]{1,64}\.png)'$/.exec(String(error || ''))?.[1] || null;
}

// The viewer rejects a wrong-length hash before it even tries to resolve the
// file. The generic message alone is never sufficient evidence for repair.
const invalidName = 'Only recorded observation PNGs may be viewed.';
export const imageReadCandidate = error => error === unavailableBoard || error === invalidName || Boolean(missingObservationRead(error));

function mistypedRead(events, activity, imageDirectory) {
  const file = events.at(-1)?.step_update?.tool_info?.parameters?.AbsolutePath;
  assert.equal(typeof file, 'string');
  const name = path.basename(file, '.png');
  assert(/^[a-f0-9]{1,128}$/.test(name) && name.length !== 64 &&
    file === path.join(imageDirectory, name + '.png'), 'Not a mistyped observation path.');
  const latest = activity.findLast(entry => entry.type === 'vision_image');
  assert(latest?.delivery === 'restricted-image-viewer' && /^[a-f0-9]{64}$/.test(latest.sha256));
  const supplied = path.join(imageDirectory, latest.sha256 + '.png');
  const response = events.findLast(event => event.step_update?.tool_name === 'call_mcp_tool' && event.step_update.state === 'DONE');
  assert.equal(response?.step_update.tool_info?.output?.split('\n').at(-1), supplied, 'Latest issued PNG does not match the provider response.');
  imageViewPath({ AbsolutePath: supplied }, imageDirectory);
  // A copied path can lose digits, or the model can start copying the
  // image hash and finish with the release directory's hash instead.
  let i = 0;
  for (const digit of latest.sha256) if (digit === name[i]) i++;
  const release = path.basename(path.resolve(imageDirectory, '../../..'));
  let prefix = 0;
  while (prefix < name.length && name[prefix] === latest.sha256[prefix]) prefix++;
  const spliced = prefix > 0 && prefix < name.length && /^[a-f0-9]{64}$/.test(release) &&
    release.endsWith(name.slice(prefix));
  assert(i === name.length || spliced, 'Rejected name is unrelated to the issued image.');
  return file;
}

// A pinned viewer can kill the CLI after ACTIVE but before it flushes ERROR.
// In 1.3.5 the conversation journal may already have committed the failed stat.
// Match the exact protobuf string fields in that version, never an arbitrary
// mention of a missing file in tool arguments, conversation text or stderr.
function stringField(tag, text) {
  const bytes = Buffer.from(text), header = [tag];
  let size = bytes.length;
  while (size >= 128) { header.push(128 | (size & 127)); size >>>= 7; }
  return Buffer.concat([Buffer.from([...header, size]), bytes]);
}

async function confirmJournalRejections(directory, frozen, session, requests) {
  assert.equal(frozen.antigravity_version, '1.3.5', 'Unverified conversation format.');
  assert(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(session));
  const file = path.join(frozen.antigravity_home, '.gemini/antigravity-cli/conversations', session + '.db');
  assert.equal(realpathSync(file), file);
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const stat = await lstat(file + suffix).catch(error => {
      if (!suffix || error.code !== 'ENOENT') throw error;
    });
    if (stat) assert(stat.isFile() && stat.nlink === 1, 'Redirected conversation journal.');
  }
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema = OFF; BEGIN');
    assert.deepEqual(db.prepare('SELECT cascade_id FROM trajectory_meta').all().map(row => row.cascade_id), [session]);
    const first = Math.min(...requests.map(r => r.step_index));
    const rows = db.prepare('SELECT idx, step_type, status, step_format, error_details, step_payload FROM steps WHERE idx >= ? ORDER BY idx').all(first);
    const evidence = [], active = Object.keys(verifiedBoardIndex(directory).hashes);
    const pathField = name => Buffer.concat([stringField(10, 'AbsolutePath'), stringField(18, name)]);
    for (const row of rows) {
      const request = requests.find(r => r.step_index === row.idx);
      const payload = Buffer.from(row.step_payload);
      assert(row.step_type === 132 && row.step_format === 0 && payload.includes(stringField(18, 'view_file')),
        'Unexpected provider activity after the read.');
      // A batched call can also leave a queued, unexecuted view in the DB.
      if (!request) {
        assert(row.status === 1 && row.error_details === null &&
          active.some(name => payload.includes(pathField(path.join(frozen.image_directory, name)))),
          'Provider activity continued after the rejected read.');
        continue;
      }
      const message = 'declaring permissions: cortex tool view_file: convert tool call for permissions: model output error: ' +
        'invalid tool call error (invalid_args) failed to read file: stat ' + request.file + ': no such file or directory';
      const details = Buffer.concat([stringField(18, message), stringField(26, message)]);
      assert(row.status === 7 && row.error_details && Buffer.from(row.error_details).equals(details) &&
        payload.includes(details) && payload.includes(pathField(request.file)),
        'No matching failed stat in the conversation journal.');
      evidence.push({ ...request, error_sha256: digest(details), step_sha256: digest(payload) });
    }
    assert.equal(evidence.length, requests.length, 'Missing conversation journal entry.');
    return evidence;
  } finally { db.close(); }
}

// Validate the complete final turn. Every rejected request must have an explicit
// missing-file error and no data result; no maze action may follow it.
export async function inspectMissingImageReads({ directory, metadata, frozen, events, activity, summary }) {
  const turn = events.at(-1)?._turn_id;
  assert(turn && events.at(-1)?.event === 'step_update', 'Missing final tool event.');
  const first = events.findIndex(event => event._turn_id === turn);
  const tail = events.slice(first);
  assert.equal(tail[0]?.event, 'init', 'The final turn has no verified initialization.');
  assert(tail.every(event => event._turn_id === turn), 'Interleaved agent turns.');
  const missing = metadata.error === invalidName ? mistypedRead(tail, activity, frozen.image_directory) : missingObservationRead(metadata.error);
  const boards = metadata.error === unavailableBoard ? verifiedBoardIndex(directory) : null;
  assert(boards || missing, 'Not a missing observation read.');
  const validate = (boards ? boundaryValidator : visionBoundaryValidator)({ imageDirectory: frozen.image_directory, model: metadata.model,
    cwd: path.join(directory, 'agent-cwd'), conversationId: metadata.antigravity_session_id, toolsEnabled: false });
  // v1.2 evicts prior PNGs on each new move submission. Check historical
  // views against both the issuance log and the actual response for that
  // submission. Existing files always undergo normal byte validation.
  const issued = new Map(), returned = new Set();
  const current = new Map();
  let lastSubmission = 0;
  for (const entry of activity) {
    if (entry.status === 'running' && ['maze_action', 'maze_sequence'].includes(entry.tool)) {
      lastSubmission = Date.parse(entry.at);
      current.clear();
    }
    if (entry.type === 'vision_image' && entry.delivery === 'restricted-image-viewer' && /^[a-f0-9]{64}$/.test(entry.sha256)) {
      if (boards) {
        assert.equal(entry.filename, 'board-' + issued.size + '.png', 'Missing or out-of-order board issuance.');
        current.set(entry.filename, entry.sha256);
      }
      const file = path.join(frozen.image_directory, boards ? entry.filename : entry.sha256 + '.png');
      if (!issued.has(file)) issued.set(file, Date.parse(entry.at));
    }
  }
  if (boards) {
    assert.equal(frozen.protocol_version, 'v1.2');
    assert.equal(boards.next, issued.size);
    assert.deepEqual(boards.hashes, Object.fromEntries(current), 'Current images differ from the signed index.');
    for (const name of current.keys()) {
      verifyBoard({ AbsolutePath: path.join(frozen.image_directory, name) }, frozen.image_directory, directory);
    }
  }
  let rejectedAt = null;
  const calls = new Map();
  for (const event of tail) {
    const step = event.step_update;
    const view = step?.tool_name === 'view_file' ? step.tool_info?.parameters?.AbsolutePath : null;
    const expired = boards && view && !returned.has(view) && !current.has(path.basename(view));
    if (!rejectedAt && view && (expired || view === missing)) {
      assert.equal(step.state, 'ACTIVE');
      assert(Number.isFinite(Date.parse(event._received_at)), 'Missing rejection time.');
      rejectedAt = event._received_at;
    }
    if (!rejectedAt) {
      const problem = validate(boards && view ? { ...event, step_update: undefined } : event);
      if (boards && view) {
        const at = Date.parse(event._received_at);
        assert.equal(step.conversation_id, metadata.antigravity_session_id);
        assert(issued.get(view) <= at && ['ACTIVE', 'DONE'].includes(step.state), 'Invalid prior board read.');
        if (!current.has(path.basename(view))) {
          assert(returned.has(view) && at < lastSubmission, 'Board was outside its submission window.');
          await assert.rejects(lstat(view), { code: 'ENOENT' });
        }
      }
      if (problem) {
        const file = missingObservationRead(problem), at = Date.parse(event._received_at);
        assert(frozen.protocol_version === 'v1.2' && step?.tool_name === 'view_file' &&
          step.conversation_id === metadata.antigravity_session_id && ['ACTIVE', 'DONE'].includes(step.state) &&
          file && file === step.tool_info?.parameters?.AbsolutePath && returned.has(file) &&
          issued.get(file) <= at && at < lastSubmission, 'An earlier capability violation requires review.');
        await assert.rejects(lstat(file), { code: 'ENOENT' });
      }
      if (step?.tool_name === 'call_mcp_tool' && step.state === 'DONE') {
        if (['maze_action', 'maze_sequence'].includes(step.tool_info.parameters.ToolName)) returned.clear();
        const file = step.tool_info.output?.split('\n').at(-1);
        if (issued.has(file)) returned.add(file);
      }
      continue;
    }
    assert.equal(event.event, 'step_update');
    assert.equal(step?.conversation_id, metadata.antigravity_session_id);
    assert.equal(step?.tool_name, 'view_file', 'Only failed image reads may follow the rejection.');
    assert(['ACTIVE', 'ERROR'].includes(step.state), 'A completed read cannot be recovered.');
    const info = step.tool_info, file = info?.parameters?.AbsolutePath;
    assert.deepEqual(Object.keys(info?.parameters || {}), ['AbsolutePath']);
    assert(Object.keys(info).every(key => ['name', 'parameters', 'error'].includes(key)), 'Unexpected tool result data.');
    assert.equal(file, path.join(frozen.image_directory, path.basename(file)), 'Read was outside the observation directory.');
    if (boards) {
      assert(issued.get(file) < lastSubmission && !returned.has(file), 'Not an expired, previously issued board.');
      checkExpiredBoardStep(step, frozen.image_directory, boards);
    } else {
      assert((metadata.error === invalidName && file === missing) || /^[a-f0-9]{1,64}\.png$/.test(path.basename(file)), 'Not an observation filename.');
      await assert.rejects(lstat(file), { code: 'ENOENT' }, 'An existing or changed image cannot be recovered.');
      assert(!activity.some(entry => entry.type === 'vision_image' && entry.sha256 === path.basename(file, '.png')),
        'A previously issued image is missing; its provenance requires review.');
    }
    if (step.state === 'ACTIVE') {
      assert(!calls.has(step.step_index), 'Duplicate image request.');
      assert(!info.error);
      calls.set(step.step_index, { file, failed: false });
    } else {
      const call = calls.get(step.step_index);
      assert(call && call.file === file && !call.failed, 'Unmatched image-read result.');
      assert.equal(info.error?.type, 'TOOL_ERROR');
      assert(String(info.error.message).includes('invalid tool call error (invalid_args) failed to read file: stat ' + file + ': no such file or directory'),
        'The read was not explicitly rejected before returning data.');
      call.failed = true;
    }
  }
  assert(rejectedAt && calls.size, 'No rejected requests.');
  const unconfirmed = [...calls].filter(([, call]) => !call.failed).map(([step_index, call]) => ({ step_index, file: call.file }));
  const journal = {};
  if (unconfirmed.length) {
    assert(boards, 'An image request has no confirmed rejection.');
    journal.journal_rejections = await confirmJournalRejections(directory, frozen, metadata.antigravity_session_id, unconfirmed);
  }
  const completed = activity.filter(entry => entry.status === 'completed').at(-1);
  assert.equal(completed?.action_count_after, summary.action_count, 'Last valid checkpoint differs from the tool record.');
  assert(activity.every(entry => Date.parse(entry.completed_at || entry.at) < Date.parse(rejectedAt)),
    'Tool activity continued after the rejected read.');
  return { turn_id: turn, rejected_at: rejectedAt, rejected_files: [...calls.values()].map(call => call.file),
    action_count: summary.action_count, events_sha256: digest(JSON.stringify(tail)), ...journal };
}

async function verifyPreserved(root, directory, metadata) {
  const manifest = await verifyRunIntegrity(root, directory, metadata.integrity), frozen = manifest.configuration;
  assertRunConfiguration(metadata, manifest);
  for (const [key, value] of Object.entries({ provider: 'antigravity', observation_mode: 'vision', world: 'main-world', tools_enabled: false, coding_mode: 'off' })) {
    assert.equal(metadata[key], value); assert.equal(frozen[key], value);
  }
  assert.equal(frozen.vision_provider_policy, POLICY);
  assert.deepEqual(metadata.capability_policy, frozen.capability_policy);
  assert.deepEqual(await providerVisionHashes(root), frozen.vision_provider_runtime, 'Signed provider runtime changed.');
  assert(VERIFIED_VERSIONS.has(frozen.antigravity_version));
  assert.equal(digest(await readFile(frozen.antigravity_executable)), frozen.antigravity_sha256);
  for (const [file, hash] of Object.entries(frozen.immutable_config)) assert.equal(digest(await readFile(file)), hash, 'Provider configuration changed.');
  if (metadata.error === unavailableBoard) {
    assert.equal(frozen.protocol_version, 'v1.2');
    assert.equal(frozen.tool_mode, 'off');
    assert.equal(path.basename(frozen.antigravity_home), metadata.id);
    assert.equal(frozen.image_directory, boardDirectory(frozen.antigravity_home));
  } else assert.equal(frozen.image_directory, path.join(realpathSync(directory), 'vision-images'));
  assert.equal(realpathSync(frozen.image_directory), frozen.image_directory, 'Image directory was redirected.');
  assert.equal(digest(safeReadFile(directory, 'prompt.md')), frozen.effective_prompt_sha256);
  verifyCheckpoint(directory);
  return frozen;
}

export async function recoverGeminiImageRead({ root, directory, assertInactive, apply = false }) {
  assert.equal(typeof assertInactive, 'function');
  const repairs = path.join(directory, 'repairs'); await mkdir(repairs, { recursive: true, mode: 0o700 });
  const lock = path.join(repairs, '.gemini-image-read.lock'), handle = await open(lock, 'wx', 0o600);
  try {
    const original = safeReadFile(directory, 'run.json', null), metadata = JSON.parse(original);
    assert.equal(metadata.id, path.basename(directory)); assert.equal(metadata.status, 'failed');
    assert(metadata.antigravity_session_id); await assertInactive(metadata);
    const violationBytes = safeReadFile(directory, 'integrity-violation.json', null), violation = JSON.parse(violationBytes);
    assert.equal(violation.error, metadata.error); assert(imageReadCandidate(violation.error));
    const frozen = await verifyPreserved(root, directory, metadata);
    const summary = await readCheckpointJson(directory, 'summary.json');
    assert(!['won', 'action-limit'].includes(summary.game_status));
    const jsonl = file => safeReadFile(directory, file).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    const evidence = await inspectMissingImageReads({ directory, metadata, frozen, summary,
      events: jsonl('antigravity-events.jsonl'), activity: jsonl('tool-activity.jsonl') });
    const files = ['integrity.json', 'checkpoint.json', 'game-state.json', 'summary.json', 'display.json', 'prompt.md',
      'antigravity-events.jsonl', 'agent-events.jsonl', 'tool-activity.jsonl'];
    if (metadata.error === unavailableBoard) {
      assert(Math.abs(Date.parse(violation.at) - Date.parse(evidence.rejected_at)) < 1000, 'Rejection time mismatch.');
      files.push('sandbox-state/gemini-boards.json');
    }
    const preserved = Object.fromEntries(files.map(file => [file, digest(safeReadFile(directory, file, null))]));
    const unchanged = async () => {
      await assertInactive(metadata);
      assert(safeReadFile(directory, 'run.json', null).equals(original), 'Run changed during recovery.');
      assert(safeReadFile(directory, 'integrity-violation.json', null).equals(violationBytes));
      for (const [file, hash] of Object.entries(preserved)) assert.equal(digest(safeReadFile(directory, file, null)), hash, `${file} changed.`);
      if (evidence.journal_rejections) {
        const requests = evidence.journal_rejections.map(({ step_index, file }) => ({ step_index, file }));
        assert.deepEqual(await confirmJournalRejections(directory, frozen, metadata.antigravity_session_id, requests), evidence.journal_rejections);
      }
      verifyCheckpoint(directory);
    };
    await unchanged();
    const audit = { version: 1, phase: 'prepared', kind: 'rejected-observation-read', at: new Date().toISOString(),
      run_id: metadata.id, conversation_id: metadata.antigravity_session_id, ...evidence, preserved_sha256: preserved,
      reason: 'User authorized automatic recovery of rejected, result-free tool actions. The failed image reads changed no game state; resume at the last valid checkpoint.' };
    if (!apply) return { ...audit, applied: false };
    const backup = path.join(repairs, 'gemini-image-read-' + evidence.events_sha256);
    await mkdir(backup, { mode: 0o700 });
    await writeFile(path.join(backup, 'run.before.json'), original, { flag: 'wx', mode: 0o600 });
    await writeFile(path.join(backup, 'integrity-violation.before.json'), violationBytes, { flag: 'wx', mode: 0o600 });
    await atomicJson(path.join(backup, 'audit.json'), audit); await unchanged();
    try {
      // Conversation, prompt, valid moves, images and event history are untouched.
      await atomicJson(path.join(directory, 'run.json'), { ...metadata, status: 'paused', error: null, completed_at: null,
        paused_at: audit.at, updated_at: audit.at, image_read_recoveries: [...(metadata.image_read_recoveries || []),
          { at: audit.at, action_count: summary.action_count, events_sha256: evidence.events_sha256, rejected_count: evidence.rejected_files.length }] });
      audit.phase = 'applied'; await atomicJson(path.join(backup, 'audit.json'), audit);
      // Clear admission last; the owner validates the unchanged runtime again.
      await rename(path.join(directory, 'integrity-violation.json'), path.join(backup, 'cleared-integrity-violation.json'));
      return { ...audit, applied: true, backup };
    } catch (error) {
      await writeFile(path.join(directory, 'run.json'), original);
      await writeFile(path.join(directory, 'integrity-violation.json'), violationBytes, { mode: 0o600 });
      audit.phase = 'rolled-back'; audit.error = error.message; await atomicJson(path.join(backup, 'audit.json'), audit); throw error;
    }
  } finally { await handle.close(); await rm(lock); }
}
