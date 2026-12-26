import assert from "node:assert/strict";
import test from "node:test";
import { createEngineStateV1 } from "../engine/current/adapter.mjs";
import { PlaySessionV1 } from "../play/current/play-session.mjs";

const blocks = [{ id: "player", roleId: "player" }, { id: "floor", roleId: "floor" }];
const room = fileName => ({ fileName, width: 4, height: 1, objects: [
  { blockId: "player", x: 0, y: 0, z: 0 },
  ...Array.from({ length: 4 }, (_, x) => ({ blockId: "floor", x, y: 0, z: 0 })),
] });
const source = room("source.json"), destination = room("destination.json");
const engine = { createState: createEngineStateV1 };
function step(state) {
  const final = createEngineStateV1(state);
  final.objects[0].x++;
  return { final, frames: [final] };
}

for (const frameDelay of [0, 5]) for (const committed of [0, 1]) {
  test(`undo cancels unresolved input with ${committed} prior moves and ${frameDelay} ms delay`, async () => {
    const session = new PlaySessionV1(engine, blocks, { frameDelay, resolveCommand: step });
    session.open(source);
    if (committed) await session.move("right");
    const before = structuredClone(session.state);
    let resolve;
    session.resolveCommand = () => new Promise(done => { resolve = done; });
    const command = session.move("right");
    session.move("left");
    const undone = session.undo();
    session.resolveCommand = step;
    resolve(step(before));
    await command;
    assert.equal(undone, true);
    assert.deepEqual(session.state, before);
    assert.equal(session.history.length, committed);
    assert.equal(session.roomMoves, "R".repeat(committed));
    assert.equal(session.running, false);
    assert.equal(session.queue.length, 0);
    assert.equal(session.pendingMove, null);
  });
}

test("an interrupted room animation restores the committed room, camera, moves and undo stack", async () => {
  const rooms = [], errors = [];
  const session = new PlaySessionV1(engine, blocks, {
    resolveCommand: step, frameDelay: 0,
    onRoomChange: room => rooms.push(room),
    onChange: summary => { if (summary.error) errors.push(summary.error); },
  });
  session.open(source);
  await session.move("right");
  const before = structuredClone(session.state);
  const frame = { state: createEngineStateV1(destination), room: destination };
  let lateFrame;
  session.setFrameDelay(5);
  session.animateCommand = ({ presentFrame }) => {
    lateFrame = () => presentFrame(frame);
    lateFrame();
    throw new Error("animation interrupted");
  };
  await session.move("right");
  lateFrame();
  assert.deepEqual(errors, ["animation interrupted"]);
  assert.deepEqual(rooms, [destination, source]);
  assert.equal(session.room, source);
  assert.equal(session.canTeleport(destination), false);
  assert.deepEqual(session.state, before);
  assert.equal(session.roomMoves, "R");
  assert.equal(session.history.length, 1);
  assert.equal(session.undo(), true);
  assert.deepEqual(session.state, createEngineStateV1(source));
});

test("late presentation callbacks cannot overwrite a committed command", async () => {
  let lateFrame;
  const session = new PlaySessionV1(engine, blocks, {
    resolveCommand: step,
    animateCommand: ({ presentFrame }) => {
      lateFrame = () => presentFrame({ state: createEngineStateV1(destination), room: destination });
      return true;
    },
  });
  session.open(source);
  await session.move("right");
  lateFrame();
  assert.equal(session.room, source);
  assert.equal(session.state.objects[0].x, 1);
  assert.equal(session.roomMoves, "R");
});

for (const animated of [false, true]) {
  test(`undo during a room-change callback wins over the arriving frame (animated=${animated})`, async () => {
    const session = new PlaySessionV1(engine, blocks, {
      frameDelay: animated ? 5 : 0,
      resolveCommand: () => ({ room: destination, final: step(destination).final, frames: [] }),
      animateCommand: () => true,
      onRoomChange: room => { if (room === destination) session.undo(); },
    });
    session.open(source);
    await session.move("right");
    assert.equal(session.room, source);
    assert.deepEqual(session.state, createEngineStateV1(source));
    assert.deepEqual(session.initialState, createEngineStateV1(source));
    assert.equal(session.moves, 0);
  });
}

test("visit detection follows the active role when a player uses a different block ID", () => {
  const definitions = [...blocks, { id: "hero", roleId: "player" }];
  for (const catalog of [definitions, new Map(definitions.map(block => [block.id, block]))]) {
    const session = new PlaySessionV1({ createState(room) {
      const state = createEngineStateV1(room);
      state.objects[0].blockId = "hero";
      state.objects.unshift({ blockId: "player", x: -1, y: 0, z: 0 });
      return state;
    } }, catalog);
    session.open(source);
    assert.equal(session.playerCount, 1);
    assert.equal(session.visitedRooms.has(source.fileName), true);
  }
});
