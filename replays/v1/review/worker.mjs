import { instantiateMazeBenchEngineV1, loadMazeBenchEngineV1 } from '../../../engine/current/engine.mjs';
import { visitMovie } from './visit-movie.mjs';

let world, latest, enginePromise, original;
self.onmessage = async ({ data: { id, source, room, visit, goals, canonical } }) => {
  if (source) {
    world = source;
    original = canonical;
    enginePromise = null;
  }
  latest = id;
  if (!visit) return;
  try {
    enginePromise ??= original
      ? fetch('/canonical.wasm').then(response => instantiateMazeBenchEngineV1(response))
      : loadMazeBenchEngineV1();
    const engine = await enginePromise;
    const movie = await visitMovie(engine, world, room, visit, goals, {
      cancelled: () => id !== latest,
      onProgress: (done, total) => self.postMessage({ id, done, total })
    });
    if (id === latest) self.postMessage({ id, movie }, movie.layouts.map(layout => layout.buffer));
  } catch (error) {
    if (id === latest) self.postMessage({ id, error: error.message });
  }
};
