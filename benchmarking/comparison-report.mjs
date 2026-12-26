import { benchmarkPrice, requestApiCost } from './token-pricing.mjs';
import { activeTimeAt, serviceTierTimer } from './active-run-time.mjs';

const count = value => Number.isFinite(value) && value >= 0;

function thinkingProgress(progress, actionTimes, episodes) {
  const completed = episodes.map(episode => ({ at: episode.ended_at, duration: episode.weighted_duration_ms ?? episode.duration_ms }))
    .filter(episode => Number.isFinite(episode.at) && count(episode.duration)).sort((a, b) => a.at - b.at);
  if (!completed.length) return [];

  const points = [{ ...progress[0], thinking_ms: 0 }];
  let cursor = 0, total = 0;
  for (const point of progress.slice(1)) {
    const at = actionTimes.get(point.moves);
    if (at === undefined) continue;
    while (cursor < completed.length && completed[cursor].at <= at) total += completed[cursor++].duration;
    points.push({ ...point, thinking_ms: total });
  }
  // Thinking after the last move contributes time at the same final score.
  while (cursor < completed.length) total += completed[cursor++].duration;
  const final = progress.at(-1);
  if (points.at(-1).moves !== final.moves || points.at(-1).thinking_ms !== total) points.push({ ...final, thinking_ms: total });
  return points;
}

function runtimeProgress(progress, actionTimes, weightedAt, end) {
  const points = [{ ...progress[0], weighted_time_ms: 0 }];
  for (const point of progress.slice(1)) {
    const at = actionTimes.get(point.moves);
    if (at === undefined) continue;
    points.push({ ...point, weighted_time_ms: weightedAt(at) });
  }
  // Keep time spent after the last milestone, including compactions.
  const final = progress.at(-1), total = weightedAt(end);
  if (points.at(-1).moves !== final.moves || points.at(-1).weighted_time_ms !== total)
    points.push({ ...final, weighted_time_ms: total });
  return points;
}

// Presentation-only checkpoints. Never interpolate billing totals over moves:
// each usage record is joined to the last retained action at its timestamp.
export function comparisonSeries(summary, records, metadata = {}, priceOptions = {}, thinkingEpisodes = [], timeAxis) {
  const actions = (summary.actions || []).filter(a => Number.isSafeInteger(a.index) && a.index > 0);
  if (!actions.length && summary.action_count > 0) return { progress: [], performance: [], thinking: [], runtime: [], coverage: 'Retained move history is unavailable.' };
  const first = actions[0];
  const initialGems = first && count(first.totalGems) && count(first.gemsCollected)
    ? Math.max(0, first.totalGems - first.gemsCollected) : actions.length ? null : summary.gems_collected || 0;
  const initial = { moves: 0, gems: initialGems, rooms: 1 };
  const progress = [initial];
  for (const a of actions) {
    const point = { moves: a.index, gems: count(a.totalGems) ? a.totalGems : null,
      rooms: count(a.roomsVisited) ? a.roomsVisited : null };
    if (point.gems !== progress.at(-1).gems || point.rooms !== progress.at(-1).rooms || a === actions.at(-1)) progress.push(point);
  }
  const timed = actions.map(a => ({ ...a, timestamp: Date.parse(a.at) })).filter(a => Number.isFinite(a.timestamp)).sort((a,b) => a.timestamp-b.timestamp);
  const actionTimes = new Map(timed.map(a => [a.index, a.timestamp]));
  const timer = timeAxis && serviceTierTimer(metadata, at => activeTimeAt(timeAxis, at));
  const weightedAt = at => timer(timeAxis.started_at, at).weighted_duration_ms;
  const runtime = timer ? runtimeProgress(progress, actionTimes, weightedAt, timeAxis.started_at + timeAxis.elapsed_ms) : [];
  const usage = records.filter(r => Number.isFinite(r.timestamp) && count((r.usage || r).input_tokens) && count((r.usage || r).output_tokens)).sort((a,b) => a.timestamp-b.timestamp);
  const performance = usage.length ? [{ ...initial, responses: 0, input_tokens_uncached: 0, total_tokens: 0, cost_usd: 0 }] : [];
  if (timer && performance.length) performance[0].weighted_time_ms = 0;
  let responses = 0, input = 0, total = 0, cost = 0, cursor = 0, action;
  for (const record of usage) {
    while (cursor < timed.length && timed[cursor].timestamp <= record.timestamp) action = timed[cursor++];
    const u = record.usage || record;
    const model = record.model || metadata.model;
    // Prime is Standard-only and can report authoritative per-response costs.
    const dollars = metadata.provider === 'prime-agent' && count(u.cost_usd) ? u.cost_usd
      : requestApiCost(model, u, { price: benchmarkPrice(model, record.timestamp, priceOptions) });
    if (!record.usage_adjustment) responses++;
    input += Math.max(0, u.input_tokens - (u.cached_input_tokens || 0)); total += u.input_tokens + u.output_tokens;
    cost = cost === null || dollars === null ? null : cost + dollars;
    performance.push({ moves: action?.index ?? 0, gems: action?.totalGems ?? initialGems, rooms: action?.roomsVisited ?? 1,
      responses, input_tokens_uncached: input, total_tokens: total, cost_usd: cost });
    // The budget cap can fall between two score changes.
    if (timer) performance.at(-1).weighted_time_ms = weightedAt(record.timestamp);
  }
  // Score changes after the final response use the same recorded spend, e.g. a
  // batch of moves executed by that response. No invented token increments.
  if (performance.length && progress.at(-1).moves > performance.at(-1).moves) performance.push({ ...performance.at(-1), ...progress.at(-1) });
  if (cost === null) for (const point of performance) point.cost_usd = null;
  const thinking = thinkingProgress(progress, actionTimes, thinkingEpisodes);
  const unavailable = {};
  if (usage.length && cost === null) unavailable.cost_usd = 'API price unavailable';
  if (!thinking.length) unavailable.thinking_ms = 'No completed thinking episodes recorded';
  if (!runtime.length) unavailable.weighted_time_ms = 'No runtime history recorded';
  return { progress, performance, thinking, runtime, runtime_kind: timeAxis?.kind, unavailable, coverage: 'Recorded responses, including retries. Unreported usage is excluded.' };
}
