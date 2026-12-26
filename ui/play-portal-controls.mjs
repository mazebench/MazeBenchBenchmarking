export function installPortalControls(world, grid, session, onOpen, preview) {
  const status = document.createElement("p");
  status.className = "portal-status";
  status.setAttribute("role", "status");
  grid.before(status);
  const help = document.createElement("p");
  help.className = "portal-help";
  help.textContent = "Stand on a spiral to unlock it. Select a violet room to return to its spiral.";
  grid.after(help);
  if (preview) {
    const exit = document.createElement("a");
    exit.href = "./";
    exit.textContent = "Preview · Start a new game at H×I";
    exit.className = "portal-preview";
    status.before(exit);
  }

  const buttons = world.rooms.slice().sort((a, b) => a.rowIndex - b.rowIndex || a.columnIndex - b.columnIndex)
    .map(room => {
      const button = document.createElement("button");
      button.type = "button";
      button.addEventListener("click", () => { if (session.canTeleport(room)) onOpen(room); });
      grid.append(button);
      return { room, button, label: room.position.join("×") };
    });
  return current => {
    let count = 0;
    for (const { room, button, label } of buttons) {
      const active = room.fileName === current.fileName;
      const unlocked = session.canTeleport(room);
      const visited = session.visitedRooms.has(room.fileName);
      if (unlocked) ++count;
      button.disabled = !unlocked;
      button.classList.toggle("is-current", active);
      button.classList.toggle("is-visited", visited);
      button.setAttribute("aria-pressed", String(active));
      button.title = unlocked ? `Teleport to ${label}` : `${label} · ${visited ? "Spiral not reached" : "Unvisited"}`;
      button.setAttribute("aria-label", button.title);
    }
    status.textContent = `${count} / ${buttons.length} portals · ${session.canTeleport(current) ? "Unlocked here" : "Locked here"}`;
  };
}
