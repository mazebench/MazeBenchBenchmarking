// Each visit references untouched spans of the original room. A pushed box,
// arriving actor or changed mechanism retains its own complete engine record.
// Preserve object order so subsequent pushes and presentation are reproducible.
export function packEntry(room, state) {
  const originals = new Map(room.objects.map((object, index) => [object.solutionObjectId, index]));
  const parts = [];
  for (const object of state.objects) {
    const index = originals.get(object.solutionObjectId);
    if (index === undefined || JSON.stringify(object) !== JSON.stringify(room.objects[index])) {
      parts.push(object);
      continue;
    }
    const last = parts.at(-1);
    if (Array.isArray(last) && last[0] + last[1] === index) ++last[1];
    else parts.push([index, 1]);
  }
  return parts;
}

export function unpackEntry(room, parts) {
  const objects = [];
  for (const part of parts) {
    if (!Array.isArray(part)) {
      objects.push({ ...part });
      continue;
    }
    const [start, count] = part;
    if (!Number.isInteger(start) || !Number.isInteger(count) || start < 0 || count <= 0 || start + count > room.objects.length) {
      throw new Error('The landing does not match the loaded room.');
    }
    for (let i = start; i < start + count; ++i) {
      objects.push({ ...room.objects[i], solutionObjectId: room.fileName + ':' + i });
    }
  }
  return { width: room.width, height: room.height, objects };
}
