# MazeBench v1.2

The protocol version describes the information and tools available to the agent.
The separate engine and world version identifies the puzzle implementation and
levels. Keep both when comparing results. Existing installations resume on their
original protocol.

Launch new runs through the benchmark UI or the release owner on port 8090.
The HTTP route stays `POST /api/benchmark/v1/runs`. Set `protocol_version` to
`v1.2` and choose a `coding_mode`.

| Mode | Request value | Extra tool |
| --- | --- | --- |
| No Tools | `off` | None |
| Python Only | `python` | `python_exec` in the existing macOS Python sandbox |
| Any Coding | `any` | `code_exec` in the pinned local Docker toolchain |
| Notes Only | `notes` | `maze_notes` with list, read and append in a private notebook |

All four use the provider's restricted game transport. Prime uses direct
inference for all four and requires a model supporting direct tools. The
provider's historical executor stays disabled. In raw records use
`protocol_version` and `tool_mode` for v1.2 comparisons. The old
`tools_enabled` and `coding_mode` fields in those files describe the underlying
provider transport. The HTTP and library views use the selected condition.

MazeBench requests up to 128,000 output tokens per Claude Code response in
both ASCII and Vision. The release owner also applies this setting when
resuming older runs without changing their signed installations. The model
may enforce a lower limit. Claude Code's usage summary can display its built-in
32,000 default even when the request sends `max_tokens: 128000`.

## Gemini Vision images

New Antigravity Vision runs receive a short absolute path for `view_file`.
Each run starts at `board-0.png` and increments the number for every PNG,
including replays and repeated observations. The counter survives a resume.
The next action submission removes the previous submission's images.
The viewer can read only the run's PNG directory. A signed index in the
run's private sandbox stores the counter and SHA-256 digests for the currently
available boards. The activity log records the filename and digest.
When Antigravity requests an expired board, the CLI reports that the file
is missing and the turn continues. A successful read of an expired board,
an altered image, or a path outside this run still invalidates the run.
For pinned numbered viewers that stop on a missing board, recovery checks
the signed index, issuance log, and matching failed requests before resuming
the same conversation at its verified checkpoint.

Claude and GPT receive images directly. Existing runs keep their original
signed viewer and delivery settings.

## Notebook and workspace files

New Notes Only runs encourage frequent note taking. Calling `maze_notes` with
`{"operation":"append","text":"Try the west exit"}` creates a numbered file
such as `notebook/roomHxI/note-1.txt` in the current room. Another append
creates `note-2.txt`. Ice Maze and Slotski default to `misc`. Pass a folder
as `path` to choose where a numbered note goes, or `misc/solutions.txt`
to add a line to a named file. Each file holds up to 64 KiB of UTF-8 text.
Notes cannot be replaced or deleted.

Use `{"operation":"list"}` for populated folders, add `"path":"roomHxI"`
to list that folder, then read with
`{"operation":"read","path":"roomHxI/note-1.txt"}`. A read without a path
opens the latest numbered note in the default folder. Paths are relative
to `notebook/`. Folders come only from the agent's own notes.

Open the run's **Notebook** tab to browse notes, or **Files** for Python
and Any Coding workspaces. These views are read-only. Older installations
retain their original tools and can still display a single `notes.txt`.

## Observation contract

- `maze_observe({})`, `maze_action` and `maze_sequence` return a projected grid or
  a PNG. New Main World runs include one JSON text block before the current
  board in all four tool modes, for example
  `{"room":"HxI","gems_collected":"0/100","dead":false,"portal_unlocked":true}`.
  The count covers the whole world. The flags describe the current player
  and whether the current room accepts a `room` command. End a move alive
  on the violet spiral (◎ in ASCII) to unlock its exact start tile. A
  physical crossing by itself only counts toward rooms visited.
  Ice Maze and Slotski keep their grid-only responses. The restricted
  Antigravity image viewer uses a temporary PNG reference.
- `maze_observe({"submission":true})` returns only the last submitted commands.
- `maze_observe({"step":2})` returns the board after the second action in that
  submission. Add `"frame":0` for the board immediately before it, or a positive
  frame index for an animation frame. Replays return only the requested
  projection. A single action also replaces the window.
- The first accepted action authenticates the submission. Following actions
  extend the same signed history. A rejected request leaves the window intact.
  Agent tools cannot read operator records or retrieve prior submissions after
  advancing. The provider conversation still contains previously delivered
  material. Agents may also keep their own notes or code in modes that permit it.
- Full actions, metrics, replays, scores and heatmaps remain available to the
  operator. Single-action Slotski excludes the sequence tool.

## Release and verification

`install.mjs` builds the per-mode adapters in the new content-addressed release.
It verifies the expected syntax hooks for each provider and aborts if they
change. The separate installations keep a single immutable tool catalog across
worker restarts. Leave signed historical sources and existing installations
untouched.

Run `node --test tests/benchmark-protocol-v12.test.mjs` for the projection,
resume, provider catalog and tool isolation checks. The PNG test requires
Chrome. Python isolation requires macOS and Any Coding requires the existing
Docker image built by `npm run setup:code-sandbox`.

## Vision and disk usage

The Vision renderer uses a 1024 × 1024 PNG at device scale 1. It frames the
current room, starts at a 45° pitch, and supports four headings and five
pitch settings. Each successful action or sequence returns the final view.
The model can request intermediate frames of the latest submission.

New Main World installations record accepted actions, the original input
once per submission, score and path data, and the small state changes
needed for undo and seeking. The signed manifest pins the engine and levels.
The runtime regenerates historical animation frames, grids, colors and Vision
scenes on demand. It checks the recorded state hash and frame count before
returning reconstructed frames. The initial snapshot and current display stay
available. Ice Maze and Slotski compress their small grids and palette together.

In the run replay, choose **Download replay → Actions JSON** to save only
the accepted commands, starting conditions, version identifiers and expected
result. This works for older versioned Main World runs too. See the
[storage guide](../storage/README.md#actions-json) for offline verification.

Use the run's installed `benchmarking/v1/checkpoint-json.mjs` to read the full
game state, including undo boards. Use the normal operator APIs for historical
records and displays. Summary and current display readers work as before.
Keep the entire journal, signed head, initial records and pinned release with
each run. Older installations still need their own records and display files.

Supported event writers store byte counts and SHA-256 digests for duplicate
successful game responses in the run logs. The transport, provider's own
conversation files, and operator analytics are separate. Disk use still
grows with actions, board changes, generated text and workspace files.

## Automatic Codex Vision recovery

When Codex stops on a resource request, the operator checks the signed game
state and the original session before retrying. It can discard an unfinished
empty discovery request or a final resource request that the CLI rejected
because the MCP server was unknown. In the latter case, the call ID, thread,
timestamps, exact error and last completed action must agree. A successful
read, another violation or ambiguous execution still stops the run.

Recovery preserves the agent event log, all game actions and the original
thread. The normal resume path verifies the run again. Pause and Stop cancel
automatic retries. Retries are limited to five without progress and twenty
per hour. Each recovery has an audit under `repairs/resource-probe-*/`.
For a session over 16 MiB, the backup contains just the discarded suffix.
The first `session_bytes_after` bytes of the thread followed by
`session.suffix.jsonl` reproduce the original session. Verify the result
against `session_before_sha256` in the audit.
