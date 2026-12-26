import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { instantiateMazeBenchEngineV1 } from '../engine/current/engine.mjs';
import { parseReplay } from '../replays/v1/import.mjs';
import { auditRoomRoutes, completionErrors, loadAuditWorld } from '../scripts/audit-room-routes.mjs';

const engine = await instantiateMazeBenchEngineV1(await readFile(
  new URL('../engine/current/voxel_physics.wasm', import.meta.url)));

function corridor(count = 2) {
  const blocks = [['floor', 'floor'], ['ice-floor', 'ice'], ['wall', 'solid'], ['player', 'player'], ['gem', 'goal']]
    .map(([id, roleId]) => ({ id, roleId, visual: { kind: id.endsWith('floor') ? 'floor' : 'cube' } }));
  const rooms = ['H', 'I', 'J'].slice(0, count).map((letter, columnIndex) => ({
    fileName: letter + '.json', position: [letter, 'I'], width: 4, height: 1, rowIndex: 0, columnIndex,
    objects: [...Array.from({ length: 4 }, (_, x) => ({ blockId: 'floor', x, y: 0, z: 0 })),
      { blockId: 'player', x: 1, y: 0, z: 0 }]
  }));
  return { blocks, rooms };
}

test('a completion proof requires all portals, a legal history and the final gem as the last action', async () => {
  const world = corridor();
  world.rooms[1].objects.push({ blockId: 'gem', x: 2, y: 0, z: 0 });
  const errors = async (commands, start = 'HxI') =>
    completionErrors(await auditRoomRoutes(engine, world, parseReplay(commands, { start }))).join(' ');
  assert.equal(await errors('RRRRR'), '');
  assert.match(await errors('RRRR'), /0 of 1/);
  assert.match(await errors('RRR room IxI R'), /Locked jump to IxI at command 4/);
  assert.match(await errors('RRR room IxI R'), /Unreached portals include IxI/);
  assert.match(await errors('RRRRRL'), /after the final gem/);
  assert.match(await errors('R', 'IxI'), /begin at HxI/);
});

test('a shortest win may skip a spiral, but may never jump to it without earning it', async () => {
  const world = corridor(3);
  world.rooms[1].objects.push({ blockId: 'gem', x: 2, y: 0, z: 0 });
  const win = await auditRoomRoutes(engine, world, parseReplay('RRRRR'));
  assert.match(completionErrors(win).join(' '), /Unreached portals include JxI/);
  assert.deepEqual(completionErrors(win, { allPortals: false }), []);
  const shortcut = await auditRoomRoutes(engine, world, parseReplay('RRR room IxI R'));
  assert.match(completionErrors(shortcut, { allPortals: false }).join(' '), /Locked jump to IxI/);
});

test('an entrance, a jump, and a physical stop on a portal remain distinct in the audit', async () => {
  const world = corridor();
  world.rooms[1].objects.push({ blockId: 'gem', x: 2, y: 0, z: 0 });
  const original = structuredClone(world);
  const replay = parseReplay('RRR room IxI room IxI LR room HxI room IxI R room IxI R');
  const report = await auditRoomRoutes(engine, world, replay, { probe: ['I×I'] });
  assert.deepEqual(report.jumps.map(j => j.locked), [true, true, false, false, false]);
  assert.equal(report.firstLocked.at, 4);
  assert.equal(report.beforeLanding, 0);
  assert.equal(report.lockedRooms, 1);
  assert.equal(report.rooms.IxI.firstLanding, 3);
  assert.equal(report.rooms.IxI.firstStart, 7);
  assert.equal(report.rooms.IxI.firstPortal, 7);
  assert.equal(report.rooms.IxI.walks[0].startRoute.moves, 'R');
  assert.deepEqual(report.rooms.IxI.walks[0].player, [0, 0, 0]);
  assert.deepEqual(report.rooms.IxI.walks[2].stops, [[0, 0, 0], [1, 0, 0]]);
  assert.equal(report.gems, 1);
  assert.equal(report.rooms.IxI.gems[0].at, 10);
  assert.deepEqual(world, original);
  assert(!JSON.stringify(report).includes('"objects"'));
});

test('a fatal first landing cannot justify a jump and inactive input does not resurrect the player', async () => {
  const world = corridor();
  world.rooms[1].objects.shift();
  const report = await auditRoomRoutes(engine, world, parseReplay('RRRR room IxI'));
  assert.deepEqual(report.deaths, [{ at: 3, from: 'HxI', to: 'IxI', direction: 'right', player: [3, 0, 0] }]);
  assert.equal(report.rooms.IxI.firstLanding, null);
  assert.deepEqual(report.inactive, [4]);
  assert.equal(report.firstLocked.at, 5);
  assert.equal(report.firstLocked.afterFatalEntry, true);
});

