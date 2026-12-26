# Incremental benchmark checkpoints

New MazeBench ASCII, vision, Ice Maze and Slotski launches use `incremental-v1`.
Legacy runs remain readable. Changing a frozen existing run requires the
operator migration in `scripts/migrate-incremental-storage.mjs` and an exact
before/after source-hash plan.

A journal generation contains an immutable baseline and a JSONL stream of
authenticated changes. Records form an HMAC chain. A signed `checkpoint.json`
identifies the committed byte prefix and carries the current compact summary
and display. The writer syncs the journal and any new artifacts before atomically
publishing the checkpoint. An interrupted, uncommitted suffix is ignored and
truncated by the next writer. Old committed bytes are never edited.

`game-state.json`, `summary.json`, and `display.json` are stable format markers,
not full JSON exports. Use `readCheckpointJson(directory, filename)` to read
these projections. Use runtime `open()`/`apply()` for mutations. Do not edit or
re-sign marker files using old one-off repair scripts. Historical operator
scripts need adaptation to the journal format before use on migrated runs.
Backups retain the complete original legacy checkpoint for recovery.

Each ordinary move validates the signed head and append boundary. Immutable
baseline hashes are cached against file identity, size and timestamps.
Reopening the runtime authenticates and reconstructs the full committed
history. A changed log with an unchanged head is revalidated. Older saved
animations retain their per-frame and index authentication.

The in-memory runtime owns one writer. A writer whose expected head differs
from the signed on-disk head fails and must reopen. Concurrent *agent* writers
are never supported; the supervisor remains responsible for one active agent
per run. The stale-writer check is an additional guard, not a distributed lock.

State-delta journals retain their append/pop behavior and support
non-advancing operator saves. The record limit is 32 MiB. Bulk rewrites
require a new baseline generation through an audited operator tool.

The run API accepts a `history_cursor`; subsequent responses include only new
actions, positions and novelty flags. Epoch changes or shortened histories
force a full response. Event-feed reads scan backwards with an 8 MB bound.
Older MCP observations list the most recent 100 moves and a paged history
index. The v1.2 agent can request only the latest submission and its frames.
The operator retains access to the full history.

## New Main World runs

Starting with the first accepted action, the signed head carries
`encoding: "actions-v1"`. Each row records one normalized command. The first
row of a submission also records the exact input, even if a later command
fails or the process stops. This keeps the last submission available to
`maze_observe` after a restart. A redundant save checks the head and leaves
the history unchanged. The signed inventory pins the engine and level files.

Each row includes the outcome, timing, camera, state and novelty hashes,
traversed cells and changes to the board, reset state and durable progress.
These let a run resume, undo and seek without simulating all earlier moves.
Large object edits and changed layouts use compressed data. The runtime
retains one animation in memory and reconstructs others using the pinned
engine, room revision and prior state. It checks the resulting state hash,
camera and frame count. There are no per-action PNGs, frame lists, duplicate
summaries or full undo stacks on disk.

When the replay viewer opens a long run, it authenticates the action
stream, builds an in-memory index and requests 128 moves at a time. This
works for both ASCII and Vision. A late seek can start inside the history
even if its first move is an undo that crosses a room boundary.

In one 10,000-action offline test the signed journal was 5.86 MB. Encoding
an existing 179,510-action history in memory projected 137 MB for the
journal, down from 2.09 GB. Actual sizes vary by run. Provider
conversations, usage logs and workspace files have independent costs.
Existing installations and their run directories remain unchanged.

## Actions JSON

Choose **Download replay → Actions JSON** in a versioned Main World run.
The read-only playback route is
`GET /api/benchmark/playback/runs/<run-id>/actions`. It checks the signed
installation and committed history before exporting. The JSON includes
the exact release identifier, engine, world and runtime hashes, protocol,
starting room and camera, normalized commands in execution order, final
room and score. A digest covers the version identifiers, starting
conditions and every command and resulting state hash.
It omits rejected inputs, unexecuted suffixes, provider logs and private
paths. A 179,510-action example produced a 1.33 MB download.

Verify the file locally using the original installed release. This requires
no inference or provider connection. The verifier simulates every move and
can take several minutes for large runs.

```sh
node scripts/replay-benchmark-actions.mjs /path/to/run-actions.json
```

For a historical run with signed room revisions or recorded engine repairs,
supply its original run directory as the second argument. Verification
fails if the installation, revisions or replay result differ. The verifier
never substitutes the current authored world. An export is an unsigned
replay input. Preserve the full signed run and its original installation
for resuming, auditing, rendering old observations or proving provenance.

## Long Codex ASCII runs

The MazeBench MCP process authenticates and rebuilds the undo history before
it answers the initial handshake. Its heap is independent of the dashboard
server's heap. For the matching v1 Main World launcher, the release owner
sets an 8192 MiB Node old-space limit and allows 300 seconds for startup
through `benchmarking/codex-mcp-resources.mjs`. Both settings take effect on
the next Codex turn or normal resume. Reopening still scales with history size.

