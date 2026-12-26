# Orange wall review

Open [Orange walls → Wall review](http://localhost:8080/unit-tests/?folder=orange-wall-review)
with `npm start` running. Each of the twelve editable cases uses one
Up command. Step through the intermediate frames to see when each change occurs.
The expected frames were authored by hand. The suite checks all four rotations.

## Rules worth deciding

| Start with these cases | Current behavior | Design question |
| --- | --- | --- |
| [Lower gem](../project-data/tests/orange-review-low-gem.json) and [upper gem](../project-data/tests/orange-review-high-gem.json) | The player steps onto a flat wall, then rides up. Only the upper gem disappears. | Should passing through a gem count, or only ending the command there? |
| [Joined ramp](../project-data/tests/orange-review-joined.json) and [diagonal ramp](../project-data/tests/orange-review-diagonal.json) | A trapped crate stops a face-connected ramp. A ramp touching only along an edge rises. | Should a jam stop the whole structure or just that column? |
| [Two actors](../project-data/tests/orange-review-two-actors.json) and [two faces](../project-data/tests/orange-review-two-faces.json) | Each occupied button adds one row of retraction, even when the same player covers two buttons in one cell. | Should pressure count buttons, occupants, or occupied cells? |
| [Ice](../project-data/tests/orange-review-ice.json) | Crossing a button briefly lowers the wall one tick later, even after the skater leaves. | Should a passing actor trigger a pulse? |
| [Fold](../project-data/tests/orange-review-fold.json) and [unfold](../project-data/tests/orange-review-unfold.json) | A mounted side button follows the wall, becomes inactive in the floor, and reappears facing the same way. | Is the loss of pressure clear when the button disappears? |
| [Gap](../project-data/tests/orange-review-gap.json) and [wide load](../project-data/tests/orange-review-wide-load.json) | A wall flush with the floor stops blocking movement. Over a gap it stays solid. A load spanning two columns moves just once. | Is it easy to tell where the player can stand? |
| [First release](../project-data/tests/orange-review-first-release.json) | The player starts on a button. The lower row rises when the button is released. The upper row and crate already sit at their raised heights. | Should an initially held button instead start every row fully retracted? |

HxO has a useful example at (12, 1, 2). Fixed stone sits between two
orange sections of the same column. The wall can retract into that stone.
The stone can still block the return trip. This rule lets the rest of a
connected wall lower when a section passes through scenery.

## Correctness checks

The raised position of each wall voxel is fixed. A first release previously
shifted the upper row and its rider permanently upward. Wall fixtures now also
respect room boundaries. A jam belongs to the current command, and resetting
before a cycle rolls back cannot restore an abandoned room over the next one.

The [exhaustive search comparison](../engine/tests/search-oracle.test.mjs)
puts a gem over a free platform and traps a crate above a second platform.
Leaving the corner button raises the gem platform before the player can reach
it. Search previously copied the first wall's depth to every wall, inventing a
two-step win in one input order. Search now remembers individual depths, the
hidden state of buttons and every cell of a wide player. The [solver checks](../tests/orange-wall-search.test.mjs)
also exercise reused searches, slope ordering and saved room exits.

## Why some old walks change

Some historical moves put two solids in the same cell for a single tick.
They could separate by the end of the command. The [movement tests](../engine/tests/actor-collisions.test.mjs)
now check every frame as well as the final state. They include these small
reproductions of problems found while replaying routes.

| Rooms | What went wrong | Current result |
| --- | --- | --- |
| MxI, AxB, PxL | Climbing under a long box put the player inside its trailing cell. | The push stops if the box still occupies the landing. |
| PxL | A container climbed the ramp but left its passenger embedded in the floor of the container when its next step was blocked. | The passenger follows the step the container already took. |
| PxP | A clone turning back on a ramp could end inside the player. | It can turn back only if the player can move clear. |
| JxA | A tall crate caught a falling beam with its bottom cell and entered the same beam with its upper cell. | The crate stops and the beam can fall. |
| AxP | Two ramps pushed the upper staircase in opposite directions. Reversing the order of the room objects reversed the result. | The staircase moves with its carrier and the conflicting turns cancel. |
| CxF, CxG | Walking over a box raised a red gate inside that box. A second actor could also raise a gate through the first. | Occupied plates stay down. An adjacent empty gate can still rise and support the next step. |

Two distinctions matter for level design. A wide body stops when different
feet try to redirect it in different directions. One redirect still works.
Pushing a movable ramp can send its rider downhill in PxM. Pushing an
unrelated crate no longer starts a slide under a distant clone in PxP.

The [play tests](../tests/play-command-lifecycle.test.mjs) cover undo while
a command is still resolving, a failed transition and late animation frames.
An interrupted move must restore the last committed room and leave its
history intact.

## Reproduce the checks

Run the focused checks against a current build from the repository root.

```sh
npm run test:physics
npm run test:physics:sanitize
node --test --test-name-pattern=orange-review engine/tests/project_suite.test.mjs
node --test engine/tests/{invariants,search-oracle,orange-wall-motion,orange-wall-slopes}.test.mjs tests/orange-wall-search.test.mjs
node --test engine/tests/{actor-collisions,clone-chain-vacancy}.test.mjs tests/play-command-lifecycle.test.mjs
```

For the longer movement check, set `MAZEBENCH_MOVEMENT_SCENES=35000` when
running `node --test engine/tests/actor-collisions.test.mjs`. Four seeds
generate 140,000 small boards. Each board runs in four directions with both
voxel orders, once through the whole-command API and once tick by tick.
These are sampled states with full floors. The authored tests cover gaps,
room boundaries, mechanisms and the specific room interactions above.
