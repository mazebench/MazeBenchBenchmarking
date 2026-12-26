// Differential coverage of the private support accelerator against its exact
// scan fallback. Include the implementation so no test-only exports enter WASM.
#include "../src/physics.cpp"
#include <cstdio>
#include <cstdlib>
#include <memory>
#include <vector>

// A retracted wall can coincide with a fixed obstacle in an authored
// structure. The full scan, ordinary hash and split search hashes must all
// prefer that obstacle. An unsupported gap must stay empty below a wall.
bool CheckWallOccupancy(voxelbench::PhysicsWorkspace* workspace) {
  using namespace voxelbench;
  for (const auto role : {kOrangeWallRole, kOrangeWallSlopeUpRole}) {
    for (const int32_t count : {6, 18}) {
      for (const bool prepared : {false, true}) {
        reset_workspace(workspace);
        Voxel scene[18] = {
            {0, 0, 1, kPlayerRole, -1}, {1, 0, 2, role, 1},
            {2, 0, 4, role, 0}, {1, 0, 1, role, 1},
            {1, 0, 0, kFloorRole, -1}, {1, 0, 1, HashRoleLiteral("solid"), -1},
        };
        for (int32_t i = 6; i < count; ++i) scene[i] = {i, 0, 0, kFloorRole, -1};
        if (prepared) {
          if (!prepare_scene(workspace, scene, count, 18, 1, 4)) return false;
        } else {
          BuildObjects(scene, count);
        }
        for (int32_t depth = 0; depth <= 3; ++depth) {
          scene[1].generic_id = depth;
          scene[2].generic_id = depth;
          scene[3].generic_id = depth;
          BuildSpatialIndex(scene, count, 18, 1);
          for (int32_t z = -1; z <= 5; ++z) {
            const int32_t expected = z == 1 ? 5 : z == 0 ? 4 : z == 2 && depth == 0 ? 1 : -1;
            if (FindVoxelAt(scene, 1, 0, z, 18, 1) != expected ||
                FindVoxelAt(scene, 2, 0, z, 18, 1) != (z == 4 - depth ? 2 : -1)) {
              std::fprintf(stderr, "Orange occupancy mismatch at count %d, prepared %d, depth %d, z %d\n",
                           count, prepared, depth, z);
              return false;
            }
          }
        }
      }
    }
  }
  return true;
}

// The solver's private quiescent initializer must agree with the ordinary
// tick replay used to confirm cycles. Bound the steps so a false negative
// fails immediately instead of running a million-tick search command.
bool CheckPreparedPunchCycle(voxelbench::PhysicsWorkspace* workspace) {
  using namespace voxelbench;
  for (const int variant : {0, 1, 2}) {
    reset_workspace(workspace);
    MotionState state{};
    reset_motion_state(&state);
    Voxel scene[] = {
        {1, 1, 1, kPlayerRole, -1},
        {1, 0, 1, kPuncherRole, 2}, {3, 0, 1, kPuncherRole, 6},
        {2, 1, 1, kPushableRole, -1},
        {0, 0, 1, HashRoleLiteral("solid"), -1}, {4, 0, 1, HashRoleLiteral("solid"), -1},
        {1, 1, 0, kFloorRole, -1}, {1, 0, 0, kFloorRole, -1},
        {2, 0, 0, kFloorRole, -1}, {3, 0, 0, kFloorRole, -1},
        {2, 1, 0, kFloorRole, -1},
    };
    if (variant == 0) state.gravity_armed[6] = 1;  // Reused solver stack.
    if (variant == 1) scene[3].x = -1;  // Removed pushable.
    if (variant == 2) scene[3] = {2, 1, 2, kFloatingFloorRole, -1};
    if (!prepare_scene(workspace, scene, 11, 5, 2, 4)) return false;
    WorkspaceStorage(workspace)->assume_quiescent_start = true;
    TickResult result = TickResult::kMore;
    for (int i = 0; i < 6 && result == TickResult::kMore; ++i) {
      result = step_command_tick(workspace, &state, scene, 11, 5, 2, 0);
    }
    if (result != TickResult::kComplete || state.cycle_start_tick != 1 ||
        state.cycle_repeat_tick != 5 || scene[0].x != 1 || scene[0].y != 1) {
      std::fprintf(stderr, "Prepared punch cycle failed to roll back (variant %d)\n", variant);
      return false;
    }
  }
  return true;
}

int main() {
  using namespace voxelbench;
  auto workspace = std::make_unique<PhysicsWorkspace>();
  reset_workspace(workspace.get());
  WorkspaceScope scope(workspace.get());
  if (!CheckWallOccupancy(workspace.get())) return 1;
  if (!CheckPreparedPunchCycle(workspace.get())) return 1;
  reset_workspace(workspace.get());
  uint32_t seed = 0x5a17u;
  auto random = [&]() { seed = seed * 1664525u + 1013904223u; return seed; };
  const uint32_t roles[] = { HashRoleLiteral("solid"), kFloorRole, kIceRole, kPlayerGateRole,
    kCloneRole, kYellowCloneSlopeUpRole, kFloatingFloorRole, kPushableRole,
    kWeightlessPushableRole, kPlayerLiftRole, kOrangeButtonRole, kPlayerRole, kGoalRole, kPuncherRole };
  int checks = 0;
  for (int scene = 0; scene < 80; ++scene) {
    const int32_t count = scene == 79 ? 4097 : 512;
    std::vector<Voxel> voxels(static_cast<size_t>(count));
    for (int32_t i = 0; i < count; ++i) {
      voxels[static_cast<size_t>(i)] = { static_cast<int32_t>(random() % 18) - 1,
        static_cast<int32_t>(random() % 18) - 1, static_cast<int32_t>(random() % 9) - 3,
        i < 80 ? kOrangeWallRole : roles[random() % 14], static_cast<int32_t>(random() % 2) };
    }
    // Coincident wall columns in distinct room circuits and integer extremes.
    voxels[0] = { 1, 1, 3, kOrangeWallRole, 0 };
    voxels[1] = { 1, 1, -2, kOrangeWallRole, kOrangeScopedIdFlag | (1 << kOrangeScopeShift) };
    voxels[2] = { 1, 1, INT32_MIN, kOrangeWallRole, 0 };
    BuildObjects(voxels.data(), count);
    for (int iteration = 0; iteration < 40; ++iteration) {
      for (int32_t i = 0; i < 80; ++i) {
        const int32_t actual = OrangeWallSupportZ(voxels.data(), count, i);
        const int32_t expected = ScanOrangeWallSupportZ(voxels.data(), count, i);
        if (actual != expected) { std::fprintf(stderr, "Orange support mismatch: scene %d tick %d wall %d: %d != %d\n", scene, iteration, i, actual, expected); return 1; }
        ++checks;
      }
      // Mutations can happen between support queries, before spatial rebuild.
      for (auto& voxel : voxels) {
        if (IsCloneObjectRole(voxel.role) || voxel.role == kFloatingFloorRole) {
          voxel.x = static_cast<int32_t>(random() % 18) - 1;
          voxel.y = static_cast<int32_t>(random() % 18) - 1;
          voxel.z = static_cast<int32_t>(random() % 9) - 3;
        } else if (voxel.role == kPlayerGateRole) voxel.generic_id ^= 1;
      }
      voxels[0].z = static_cast<int32_t>(random() % 9);
      if (iteration % 8 == 0) BuildSpatialIndex(voxels.data(), count, 16, 16);
    }
  }
  std::printf("all %d indexed Orange Wall support comparisons passed\n", checks);
}
