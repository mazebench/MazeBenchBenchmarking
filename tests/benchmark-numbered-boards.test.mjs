import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildRuntimeRelease } from '../benchmarking/runtime-release-store.mjs';
import { projection } from '../benchmarking/v1.2/projection.mjs';

const root = path.resolve(import.meta.dirname, '..');
const image = Buffer.from('89504e470d0a1a0a00010203', 'hex');
const sha = createHash('sha256').update(image).digest('hex');
const observation = { room: 'HxI', gems_collected: 0, gems_total: 100, image_record: 'frame' };
const renderer = { render: async () => image };
const runtime = () => ({
  internal: { actions: [], actionCount: 0 }, renderObservation: async () => observation,
  readRecord: async () => ({ frame: {} }),
  async apply() { this.internal.actionCount++; this.internal.actions.push({ animation: { frame_count: 2 } }); }
});

test('Claude and GPT Vision still receive direct inline images', async () => {
  for (const provider of ['claude-code', 'codex']) {
    const { content } = await projection({ configuration: { provider }, runtime: runtime(), renderer, activity() {} });
    assert.deepEqual(content[1], { type: 'image', mimeType: 'image/png', data: image.toString('base64') });
  }
});

test('Gemini view_file sees numbered, verified boards in its own submission window', async t => {
  const temp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'maze-boards-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const registryPath = path.join(temp, 'versions.mjs');
  await copyFile(path.join(root, 'benchmarking/version-registry.mjs'), registryPath);
  const { root: project } = await buildRuntimeRelease(root, { installRoot: temp, registryPath });
  const load = file => import(path.join(project, 'benchmarking', file));
  const { gameCall } = await load('v1/projection.mjs');
  const { initializeBoards, boardDirectory, removeBoardDirectory } = await load('v1/gemini-boards.mjs');
  const { visionBoundaryValidator } = await load('vision-providers/policy.mjs');
  const { createRunIntegrity } = await load('v1/integrity.mjs');
  const model = 'gemini-helium-xhigh';
  async function setup(id) {
    const directory = path.join(temp, 'records', 'a'.repeat(64), 'vision', id);
    const cwd = path.join(directory, 'agent-cwd');
    await mkdir(cwd, { recursive: true });
    const home = path.join(temp, 'profiles', id), images = boardDirectory(home, true);
    await mkdir(images, { mode: 0o700 });
    const configuration = { provider: 'antigravity', image_directory: images, tools_enabled: false };
    await createRunIntegrity(project, directory, configuration);
    initializeBoards(directory);
    const log = [];
    const context = { configuration, directory, runtime: runtime(), renderer, activity: entry => log.push(entry) };
    const validate = visionBoundaryValidator({ model, cwd, imageDirectory: images, toolsEnabled: false });
    assert.equal(validate({ event:'init', init:{ agent:'mazebench', model, cwd, permission_mode:'request-review' } }), null);
    const view = AbsolutePath => validate({ event: 'step_update', step_update: {
      tool_name: 'view_file', tool_info: { parameters: { AbsolutePath } }
    } });
    return { context, view, home, images, log, validate };
  }
  const run = await setup('run-2026-12-24T23-55-17-408Z-abcdef');
  const other = await setup('run-2026-12-24T23-55-17-408Z-123456');
  const observe = async ctx => (await gameCall(ctx, 'maze_observe', {})).content[1].text;
  const first = await observe(run.context);
  assert.equal(first, path.join(run.images, 'board-0.png'));
  assert.doesNotMatch(first, /[a-f0-9]{64}|vision-images|run-2026/);
  assert.equal(run.log[0].sha256, sha);
  assert.equal(run.view(first), null);
  const foreign = await observe(other.context);
  assert.notEqual(foreign, first);
  assert.ok(run.view(foreign));
  const moved = (await gameCall(run.context, 'maze_action', { action: 'up' })).content[1].text;
  assert.equal(path.basename(moved), 'board-1.png');
  assert.ok(run.view(first));
  const event = (step_index, state, file = first, extra = {}) => run.validate({ event: 'step_update', step_update: {
    conversation_id: 'session', step_index, state, tool_name: 'view_file', tool_info: {
      name: 'view_file', parameters: { AbsolutePath: file },
      ...(state === 'ERROR' ? { error: { type: 'TOOL_ERROR', message:
        'invalid tool call error (invalid_args) failed to read file: stat ' + file + ': no such file or directory' } } : {}),
      ...extra
    }
  } });
  assert.equal(event(1, 'ACTIVE'), null);
  assert.equal(event(1, 'ERROR'), null);
  assert.ok(event(1, 'ERROR'), 'unmatched errors are invalid');
  assert.ok(event(2, 'ACTIVE', foreign));
  assert.ok(event(2, 'ACTIVE', path.join(run.images, 'board-2.png')));
  assert.ok(event(2, 'ACTIVE', run.images + '/x/../board-0.png'));
  assert.ok(event(2, 'ACTIVE', first, { output: 'data' }));
  assert.equal(event(3, 'ACTIVE'), null);
  assert.ok(event(3, 'DONE'));
  assert.ok(event(3, 'ERROR', first, { output: 'data' }));
  assert.ok(event(3, 'ERROR', first, { error: { type:'TOOL_ERROR', message:'permission denied' } }));
  await symlink(foreign, first);
  assert.ok(event(4, 'ACTIVE'));
  await rm(first);
  await writeFile(first, image);
  assert.ok(event(5, 'ACTIVE'));
  await rm(first);
  assert.equal(event(6, 'ACTIVE', moved), null);
  assert.equal(event(6, 'DONE', moved), null);
  assert.equal(other.view(foreign), null);
  assert.deepEqual(await readdir(run.images), ['board-1.png']);
  const replay = await gameCall(run.context, 'maze_observe', { step: 1, frame: 0 });
  assert.deepEqual(replay.content, [{ type:'text', text:path.join(run.images, 'board-2.png') }]);
  assert.equal(run.view(moved), null);
  assert.equal(run.view(replay.content[0].text), null);
  const resumed = await observe({ ...run.context, runtime: runtime() });
  assert.equal(path.basename(resumed), 'board-3.png');
  assert.equal(run.view(resumed), null);
  for (const bad of ['board-03.png', 'board-4.png', 'x/../board-3.png', sha + '.png']) {
    assert.ok(run.view(run.images + '/' + bad));
  }
  await rm(resumed);
  await symlink(foreign, resumed);
  assert.ok(run.view(resumed));
  await rm(resumed);
  await link(foreign, resumed);
  assert.ok(run.view(resumed));
  await rm(resumed);
  await writeFile(resumed, 'changed');
  assert.match(run.view(resumed), /changed/);
  const index = path.join(run.context.directory, 'sandbox-state/gemini-boards.json');
  const tampered = JSON.parse(await readFile(index, 'utf8'));
  tampered.data.next = 0;
  await writeFile(index, JSON.stringify(tampered));
  assert.match(run.view(moved), /index changed/);
  await assert.rejects(observe(run.context), /index changed/);
  removeBoardDirectory(run.home);
  await assert.rejects(readdir(run.images), { code: 'ENOENT' });
  assert.equal(other.view(foreign), null);
});
