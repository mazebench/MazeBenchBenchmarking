# Room routes in the three historical solutions

**301 of 435 room commands returned to an authored start before the player
had ever stopped there.** The strongest evidence is a chain in
`no-code-grid.json` that moves from DxO to FxL with six jumps and just seven
walking commands. Five of those six landings have no local path to the spawn
used by the next jump.

The three files are `mazebench-full-solution-v1` exports beginning in HxI.
They contain no model identity, run signature, engine version or world hash.
They cannot establish an Opus 5.6 attribution. The reference world below
reproduces all 100 distinct gem IDs in each export. All results here refer
to that historical world unless a second revision is named.

## What changes with a portal

A visit requires a living player at the end of a movement command. A portal
also requires the exact authored X, Y and Z on valid fixed support. The
starting position counts at command zero. A jump, fatal arrival, blocked
move or intermediate frame never counts as a walk to the spiral.

| Export | Directional moves | Jumps | Before standing at start | Locked including support | First locked jump |
| --- | ---: | ---: | ---: | ---: | --- |
| `source.json` | 27,962 | 118 | 93 | 93 | 282 · GxH → HxH |
| `code-no-source.json` | 33,082 | 143 | 80 | 84 | 266 · GxH → HxH |
| `no-code-grid.json` | 36,849 | 174 | 128 | 128 | 1,398 · IxE → HxE |

The audit **continues** after a locked jump to expose later route patterns.
Only the prefix up to the first such jump can be evaluated as an uninterrupted
portal-legal run. All later observations are conditional. Command numbers
are one-based and include jumps. Coordinates are zero-based player positions.

- In all three cases the first locked jump was easy to earn. The first two
  exports entered HxH from HxI at command 35. The third entered HxE from HxF
  at 1,065. Each landed at (6,15,0). Walking `URR` reaches (8,14,0).
- The 301 premature jumps targeted 134 distinct rooms across the files. Of
  those commands, 98 came immediately after a physical entry into the same
  room. An extra four jumps in `code-no-source.json` reached starts that had
  already been touched but lacked fixed support. These were GxK at 11,113
  and GxN at 18,426, 18,636 and 32,627.
- A separate error pattern was a jump after a fatal-only entry. Ten such
  commands occurred in `code-no-source.json` and three in `no-code-grid.json`.
  For example, the first file fell from MxN into MxM at 8,129 and jumped to
  MxM at 8,130, then fell into MxL at 8,147 and jumped there at 8,148.
  These commands are already included in the premature count.

## Which arrivals were actually disconnected?

For each destination, the probe examines all surviving physical landings
before the **first** jump to an untouched start. It searches from each actual
board, including pushed objects, mechanisms and permanent gem collection,
using the engine in all four directions. It discards paths that leave the
room. The rows count distinct destinations separately in each file.

| Export | Local walk found | All local searches exhausted | 512-state limit unresolved | No living landing | Total |
| --- | ---: | ---: | ---: | ---: | ---: |
| `source.json` | 20 | 42 | 13 | 0 | 75 |
| `code-no-source.json` | 28 | 21 | 3 | 10 | 62 |
| `no-code-grid.json` | 45 | 31 | 11 | 3 | 90 |
| **Total** | **93** | **94** | **27** | **13** | **227** |

The 94 exhausted cases involve **63 distinct rooms**. An exhausted search
rules out an in-room walk from the observed landings. A different entrance
or leaving and re-entering might work. A limit means the search stopped
early. Keep these alternatives in mind when placing a spiral.

### Six rooms worth reviewing first

Each row had an exhausted local search in **every** export. All three files
collected the MxA, OxD and PxN gems following their jumps. IxM shows the
other risk. All three collected its gem on the entry side, then used the
jump to continue along a different branch.

