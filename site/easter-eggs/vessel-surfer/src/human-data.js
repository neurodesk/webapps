import * as THREE from "three";
import { createNetwork } from "./network.js";
import { surfaceGuard } from "./surface-guard.js";
export async function loadHumanData() {
  const base = import.meta.env.BASE_URL + "data/";
  const fetchAsset = async (name) => {
    const response = await fetch(base + name);
    if (!response.ok) throw new Error(`Request failed (${response.status}).`);
    return response;
  };
  const [meta, graph, rawField, rawMesh, rawContext] = await Promise.all([
    fetchAsset("brain.json").then((r) => r.json()),
    fetchAsset("brain-network.json").then((r) => r.json()),
    fetchAsset("brain-field.gz").then((r) => r.arrayBuffer()),
    fetchAsset("brain-surface.bin").then((r) => r.arrayBuffer()),
    // The wider vasculature is decorative; play continues without it.
    fetch(base + "brain-context.bin")
      .then((r) => (r.ok ? r.arrayBuffer() : null))
      .catch(() => null),
  ]);
  const bytes = new Uint8Array(rawField);
  // Vite may serve .gz with Content-Encoding; fetch then already decompresses it.
  const field =
    bytes[0] === 31 && bytes[1] === 139
      ? new Uint8Array(
          await new Response(
            new Blob([rawField])
              .stream()
              .pipeThrough(new DecompressionStream("gzip")),
          ).arrayBuffer(),
        )
      : bytes;
  if (field.length !== meta.shape.reduce((a, b) => a * b, 1))
    throw new Error("Incomplete human vessel field. Retry loading.");
  const meshGeometry = (buffer) => {
    const header = new DataView(buffer);
    const vertices = header.getUint32(0, true);
    const count = header.getUint32(4, true);
    const g = new THREE.BufferGeometry();
    g.setAttribute(
      "position",
      new THREE.BufferAttribute(new Float32Array(buffer, 8, vertices * 3), 3),
    );
    g.setIndex(
      new THREE.BufferAttribute(new Uint32Array(buffer, 8 + vertices * 12, count), 1),
    );
    g.computeVertexNormals();
    g.computeBoundingSphere();
    return g;
  };
  const geometry = meshGeometry(rawMesh);
  const indices = geometry.index.array;
  const context = rawContext && rawContext.byteLength > 8 ? meshGeometry(rawContext) : null;
  // Spatial chunks allow ordinary frustum culling inside the tunnel. All surface
  // triangles remain intact; this is not a cutaway or a change to the vessel.
  const positions = geometry.attributes.position;
  const cells = new Map();
  const point = new THREE.Vector3();
  // Bin triangle centroids without allocating vectors per vertex at startup.
  const cell = (a, b, c) => Math.floor((a + b + c) / (3 * 8));
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i];
    const b = indices[i + 1];
    const c = indices[i + 2];
    const x = cell(positions.getX(a), positions.getX(b), positions.getX(c));
    const y = cell(positions.getY(a), positions.getY(b), positions.getY(c));
    const z = cell(positions.getZ(a), positions.getZ(b), positions.getZ(c));
    const key = `${x},${y},${z}`;
    if (!cells.has(key)) cells.set(key, []);
    cells.get(key).push(a, b, c);
  }
  const chunks = [...cells.values()].map((ids) => {
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", positions);
    g.setAttribute("normal", geometry.attributes.normal);
    g.setIndex(ids);
    const box = new THREE.Box3();
    for (const id of ids)
      box.expandByPoint(point.fromBufferAttribute(positions, id));
    g.boundingBox = box;
    g.boundingSphere = box.getBoundingSphere(new THREE.Sphere());
    return g;
  });
  return {
    chunks,
    meta,
    volume: {
      ...meta,
      field,
      valueScale: 255,
      ...surfaceGuard(geometry, true),
    },
    network: createNetwork(graph),
    geometry,
    context,
  };
}