If a sequence loses its transport, the last command may have committed only
some of its moves. Resume the existing thread from the signed checkpoint
and let it observe the current board before deciding what to do next.
Replaying the entire interrupted sequence can duplicate moves.

## Recovering a rejected Claude usage report

The normal Resume path uses `benchmarking/recover-claude-usage-report.mjs`
when only the final aggregate model-usage report failed validation. It rechecks
every recorded response and tool boundary and authenticates the pinned runtime
and checkpoint. Actual wrong-model responses, forbidden tools, unfinished tool
execution, or earlier unacknowledged violations are refused by this recovery.
An unvisited-room rejection may be retained when the matching provider request,
error result, and complete MCP activity pair prove that no action occurred.
Other failed or unfinished tool executions remain blocked. The entire committed
incremental journal is authenticated before applying the recovery.

Aggregate billing counters do not identify an offending gameplay action. Never
roll back game progress solely because an older cost-state lists another model.
The previous accounting-based rollback adapter is not used by Resume.

Usage-only recovery preserves the signed checkpoint and every action, frame,
gem, room, undo snapshot, and provider log byte. It archives the original
conversation and removes only a matching final synthetic API-error message,
when present. The usage discrepancy stays in the provider log and audit record;
its origin is not inferred or relabelled. The original model, conversation ID,
prompt, engine, and world remain unchanged. The admission flag is archived only
after verification. Explicit Resume and automatic recovery use the same path.

Verification lives in `tests/benchmark-journal*.test.mjs`, the normal benchmark
security/animation suites, and the real Codex/Claude offline transport tests.
No API inference is required to run those tests.

## Recovering Antigravity startup failures

Antigravity zero-work startup failures are recovered by
`benchmarking/recover-antigravity-startup.mjs`. A network/eligibility or timed-out
authentication check may emit a single error result before initialization;
older immutable runners incorrectly flag that as model activity. The same audit
also accepts the exact startup error `context canceled`. Recovery
requires exactly one event in that attempt, no conversation, response, turns,
duration or token usage, and no subsequent MCP activity. It verifies the pinned
runtime and checkpoint, archives the flag and lifecycle metadata, and resumes
the original conversation without changing any game history. Actual pre-init
model/tool activity remains blocked. Explicit and automatic Resume share this
audited path. Repeated startup cancellations and ambiguous authentication
failures have bounded retries.

## Recovering rejected Antigravity tool calls

`benchmarking/recover-antigravity-rejected-call.mjs` handles narrowly recognized
provider schema rejections before MCP execution, including a missing `ToolName`
on a fixed MazeBench action. It audits the initialized final attempt, the exact
request/error pair, absence of subsequent MCP activity, and the original signed
provider policy, runtime and checkpoint. Both historical Antigravity policies
are supported without upgrading a run. The malformed call remains in the audit
history; recovery archives only the false admission flag and resumes the same
conversation with every recorded action preserved. Ambiguous errors, executed
calls and earlier boundary violations remain blocked.

## Live editor updates

`next-entry-v1` gives main-world runs a signed private baseline and immutable
room revision snapshots under `world-updates/`. The editor publishes only valid
room payloads. Each game action pins the published world revision and the
before/after authored room revisions. Current rooms and stored undo/reset
states retain their original revision. Fresh physical entry and explicit room
commands pick up updates. A room command creates the authored starting board
and player position, including when targeting the current room; it never uses
a saved physical entry as the spawn.

The world manifest and executable assets still use the frozen runtime checks.
Editing source room JSON directly changes Play/editor data but does not publish
an approval to a run. Saving that room in the editor publishes it. The publisher
uses atomic heads and preserves old snapshots. An unsuccessful editor save may
leave a new authored source file with the run still safely using its last
approved revision; saving again retries publication. Runs never receive raw
room snapshots, update files, or additional capabilities through MCP.

Pause an existing run before the one-time exact-hash migration in
`scripts/enable-live-world-updates.mjs`. That migration leaves its checkpoint
byte-identical. Subsequent editor room saves require no run pause or restart.

## Heatmap traversal telemetry

MazeBench ASCII and vision actions record `traversedPositions` with the exact
intermediate world `(x,y)` cells from the engine animation. The existing
`positions` array remains one final position per action (plus the initial
position), so replay, novelty, and rollback indexes do not change. Heatmaps and
`unique_cells` include both endpoints and intermediate visits. Stationary ticks
and vertical movement in the same cell are collapsed; returning to a cell
counts another visit. The synthetic cycle rollback frame is not a physical
path. Undo, reset, camera changes, and room commands never interpolate paths.

Traversal data is authenticated inside the action journal and exposed in the
operator summary only, not MCP action/observation/history responses. Saves
process only each new action's path, without rescanning old animations. Existing
actions without this field keep their known endpoints; do not guess historical
paths from perspective ASCII or replay them using a different engine/layout.
The heatmap's visit-count tooltip reports the number of actions with path data.
