import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inspectMissingImageReads, missingObservationRead, recoverGeminiImageRead } from '../benchmarking/recover-gemini-image-read.mjs';
import { createRunIntegrity } from '../benchmarking/v1/integrity.mjs';
import { VisionRuntime } from '../benchmarking/vision/runtime.mjs';
import { POLICY, providerVisionHashes, verifyProviderVisionIntegrity } from '../benchmarking/vision-providers/policy.mjs';
import { digest } from '../benchmarking/antigravity/policy.mjs';
import { initializeBoards, publishBoard, expireBoards, unavailableBoard } from '../benchmarking/v1.2/gemini-boards.mjs';

const root = path.resolve(import.meta.dirname, '..'), id = 'run-2026-10-26T00-00-00-000Z-cccccc';
const at = '2026-10-26T01:00:00.000Z';
async function fixture(t, release = null) {
  const temp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'maze-image-recovery-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const directory = release ? path.join(temp, release, 'vision', id) : path.join(temp, id);
  const imageDirectory = path.join(directory, 'vision-images');
  await mkdir(imageDirectory, { recursive: true }); await mkdir(path.join(directory, 'agent-cwd'));
  const file = path.join(imageDirectory, 'a'.repeat(64) + '.png');
  const metadata = { id, provider: 'antigravity', observation_mode: 'vision', world: 'main-world', model: 'gemini-fixture',
    effort: 'high', tools_enabled: false, coding_mode: 'off', status: 'failed', antigravity_session_id: 'same-conversation',
    error: `ENOENT: no such file or directory, lstat '${file}'` };
  const make = state => ({ event: 'step_update', _turn_id: 'turn', _received_at: at,
    step_update: { conversation_id: metadata.antigravity_session_id, step_index: 2, state, tool_name: 'view_file', tool_info: {
      name: 'view_file', parameters: { AbsolutePath: file }, ...(state === 'ERROR' ? { error: { type: 'TOOL_ERROR',
        message: `declaring permissions: model output error: invalid tool call error (invalid_args) failed to read file: stat ${file}: no such file or directory` } } : {}) } } });
  const events = [{ event: 'init', _turn_id: 'turn', conversation_id: metadata.antigravity_session_id,
    init: { agent: 'mazebench', model: metadata.model, permission_mode: 'request-review', cwd: path.join(directory, 'agent-cwd') } }, make('ACTIVE'), make('ERROR')];
  const activity = [{ at: '2026-10-26T00:59:00.000Z', status: 'completed', tool: 'maze_observe', action_count_after: 1 }];
  return { directory, metadata, file, events, activity, frozen: { image_directory: imageDirectory }, summary: { action_count: 1 } };
}

test('only explicit missing observation paths are candidates', () => {
  assert(missingObservationRead("ENOENT: no such file or directory, lstat '/run/vision-images/abc.png'"));
  for (const error of ['Run invalidated by an integrity violation.', "ENOENT: no such file or directory, lstat '/run/private.json'", 'Observation PNG changed.']) assert.equal(missingObservationRead(error), null);
});

test('a confirmed nonexistent observation read preserves the last valid move', async t => {
  const f = await fixture(t), evidence = await inspectMissingImageReads(f);
  assert.equal(evidence.action_count, 1); assert.deepEqual(evidence.rejected_files, [f.file]);
});

async function numberedFixture(t) {
  const f = await fixture(t), images = f.frozen.image_directory;
  f.frozen.protocol_version = 'v1.2';
  f.metadata.error = unavailableBoard;
  await createRunIntegrity(root, f.directory, f.frozen);
  initializeBoards(f.directory);
  const png = Buffer.from('89504e470d0a1a0a00010203', 'hex'), sha256 = digest(png);
  const publish = () => publishBoard(f.directory, images, png, sha256);
  const old = [publish(), publish()];
  expireBoards(f.directory, images);
  const latest = publish();
  const issue = (file, at) => ({ type: 'vision_image', filename: path.basename(file), delivery: 'restricted-image-viewer', sha256, at });
  f.activity = [...old.map(file => issue(file, '2026-10-26T00:58:00Z')),
    { status:'running', tool:'maze_sequence', at:'2026-10-26T00:58:30Z' },
    issue(latest, '2026-10-26T00:58:31Z'), ...f.activity];
  const [init, ...pair] = f.events;
  const calls = (file, index) => JSON.parse(JSON.stringify(pair).replaceAll(f.file, file))
    .map(e => ({ ...e, step_update: { ...e.step_update, step_index: index } }));
  f.events = [init, ...calls(old[0], 10), ...calls(old[1], 11)];
  return { f, old, latest, calls, images, png };
}