| Room | Recorded approach and landing | Old start | Local states |
| --- | --- | --- | ---: |
| AxB | AxA or BxB · (14 or 15,0,1) | (5,1,0) | 2 |
| ExA | FxA · (15,2,1) | (14,13,0) | 23 |
| IxM | JxM · (15,13,1) | (7,1,1) | 49 |
| MxA | NxA · (15,12,1) | (15,5,1) | 7 |
| OxD | OxE · (12,15,1) | (0,13,0) | 6 |
| PxN | PxO · (1 or 2,15,1) | (6,15,1) | 2 |

For example, `source.json` entered IxM at 10,246 and collected its gem at
10,261. Jump 12,459 changed branches. The player entered IxL at (7,15,1)
and immediately jumped to (14,9,0) at 12,462. The IxL landing had only
12 local states. In OxD, all three traces took 96 to 106 further commands
to reach the gem after the jump.

### Two reverse chains and the forward paths

In `no-code-grid.json`, each row starts with a walk across a seam. The next
command jumps within that very room.

| Jump | From → room | Physical landing | Jump destination | Local search | Walk to next room |
| ---: | --- | --- | --- | --- | --- |
| 10,561 | DxN → DxO | (11,0,1) | (14,15,0) | 1 state exhausted | `RR` |
| 10,564 | DxO → ExO | (0,15,0) | (3,0,5) | limit | `U` |
| 10,566 | ExO → ExN | (3,15,5) | (15,11,1) | 2 states exhausted | `R` |
| 10,568 | ExN → FxN | (0,11,1) | (3,0,3) | 2 states exhausted | `U` |
| 10,570 | FxN → FxM | (3,15,3) | (3,0,6) | 5 states exhausted | `RU` |
| 10,573 | FxM → FxL | (10,15,0) | (0,15,3) | 5 states exhausted | Gem at 10,737 |

In the other direction, `source.json` reached FxL from ExL at 4,628. Its
landing was one `D` from the spiral. The observed FxL → FxM landing was one
`L` from that spiral. FxM → FxN, FxN → ExN and ExN → ExO landed directly
at their respective starts. Moving the portals onto the isolated reverse
landings would reopen the shortcut.

A second chain in `no-code-grid.json` used jumps 15,690, 15,693, 15,696,
15,698 and 15,702 through MxH → NxH → NxG → MxG → MxF. Their incoming
components contained 2, 41, 4, 203 and 6 states respectively. In
`source.json`, jumps 12,634, 12,637 and 12,640 followed the same first three
rooms, then turned east toward OxG. In `code-no-source.json` the approach
from MxE reached MxF one `RD` from its start. MxF → MxG was one `DD` away,
MxG → NxG landed on the spiral, NxG → NxH was `RD` away, and the upper
NxH → MxH entrance at 10,113 was one `L` away.

### Keep the high walkway through IxB

All three files entered IxC from JxC at (15,8,3). They turned left after
four Up moves and later jumped to IxB’s high start. A physical alternative
exists. Continue straight for **12 Up moves total, then Right**. Move six
stops at IxB (15,14,3), and the final Right reaches JxB (0,2,3). From the
historical IxC start at (10,0,1), `RRRUUUUUUUUR` reaches the same destination
using the two ramps. This is a useful regression route for the upper passage.

### Separate geometry and support issues

- The old GxO, GxN and HxM starts stood on moving orange structures, and
  GxK used a weightless box. When choosing a fixed neighbor, check the high
  GxO → GxN route separately from the return near HxN. In `source.json`,
  GxN was entered at (12,15,6) at 6,241. Its gem was collected at 6,332,
  then a jump to (15,13,1) led toward the HxM gem at 6,407.
- Revision `63cf8e5` already closes an OxG wall gap at (15,11,0). On that
  revision the first blocked move in `source.json` is 12,797. The historical
  next move crossed into PxG. Replaying the edited world yields only 99
  gems, missing PxG. In `no-code-grid.json`, 20,932 and 20,933 are blocked,
  followed by jumps to PxG at 20,934 and 20,936 without a living landing.
  Its diagnostic replay can still reach 100 gems only because it follows
  the submitted jumps. The `code-no-source.json` route enters PxG from PxH.

