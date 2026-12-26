import assert from 'node:assert/strict';
import test from 'node:test';
import {rotateVoxelsClockwise} from '../../apps/web/app/worldBounds.mjs';
import {simulateFrames,simulateFinal,frameDifference} from './helpers/project-engine.mjs';
import {cloneChainVacancyFixtures} from './helpers/clone-chain-vacancy-fixtures.mjs';

test('a blocked load stays in its cell while the following clone moves underneath', () => {
  const world = { width: 8, height: 8, floorLayer: 0 };
  for (const ramp of [false, true]) for (const load of ['crate', 'clone']) {
    const start = [
      ...Array.from({ length: 64 }, (_, i) => ({ blockId: 'floor', x: i % 8, y: i >> 3, z: 0 })),
      { blockId: 'player', x: 3, y: 3, z: 1 },
      { blockId: 'wall', x: 1, y: 1, z: 2 },
      { blockId: 'clone', x: 1, y: 2, z: 1, genericId: 0 },
      { blockId: load, x: 1, y: 2, z: 2, ...(load === 'clone' ? { genericId: 2 } : {}) },
      { blockId: 'clone', x: 1, y: 3, z: 1, genericId: 1 },
      { blockId: 'crate', x: 1, y: 3, z: 2 },
    ];
    if (ramp) start.push({ blockId: 'ice-slope', x: 7, y: 7, z: 1, orientation: 'up' });
    const step = start.map(v => v.z === 1 && v.x < 7 ? { ...v, y: v.y - 1 } : v);
    const settled = step.map(v => v.z === 2 && v.y === 3 ? { ...v, z: 1 } : v);
    for (let rotation = 0; rotation < 4; ++rotation) for (const reverse of [false, true]) {
      const rotate = scene => rotateVoxelsClockwise(scene, world, rotation);
      const input = rotate(start);
      if (reverse) input.reverse();
      const frames = simulateFrames(input, rotation, world);
      const context = `load=${load}, ramp=${ramp}, rotation=${rotation}, reverse=${reverse}`;
      assert.equal(frames.length, 2, context);
      for (const [i, frame] of [step, settled].entries()) assert.deepEqual(
        frameDifference(rotate(frame), frames[i], world), { missing: [], unexpected: [] }, context);
      assert.deepEqual(frameDifference(rotate(settled), simulateFinal(input, rotation, world), world),
        { missing: [], unexpected: [] }, context);
    }
  }
});

test('a two-cell player can slide through the space vacated by its own leading cell', () => {
  const world = { width: 4, height: 4, floorLayer: 0 };
  const ground = Array.from({ length: 4 }, (_, y) => ({
    blockId: y === 1 || y === 2 ? 'ice-9679' : 'floor', x: 1, y, z: 0,
  }));
  const frame = y => [...ground, { blockId: 'player', x: 1, y, z: 1 },
    { blockId: 'player', x: 1, y: y + 1, z: 1 }];
  for (let rotation = 0; rotation < 4; ++rotation) for (const reverse of [false, true]) {
    const at = y => rotateVoxelsClockwise(frame(y), world, rotation);
    const start = at(2);
    if (reverse) start.reverse();
    const frames = simulateFrames(start, rotation, world);
    assert.equal(frames.length, 2);
    assert.deepEqual(frameDifference(at(1), frames[0], world), { missing: [], unexpected: [] });
    assert.deepEqual(frameDifference(at(0), frames[1], world), { missing: [], unexpected: [] });
  }
});

for (const stop of ['edge', 'wall', 'crate']) {
  test(`a sliding clone stops behind a player blocked by ${stop}`, () => {
    const world = { width: 8, height: 8, floorLayer: 0 };
    const lastY = stop === 'edge' ? 0 : 1;
    for (const distance of [1, 2]) for (const ramp of [false, true]) {
      const ground = Array.from({ length: 8 }, (_, y) => ({ blockId: 'ice-9679', x: 2, y, z: 0 }));
      if (ramp) ground.push({ blockId: 'ice-slope', x: 7, y: 7, z: 1, orientation: 'up' });
      if (stop !== 'edge') ground.push({ blockId: stop, x: 2, y: 0, z: 1 });
      const frame = y => [...ground,
        { blockId: 'player', x: 2, y, z: 1 },
        { blockId: 'clone', x: 2, y: y + 1, z: 1, genericId: 0 }];
      for (let rotation = 0; rotation < 4; ++rotation) for (const reverse of [false, true]) {
        const at = y => rotateVoxelsClockwise(frame(y), world, rotation);
        const start = at(lastY + distance);
        if (reverse) start.reverse();
        const frames = simulateFrames(start, rotation, world);
        const context = `distance=${distance}, ramp=${ramp}, rotation=${rotation}, reverse=${reverse}`;
        assert.equal(frames.cycle, null, context);
        assert.equal(frames.length, distance, context);
        for (let i = 0; i < distance; ++i) assert.deepEqual(
          frameDifference(at(lastY + distance - i - 1), frames[i], world),
          { missing: [], unexpected: [] }, context);
        assert.deepEqual(frameDifference(at(lastY), simulateFinal(start, rotation, world), world),
          { missing: [], unexpected: [] }, context);
      }
    }
  });
}

for (const fixture of cloneChainVacancyFixtures) {
  test(`clone/player chain vacancy: ${fixture.name}`, () => {
    for (let rotation=0; rotation<4; rotation++) for (const remoteRamp of [false,true]) {
      for (const relabel of [false,true]) for (const order of ['authored','reversed','interleaved']) {
        const transform = objects => rotateVoxelsClockwise([
          ...objects,...(remoteRamp?[{blockId:'ice-slope',x:7,y:7,z:1,orientation:'up'}]:[])
        ],fixture.world,rotation).map(object => relabel && object.blockId==='clone' ? {
          ...object,genericId:(object.genericId & (1<<30)) | (113-(object.genericId & ~(1<<30)))
        } : object);
        let input = transform(fixture.start);
        if (order==='reversed') input.reverse();
        if (order==='interleaved') input = [...input.filter((_,i)=>i%2),...input.filter((_,i)=>!(i%2))];
        const expected = transform(fixture.expected);
        const context = `${rotation*90}°, ramp=${remoteRamp}, relabel=${relabel}, ${order}`;
        const frames = simulateFrames(input,rotation,fixture.world);
        assert.equal(frames.cycle,null,context);
        assert.equal(frames.length,1,context);
        assert.deepEqual(frameDifference(expected,frames[0],fixture.world),{missing:[],unexpected:[]},`${context}, animation`);
        assert.deepEqual(frameDifference(expected,simulateFinal(input,rotation,fixture.world),fixture.world),
          {missing:[],unexpected:[]},`${context}, search successor`);
      }
    }
  });
}