test('a pinned viewer can recover a batch of expired board reads only with evidence of issuance, expiration and failed stat', async t => {
  const { f, old, latest, calls, images, png } = await numberedFixture(t);
  assert.deepEqual((await inspectMissingImageReads(f)).rejected_files, old);
  for (const mutate of [
    v => v.activity.shift(),
    v => v.activity.splice(2, 1),
    v => v.activity[3].sha256 = 'b'.repeat(64),
    v => v.events.pop(),
    v => v.events.splice(1, 2, ...calls(latest, 10)),
    v => v.events.splice(1, 2, ...calls(path.join(images, 'board-3.png'), 10)),
    v => v.events.at(-1).step_update.tool_info.output = 'unexpected',
    v => v.events.at(-1).step_update.state = 'DONE',
    v => v.events.at(-1).step_update.tool_info.error.message = 'other error',
    v => v.events.at(-1).step_update.conversation_id = 'other',
    v => v.frozen.protocol_version = 'v1.1'
  ]) {
    const v = structuredClone(f); mutate(v);
    await assert.rejects(inspectMissingImageReads(v));
  }
  await writeFile(old[0], png);
  await assert.rejects(inspectMissingImageReads(f));
  await rm(old[0]);
  await rm(latest);
  await writeFile(latest, 'changed');
  await assert.rejects(inspectMissingImageReads(f), /PNG changed/);
});

test('an interrupted ACTIVE needs a matching session, failed stat and no later execution in the CLI journal', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const { f, old, latest } = await numberedFixture(t);
  const session = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  f.metadata.antigravity_session_id = session;
  f.events.pop();
  for (const event of f.events) (event.step_update || event).conversation_id = session;
  f.frozen.antigravity_home = path.join(f.directory, 'profile');
  f.frozen.antigravity_version = '1.3.5';
  const folder = path.join(f.frozen.antigravity_home, '.gemini/antigravity-cli/conversations');
  await mkdir(folder, { recursive: true });
  const db = new DatabaseSync(path.join(folder, session + '.db'));
  t.after(() => db.close());
  db.exec('CREATE TABLE trajectory_meta(cascade_id TEXT); CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type,status,step_format,error_details,step_payload)');
  db.prepare('INSERT INTO trajectory_meta VALUES(?)').run(session);
  const insert = db.prepare('INSERT OR REPLACE INTO steps VALUES(?,132,?,0,?,?)');
  const field = (tag, value) => {
    const n = Buffer.byteLength(value);
    return Buffer.concat([Buffer.from(n < 128 ? [tag,n] : [tag,128 | (n % 128),Math.floor(n / 128)]), Buffer.from(value)]);
  };
  const payload = (file, details = Buffer.alloc(0)) => Buffer.concat([field(18, 'view_file'), field(10, 'AbsolutePath'), field(18, file), details]);
  const message = 'declaring permissions: cortex tool view_file: convert tool call for permissions: model output error: ' +
    'invalid tool call error (invalid_args) failed to read file: stat ' + old[1] + ': no such file or directory';
  const details = Buffer.concat([field(18, message), field(26, message)]);
  const check = () => inspectMissingImageReads(f);
  await assert.rejects(check(), /Missing conversation/);
  insert.run(11, 3, details, payload(old[1], details));
  await assert.rejects(check(), /failed stat/);
  insert.run(11, 7, details, payload(old[0], details));
  await assert.rejects(check(), /failed stat/);
  insert.run(11, 7, Buffer.from('permission denied'), payload(old[1], details));
  await assert.rejects(check(), /failed stat/);
  insert.run(11, 7, details, payload(old[1], details));
  insert.run(12, 1, null, payload(latest));
  const audit = await check();
  assert.deepEqual(audit.rejected_files, old);
  assert.deepEqual(audit.journal_rejections.map(entry => entry.step_index), [11]);
  insert.run(12, 3, null, payload(latest));
  await assert.rejects(check(), /continued/);
  insert.run(12, 1, null, payload('/outside.png'));
  await assert.rejects(check(), /continued/);
  db.exec("UPDATE trajectory_meta SET cascade_id='wrong conversation'");
  await assert.rejects(check());
});

