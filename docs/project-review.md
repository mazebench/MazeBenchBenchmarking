# Main World review

The largest confirmed shortcut was a rule shared across the game and its
tools. A player could enter a side corridor and then jump to a different,
disconnected part of the same room. Collision detection alone could never
prevent that shortcut. The other major source of errors was disagreement
between a movement command and the state restored by the search engine.

## Findings and decisions

| Area | What failed | Current behavior |
| --- | --- | --- |
| Connected rooms | A visit acted as a free move to the authored start. | A living player must finish a move on the exact spiral. The starting room counts immediately. A different height, a clone, a fatal entry and an intermediate animation frame cannot unlock a destination. |
| Reset and undo | A reset or late callback could restore the wrong room during an unfinished command. | Reset uses the entry for that visit. A room jump restores its authored board. Undo keeps earned portals and gems. An abandoned command cannot replace the committed state. |
| Search | A compact search state could assign the same depth to distinct orange walls or forget part of a moving body. This produced impossible wins. | Search preserves individual wall depths, hidden buttons and complete occupied cells. Candidate moves are replayed against game physics. |
| Simultaneous motion | Conflicting ramps, temporarily occupied clone cells, falling stacks, and rising gates could create overlaps or motion on the wrong tick. | The engine checks occupied cells and movement dependencies at the relevant tick. Gate and search checks use consistent rules. |
| Saved solutions | A historical visit could be mistaken for proof that its start was unlocked. | Historical movies keep the submitted sequence and warn about locked jumps. Reusing a solution requires a new check against the current layout and rules. |
| Storage | Keeping an animation history for each command made long runs expensive to store and reopen. | New Main World checkpoints use the signed action journal. A portable action export holds commands, versions and a result digest. |

Keep the C++ implementation shared by the native tests, WebAssembly engine
and search tools. The confirmed bugs needed explicit rules for order of
movement, collisions and restored state. A language change would still
require those decisions and could introduce replay differences. The new
cross-checks would also be useful if a future port has a separate objective.

## Verify a room change

The [portal editor](http://localhost:8080/editor/v1/?room=AxA&portals=1)
moves the player and spiral together. Review a room from its intended
entrance and any secondary passage. Then preview the saved starting board.
A valid spiral can still be on the wrong side of a one-way drop.

Use the complete route command after changing levels or physics.

```sh
npm run audit:routes -- --verify path/to/solution.json
```

The check starts in H×I and requires every spiral and gem. It rejects locked
jumps, deaths, cycles, idle commands, moves that do nothing and commands
after the last gem. A push that changes the board while the player stays
put counts as progress here. Benchmark telemetry calls that same input
a blocked movement because the player's coordinates did not change.
The optional all-portal check is stricter than the benchmark's ordinary
100-gem win condition.

The [historical audit](room-route-audit.md) distinguishes entry from
activation and records its inputs. Its diagnostic mode follows a locked jump
to find later problems. Never interpret a count from that mode as a legal score.
The [comparison player](../README.md#compare-solutions-room-by-room) lets you
look at the actual landing, preceding visit, gem and exit on each recording.
It measures moves inside a visit. An efficient final visit can still require
considerable work in a previous one.

## Orange walls and coverage

The [twelve editable wall cases](orange-wall-review.md) document design
decisions that remain open. In particular, compare the timing of a brief ice
contact, a button on a folding wall, and the first release of a held button.
An intended pass through fixed scenery in H×O remains possible. It does
not give a player or box permission to occupy a solid cell.

Run the native tests and browser build with `npm test`. Also use
`npm run lint`, `npm run typecheck`, `npm run test:parity`,
`npm run check:engine-snapshot` and `npm run test:physics:sanitize`.
A focused set is available without running a provider.

```sh
node --test tests/room-portals.test.mjs tests/room-visitation.test.mjs \
  tests/audit-room-routes.test.mjs tests/orange-wall-search.test.mjs \
  tests/play-command-lifecycle.test.mjs tests/replays.test.mjs \
  tests/solution-review.test.mjs tests/review-server.test.mjs \
  tests/benchmark-action-log.test.mjs
```

## Recording and release boundaries

Restart an already running main site with `npm start` before launching
new benchmarks. Existing server processes can serve new static files while
still holding the older launcher and release inventory in memory.
The release builder stages the current engine, play adapter and rules in
the private release. Frozen historical runtime files retain their original
bytes. Existing runs keep their signed versions.

**Download replay → Actions JSON** is the small portable record. Keep the
corresponding release. A run with mid-run level or engine changes also needs
the original revision history. For a resume, keep the signed checkpoint.
The [storage notes](../benchmarking/storage/README.md) describe the distinction
and the offline checker. Provider transcripts, usage logs and workspaces have
independent storage costs. The in-memory history index still grows with the
number of actions.
