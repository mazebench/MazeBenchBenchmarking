import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const bytes = await readFile(new URL('../../apps/web/public/physics/voxel_physics.wasm', import.meta.url));
const { instance: { exports: engine } } = await WebAssembly.instantiate(bytes, {});
const roles = new Map();
function role(name) {
  if (!roles.has(name)) {
    const encoded = new TextEncoder().encode(name);
    new Uint8Array(engine.memory.buffer, engine.role_buffer(), encoded.length).set(encoded);
    roles.set(name, engine.role_code(encoded.length));
  }
  return roles.get(name);
}
const cell = (name, x, y, z, group = -1) => [x, y, z, role(name), group];
const floor = (height = 4) => Array.from({ length: height * 4 }, (_, i) => cell('floor', i % 4, i >> 2, 0));
const player = (x, y) => cell('player', x, y, 1);
const clone = (x, y, z, id) => cell('clone', x, y, z, id);
const box = (x, y, z, id) => cell('weightless-pushable', x, y, z, id);

// Every generated cell is solid and the floor covers the whole board.
// Compare the entire result in original identity order, including roles and
// group IDs, and reject two bodies occupying one cell even if both runs agree.
function check(scene, direction, context, height = 4) {
  const words = new Int32Array(engine.memory.buffer, engine.voxel_buffer(), scene.length * 5);
  const run = reverse => {
    for (let i = 0; i < scene.length; i++) {
      words.set(scene[reverse ? scene.length - 1 - i : i], i * 5);
    }
    assert.equal(engine.simulate_turn(scene.length, 4, height, direction), 0, context);
  };
  run(false);
  const expected = words.slice();
  const occupied = new Set();
  for (let offset = 0; offset < words.length; offset += 5) {
    const x = words[offset], y = words[offset + 1], z = words[offset + 2];
    assert.ok(x >= 0 && x < 4 && y >= 0 && y < height && z >= 0, context);
    occupied.add(x + y * 4 + z * 4 * height);
  }
  assert.equal(occupied.size, scene.length, `overlapping solids, ${context}`);
  run(true);
  for (let i = 0; i < scene.length; i++) {
    const from = i * 5, to = (scene.length - 1 - i) * 5;
    for (let j = 0; j < 5; j++) {
      if (expected[from + j] !== words[to + j]) {
        assert.fail(`reversing storage changed voxel ${i}, ${context}`);
      }
    }
  }
  return expected;
}

// The final state alone misses a player and a box sharing a cell for one
// tick before separating. Compare both timelines as well as the fast path.
function checkTimeline(scene, direction, context, height = 4, allowCycle = false) {
  const expected = check(scene, direction, context, height);
  function run(reverse) {
    const words = new Int32Array(engine.memory.buffer, engine.voxel_buffer(), scene.length * 5);
    const input = reverse ? [...scene].reverse() : scene;
    words.set(input.flat());
    engine.reset_command();
    const frames = [];
    for (let i = 0; i < 100; i++) {
      const status = engine.step_command_tick(scene.length, 4, height, direction);
      assert.ok(status >= 0, context);
      const frame = scene.map((_, j) => {
        const offset = 5 * (reverse ? scene.length - 1 - j : j);
        return Array.from(words.subarray(offset, offset + 5));
      });
      const occupied = new Set(frame.map(([x, y, z]) => [x, y, z].join(',')));
      assert.equal(occupied.size, frame.length, `${context}, tick ${engine.command_tick()}`);
      if (engine.command_tick() > frames.length) frames.push(frame);
      if (status === 0) {
        const cycle = engine.command_cycle_detected()
          ? [engine.command_cycle_start_tick(), engine.command_cycle_repeat_tick()] : null;
        if (!allowCycle) assert.equal(cycle, null, context);
        assert.deepEqual(frame.flat(), Array.from(expected), context);
        return { frames, cycle };
      }
    }
    assert.fail(`${context} did not settle`);
  }
  const result = run(false);
  assert.deepEqual(run(true), result, context);
  return result.frames;
}