test('a continuous slide reports intermediate rooms without awarding their portals', async () => {
  const world = corridor(3);
  for (const [i, room] of world.rooms.entries()) for (const o of room.objects) {
    if (o.blockId === 'floor' && (i === 1 || (i === 0 && o.x > 1) || (i === 2 && o.x === 0))) o.blockId = 'ice-floor';
  }
  const report = await auditRoomRoutes(engine, world, parseReplay('R room JxI room IxI'));
  assert.deepEqual(report.rooms.JxI.walks[0].trace.map(t => t.room), ['IxI', 'JxI']);
  assert.equal(report.rooms.IxI.firstLanding, null);
  assert.equal(report.rooms.JxI.firstPortal, 1);
  assert.equal(report.firstLocked.at, 3);
  assert.equal(report.firstLocked.afterFatalEntry, false);
});

test('an underpass cannot reach the spiral above it and exhausting a budget is separately reported', async () => {
  const world = corridor();
  world.rooms[1].objects.at(-1).z = 2;
  world.rooms[1].objects.push({ blockId: 'wall', x: 1, y: 0, z: 1 });
  const replay = parseReplay('RRRR room IxI');
  const scan = stateLimit => auditRoomRoutes(engine, world, replay, { probe: ['IxI'], stateLimit });
  const report = await scan(20);
  assert.equal(report.locked, 1);
  assert.equal(report.rooms.IxI.firstPortal, null);
  assert.equal(report.rooms.IxI.walks[0].startRoute.status, 'exhausted');
  assert.equal((await scan(1)).rooms.IxI.walks[0].startRoute.status, 'limit');
});

test('jump probes group first attempts by distinct target and ignore post-jump evidence', async () => {
  const world = corridor(3);
  const scan = (moves, stateLimit) => auditRoomRoutes(engine, world, parseReplay(moves), {
    probeJumps: true, stateLimit
  });
  const before = await scan('RRR room IxI room IxI room JxI');
  assert.deepEqual(before.approaches, { found: ['IxI'], noLanding: ['JxI'] });
  assert.deepEqual((await scan('RRRR room IxI')).approaches, {});
  world.rooms[1].objects.at(-1).z = 2;
  world.rooms[1].objects.push({ blockId: 'wall', x: 1, y: 0, z: 1 });
  assert.deepEqual((await scan('RRR room IxI')).approaches, { exhausted: ['IxI'] });
  assert.deepEqual((await scan('RRR room IxI', 1)).approaches, { limit: ['IxI'] });
});

test('a clean win can skip optional spirals but cannot include a locked jump or trailing action', async () => {
  const world = corridor(3);
  world.rooms[0].objects.push({ x: 2, y: 0, z: 0, blockId: 'gem' });
  const clean = await auditRoomRoutes(engine, world, parseReplay('R'));
  assert.equal(clean.gems, 1);
  assert.deepEqual(completionErrors(clean, { allPortals: false }), []);
  assert.match(completionErrors(clean).join(' '), /Unreached portals/);
  const extra = await auditRoomRoutes(engine, world, parseReplay('R room IxI'));
  const issues = completionErrors(extra, { allPortals: false }).join(' ');
  assert.match(issues, /Locked jump/);
  assert.match(issues, /after the final gem/);
});

test('Main World interwoven passages allow walking through without granting side-room teleports', async t => {
  const world = await loadAuditWorld();
  async function check(start, route, locked, unlocked = []) {
    const jumps = [...unlocked, ...locked].map(room => 'room ' + room);
    const replay = parseReplay([route, ...jumps].join(' '), { start });
    const report = await auditRoomRoutes(engine, world, replay);
    assert.deepEqual(report.deaths, []);
    assert.deepEqual(report.blocked, []);
    assert.deepEqual(report.cycles, []);
    for (const name of [...locked, ...unlocked]) {
      assert.notEqual(report.rooms[name].firstLanding, null, 'must physically enter ' + name);
    }
    assert.deepEqual(report.jumps.filter(j => j.locked).map(j => j.to), locked);
  }
  await t.test('DxF → DxH tree corridor skips the CxG and CxH puzzle entrances', async () => {
    const route = 'DDRRDDRDLLLLDLLLL' + 'LDDR' + 'D'.repeat(23) + 'RDR';
    await check('DxF', route, ['CxG', 'CxH'], ['DxH']);
  });
  await t.test('JxC → JxB raised ice path stays separate from the IxC and IxB puzzles', async () => {
    const route = 'LLUURUUUULLLUURRRRRRRRDDLDDRDDRRRUULLUUUUUULLLLLLLLLDLDDDLLLL' + 'U'.repeat(12) + 'R';
    await check('JxC', route, ['IxC', 'IxB'], ['JxB']);
  });
  await t.test('GxP → IxP has separate upper, lower and gem approaches', async () => {
    await check('GxP', 'RRRRDRRRRRRRRUUULURRRRR' + 'R'.repeat(32), ['HxP', 'IxP']);
    await check('GxP', 'RRDDDDLLLUUUUUUUURRRRRRRRRRRRR' + 'R'.repeat(17), ['HxP'], ['IxP']);
    await check('GxP', 'RRDDDDLLLRRRRRRRRRRRRRR', [], ['HxP']);
  });
});
