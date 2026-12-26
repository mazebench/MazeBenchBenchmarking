import { portalForRoom } from "../../play/current/room-portals.mjs";

const storageKey = "mazebench.main-world.portal-review.v1";
const tile = point => [point.x, point.y, point.z].join(",");
// Keep the spatial room grid in place. Only the order of Approve and Skip
// changes for the first round of spiral placement reviews.
const initialChanges = new Map([
  ["IxB", "Moved off the raised passage between J×C and J×B."],
  ["IxC", "Moved off the raised passage between J×C and J×B."],
  ["CxG", "Moved to the entrance from B×G, away from the tree passage."],
  ["CxH", "Moved to the entrance from B×H, away from the tree passage."],
  ["DxO", "Moved from the south passage to the gem side."],
  ["HxP", "Moved below the raised passage from G×P to J×P."],
  ["IxP", "Moved below the raised passage from G×P to J×P."],
  ["GxK", "Moved from a box to a fixed upper landing."],
  ["HxM", "The start stayed in place. A fixed block now supports it."],
  ["GxN", "The start stayed in place. A fixed block now supports it."],
  ["GxO", "The start stayed in place. A fixed block now supports it."]
]);

export function changedFirst(rooms) {
  const byLabel = new Map(rooms.map(room => [room.position.join("x"), room]));
  return [...initialChanges.keys()].map(label => byLabel.get(label)).filter(Boolean)
    .concat(rooms.filter(room => !initialChanges.has(room.position.join("x"))));
}

// A review is a local editing aid. It never awards a portal in a game or
// changes a level. Moving the start invalidates a review of the old tile.
export function reviewStatus(rooms, current, approved) {
  const reviewed = new Set(rooms.filter(room =>
    room.portal && approved[room.fileName] === tile(room.portal)));
  const index = rooms.indexOf(current);
  const after = [...rooms.slice(index + 1), ...rooms.slice(0, index)];
  return { reviewed, next: after.find(room => !reviewed.has(room)) };
}

function loadReviews() {
  try {
    const data = JSON.parse(localStorage.getItem(storageKey));
    if (data && typeof data === "object" && !Array.isArray(data)) return data;
  } catch { /* A private browser can disable storage. */ }
  return {};
}

export function mountPortalReview({ rooms, grid, getRoom, setActive, switchRoom }) {
  const ordered = [...rooms].sort((a, b) => a.rowIndex - b.rowIndex || a.columnIndex - b.columnIndex);
  const prioritize = new URL(window.location.href).searchParams.get("order") === "changed";
  const queue = prioritize ? changedFirst(ordered) : ordered;
  const buttons = [...grid.querySelectorAll("button")];
  const location = document.getElementById("portal-location");
  const toggle = document.getElementById("portal-toggle");
  const panel = document.getElementById("portal-review");
  const approve = document.getElementById("portal-approve");
  const next = document.getElementById("portal-next");
  const progress = document.getElementById("portal-progress");
  const count = document.getElementById("portal-count");
  const help = document.getElementById("portal-help");
  let approved = loadReviews();
  let persistent = true;
  let active, dirty;
  toggle.disabled = false;
  toggle.addEventListener("click", () => setActive(!active));
  next.addEventListener("click", () => {
    const target = reviewStatus(queue, getRoom(), approved).next;
    if (target) switchRoom(target);
  });
  approve.addEventListener("click", () => {
    const room = getRoom(), point = portalForRoom(room);
    if (!point || dirty) return;
    const undo = approved[room.fileName] === tile(point);
    if (undo) delete approved[room.fileName];
    else approved[room.fileName] = tile(point);
    try { localStorage.setItem(storageKey, JSON.stringify(approved)); }
    catch { persistent = false; }
    refresh(active, dirty);
    if (!undo && !next.disabled) next.click();
  });
  window.addEventListener("storage", event => {
    if (event.key !== storageKey) return;
    approved = loadReviews();
    refresh(active, dirty);
  });

  function refresh(reviewing, unsaved) {
    active = reviewing;
    dirty = unsaved;
    const room = getRoom(), point = room.portal;
    location.textContent = point ? `X ${point.x}   Y ${point.y}   Z ${point.z}` : "Needs a fixed landing";
    location.classList.toggle("is-error", !point);
    toggle.setAttribute("aria-pressed", String(active));
    toggle.textContent = active ? "Done" : "Review";
    panel.hidden = !active;
    const { reviewed, next: target } = reviewStatus(queue, room, approved);
    for (const [i, button] of buttons.entries()) {
      button.classList.toggle("portal-approved", reviewed.has(ordered[i]));
    }
    approve.disabled = dirty || !point;
    approve.textContent = reviewed.has(room) ? "Undo approval" : target ? "Approve & next" : "Approve";
    next.disabled = !target || dirty;
    next.title = target ? `Next unreviewed room ${target.position.join("×")}` : "No other rooms to review";
    progress.max = ordered.length;
    progress.value = reviewed.size;
    count.textContent = `${reviewed.size} / ${ordered.length} reviewed`;
    help.textContent = !point ? "Click a floor or a fixed block to place the spiral."
      : dirty ? "Save your edits before approving this start."
      : reviewed.size === ordered.length ? "All starts reviewed."
      : "Click a tile to move the spiral and player start. Check that it’s on the main path.";
    help.textContent += persistent ? " Reviews stay in this browser." : " Reviews last for this tab only.";
    const note = initialChanges.get(room.position.join("x"));
    if (prioritize && note && !dirty && point) help.textContent = note + " " + help.textContent;
  }
  return refresh;
}
