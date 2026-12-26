import { decodeVoxelRoom } from '../../../render/v1/voxel-world-v2.mjs';
import { portalForRoom } from '../../../play/current/room-portals.mjs';

// The player and gems live in the room's object array. Saving a new object
// can renumber every later gem, even when the gem itself has not moved.
export function comparisonGoals(world, locations) {
  const targets = new Map();
  for (const room of world.rooms) {
    room.objects.forEach((o, i) => {
      if (o.blockId !== 'gem') return;
      const tile = [o.x, o.y, o.z].join(', ');
      const id = room.position.join('x') + ':' + tile;
      targets.set(room.fileName + ':' + i, id);
      locations.set(id, tile);
    });
  }
  return targets;
}

export function setComparisonGoals(run, targets) {
  for (const visits of Object.values(run.rooms)) {
    for (const v of visits) {
      for (const g of v.gems) {
        const key = targets.get(g.id);
        if (!key) throw new Error('The recording contains a gem missing from its room.');
        // Keep the native ID for movie playback on the corresponding board.
        g.comparisonId = key;
      }
    }
  }
}

export function referenceWorld(world, override) {
  return {
    ...world,
    rooms: world.rooms.map(room => {
      const payload = override[room.fileName];
      if (!payload) return room;
      const old = { ...room, ...decodeVoxelRoom(payload) };
      old.portal = portalForRoom(old);
      return old;
    })
  };
}
