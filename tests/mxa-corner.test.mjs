import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { countActiveRoleV1, engineStatesEqualV1 } from "../engine/current/adapter.mjs";
import { instantiateMazeBenchEngineV1 } from "../engine/current/engine.mjs";
import { decodeVoxelRoom, V2_BLOCK_CATALOG as blocks } from "../render/v1/voxel-world-v2.mjs";

// Pin the board where this happened. An editor change must never make the
// regression pass by putting a wall in front of the first fourteen moves.
const board = decodeVoxelRoom(JSON.parse(await readFile(new URL("./fixtures/mxa-corner.json", import.meta.url))));
const engine = await instantiateMazeBenchEngineV1(await readFile(
  new URL("../engine/current/voxel_physics.wasm", import.meta.url)));
const direction = { U: "up", D: "down", L: "left", R: "right" };
const xyz = ({ x, y, z }) => [x, y, z];

async function replay(moves, checkStep) {
  let state = engine.createState(board);
  assert.equal(countActiveRoleV1(state, blocks, "goal"), 1);
  for (const [index, move] of [...moves].entries()) {
    const { final, frames, cycle } = await engine.simulateCommand(state, direction[move], blocks);
    const step = index + 1;
    assert.equal(cycle, null, "Cycle at move " + step);
    assert.equal(countActiveRoleV1(final, blocks, "player"), 1, "Death at move " + step);
    checkStep(step, state, final, frames);
    state = final;
  }
}

test("MxA cannot use the folded corner on move 15 to get the gem in 132 moves", async () => {
  const moves =
    "LDDDDLLDLLLLDLUULRDLRDLDDLUUULLLURRRRRLUUUUUURRRRRUDLLLDLULLDDRLDRLD" +
    "RDDRRULULULULLUUUUUULLUUUUURRRRRRRRRRRDLLDLLLDLULLLLLDLLLDDDDDDD";
  assert.equal(moves.length, 132);
  const cube = state => xyz(state.objects.find(o => o.blockId === "weightless-box" && o.groupId === 1));
  await replay(moves, (step, before, after, frames) => {
    if (step <= 15) assert.ok(!engineStatesEqualV1(before, after, blocks), "Blocked at move " + step);
    if (step === 15) {
      assert.deepEqual(cube(before), [3, 13, 1]);
      assert.equal(frames.length, 2);
      for (const frame of frames) assert.deepEqual(cube(frame), [3, 13, 1]);
      assert.deepEqual(xyz(after.objects.find(o => o.blockId === "player")), [9, 11, 0]);
    }
    assert.equal(countActiveRoleV1(after, blocks, "goal"), 1, "Shortcut collected the gem at " + step);
  });
});

test("MxA still collects the gem on the 328th original move", async () => {
  const moves =
    "LDDDDLLDDDLLURULLLLRULRULDLRDDDLLLLUUURLLUUUURRRRRRLDRLDRDDRRRRULLLL" +
    "DLUUUUUUUULRULRUUULDLDLDDLLUDLUDLULLURURURRRDRDRDRRRRUURRRRURRRRDLLD" +
    "DLLLLLLLDDDLLLDDDDDDLDDRRULUURRLUUUUUULURRRRRRRRUUURRRURRULLLLLLLLDD" +
    "DDDDDDDDDDDLDLLUURRUUULUURUUURRRLURLDDRLDDRDDLLLDLUULLURRRDRUUUULURR" +
    "LUURRRRURRRRDLLDLLLDRRRDLLLLLDLUUURULLULDDRDLLDLLLDDDDDD";
  assert.equal(moves.length, 328);
  await replay(moves, (step, before, after) => {
    assert.ok(!engineStatesEqualV1(before, after, blocks), "Blocked at move " + step);
    assert.equal(countActiveRoleV1(after, blocks, "goal"), step === 328 ? 0 : 1, "Move " + step);
  });
});
