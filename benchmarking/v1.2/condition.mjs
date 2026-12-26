import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, openSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { safeDirectory, safeReadFile } from '../v1/safe-files.mjs';
import { preflightPythonSandbox, runSandboxedPython, normalizePythonScriptPath, workspaceInventory } from '../v1/python-sandbox.mjs';
import { inspectCodeSandbox, preflightCodeSandbox, runSandboxedCode } from '../code-v2/sandbox.mjs';
import { protocolVersion, toolMode, extraTool, noteFolder, numberedNote, miscNote } from './protocol.mjs';

function pythonOptions(projectRoot, runDirectory) {
  runDirectory = realpathSync(runDirectory);
  return { projectRoot, runDirectory, workspace: safeDirectory(runDirectory, 'workspace', { create: true }),
    stateDirectory: safeDirectory(runDirectory, 'sandbox-state', { create: true }) };
}

const sandboxHash = root => createHash('sha256').update(safeReadFile(root, 'benchmarking/code-v2/sandbox.mjs', null)).digest('hex');

// The provider profiles use game-only transport. Only this pinned condition can
// grant one additional capability. Never infer a grant from mutable run.json.
export async function freezeCondition(root, directory, configuration, mode) {
  if (configuration.tools_enabled) throw new Error('Legacy executor must be disabled.');
  const condition = { protocol_version: protocolVersion, tool_mode: toolMode({ tool_mode: mode }) };
  if (mode === 'python') condition.preflight = preflightPythonSandbox(pythonOptions(root, directory));
  if (mode === 'any') {
    const sandbox = await inspectCodeSandbox();
    if (!sandbox.available) throw new Error(sandbox.error);
    condition.code_sandbox = sandbox;
    condition.sandbox_sha256 = sandboxHash(root);
    condition.preflight = await preflightCodeSandbox({ runDirectory: directory, sandbox });
  }
  return { ...configuration, ...condition };
}

export function verifyCondition(root, configuration, mode) {
  if (configuration.protocol_version !== protocolVersion || configuration.tool_mode !== mode || configuration.tools_enabled ||
      (mode === 'any' && configuration.sandbox_sha256 !== sandboxHash(root))) throw new Error('Invalid v1.2 tool condition.');
}

function notePath(operation, target, current) {
  if (!['list', 'read', 'append'].includes(operation)) throw new Error('Invalid note operation.');
  if (target === undefined && operation === 'list') return [''];
  if (target === undefined) target = current;
  if (typeof target !== 'string' || !target || target.length > 100) throw new Error('Invalid note path.');
  const relative = target.replace(/^notebook\//, '');
  if (operation === 'list' && !relative) return [''];
  const [folder, file, extra] = relative.replace(/\/$/, '').split('/');
  if (!noteFolder.test(folder) || extra !== undefined) throw new Error('Invalid note folder.');
  if (file !== undefined) {
    const valid = folder === 'misc' ? miscNote : numberedNote;
    if (operation === 'list' || !valid.test(file) || (operation === 'append' && numberedNote.test(file.toLowerCase())))
      throw new Error('Invalid note file.');
  }
  return [folder, file];
}

const noteOrder = new Intl.Collator('en', { numeric: true });
function notebook(directory, { operation, path: target, text }, current) {
  const writing = operation === 'append';
  if (writing ? typeof text !== 'string' || !text.trim() || text.includes('\0') || Buffer.byteLength(text) > 65536 : text !== undefined)
    throw new Error('Invalid note.');
  // Only the public room label is used. Never enumerate the world or consult
  // its visit ledger to decide which folders can be named.
  const [folder, file] = notePath(operation, target, current);

  if (!writing && !existsSync(path.join(directory, 'notebook'))) {
    if (operation === 'list') return '[]';
    throw new Error('No notes.');
  }
  const root = safeDirectory(directory, 'notebook', { create: writing });
  if (!folder) return JSON.stringify(readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && noteFolder.test(entry.name)).map(entry => entry.name).sort());
  if (operation === 'list' && !existsSync(path.join(root, folder))) return '[]';
  const dir = safeDirectory(root, folder, { create: writing });
  let name = file;
  if (!name) {
    const files = readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isFile() && (folder === 'misc' ? miscNote : numberedNote).test(entry.name))
      .map(entry => entry.name);
    if (operation === 'list') return JSON.stringify(files.sort(noteOrder.compare).map(item => folder + '/' + item));
    let latest = 0;
    for (const item of files) {
      const match = numberedNote.exec(item);
      if (match) latest = Math.max(latest, Number(match[1]));
    }
    if (!writing && !latest) throw new Error('No notes.');
    name = 'note-' + (writing ? latest + 1 : latest) + '.txt';
  }
  if (!writing) return safeReadFile(dir, name);

  // Numbered notes are created exactly once. Named misc files may only grow.
  const flags = constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK |
    (file ? constants.O_APPEND : constants.O_EXCL);
  const fd = openSync(path.join(dir, name), flags, 0o600);
  try {
    const info = fstatSync(fd);
    const content = info.size ? '\n' + text : text;
    if (!info.isFile() || info.nlink !== 1 || info.size + Buffer.byteLength(content) > 65536) throw new Error('Invalid note file or size.');
    writeFileSync(fd, content);
  } finally { closeSync(fd); }
  return 'Saved ' + folder + '/' + name;
}

export async function useExtraTool(name, input, { root, directory, configuration, runtime }) {
  const mode = configuration.tool_mode;
  if (!name || name !== extraTool[mode]) throw new Error('Unavailable.');
  if (mode === 'notes') {
    const current = (configuration.world ?? 'main-world') === 'main-world' ? 'room' + runtime.room.position.join('x') : 'misc';
    return notebook(directory, input, current);
  }
  if (mode === 'any') return runSandboxedCode(input, { runDirectory: directory, sandbox: configuration.code_sandbox });
  const options = pythonOptions(root, directory);
  const scriptPath = normalizePythonScriptPath(input.script_path);
  const result = runSandboxedPython(input.code, { ...options, scriptPath, timeoutSeconds: input.timeout_seconds ?? 10 });
  return { ...result, workspace_files: workspaceInventory(options.workspace) };
}
