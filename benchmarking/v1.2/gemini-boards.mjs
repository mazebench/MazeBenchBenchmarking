// Only the Antigravity viewer needs a local PNG. Keep its absolute path
// short and its authenticated index outside the CLI's readable directory.
import { createHash, createHmac } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { safeDirectory, safeReadFile, writeWorkspaceScript } from '../v1/safe-files.mjs';

const indexName = 'gemini-boards.json';
export const unavailableBoard = 'Board is no longer available.';
const boardName = /^board-(0|[1-9][0-9]*)\.png$/;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

// Use the authenticated profile's parent, since HOME in the MCP process is
// isolated. The supervisor creates the leaf exclusively, once per run.
export function boardDirectory(home, create = false) {
  const parent = safeDirectory(path.dirname(path.dirname(home)), 'boards', { create });
  const name = digest(path.basename(home)).slice(0, 12);
  return create ? path.join(parent, name) : safeDirectory(parent, name);
}

function checkDirectory(images) {
  if (!path.isAbsolute(images) || realpathSync(images) !== images) throw new Error('Image directory changed.');
}

function sign(directory, data) {
  const key = safeReadFile(directory, 'sandbox-state/integrity-key', null);
  return createHmac('sha256', key).update('gemini-boards-v1\n').update(JSON.stringify(data)).digest('hex');
}

export function verifiedBoardIndex(directory) {
  const { data, signature } = JSON.parse(safeReadFile(directory, 'sandbox-state/' + indexName));
  if (sign(directory, data) !== signature || !Number.isSafeInteger(data.next) || data.next < 0) {
    throw new Error('Board index changed.');
  }
  return data;
}

function save(directory, data) {
  const state = safeDirectory(directory, 'sandbox-state');
  writeWorkspaceScript(state, indexName, JSON.stringify({ data, signature: sign(directory, data) }));
}

export function initializeBoards(directory) {
  if (existsSync(path.join(directory, 'sandbox-state', indexName))) throw new Error('Board index already exists.');
  save(directory, { next: 0, hashes: {} });
}

export function publishBoard(directory, images, png, sha) {
  checkDirectory(images);
  const data = verifiedBoardIndex(directory);
  const name = 'board-' + data.next++ + '.png';
  const file = path.join(images, name);
  data.hashes[name] = sha;
  // Reserve the number before publication, including across interruptions.
  save(directory, data);
  writeFileSync(file, png, { flag: 'wx', mode: 0o400 });
  return file;
}

export function verifyBoard(input, images, directory) {
  checkDirectory(images);
  const file = input?.AbsolutePath;
  const name = typeof file === 'string' ? path.basename(file) : '';
  if (!boardName.test(name) || file !== path.join(images, name)) throw new Error('Only issued board PNGs may be viewed.');
  const { hashes } = verifiedBoardIndex(directory);
  if (!Object.hasOwn(hashes, name)) throw new Error(unavailableBoard);
  const bytes = safeReadFile(images, name, null);
  if (digest(bytes) !== hashes[name] || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') {
    throw new Error('Observation PNG changed.');
  }
  return file;
}

// Antigravity reports even a failed stat as a view_file call. Accept only
// the empty request and matching missing-file error, never a data response.
// The file reader itself continues to reject every expired board.
export function checkExpiredBoardStep(step, images, index) {
  checkDirectory(images);
  const info = step.tool_info, file = info?.parameters?.AbsolutePath;
  const name = typeof file === 'string' ? path.basename(file) : '';
  const match = boardName.exec(name);
  if (!match || file !== path.join(images, name) || Number(match[1]) >= index.next ||
      Object.hasOwn(index.hashes, name) || lstatSync(file, { throwIfNoEntry: false }) ||
      step.tool_name !== 'view_file' || info.name !== 'view_file' || !Number.isSafeInteger(step.step_index) ||
      Object.keys(info.parameters).length !== 1 || !step.conversation_id ||
      Object.keys(step).some(key => !['conversation_id', 'step_index', 'state', 'step_type', 'tool_name', 'tool_info', 'duration_seconds'].includes(key))) {
    throw new Error(unavailableBoard);
  }
  if (step.state === 'ACTIVE' && Object.keys(info).length === 2) return;
  const suffix = 'invalid tool call error (invalid_args) failed to read file: stat ' + file + ': no such file or directory';
  if (step.state !== 'ERROR' || Object.keys(info).length !== 3 ||
      info.error?.type !== 'TOOL_ERROR' || Object.keys(info.error).length !== 2 ||
      !info.error.message?.endsWith(suffix)) throw new Error(unavailableBoard);
}

export function boardEventValidator({ imageDirectory, cwd, conversationId }) {
  const directory = path.dirname(cwd), pending = new Map();
  return step => {
    const key = step.conversation_id + '/' + step.step_index;
    const args = step.tool_info?.parameters;
    if (pending.has(key)) {
      checkExpiredBoardStep(step, imageDirectory, verifiedBoardIndex(directory));
      if (step.state !== 'ERROR' || pending.get(key) !== args.AbsolutePath) throw new Error(unavailableBoard);
      pending.delete(key);
      return;
    }
    try { verifyBoard(args, imageDirectory, directory); }
    catch (error) {
      if (error.message !== unavailableBoard || step.state !== 'ACTIVE' ||
          (conversationId && step.conversation_id !== conversationId)) throw error;
      checkExpiredBoardStep(step, imageDirectory, verifiedBoardIndex(directory));
      pending.set(key, args.AbsolutePath);
    }
  };
}

function removePNGs(images) {
  checkDirectory(images);
  for (const name of readdirSync(images)) {
    if (boardName.test(name)) unlinkSync(path.join(images, name));
  }
}

export function expireBoards(directory, images) {
  const { next } = verifiedBoardIndex(directory);
  save(directory, { next, hashes: {} });
  removePNGs(images);
}

export function removeBoardDirectory(home) {
  const images = boardDirectory(home);
  removePNGs(images);
  rmdirSync(images);
}