## Checks on the edited world

The following results use **the initial eleven edits** before the subsequent
placement review. The world and engine hashes are at the end of this file.
One continuous route from HxI earned all 256 spirals and 100 gems with
38,389 moves and 165 earned jumps. It stopped on the last gem. There were
no deaths, cycles, inactive commands or moves that left the board unchanged.
Each row below also has a separate local check starting from a fresh board.

| Room | Physical arrival | Walk to spiral | Verified after reset |
| --- | --- | --- | --- |
| CxG | BxG · (0,3,3) | `RD` | Gem in 87 moves, then BxG |
| CxH | BxH · (0,8,2) | `UR` | CxI in 165 moves |
| IxB | HxB · (0,8,0) | `R` | Gem in 195 moves |
| IxC | IxB · (4,0,0) | `D` | HxC in 102 moves |
| DxO | ExO · (15,2,1) | `L` | Gem in 29 moves |
| HxP | GxP · (0,9,0) | `R` | Gem in 38 moves |
| IxP | HxP · (0,1,0) | `R` | Gem in 53 moves |
| GxK | OxK · (6,7,3) after momentum | `LLUUU` | FxK in 52 moves |
| HxM | HxN · (4,15,4) | `UR` | HxN at a different height in 296 moves |
| GxN | HxN · (15,13,1) | Lands on spiral | GxO in 51 moves |
| GxO | GxN · (15,0,2) | Lands on spiral | Gem in 130 moves |

Three passages in [the regression tests](../tests/audit-room-routes.test.mjs)
protect the distinction between passage and entry. The 47-command tree path
from DxF reaches DxH without unlocking CxG or CxH. The high ice path from JxC
reaches JxB without unlocking either Ix room. On the upper GxP route, the
player crosses HxP and IxP without earning either spiral. Separate approaches
reach each puzzle entrance.

GxK illustrates why a fresh reset matters. A player pushes boxes on the
way to the spiral. A return restores the boxes, so continuing with an old
suffix can fail. This reset route reaches FxK on the new board.

```text
LLDDDDDDDRRRRULDRRUUUUUURRRRULUURRRDDDDDDDDLLLLLLLLL
```

The old exports face the same first locked jumps on this layout. If the
audit follows their commands through the changed starts and physics, it sees
the following results. These counts measure replay drift and say nothing
about the number of gems a fresh solution can collect.

| Export | Locked jumps | Gems on the edited world |
| --- | ---: | ---: |
| `source.json` | 96 | 89 |
| `code-no-source.json` | 82 | 94 |
| `no-code-grid.json` | 131 | 96 |

Version pinning matters even with the same room files. For example,
`source.json` command 26,772 moves up in MxI from (12,10,0). Earlier physics
ended that move at (12,7,1). The edited-world engine below ends it at
(12,10,0), so the next moves miss the MxJ gem at (5,5,1). The approach
from `code-no-source.json` through MxI (15,9,1) still reaches that gem.

## Check local walks

The room guide lists each observed entrance separately. Select a room and
choose its spiral or an incoming tile. **Include approach** replays the
walk from an authored spiral through the doorway, including any objects
that cross with the player. A gem on that doorway costs zero local moves.
The approach still takes time. A list of independently verified paths
does not establish that the player can unlock their starting spirals in
one game. Use the full-run check for that.

To test a room again after a save, pass the previous room-paths JSON as
input. The checker runs the commands with the current engine and levels.
It rebuilds every landing from its approach. It compares exact exit
coordinates, gem locations and spiral activation. It also reports the first
blocked input, death or unexpected crossing for each failed walk.

```sh
node scripts/verify-room-paths.mjs --input room-paths.json \
  --room GxO --room MxA --strict --output after-edit.json
```

Omit the room filters to check the full index. Choose a new output file
each time. The input stays intact. With `--strict`, a rejection returns a
nonzero exit status after writing the results. A deliberate shortcut fix can
produce a rejection. The report's entry and route indices start at zero,
matching the guide URL. Move offsets start at one. An approach failure
applies to the entire entrance.

