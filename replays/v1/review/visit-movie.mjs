import { compileReplay } from '../movie.mjs';
import { resolveRoom } from '../import.mjs';
import { unpackEntry } from './entry.mjs';

const direction = { U: 'up', D: 'down', L: 'left', R: 'right' };

export async function visitMovie(engine, world, label, visit, goals, options = {}) {
  const room = resolveRoom(world, label);
  const collected = goals.filter(g => g.at <= visit.at).map(g => g.id);
  const entry = { state: unpackEntry(room, visit.pieces), collected };
  const commands = [...visit.moves].map(c => ({ type: 'move', direction: direction[c] }));
  // Two consecutive jumps leave a still image. A reset at time zero provides
  // the landing geometry only. The transport never plays or counts this clip.
  if (!commands.length) commands.push({ type: 'room', room: label });
  const movie = await compileReplay(engine, world, { start: label, commands }, { ...options, entry });
  const expected = goals.filter(g => g.at > visit.at && g.at <= visit.at + visit.moves.length)
    .map(g => [g.id, g.at - visit.at - 1]).sort();
  const actual = movie.gems.filter(g => g.command >= 0).map(g => [g.id, g.command]).sort();
  const exit = visit.exit?.room;
  if (JSON.stringify(expected) !== JSON.stringify(actual) ||
    (exit && resolveRoom(world, exit).fileName !== movie.clips.at(-1).to)) {
    throw new Error('Replay differs from the recorded pickups or exit. Check the world and engine versions.');
  }
  return movie;
}