test('a wide player stops on conflicting ramps without choosing a foot by storage order', () => {
  const scene = [player(0, 1), player(1, 1), cell('ice-slope-up', 0, 0, 1),
    cell('ice-slope-right', 1, 0, 1), ...floor()];
  const result = check(scene, 0, 'conflicting ramps');
  assert.deepEqual(Array.from(result.slice(0, 10)), [cell('player', 0, 0, 2), cell('player', 1, 0, 2)].flat());
});

test('a wide player remains solid beneath its cargo when another body falls off a ramp', () => {
  const scene = [player(1, 0), box(1, 0, 2, 0), player(2, 0), box(1, 2, 1, 1),
    box(1, 2, 2, 2), cell('ice-slope-down', 2, 1, 1), ...floor()];
  const result = check(scene, 2, 'wide player on a ramp');
  assert.deepEqual(Array.from(result.slice(0, 25)), [
    cell('player', 1, 2, 2), box(1, 2, 3, 0), cell('player', 2, 2, 2),
    box(1, 2, 1, 1), box(1, 3, 1, 2),
  ].flat());
});

test('a clone may follow a descending player without sharing its landing', () => {
  const scene = [cell('player', 2, 0, 2), clone(1, 0, 2, 0),
    cell('ice-slope-right', 1, 0, 1), cell('ice-slope-left', 2, 0, 1),
    cell('ice-slope-left', 3, 0, 0), ...floor(1).slice(0, 3)];
  const frames = checkTimeline(scene, 1, 'downhill convoy', 1);
  assert.deepEqual(frames[0].slice(0, 2), [player(3, 0), clone(2, 0, 2, 0)]);
});

test('a movable ramp cannot slide into the player leaving its edge', () => {
  const scene = [cell('player', 1, 1, 2), cell('blue-box-slope-right', 1, 0, 1, 0),
    cell('blue-box-slope-right', 1, 1, 1, 0), cell('ice-slope-right', 1, 1, 0),
    cell('ice-slope-left', 0, 1, 0), cell('floor', 0, 0, 0)];
  const frames = checkTimeline(scene, 0, 'moving ramp and rider', 2);
  assert.deepEqual(frames.map(frame => frame[0]), [cell('player', 1, 0, 2), player(0, 0)]);
});

test('sliding clones cannot fill both a falling player’s cell and the cell below', () => {
  const scene = [cell('player', 2, 2, 2), clone(1, 2, 2, 1), clone(0, 1, 2, 2),
    cell('ice-slope-left', 0, 0, 0), cell('ice-slope-right', 1, 0, 0),
    cell('floor', 2, 0, 0), cell('ice-slope-down', 0, 1, 1),
    cell('ice', 1, 1, 1), cell('ice', 2, 1, 1),
    cell('floor', 1, 2, 1), cell('floor', 2, 2, 1)];
  const frames = checkTimeline(scene, 0, 'stack beneath a ledge', 3);
  assert.deepEqual(frames.at(-1).slice(0, 3), [player(2, 0), clone(1, 0, 2, 1), clone(1, 0, 1, 2)]);
});

test('a descending clone catches a falling crate at the actual ramp destination', () => {
  const scene = [player(2, 2), cell('pushable', 2, 2, 2), clone(1, 3, 1, 0),
    clone(1, 3, 2, 1), cell('ice-slope-left', 1, 2, 1), ...floor()];
  const result = check(scene, 0, 'turned ramp descent');
  assert.deepEqual(Array.from(result.slice(5, 10)), cell('pushable', 2, 2, 2));
  assert.deepEqual(Array.from(result.slice(15, 20)), clone(2, 2, 1, 1));
});

test('a trailing clone cannot refill the player cell and push cargo into its uphill landing', () => {
  check([player(0, 2), box(0, 2, 2, 1), clone(0, 1, 1, 0), clone(0, 1, 2, 2),
    cell('ice-slope-down', 0, 3, 1), ...floor()], 2, 'uphill landing');
});

test('a stationary player supports its crate while another actor slides toward it', () => {
  const terrain = floor();
  terrain[2] = cell('ice', 2, 0, 0);
  const scene = [player(0, 0), box(0, 0, 2, 0), clone(3, 0, 1, 0),
    cell('ice-slope-left', 1, 0, 1), ...terrain];
  const result = check(scene, 3, 'stationary player');
  assert.deepEqual(Array.from(result.slice(5, 10)), box(0, 0, 2, 0));
});