for (const variant of ['shortened', 'spliced']) test(`compact vision audits evicted boards and a result-free ${variant} filename against both logs`, async t => {
  const release = digest('release'), f = await fixture(t, release), imageDir = f.frozen.image_directory;
  f.frozen.protocol_version = 'v1.2';
  f.metadata.error = 'Only recorded observation PNGs may be viewed.';
  const bytes = Buffer.from('89504e470d0a1a0a00010203', 'hex'), hash = digest(bytes);
  const supplied = path.join(imageDir, hash + '.png'), previous = path.join(imageDir, 'c'.repeat(64) + '.png');
  const name = variant === 'spliced' ? hash.slice(0, 19) + release.slice(18) : hash.slice(0, 48) + hash.slice(57);
  const missing = path.join(imageDir, name + '.png');
  await writeFile(supplied, bytes);
  for (const entry of f.events.slice(1)) {
    const info = entry.step_update.tool_info;
    info.parameters.AbsolutePath = missing;
    if (info.error) info.error.message = info.error.message.replace(f.file, missing);
  }
  const timestamp = s => '2026-10-26T00:59:' + s + '.000Z';
  const event = (s, state, name, parameters, output) => ({event:'step_update', _turn_id:'turn', _received_at:timestamp(s),
    step_update:{conversation_id:f.metadata.antigravity_session_id, state, tool_name:name, tool_info:{name, parameters, output}}});
  const send = (s, ToolName, file) => event(s, 'DONE', 'call_mcp_tool', {ServerName:'mazebench', ToolName}, '{}\n' + file);
  const issue = (s, sha256) => ({at:timestamp(s), type:'vision_image', delivery:'restricted-image-viewer', sha256});
  f.activity = [issue(10, 'c'.repeat(64)), {at:timestamp(30), status:'running', tool:'maze_action'},
    issue(35, hash), {at:timestamp(36), status:'completed', tool:'maze_action', action_count_after:1}];
  f.events.splice(1, 0, send(11, 'maze_observe', previous),
    event(20, 'ACTIVE', 'view_file', {AbsolutePath:previous}), event(21, 'DONE', 'view_file', {AbsolutePath:previous}),
    send(37, 'maze_action', supplied));
  assert.deepEqual((await inspectMissingImageReads(f)).rejected_files, [missing]);
  const unrelated = JSON.parse(JSON.stringify(f).replaceAll(missing, path.join(imageDir, 'a'.repeat(65) + '.png')));
  await assert.rejects(inspectMissingImageReads(unrelated), /unrelated/);
  for (const mutate of [
    v => v.activity.shift(),
    v => v.events.splice(1, 1),
    v => v.activity.splice(1, 1),
    v => v.events[4].step_update.tool_info.output = previous,
    v => v.events.at(-1).step_update.tool_info.output = 'unexpected data',
    v => v.events.pop(),
    v => v.frozen.protocol_version = 'v1.1'
  ]) {
    const v = structuredClone(f); mutate(v);
    await assert.rejects(inspectMissingImageReads(v));
  }
  await writeFile(supplied, 'changed');
  await assert.rejects(inspectMissingImageReads(f), /PNG changed/);
});

