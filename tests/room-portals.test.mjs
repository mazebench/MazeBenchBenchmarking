import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BenchmarkGameRuntime, loadBenchmarkAssets, normalizeBenchmarkAction } from "../benchmarking/v2/runtime.mjs";
import { createRunIntegrity } from "../benchmarking/v1/integrity.mjs";
import { PlaySessionV1 } from "../play/current/play-session.mjs";
import { ConnectedWorldSessionV1 } from "../play/current/connected-world-session.mjs";
import { hasUnlockedPortal, playerOnPortal, portalForRoom, portalPlacementError, unlockPortal } from "../play/current/room-portals.mjs";
import { changedFirst, reviewStatus } from "../editor/v1/portal-review.mjs";
import { renderAsciiFrameV2 } from "../render-ascii/v2/ascii-scene.mjs";
import { addPortalSpirals } from "../render/portal-spiral.mjs";
import { encodeVoxelRoom } from "../render/v1/voxel-world-v2.mjs";
import { Group } from "../render/vendor/three.module.min.js";

const root = path.resolve(import.meta.dirname, "..");
const { engine, blocks, definitions, rooms } = await loadBenchmarkAssets(root);
const tile = (x, y = 1, z = 0) => ({ x, y, z });
const object = (blockId, ...xyz) => ({ blockId, ...tile(...xyz) });
function corridor(columnIndex, x, extras = []) {
  const room = {
    fileName: `r${columnIndex}.json`, position: ["HIJK"[columnIndex], "I"],
    width: 5, height: 3, rowIndex: 0, columnIndex,
    objects: [object("player", x), ...Array.from({ length: 15 }, (_, i) => object("floor", i % 5, Math.floor(i / 5))), ...extras]
  };
  room.portal = portalForRoom(room);
  return room;
}
const player = state => state.objects.find(o => o.blockId === "player");

test("every Main World room defines one portal at the actual fresh player, with no duplicate tile in storage", () => {
  assert.equal(rooms.length, 256);
  assert.equal(rooms.flatMap(r => r.objects.filter(o => o.blockId === "gem")).length, 100);
  for (const room of rooms) {
    const fresh = engine.createState(room), name = room.position.join("×");
    assert.equal(fresh.objects.filter(o => o.blockId === "player").length, 1, name);
    assert.ok(playerOnPortal(room, player(fresh)), name);
    assert.equal(portalPlacementError(room, room.portal), null, name);
    const stored = encodeVoxelRoom(room);
    assert.equal(stored.portal, undefined);
    assert.ok(!stored.palette.some(entry => entry.blockId === "portal"), name);
  }
});

test("reviewing changed starts first retains every room, leaves the map intact and skips approvals", () => {
  const grid = [...rooms].sort((a, b) => a.rowIndex - b.rowIndex || a.columnIndex - b.columnIndex);
  const queue = changedFirst(grid);
  const names = list => list.map(room => room.position.join("x"));
  assert.deepEqual(names(queue.slice(0, 11)), [
    "IxB", "IxC", "CxG", "CxH", "DxO", "HxP", "IxP", "GxK", "HxM", "GxN", "GxO"
  ]);
  assert.deepEqual(names(grid.slice(0, 3)), ["AxA", "BxA", "CxA"]);
  assert.equal(queue.length, grid.length);
  assert.deepEqual(new Set(queue), new Set(grid));
  const reviewed = {};
  for (const room of queue) unlockPortal(reviewed, room, player(room));
  assert.equal(reviewStatus(queue, queue[0], reviewed).next, undefined);
  delete reviewed[queue[1].fileName];
  assert.equal(reviewStatus(queue, queue.at(-1), reviewed).next, queue[1]);
});

