// A checkmark is the author's decision about a room. Re-optimizing a run,
// changing the level or switching players must not silently undo it.
export const notesKey = 'mazebench.room-review.v2';
const legacyGuide = 'mazebench.room-guide.notes.v1';
const roomName = /^[A-P]x[A-P]$/;

function read(storage, key) {
  try { return JSON.parse(storage.getItem(key)) || {}; }
  catch { return {}; }
}

export function loadNotes(reviewed = [], storage) {
  const notes = {};
  for (const name of reviewed) if (roomName.test(name)) notes[name] = { done: true };
  try {
    storage ??= globalThis.localStorage;
    // The old comparison key contained both file digests. Take the union
    // of approvals, flags and text from earlier recordings on this origin.
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key !== legacyGuide && !key?.startsWith('mazebench.solution-review.')) continue;
      for (const [name, note] of Object.entries(read(storage, key))) {
        if (!roomName.test(name) || !note) continue;
        const item = notes[name] ??= {};
        if (note.done === true) item.done = true;
        if (note.flag === true) item.flag = true;
        if (typeof note.text === 'string' && note.text && !item.text?.includes(note.text)) {
          item.text = [item.text, note.text].filter(Boolean).join('\n');
        }
      }
    }
    // Explicitly clearing a mark in the new player takes precedence over
    // every legacy record, including on subsequent loads.
    for (const [name, fields] of Object.entries(read(storage, notesKey))) {
      if (roomName.test(name)) notes[name] = { ...notes[name], ...fields };
    }
  } catch { /* The in-memory notes and JSON download remain available. */ }
  return notes;
}

export function saveNote(notes, room, fields, storage) {
  notes[room] = { ...notes[room], ...fields };
  try {
    storage ??= globalThis.localStorage;
    // Read just before saving so another tab's edits survive this one.
    const current = read(storage, notesKey);
    current[room] = { ...current[room], ...fields };
    storage.setItem(notesKey, JSON.stringify(current));
    return true;
  } catch { return false; }
}

export function revealInList(list, item) {
  if (!item) return;
  const a = list.getBoundingClientRect(), b = item.getBoundingClientRect();
  if (b.top < a.top) list.scrollTop += b.top - a.top;
  else if (b.bottom > a.bottom) list.scrollTop += b.bottom - a.bottom;
  if (b.left < a.left) list.scrollLeft += b.left - a.left;
  else if (b.right > a.right) list.scrollLeft += b.right - a.right;
}
