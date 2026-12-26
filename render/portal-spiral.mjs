import * as THREE from "./vendor/three.module.min.js";

// One static decal shared by the map, editor, animated play and vision.
// Build in the XZ plane so clipping, depth and camera rotation work just as
// they do for the supporting surface. No asset loads or animation state.
function spiralGeometry() {
  const positions = [], colors = [];
  function triangle(color, a, b, c) {
    positions.push(...a, ...b, ...c);
    for (let i = 0; i < 3; i++) colors.push(color.r, color.g, color.b);
  }
  function strip(color, segments, pair) {
    let [a, b] = pair(0);
    for (let i = 1; i <= segments; i++) {
      const [c, d] = pair(i / segments);
      triangle(color, a, b, c);
      triangle(color, b, d, c);
      [a, b] = [c, d];
    }
  }
  const at = (r, t, height = 0) => [r * Math.cos(t), height, r * Math.sin(t)];
  const tau = Math.PI * 2;
  for (const [inner, outer, color] of [
    [0, .387, 0x652dc4], [.387, .422, 0xe3cdff], [.422, .465, 0x281440]
  ]) {
    strip(new THREE.Color(color), 64, u => [at(inner, tau * u), at(outer, tau * u)]);
  }
  strip(new THREE.Color(0xfff8e8), 112, u => {
    const r = .043 + .275 * u, t = (1.68 * u - .8) * tau;
    return [at(r - .043, t, .003), at(r + .043, t, .003)];
  });
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  geometry.userData.persistentGeometry = true;
  return geometry;
}

const geometry = spiralGeometry();
const material = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide });

export function addPortalSpirals(content, world, { totalWidth, totalHeight }, ceiling = null, floorDrop = 0) {
  for (const { portal, columnIndex, rowIndex } of world.rooms) {
    if (!portal || (ceiling !== null && portal.z >= ceiling)) continue;
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = "Portal";
    mesh.position.set(
      columnIndex * world.roomWidth + portal.x + .5 - totalWidth / 2,
      portal.z + .012 - (portal.z === 0 ? floorDrop : 0),
      rowIndex * world.roomHeight + portal.y + .5 - totalHeight / 2
    );
    content.add(mesh);
  }
}
