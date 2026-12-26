// A portal is the *authored* player start. Never derive it from a moving
// player or a reset/undo snapshot. All coordinates are storage-v2 coordinates.
const surfaces = new Set(["floor", "exit", "ice-floor"]);
const flatSolids = new Set(["wall", "ice-block", "b1", "b2", "b3", "b4"]);

export function portalPlacementError(room, point) {
  if (!point || ![point.x, point.y, point.z].every(Number.isInteger) ||
      point.x < 0 || point.x >= room.width || point.y < 0 || point.y >= room.height || point.z < 0) {
    return "Choose a tile inside the room.";
  }
  let supported = false;
  for (const object of room.objects) {
    if (object.x !== point.x || object.y !== point.y || object.blockId === "player") continue;
    if (surfaces.has(object.blockId)) {
      if (object.z === point.z) supported = true;
      continue;
    }
    if (flatSolids.has(object.blockId) && object.z + 1 === point.z) supported = true;
    const height = /^(?:t[1234]|st[134])$/.test(object.blockId) ? 3 : 1;
    if (object.z <= point.z && point.z < object.z + height) {
      return "The portal needs an empty landing tile.";
    }
  }
  return supported ? null : "Place the portal on a floor or a flat, fixed block.";
}

export function portalForRoom(room) {
  let start;
  for (const object of room.objects) {
    if (object.blockId !== "player") continue;
    if (start) return null;
    start = object;
  }
  if (!start || portalPlacementError(room, start)) return null;
  return { x: start.x, y: start.y, z: start.z };
}

export function portalSpawnRoom(room) {
  return portalForRoom(room) ? room : null;
}

export function playerOnPortal(room, player) {
  const portal = portalForRoom(room);
  return Boolean(portal && player && (player.blockId === undefined || player.blockId === "player") && player.x === portal.x &&
    player.y === portal.y && player.z === portal.z);
}

// Remember the tile as well as the room. An editor revision moving the start
// must not grant an unearned jump to the replacement location.
function portalKey(point) {
  return [point.x, point.y, point.z].join(",");
}

export function hasUnlockedPortal(unlocked, room) {
  const portal = portalForRoom(room);
  return Boolean(portal && unlocked?.[room.fileName] === portalKey(portal));
}

export function unlockPortal(unlocked, room, player) {
  if (!playerOnPortal(room, player)) return false;
  const key = portalKey(player);
  if (unlocked[room.fileName] === key) return false;
  unlocked[room.fileName] = key;
  return true;
}
