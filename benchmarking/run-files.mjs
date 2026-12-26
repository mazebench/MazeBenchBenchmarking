import { closeSync, existsSync, fstatSync, lstatSync, readdirSync, readSync } from 'node:fs';
import path from 'node:path';
import { safeDirectory, safeOpenFile, safeReadFile } from './v1/safe-files.mjs';
import { miscNote, noteFolder, numberedNote, toolMode } from './v1.2/protocol.mjs';

const order = new Intl.Collator('en', { numeric: true });
const pageSize = 300;
const chunkSize = 256 * 1024;
const validName = name => name && name !== '.' && name !== '..' && name !== '.tmp' &&
  !name.startsWith('.escape') && !/[\\/\x00-\x1f]/.test(name);

function preview(root, relative, offset) {
  const fd = safeOpenFile(root, relative);
  try {
    const info = fstatSync(fd);
    if (offset > info.size) throw new Error('File changed.');
    const data = Buffer.alloc(Math.min(info.size - offset, chunkSize));
    const bytes = data.subarray(0, readSync(fd, data, 0, data.length, offset));
    const result = { bytes: info.size, modified: info.mtimeMs };
    try {
      // Withhold an incomplete UTF-8 character until the next page.
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
        .decode(bytes, { stream: offset + bytes.length < info.size });
      if (!text.includes('\0')) {
        const end = offset + Buffer.byteLength(text);
        return { ...result, text, next: end < info.size && end > offset ? end : null };
      }
    } catch { /* A binary file cannot be displayed as text. */ }
    return { ...result, binary: true };
  } finally { closeSync(fd); }
}

// The operator can browse one run's agent-created files only. Never accept
// a workspace root from a query, or serve these files as executable content.
export function readRunFiles(directory, query) {
  const run = safeDirectory(path.dirname(directory), path.basename(directory));
  const mode = toolMode(JSON.parse(safeReadFile(run, 'run.json')));
  if (!['notes', 'python', 'any'].includes(mode)) throw new Error('No workspace.');
  const notes = mode === 'notes';
  const base = notes ? 'notebook' : 'workspace';
  const reading = query.has('file');
  const relative = query.get(reading ? 'file' : 'folder') ?? '';
  const offset = Number(query.get('offset') ?? 0);
  const parts = relative ? relative.split('/') : [];
  if (!Number.isSafeInteger(offset) || offset < 0 || parts.length > 33 || !parts.every(validName) ||
      (reading && (!relative || query.has('folder')))) throw new Error('Invalid workspace path.');

  if (!existsSync(path.join(run, base))) {
    // An earlier Notes Only release stored its sole note beside run.json.
    if (notes && existsSync(path.join(run, 'notes.txt'))) {
      if (reading && relative === 'notes.txt') return preview(run, 'notes.txt', offset);
      const info = lstatSync(path.join(run, 'notes.txt'));
      if (!relative && info.isFile() && info.nlink === 1)
        return { entries: [{ name: 'notes.txt', folder: false, bytes: info.size, modified: info.mtimeMs }], total: 1 };
    }
    if (!relative) return { entries: [], total: 0 };
    throw new Error('File unavailable.');
  }
  const file = reading ? parts.pop() : null;
  const folder = parts.join('/');
  const allowedNote = name => (folder === 'misc' ? miscNote : numberedNote).test(name);
  if (notes && ((folder && !noteFolder.test(folder)) || (reading && (!folder || !allowedNote(file)))))
    throw new Error('Invalid notebook path.');
  const parent = safeDirectory(run, [base, ...parts].join('/'));
  if (reading) return preview(run, base + '/' + relative, offset);

  const entries = readdirSync(parent, { withFileTypes: true }).filter(entry => {
    if (!validName(entry.name)) return false;
    if (notes) return folder ? entry.isFile() && allowedNote(entry.name) : entry.isDirectory() && noteFolder.test(entry.name);
    return entry.isDirectory() || entry.isFile();
  }).sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || order.compare(a.name, b.name));
  const page = [];
  for (const { name } of entries.slice(offset, offset + pageSize)) {
    const info = lstatSync(path.join(parent, name), { throwIfNoEntry: false });
    if (info?.isDirectory()) page.push({ name, folder: true });
    else if (info?.isFile() && info.nlink === 1) page.push({ name, folder: false, bytes: info.size, modified: info.mtimeMs });
  }
  return { entries: page, total: entries.length, previous: Math.max(0, offset - pageSize),
    next: offset + pageSize < entries.length ? offset + pageSize : null };
}