test('a reflected clone cannot delay the fall behind a separately sliding player', () => {
  const ground = floor();
  for (const index of [6, 10, 14]) ground[index][3] = role('ice');
  const scene = [player(2, 3), cell('pushable', 2, 3, 2), clone(3, 1, 1, 0),
    box(2, 2, 1, 1), cell('ice-slope-up', 3, 0, 1), ...ground];
  const frames = checkTimeline(scene, 0, 'reflected clone');
  assert.deepEqual(frames.map(frame => frame[1][2]), [2, 1]);
});

test('a reflected clone cannot slide into a player trapped by a following clone', () => {
  const ground = floor();
  ground[13][3] = role('ice');
  for (const blocked of [false, true]) {
    const scene = [player(2, 3), clone(1, 3, 1, 0),
      blocked ? clone(3, 3, 1, 1) : cell('solid', 3, 3, 1),
      cell('ice-slope-left', 0, 3, 1), ...ground];
    const frames = checkTimeline(scene, 3, 'reflected leader');
    assert.deepEqual(frames.at(-1).slice(0, 2), blocked
      ? [player(1, 3), clone(0, 3, 2, 0)]
      : [player(2, 3), clone(1, 3, 1, 0)]);
  }
});

// Reduced from routes through the main world. These fixtures own
// their geometry so edits to the authored rooms needn't change the tests.
test('AxP keeps a wide load on its carrier when two ramps turn it in opposite directions', () => {
  const scene = [player(3, 1), cell('blue-box-slope-up', 2, 1, 1, 1),
    cell('blue-box-slope-down', 2, 2, 1, 1), box(2, 1, 2, 3), box(2, 2, 2, 3), ...floor()];
  const frames = checkTimeline(scene, 3, 'opposite ramp redirects');
  assert.deepEqual(frames.map(frame => frame.slice(3, 5)), [[box(1, 1, 2, 3), box(1, 2, 2, 3)]]);
});

test('MxI allows a wide crate to turn when only one ramp redirects it', () => {
  const scene = [player(3, 1), box(2, 1, 1, 0), box(2, 2, 1, 0),
    cell('ice-slope-up', 1, 1, 1), cell('ice-slope-left', 1, 2, 1),
    cell('ice-slope-left', 0, 2, 2), ...floor()];
  const frames = checkTimeline(scene, 3, 'single redirect');
  assert.deepEqual(frames.map(frame => frame[1].slice(0, 3)), [[1, 1, 2], [2, 1, 2]]);
});

test('MxI rejects a climb when the tail of a pushed box refills the landing', () => {
  const scene = [player(1, 3), box(1, 2, 2, 0), box(1, 3, 2, 0),
    cell('ice-slope-up', 1, 2, 1), cell('ice', 1, 1, 1), ...floor()];
  assert.deepEqual(checkTimeline(scene, 0, 'retained landing'), [scene]);
});

test('PxP keeps traction on a mixed clone and ramp support during a remote push', () => {
  for (const push of [false, true]) {
    const scene = [player(0, 0), cell('yellow-clone-slope-up', 1, 1, 1, 1),
      clone(2, 1, 1, 1), clone(1, 1, 2, 2), clone(2, 1, 2, 2),
      ...(push ? [box(0, 1, 1, 4)] : []), ...floor()];
    const frames = checkTimeline(scene, 2, 'mixed traction');
    assert.equal(frames.length, 1);
    assert.deepEqual(frames[0].slice(3, 5), [clone(1, 2, 2, 2), clone(2, 2, 2, 2)]);
  }
});

test('PxM still redirects the load when the player directly pushes its ramp', () => {
  const scene = [player(3, 2), box(2, 1, 1, 0), cell('blue-box-slope-up', 2, 2, 1, 0),
    box(2, 1, 2, 1), box(2, 2, 2, 1), ...floor()];
  const frames = checkTimeline(scene, 3, 'directly pushed ramp');
  assert.deepEqual(frames.map(frame => frame[3].slice(0, 3)), [[1, 1, 2], [1, 2, 2]]);
});