test("portal placement requires an unoccupied, flat and immovable landing", () => {
  const room = corridor(0, 1);
  assert.deepEqual(portalForRoom(room), tile(1));
  assert.equal(portalForRoom({ ...room, objects: room.objects.slice(1) }), null);
  assert.equal(portalForRoom(corridor(0, 1, [object("player", 3)])), null);
  for (const point of [tile(-1), tile(5), tile(1.5), tile(2, 3), tile(1, 1, -1), tile(1, 1, 1), null]) {
    assert.ok(portalPlacementError(room, point));
  }
  for (const id of ["wall", "ice-block", "b1", "b2", "b3", "b4"]) {
    const board = corridor(1, 2, [object(id, 1)]);
    assert.equal(portalPlacementError(board, tile(1, 1, 1)), null, id);
    assert.ok(portalPlacementError(board, tile(1)), id);
  }
  for (const id of ["crate", "clone", "gem", "orange-wall", "lift", "gate", "ice-slope", "weightless-box"]) {
    const board = corridor(1, 2, [object(id, 1)]);
    assert.ok(portalPlacementError(board, tile(1)), id);
    assert.ok(portalPlacementError(board, tile(1, 1, 1)), id);
  }
  assert.ok(portalPlacementError(corridor(0, 0, [object("wall", 1), object("t1", 1)]), tile(1, 1, 1)));
});

test("the portal and its review follow the authored height, never a clone, underpass or edited start", () => {
  const room = corridor(1, 1, [object("wall", 1, 1, 2)]);
  player(room).z = 3;
  room.portal = portalForRoom(room);
  const ledger = {};
  assert.equal(unlockPortal(ledger, room, object("player", 1)), false);
  assert.equal(unlockPortal(ledger, room, object("clone", 1, 1, 3)), false);
  assert.equal(unlockPortal(ledger, room, player(room)), true);
  assert.equal(unlockPortal(ledger, room, player(room)), false);
  assert.ok(hasUnlockedPortal(ledger, room));
  const other = corridor(0, 2);
  assert.deepEqual(reviewStatus([other, room], room, ledger), { reviewed: new Set([room]), next: other });
  player(room).z = 0;
  room.portal = portalForRoom(room);
  assert.ok(!hasUnlockedPortal(ledger, room));
  assert.equal(reviewStatus([other, room], other, ledger).next, room);
});

test("an ordinary arrival cannot jump even to its own start, reset stays at entry, and a claimed portal survives undo", async () => {
  const a = corridor(0, 4), b = corridor(1, 2, [object("crate", 3)]);
  const connected = new ConnectedWorldSessionV1(engine, blocks, [a, b]);
  const play = new PlaySessionV1(engine, definitions, { frameDelay: 0,
    resolveCommand: (state, room, direction) => connected.simulateCommand(state, room, direction) });
  play.open(a);
  assert.ok(play.canTeleport(a));
  await play.move("right");
  assert.equal(play.room, b);
  assert.ok(play.visitedRooms.has(b.fileName));
  assert.equal(play.teleport(b), false);
  await play.move("right");
  await play.reset();
  assert.equal(player(play.state).x, 0);
  assert.ok(!play.canTeleport(b));
  await play.move("right");
  await play.move("right");
  assert.ok(play.canTeleport(b));
  assert.ok(play.undo());
  assert.equal(player(play.state).x, 1);
  assert.ok(play.canTeleport(b));
  await play.move("right");
  await play.move("right");
  assert.equal(play.state.objects.find(o => o.blockId === "crate").x, 4);
  assert.ok(play.teleport(b));
  assert.equal(player(play.state).x, 2);
  assert.equal(play.state.objects.find(o => o.blockId === "crate").x, 3);
  assert.ok(play.teleport(a));
  assert.ok(play.canTeleport(b));
  play.open(a);
  assert.ok(!play.canTeleport(b));
});

