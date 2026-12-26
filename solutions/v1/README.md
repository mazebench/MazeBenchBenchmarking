# Solutions

Open [Solutions](http://localhost:8080/solutions/v1/) from the main navigation.
Start the site with `node server.mjs` from the repository root if needed.

## Starting and exploring

- Choose H×I to prove a route from the usual game start. Each other starting
  room has a separate local solution that proves reachability from that room.
  The picker shows room previews, player starts and gem counts. Search for
  coordinates such as `HxI` or filter to rooms with saved moves. Reloading
  restores the last selected starting room.
- Move with the arrow keys or movement pad. You can also paste world-direction
  UDLR into **Move sequence**.
- Green rooms on the map are **visited**. Select one to inspect it. Gold
  diamonds mark remaining gems and white dots mark collected gems. Hover or
  select a room for the counts.
- Purple rooms have an **unlocked portal**. The spiral marks the authored
  player start on a fixed surface. A move must finish alive on that tile at
  exactly its height. Passing through a room in a slide, falling into it or
  walking under its spiral grants no teleport. A valid starting portal unlocks
  immediately.
- **Find portal** plans a walk from your current position to the spiral in
  the inspected room. You can also tap a tile or use **Find next gem**. If
  needed, adjust X, Y and height and search again. An empty height accepts
  any height. The portal search always uses the marked height.
- **Search time** defaults to one minute and offers up to an hour or **No
  time limit**. Cancel stops a search without changing your moves. A time or
  memory limit leaves reachability unresolved.

## Returning to a room

**Teleport** returns to the unlocked spiral and restores the room’s original
blocks and mechanisms. **Resume entrance** restores the board after an actual
crossing, including blocks pushed on the way in. Both keep collected gems
removed. An entrance can remain available even when the portal is locked.
Use **Setup** to see the moves that recreate that entrance.

Runs save automatically when you reach a gem, unlock a portal, cross a room
boundary or complete a planned route. Only portals and settled entrances are
selectable spawn points. **Saved runs** offers replay and move copying.

**Undo** (Z or ⌘/Ctrl+Z) removes one move from the active draft or the newest
run, including moves in generated routes and room crossings. It restores the
board and gem ledger and removes any portal earned only by that move.
Earlier branches stay intact. Resuming a branch starts a new editing session.

**Remove solution & restart** asks for confirmation, stops ongoing verification,
removes the solution for the selected starting room and reopens the picker.
Other starting rooms and earlier versions stay saved.

## Verification and storage

**Full solution** combines runs into one sequence from the chosen start. The
commands are `up`, `down`, `left`, `right` and `room HxI` with the appropriate
destination. The compiler replays every portal activation, crossing and gem
collection. It expands an entrance into setup moves from a portal, then checks
that those moves reproduce the saved board. It can defer runs until their
starting portal unlocks. A failed run grants no progress. Unresolved runs
appear in `blockedRuns`. A `complete` solution includes all saved runs, even if
there are still gems in the world.

Progress saves automatically in this browser using IndexedDB. **Export routes**
includes the run collection, spawn setups, reachability evidence and verified
`fullSolution`. Both the export and its standalone `fullSolution` carry the
engine WASM SHA-256, the world and engine fingerprint and the portal rule.
The fingerprint includes the actual room objects, portal positions, block
properties, engine version and room command rule.

**Earlier saves** appears when this browser has projects from other versions.
Choose **Download original** for an untouched copy or **Recheck** to import
under the current rules. **Import JSON** opens the file’s starting room.
Older files without a starting room use H×I. A confirmation appears before
replacing existing moves in that room.

When geometry, physics or portal rules change, choose **Import and recheck**
to replay the moves with the current engine and rebuild progress. Invalid
actions and unavailable spawns are skipped with a warning. Replay continues
from the last valid board. A fatal import error leaves the active project
unchanged. The original files and older browser saves stay intact.

For analysis of historical command exports, see the
[room route audit](../../docs/room-route-audit.md).

## Search implementation

Search and replay run in a worker. The canonical engine and
`ConnectedWorldSessionV1` decide every move, including slopes, ice, punchers,
room-local orange circuits and reset-on-entry geometry. Stored verification
flags never grant access. Reachability is rebuilt from replayed actions.

A weighted A* search proposes routes for gems, exact coordinates and room
boundaries. Room jobs are keyed by the entrance state and gem ledger. The
native solver uploads the board once per search. Blocked exits resume the
same frontier so alternative board states remain available. Connected-room
physics checks every proposal. Routes can have shorter alternatives.

Build the separate Solutions accelerator with
`sh scripts/build-editor-solver-v1.sh solutions`. It uses the editor search
source and growing compact-state storage up to the native memory limit.
A bounded connected-state fallback handles unsupported rooms and unusual
seams with a smaller JavaScript state budget and up to one second of reserved
time.

Run focused checks from the repository root.

```sh
node --test tests/solutions-*.test.mjs tests/room-visitation.test.mjs tests/audit-room-routes.test.mjs
```