test('PxL carries the player on a ramp’s completed step even if the next step is blocked', () => {
  const scene = [cell('player', 1, 3, 2), box(1, 3, 1, 0), box(1, 2, 1, 0),
    box(1, 2, 2, 0), cell('blue-box-slope-up', 2, 2, 1, 0),
    cell('ice-slope-up', 2, 1, 1), cell('solid', 2, 0, 2), ...floor()];
  const frames = checkTimeline(scene, 0, 'carried through crest');
  assert.equal(frames.length, 1);
  assert.deepEqual(frames[0].slice(0, 2), [cell('player', 1, 2, 3), box(1, 2, 2, 0)]);
});

test('PxP keeps a returning two-cell clone clear of the player climbing behind it', () => {
  const scene = [player(3, 1), clone(1, 1, 2, 0), clone(2, 1, 2, 0),
    cell('ice-slope-left', 2, 1, 1), cell('solid', 1, 1, 1),
    cell('ice-slope-left', 0, 1, 2), ...floor()];
  const frames = checkTimeline(scene, 3, 'returning clone');
  assert.deepEqual(frames.at(-1).slice(0, 3), [
    cell('player', 1, 1, 2), clone(0, 1, 3, 0), clone(1, 1, 3, 0),
  ]);
});

test('JxA stops a tall box before its upper half enters a falling beam', () => {
  const scene = [player(1, 5), box(0, 4, 2, 7), box(0, 4, 3, 2), box(1, 4, 3, 2),
    box(0, 3, 3, 4), box(0, 3, 4, 4), cell('solid', 0, 5, 1), ...floor(6)];
  for (let x = 0; x < 2; x++) {
    for (let y = 1; y <= 4; y++) scene.push(cell('ice-slope-up', x, y, 5 - y));
    for (let z = 1; z <= 7; z++) scene.push(cell('solid', x, 0, z));
  }
  const frames = checkTimeline(scene, 0, 'returning stack', 6);
  assert.deepEqual(frames.at(-1).slice(2, 6), [
    box(0, 3, 3, 2), box(1, 3, 3, 2), box(0, 2, 4, 4), box(0, 2, 5, 4),
  ]);
});

// A small repeatable sample runs by default. Set MAZEBENCH_MOVEMENT_SCENES
// to 35000 for 140,000 boards, 1,120,000 commands per simulation API.
function boardGenerator(seed, singlePlayer) {
  const next = n => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed >>> 9) % n;
  };
  const choose = choices => choices[next(choices.length)];
  const crates = ['pushable', 'weightless-pushable'];
  const ramps = ['ice-slope-up', 'ice-slope-right', 'ice-slope-left', 'ice-slope-down'];
  return () => {
    const start = seed;
    const scene = floor(), free = Array.from({ length: 16 }, (_, i) => i);
    const take = () => free.splice(next(free.length), 1)[0];
    function stack(index, name, id) {
      const x = index % 4, y = index >> 2;
      scene.push(cell(name, x, y, 1, id));
      let z = 2;
      if (next(3) === 0) scene.push(cell(choose(crates), x, y, z++, 100 + index));
      if (next(5) === 0) scene.push(cell(choose([...crates, 'clone']), x, y, z++, 200 + index));
      if (next(8) === 0) scene.push(cell('solid', x, y, z));
    }
    const anchor = take();
    stack(anchor, 'player', -1);
    if (!singlePlayer && next(4) === 0) {
      const other = anchor % 4 === 3 ? anchor - 1 : anchor + 1;
      free.splice(free.indexOf(other), 1);
      stack(other, 'player', -1);
    }
    for (let i = 0, n = 1 + next(4); i < n; i++) stack(take(), 'clone', i);
    for (let i = 0, n = next(4); i < n; i++) stack(take(), choose(crates), 30 + i);
    for (let i = 0, n = next(4); i < n; i++) {
      const index = take();
      scene.push(cell(next(4) === 0 ? choose(ramps) : 'solid', index % 4, index >> 2, 1));
    }
    if (next(3) === 0) for (let i = 0, n = next(10); i < n; i++) scene[next(16)][3] = role('ice');
    return { start, scene };
  };
}