For a new index, supply a JSON object keyed by room. Each entry contains a
list of walks in UDLR notation. This example tests leaving the GxO spiral,
then returning through the same doorway.

```json
{
  "GxO": [
    { "routes": ["U"] },
    { "start": "GxO", "approach": "UD", "from": "GxN", "player": [15, 0, 2], "routes": ["U"] }
  ]
}
```

The checker keeps the shortest observed prefix to each pickup, spiral and
exact exit. A zero-route landing means no onward walk was supplied or
verified. Keep longer intended examples in the original input if you want
to exercise them again. Load the resulting index with `--paths after-edit.json`
when starting the [comparison player](../README.md#compare-solutions-room-by-room)
on the same levels and engine.

## Reproduce the audit

Run from the repository root with Node 22.13 or newer. The script reads the
exports and executes their commands in memory. It never imports them into
browser storage, writes to a run or modifies the checkout.

```sh
baseline=$(mktemp -d)
git archive 6e71b91 -- level-data/v2/main-world apps/web/public/physics/voxel_physics.wasm |
  tar -x -C "$baseline"
node scripts/audit-room-routes.mjs \
  --world "$baseline/level-data/v2/main-world" \
  --wasm "$baseline/apps/web/public/physics/voxel_physics.wasm" \
  --probe-jumps --probe HxH --probe HxE --probe DxO --probe ExO --probe ExN \
  --probe FxN --probe FxM --probe FxL --probe MxH --probe NxH --probe NxG \
  --probe MxG --probe MxF --probe OxD --probe IxL --probe IxM --json \
  ~/Downloads/{source,code-no-source,no-code-grid}.json > "$baseline/routes.jsonl"
```

Omit `--json` for a readable report. Omit the probes for a fast replay.
Substitute `63cf8e5` in the archive command for the wall comparison, or omit
both `--world` and `--wasm` to check the working tree. The script uses the
current connected-room adapter and portal rules with the selected data and
physics bytes.

Each JSON line represents one input. `approaches` lists rooms in each search
category. In `rooms.IxB`, for example, inspect `firstLanding`, `firstStart`,
`firstPortal`, `firstDeath`, `gems` and `walks`. Each walk records the command
number, source room, entry kind, landing, UDLR moves and stops. A final move
that leaves the room records its destination coordinates. The receiving walk
records the same command number and any intermediate room crossings in
`trace`. Each requested search records a `startRoute` with the state count
and a move sequence when found. The output contains no physics frames.

The reference SHA-256 values below distinguish these inputs from edited
copies. The audit hashes each world file name, a zero byte, the file contents
and another zero byte, beginning with `world.json` and following manifest order.

| Input | SHA-256 |
| --- | --- |
| World at `6e71b91` | `03c1cd36cc5e0171edcbc9c1aa6300ea5ce381e78dda11e6d7df47e988b977b8` |
| World at `63cf8e5` | `800f2b97e6af3c6c8c3a2684a31d9102c8a4b53b48666970e6a4513427d92182` |
| Physics WASM in both | `b5f9c9e05739e45128fe161898fd304a62cbc4788c01f2b537bbdf5c2f413861` |
| Edited world checked above | `1e64c0c1e6a8efe1104f9cacfa41f1a0b1bdf5598bf8524dfb39d3e62481fe9b` |
| Physics WASM for the edited world | `8dafd696c9df504582f7ba8b607cde241d7e3d2555dfdb0ddb1f99e796833a99` |
| `source.json` | `cb00a383fc679ad9dc917d30da63bc35d4ad90645ea487dd157d031457e5f021` |
| `code-no-source.json` | `14dac6a668ab78d972c177e73dbca15b443ceb9a5214c9873b1ce048002a9ce4` |
| `no-code-grid.json` | `391e2b367e9318cc0361004c3a020c749f2f9e6d449ff29a745caf6528412ad2` |
