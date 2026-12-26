import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { instantiateMazeBenchEngineV1 } from '../engine/current/engine.mjs';
import { runRoomBfsV1 } from '../world-solver/v1/room-bfs.mjs';

const blocks = [
  ['floor', 'floor', 'floor'], ['player', 'player'], ['gem', 'goal', 'model'],
  ['crate', 'pushable'], ['ceiling', 'solid'], ['button', 'orange-button'],
  ['wall', 'orange-wall'], ['ramp', 'orange-wall', 'slope'],
].map(([id, roleId, kind = 'cube']) => ({ id, roleId, visual: { kind } }));
const native = async path => instantiateMazeBenchEngineV1(await readFile(new URL(path, import.meta.url)));
const wall = (x, y, z, mechanismDepth = 1) => ({ x, y, z, blockId: 'wall', mechanismDepth });

// From the corner, leaving the button raises the gem platform too soon.
// From directly south, one step onto the moving wall collects the gem.
// The trapped crate keeps its own platform down in both cases.
function room(x) {
  return { width: 4, height: 4, objects: [
    { x, y: 3, z: 0, blockId: 'player' },
    { x: 1, y: 2, z: 1, blockId: 'gem' },
    { x, y: 3, z: 0, blockId: 'button' },
    wall(3, 2, -1),
    { x: 3, y: 2, z: 0, blockId: 'crate' },
    { x: 3, y: 2, z: 1, blockId: 'ceiling' },
    ...Array.from({ length: 16 }, (_, i) => ({ x: i % 4, y: i >> 2, z: 0, blockId: 'floor' })),
    // Force the two platforms into different words of the packed search node.
    ...Array.from({ length: 16 }, (_, i) => wall(i % 4, i >> 2, 7)),
    wall(1, 2, -1),
  ] };
}

for (const wrapper of ['editor', 'solutions']) {
  test(`${wrapper} A* keeps jammed and free orange walls distinct across reused searches`, async () => {
    const engine = await native(wrapper === 'editor'
      ? '../world-solver/v1/editor-solver.wasm' : '../solutions/v1/solutions-solver.wasm');
    const api = engine.exports;
    for (const reversed of [false, true]) for (const x of [0, 1, 0]) {
      const start = room(x);
      if (reversed) start.objects.reverse();
      const { count } = engine.writeState(engine.createState(start), blocks);
      const started = wrapper === 'editor'
        ? api.editor_solver_begin(count, 4, 4, 0, 0, 1, 0)
        : api.solutions_solver_begin(count, 4, 4, 2, 0, 0, 0, 1, 1, 0, 0, 0);
      assert.equal(started, 1);
      let status = 0;
      for (let chunks = 0; chunks < 1000 && status === 0; ++chunks) status = api.editor_solver_run(1);
      assert.equal(status, x === 0 ? 4 : 1, `x=${x}, reversed=${reversed}`);
      assert.equal(api.editor_solver_solution_length(), x);
      if (x === 1) {
        assert.equal(api.editor_solver_solution_step(0), 0);
        const { final } = await engine.simulateCommand(start, 'up', blocks);
        assert.equal(final.objects.find(o => o.blockId === 'gem').x, -1);
      }
    }
  });
}

test('Row A* restores the original voxel order and every orange slope and wall depth at an edge', async () => {
  const engine = await native('../world-solver/v1/random-agent.wasm');
  const api = engine.exports;
  for (const depth of [1, 3, 15, 16, 255, 256]) {
    const start = room(0);
    start.objects.splice(7, 0, { ...wall(2, 1, 11, depth), blockId: 'ramp', orientation: 'right' });
    const state = engine.createState(start);
    const { count, stride, buffer } = engine.writeState(state, blocks);
    const expected = Array.from(buffer);
    assert.equal(api.row_astar_begin(count, 4, 4, count - 17, 3), 1);
    assert.equal(api.row_astar_run(1), 3);
    assert.equal(api.row_astar_edge_load_state(0), count);
    const actual = new Int32Array(api.memory.buffer, api.voxel_buffer(), count * stride);
    assert.deepEqual(Array.from(actual), expected, `maximum depth ${depth}`);
  }
});

test('suspended room searches retain all orange depths when crossing a room boundary', async () => {
  const engine = await native('../world-solver/v1/random-agent.wasm');
  for (const x of [0, 1]) {
    const start = room(x);
    const world = {
      columns: ['H'], rows: ['H', 'I'], roomWidth: 4, roomHeight: 4, blocks,
      blockDefinitions: new Map(blocks.map(b => [b.id, b])),
      rooms: [
        { ...start, fileName: 'start.json', position: ['H', 'I'], columnIndex: 0, rowIndex: 1 },
        { width: 4, height: 4, objects: start.objects.filter(o => o.blockId === 'floor'),
          fileName: 'north.json', position: ['H', 'H'], columnIndex: 0, rowIndex: 0 },
      ],
    };
    const outcomes = [];
    for (const metaStrategy of ['breadth', 'depth']) {
      const events = new Set();
      const cells = new Set();
      const stats = await runRoomBfsV1(engine, world, {
        metaStrategy, chunkSize: 1, progressDelayMs: 0,
        onProgress(event) {
          events.add(event.type);
          for (const cell of event.visitedCells || []) cells.add(cell);
        },
      });
      assert.equal(stats.rooms, 2);
      assert.equal(stats.gems, x);
      if (metaStrategy === 'depth') {
        assert.ok(events.has('room-suspend') && events.has('room-resume'));
      }
      outcomes.push({ states: stats.states, cells });
    }
    assert.deepEqual(outcomes[0], outcomes[1]);
  }
});