for (const seed of [20261226, 12398765, 771655, 447711]) {
  test(`supported clone and player stacks stay disjoint and deterministic, seed ${seed}`, () => {
    const total = Number(process.env.MAZEBENCH_MOVEMENT_SCENES ?? 128);
    assert.ok(Number.isSafeInteger(total) && total > 0);
    const nextBoard = boardGenerator(seed, seed === 12398765);
    for (let i = 0; i < total; i++) {
      const { start, scene } = nextBoard();
      for (let d = 0; d < 4; d++) {
        checkTimeline(scene, d, `board ${i}, seed ${start}, direction ${d}`, 4, true);
      }
    }
  });
}

test('a clone ramp carries both passengers through its last committed step', () => {
  const scene = [cell('player', 1, 1, 2), clone(1, 0, 1, 2),
    cell('yellow-clone-slope-right', 1, 1, 1, 2), cell('pushable', 1, 0, 2), ...floor(3)];
  const frames = checkTimeline(scene, 2, 'ramp passenger', 3);
  assert.deepEqual(frames.at(-1).slice(0, 4), [cell('player', 1, 2, 2), clone(1, 1, 1, 2),
    cell('yellow-clone-slope-right', 1, 2, 1, 2), cell('pushable', 1, 1, 2)]);
});

test('a clone slides under the ceiling while its passenger waits and falls', () => {
  const ground = floor(1);
  ground[1] = cell('ice', 1, 0, 0);
  const scene = [cell('player', 0, 0, 2), clone(0, 0, 1, 0), cell('solid', 2, 0, 2), ...ground];
  const frames = checkTimeline(scene, 1, 'low ceiling', 1);
  assert.deepEqual(frames.map(frame => frame.slice(0, 2)), [
    [cell('player', 1, 0, 2), clone(1, 0, 1, 0)],
    [cell('player', 1, 0, 2), clone(2, 0, 1, 0)],
    [player(1, 0), clone(2, 0, 1, 0)],
  ]);
});

test('only one actor may enter a departing player cell on a ramp', () => {
  const ground = floor(1);
  ground[0] = cell('ice-slope-left', 0, 0, 0);
  const scene = [cell('player', 1, 0, 2), clone(0, 0, 2, 0), cell('pushable', 0, 0, 1),
    cell('ice-slope-right', 1, 0, 1), cell('solid', 2, 0, 1), ...ground];
  const frames = checkTimeline(scene, 1, 'shared target', 1);
  assert.deepEqual(frames.at(-1).slice(0, 3), [
    cell('player', 2, 0, 2), clone(1, 0, 2, 0), cell('pushable', 0, 0, 1),
  ]);
});

test('a carried clone cannot enter a player blocked at the room edge', () => {
  const scene = [cell('player', 3, 0, 2), clone(1, 0, 1, 7), clone(1, 0, 2, 8),
    clone(2, 0, 2, 8), cell('solid', 3, 0, 1), ...floor(1)];
  const frames = checkTimeline(scene, 1, 'blocked passenger', 1);
  assert.deepEqual(frames.at(-1).slice(0, 4), [scene[0], clone(2, 0, 1, 7), scene[2], scene[3]]);
});

test('a clone waits when the player cannot follow the box off a wall', () => {
  const scene = [cell('player', 1, 3, 2), clone(1, 4, 2, 0), box(1, 1, 2, 1), box(1, 2, 2, 1),
    cell('solid', 1, 1, 1), cell('solid', 1, 3, 1), cell('solid', 1, 4, 1), ...floor(5)];
  const frames = checkTimeline(scene, 0, 'unsupported push', 5);
  assert.deepEqual(frames.at(-1) ?? scene, scene);
});

test('a carried player can take wrapping cargo when its support is also a passenger', () => {
  const stack = [cell('player', 1, 0, 3), box(1, 0, 4, 0), box(2, 0, 4, 0),
    box(2, 0, 3, 0), clone(1, 0, 2, 1), clone(1, 0, 1, 2)];
  const frames = checkTimeline([...stack, ...floor(1)], 3, 'wrapping cargo', 1);
  assert.equal(frames.length, 1);
  assert.deepEqual(frames[0].slice(0, stack.length), stack.map(([x, ...rest]) => [x - 1, ...rest]));
});