test("sliding over a portal, dying on arrival, and a cycle frame never unlock it", async () => {
  const a = corridor(0, 4), b = corridor(1, 2);
  for (const object of b.objects) if (object.blockId === "floor" && object.y === 1 && object.x < 4) object.blockId = "ice-floor";
  const connected = new ConnectedWorldSessionV1(engine, blocks, [a, b]);
  const play = new PlaySessionV1(engine, definitions, { frameDelay: 0,
    resolveCommand: (state, room, direction) => connected.simulateCommand(state, room, direction) });
  play.open(a);
  await play.move("right");
  assert.equal(play.room, b);
  assert.equal(player(play.state).x, 4);
  assert.ok(!play.canTeleport(b));
  for (const cycle of [null, { onCycle: "rollback-command" }]) {
    play.open(a);
    const transit = { room: b, state: engine.createState(b) };
    const final = engine.createState(cycle ? a : b);
    if (!cycle) final.objects = final.objects.filter(o => o.blockId !== "player");
    play.resolveCommand = async () => ({ animationFrames: [transit], final, room: cycle ? a : b, cycle });
    play.setFrameDelay(1);
    await play.move("right");
    assert.equal(play.visitedRooms.has(b.fileName), false);
    assert.equal(play.teleport(b), false);
  }
});

test("rolled-back benchmark animation frames grant neither the gem nor the spiral they pass", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "portal-rollback-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await createRunIntegrity(root, dir, { model: "fixture", tools_enabled: false });
  const runtime = await BenchmarkGameRuntime.create(root, dir);
  const room = runtime.room, other = runtime.assets.rooms.find(r => r.portal && r.objects.some(o => o.blockId === "gem"));
  const final = structuredClone(runtime.internal.state), middle = engine.createState(other);
  middle.objects = middle.objects.filter(o => o.blockId !== "gem");
  t.mock.method(runtime.assets.connectedWorld, "simulateCommand", async () => ({
    room, final, cycle: { startTick: 1, repeatTick: 3, onCycle: "rollback-command" },
    animationFrames: [{ room: other, state: middle }, { room, state: final }]
  }));
  const result = await runtime.apply("right");
  assert.equal(result.observation.gems_collected, 0);
  assert.deepEqual(result.observation.visited_rooms, ["HxI"]);
  assert.deepEqual(result.observation.unlocked_rooms, ["HxI"]);
  assert.equal(result.action.stateChanged, false);
  assert.throws(() => normalizeBenchmarkAction("constructor"), /Unknown action/);
});

test("ASCII keeps the spiral at the vacated start across views and seeds, with normal depth occlusion", async () => {
  const room = corridor(0, 2);
  const state = engine.createState(room);
  const render = (pitch, yaw, hideNames) => renderAsciiFrameV2(engine.roomFromState(state, room), blocks,
    { pitch, yaw, hideNames, hideNamesSeed: "portal-test" });
  assert.doesNotMatch((await render(0, 0)).text, /◎/);
  player(state).x = 0;
  for (let yaw = 0; yaw < 4; yaw++) for (let pitch = 0; pitch < 5; pitch++) {
    const unseeded = await render(pitch, yaw, false), seeded = await render(pitch, yaw, true);
    const markers = frame => frame.pixels.flat().filter(px => px.glyph === "◎");
    assert.deepEqual(markers(unseeded), markers(seeded));
    if (!pitch) assert.equal(markers(seeded).length, 4);
    if (pitch === 4) assert.equal(markers(seeded).length, 0);
  }
  state.objects.push(object("crate", 2));
  assert.doesNotMatch((await render(0, 0)).text, /◎/);
  assert.equal(room.objects.length, 16);
});

test("3D spirals sit at the correct height and room offset, including the Vision floor inset and cutaway", () => {
  const group = new Group(), world = { roomWidth: 5, roomHeight: 3,
    rooms: [{ columnIndex: 1, rowIndex: 0, portal: tile(1) }, { columnIndex: 0, rowIndex: 1, portal: tile(3, 0, 2) }] };
  const dimensions = { totalWidth: 10, totalHeight: 6 };
  addPortalSpirals(group, world, dimensions, 2, .0625);
  assert.equal(group.children.length, 1);
  assert.deepEqual(group.children[0].position.toArray(), [1.5, .012 - .0625, -1.5]);
  group.clear();
  addPortalSpirals(group, world, dimensions);
  assert.deepEqual(group.children[1].position.toArray(), [-1.5, 2.012, .5]);
  assert.equal(group.children[0].geometry, group.children[1].geometry);
});