test('successful, unconfirmed, redirected, issued, or state-changing reads are never cleared', async t => {
  for (const kind of ['success', 'unfinished', 'outside', 'issued', 'existing', 'late-action', 'prior-violation', 'result', 'missing-init']) {
    const f = await fixture(t), step = f.events.at(-1).step_update;
    if (kind === 'success') step.state = 'DONE';
    if (kind === 'unfinished') f.events.pop();
    if (kind === 'outside') step.tool_info.parameters.AbsolutePath = '/tmp/private.png';
    if (kind === 'issued') f.activity.unshift({ at: '2026-10-26T00:58:00Z', type: 'vision_image', sha256: 'a'.repeat(64) });
    if (kind === 'existing') await writeFile(f.file, 'changed bytes');
    if (kind === 'late-action') f.activity.push({ at, status: 'completed', action_count_after: 1 });
    if (kind === 'prior-violation') f.events.splice(1, 0, { event: 'step_update', _turn_id: 'turn', step_update: { tool_name: 'shell' } });
    if (kind === 'result') step.tool_info.result = 'file data';
    if (kind === 'missing-init') f.events.shift();
    await assert.rejects(inspectMissingImageReads(f), undefined, kind);
  }
});

test('audited recovery verifies the signed runtime and keeps checkpoint, conversation, and history intact', { timeout: 60000 }, async t => {
  const f = await fixture(t), prompt = 'Play the vision maze.';
  const configuration = { ...f.frozen, storage_format: 'incremental-v1', provider: 'antigravity', observation_mode: 'vision',
    world: 'main-world', model: f.metadata.model, effort: 'high', tools_enabled: false, coding_mode: 'off', action_limit: null, start_room: 'HxI',
    effective_prompt_sha256: digest(prompt), vision_provider_policy: POLICY, vision_provider_runtime: await providerVisionHashes(root),
    capability_policy: { name: POLICY }, immutable_config: {}, antigravity_version: '1.3.5',
    antigravity_executable: process.execPath, antigravity_sha256: digest(await readFile(process.execPath)) };
  const integrity = await createRunIntegrity(root, f.directory, configuration);
  const runtime = await VisionRuntime.create(root, f.directory, { incremental: true, startRoom: 'HxI' }); await runtime.apply('up');
  const metadata = { ...configuration, ...f.metadata, integrity };
  const json = (file, value) => writeFile(path.join(f.directory, file), JSON.stringify(value));
  await json('run.json', metadata); await json('integrity-violation.json', { error: metadata.error, at });
  await writeFile(path.join(f.directory, 'prompt.md'), prompt);
  await writeFile(path.join(f.directory, 'antigravity-events.jsonl'), f.events.map(e => JSON.stringify(e)).join('\n') + '\n');
  await writeFile(path.join(f.directory, 'tool-activity.jsonl'), f.activity.map(e => JSON.stringify(e)).join('\n') + '\n');
  await writeFile(path.join(f.directory, 'agent-events.jsonl'), '{}\n');
  const files = ['integrity.json', 'checkpoint.json', 'summary.json', 'game-state.json', 'display.json', 'prompt.md', 'antigravity-events.jsonl', 'tool-activity.jsonl'];
  const before = await Promise.all(files.map(file => readFile(path.join(f.directory, file))));
  const args = { root, directory: f.directory, assertInactive: async () => {} };
  assert.equal((await recoverGeminiImageRead(args)).applied, false);
  await assert.rejects(recoverGeminiImageRead({ ...args, assertInactive: async () => { throw new Error('active'); }, apply: true }), /active/);
  const result = await recoverGeminiImageRead({ ...args, apply: true });
  assert.equal(result.applied, true); assert.equal(result.action_count, 1);
  assert.deepEqual(await Promise.all(files.map(file => readFile(path.join(f.directory, file)))), before);
  const repaired = JSON.parse(await readFile(path.join(f.directory, 'run.json')));
  assert.equal(repaired.antigravity_session_id, metadata.antigravity_session_id); assert.equal(repaired.status, 'paused');
  await verifyProviderVisionIntegrity(root, f.directory, repaired);
  assert.equal(JSON.parse(await readFile(path.join(result.backup, 'audit.json'))).phase, 'applied');
});
