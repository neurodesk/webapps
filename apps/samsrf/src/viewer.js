// The cortical surface in NiiVue: one mesh, curvature shading as its first layer
// and the displayed map as its second.
import NiiVue, { SLICE_TYPE } from "@niivue/niivue";
import { readFreeSurferCurv, writeMz3, writeMz3Scalars } from "@neurodesk/webapp-components/file-io/mesh";
import { POLAR_COLORMAP, POLAR_COLORMAP_POINTS, cameraFor } from "./display.js";
import { readSurfaceMesh } from "./engine.js";

// Gyri (negative curvature) light and sulci (positive) dark, as FreeSurfer shades them,
// encoded into [1, 2] like the maps because NiiVue's layer lookup starts at zero.
const CURVATURE_RANGE = 0.15;
const CURVATURE = { colormap: "gray", calMin: 1, calMax: 2, colormapType: 0, isTransparentBelowCalMin: false, opacity: 0.6, isColorbarVisible: false };

async function curvatureLayer(file) {
  const curvature = readFreeSurferCurv(new Uint8Array(await file.arrayBuffer()));
  const shade = curvature.map((value) => 1.5 - Math.max(-CURVATURE_RANGE, Math.min(CURVATURE_RANGE, value)) / (2 * CURVATURE_RANGE));
  return new File([writeMz3Scalars(shade)], `${file.name}.mz3`);
}

/**
 * Nearest vertex index in an interleaved xyz `positions` array to a 3D world point, or -1.
 */
export function nearestVertex(positions, point) {
  if (!positions?.length || !point || point.length < 3) return -1;
  const [px, py, pz] = point;
  if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) return -1;
  let best = -1;
  let bestDist = Infinity;
  for (let i = 0, v = 0; i < positions.length; i += 3, v += 1) {
    const dx = positions[i] - px;
    const dy = positions[i + 1] - py;
    const dz = positions[i + 2] - pz;
    const d = dx * dx + dy * dy + dz * dz;
    if (d < bestDist) {
      bestDist = d;
      best = v;
    }
  }
  return best;
}

/** Selected vertex plus its 1-ring (or 2-ring on dense meshes) neighbours so a picked vertex is clearly visible. */
export function vertexHighlight(vertexCount, faces, vertex) {
  const scalars = new Float32Array(vertexCount);
  if (!Number.isInteger(vertex) || vertex < 0 || vertex >= vertexCount) return scalars;
  scalars[vertex] = 2;
  if (faces?.length) {
    const ring1 = new Set([vertex]);
    for (let i = 0; i < faces.length; i += 3) {
      const a = faces[i];
      const b = faces[i + 1];
      const c = faces[i + 2];
      if (a === vertex || b === vertex || c === vertex) {
        scalars[a] = Math.max(scalars[a], 1.5);
        scalars[b] = Math.max(scalars[b], 1.5);
        scalars[c] = Math.max(scalars[c], 1.5);
        ring1.add(a);
        ring1.add(b);
        ring1.add(c);
      }
    }
    if (vertexCount > 5000) {
      for (let i = 0; i < faces.length; i += 3) {
        const a = faces[i];
        const b = faces[i + 1];
        const c = faces[i + 2];
        if (ring1.has(a) || ring1.has(b) || ring1.has(c)) {
          scalars[a] = Math.max(scalars[a], 1.25);
          scalars[b] = Math.max(scalars[b], 1.25);
          scalars[c] = Math.max(scalars[c], 1.25);
        }
      }
    }
  }
  return scalars;
}

// NiiVue's FreeSurfer reader needs the optional tags after the faces, which MATLAB's
// write_surf leaves out, so every surface is read by the engine and drawn from mz3.
async function meshFile(file) {
  const { vertices, faces } = await readSurfaceMesh({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) });
  return { url: new File([writeMz3(vertices, faces)], `${file.name}.mz3`), vertices, faces };
}

export function createSurfaceViewer(canvasId, nv = new NiiVue({ isDragDropEnabled: false, backgroundColor: [0, 0, 0, 1] })) {
  const ready = nv.attachTo(canvasId).then(() => {
    nv.sliceType = SLICE_TYPE.RENDER;
    nv.isColorbarVisible = false;
    nv.isOrientCubeVisible = false;
    nv.is3DCrosshairVisible = false;
    nv.addColormap(POLAR_COLORMAP, POLAR_COLORMAP_POINTS);
  });
  let surface = null;
  let meshData = null;
  let mapLayer = -1;
  let hasMap = false;
  let hasMarker = false;
  // NiiVue's mesh calls await file reads and GPU uploads, and calls that overlap act on each
  // other's meshes, so each change of the scene starts when the one before it has finished.
  let scene = Promise.resolve();
  function change(step) {
    const next = scene.then(async () => {
      await ready;
      return step();
    });
    scene = next.catch(() => {});
    return next;
  }
  let surfaceCalls = 0;
  let committedSurfaceCall = 0;
  const pickListeners = new Set();

  const canvas = typeof document !== "undefined" ? document.getElementById(canvasId) : null;
  if (canvas) {
    let down = null;
    canvas.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || down !== null) return;
      down = { id: event.pointerId, x: event.clientX, y: event.clientY, maxDistSq: 0 };
    });
    canvas.addEventListener("pointermove", (event) => {
      if (!down || event.pointerId !== down.id) return;
      const dx = event.clientX - down.x;
      const dy = event.clientY - down.y;
      const d2 = dx * dx + dy * dy;
      if (d2 > down.maxDistSq) down.maxDistSq = d2;
    });
    canvas.addEventListener("pointercancel", (event) => {
      if (down && event.pointerId === down.id) down = null;
    });
    canvas.addEventListener("pointerup", (event) => {
      if (!down || event.pointerId !== down.id || event.button !== 0) return;
      const dx = event.clientX - down.x;
      const dy = event.clientY - down.y;
      const movedSq = Math.max(down.maxDistSq, dx * dx + dy * dy);
      down = null;
      if (movedSq > 25 || !pickListeners.size) return;
      void pickVertex(event.clientX, event.clientY).then((vertex) => {
        if (vertex !== null) for (const listener of pickListeners) listener(vertex);
      }).catch(() => {});
    });
  }

  async function pickVertex(clientX, clientY) {
    // Reject picks when no surface is committed or a replacement surface load is in flight.
    if (!surface || committedSurfaceCall !== surfaceCalls || !nv.meshes?.[0]?.positions?.length) return null;
    const call = committedSurfaceCall;
    await ready;
    if (call !== surfaceCalls || call !== committedSurfaceCall || !surface) return null;
    const coords = typeof nv.clientToCanvas === "function" ? nv.clientToCanvas(clientX, clientY) : null;
    if (!coords) return null;
    const world = typeof nv.view?.depthPick === "function" ? await nv.view.depthPick(coords[0], coords[1]) : null;
    if (call !== surfaceCalls || call !== committedSurfaceCall || !surface || !world) return null;
    const index = nearestVertex(nv.meshes[0].positions, world);
    return index >= 0 ? index : null;
  }

  return {
    nv,
    ready,
    get hasSurface() {
      return Boolean(surface);
    },
    get surfaceFile() {
      return committedSurfaceCall === surfaceCalls ? surface : null;
    },
    get vertexCount() {
      return surface && committedSurfaceCall === surfaceCalls && nv.meshes[0]?.positions?.length ? nv.meshes[0].positions.length / 3 : 0;
    },
    onVertexPick(listener) {
      pickListeners.add(listener);
      return () => pickListeners.delete(listener);
    },
    pickVertex,
    /**
     * Show a surface, shaded by curvature when a curv file is given, or none for null. Drops any
     * map. A replaced load resolves false without becoming the shown surface or reporting an error.
     */
    async showSurface(mesh, curvature) {
      const call = ++surfaceCalls;
      const replaced = () => call !== surfaceCalls;
      // Files are read outside the queue, so a slow read cannot hold up the surface that replaces it.
      const files = await Promise.all([mesh && meshFile(mesh), mesh && curvature && curvatureLayer(curvature)]).then(
        (urls) => ({ urls }),
        (error) => ({ error }),
      );
      if (replaced()) return false;
      return change(async () => {
        if (replaced()) return false;
        await nv.removeAllMeshes();
        surface = null;
        meshData = null;
        mapLayer = -1;
        hasMap = false;
        hasMarker = false;
        if (files.error) throw files.error;
        if (!mesh) return true;
        const [meshBuilt, curvatureUrl] = files.urls;
        await nv.addMesh({ url: meshBuilt.url, name: mesh.name, color: [0.7, 0.7, 0.7, 1] });
        // NiiVue logs a mesh it cannot load and resolves without adding it.
        if (!nv.meshes[0]?.positions?.length) {
          await nv.removeAllMeshes();
          throw new Error(`${mesh.name}: the viewer could not draw this surface.`);
        }
        if (curvatureUrl) await nv.addMeshLayer(0, { url: curvatureUrl, name: curvature.name, ...CURVATURE });
        if (replaced()) return false;
        surface = mesh;
        committedSurfaceCall = call;
        meshData = { vertices: meshBuilt.vertices, faces: meshBuilt.faces };
        mapLayer = curvatureUrl ? 1 : 0;
        return true;
      }).catch((error) => {
        if (replaced()) return false;
        throw error;
      });
    },
    /** Draw an encoded map (display.js encodeOverlay) on the surface, or remove it with null. */
    showMap(encoded, colormap, opacity = 1) {
      return change(async () => {
        if (!surface) return;
        const markerIndex = mapLayer + (hasMap ? 1 : 0);
        if (hasMarker && nv.meshes[0].layers.length > markerIndex) {
          await nv.removeMeshLayer(0, markerIndex);
          hasMarker = false;
        }
        if (hasMap && nv.meshes[0].layers.length > mapLayer) {
          await nv.removeMeshLayer(0, mapLayer);
          hasMap = false;
        }
        if (!encoded) return;
        if (encoded.length !== nv.meshes[0].positions.length / 3) {
          throw new Error(`The maps have ${encoded.length} vertices but ${surface.name} has ${nv.meshes[0].positions.length / 3}.`);
        }
        const url = new File([writeMz3Scalars(encoded)], "map.mz3");
        await nv.addMeshLayer(0, { url, name: "map", colormap, calMin: 1, calMax: 2, colormapType: 0, isTransparentBelowCalMin: true, opacity, isColorbarVisible: false });
        hasMap = true;
      });
    },
    /** Highlight a selected vertex (and its 1-ring) on top of the current map, or clear with null. */
    showMarker(vertex) {
      return change(async () => {
        if (!surface || !nv.meshes[0]?.positions?.length) return;
        const markerIndex = mapLayer + (hasMap ? 1 : 0);
        if (hasMarker && nv.meshes[0].layers.length > markerIndex) {
          await nv.removeMeshLayer(0, markerIndex);
          hasMarker = false;
        }
        if (vertex === null || vertex === undefined) return;
        const count = nv.meshes[0].positions.length / 3;
        if (!Number.isInteger(vertex) || vertex < 0 || vertex >= count) return;
        const scalars = vertexHighlight(count, meshData?.faces, vertex);
        const url = new File([writeMz3Scalars(scalars)], "marker.mz3");
        await nv.addMeshLayer(0, { url, name: "marker", colormap: "warm", calMin: 1, calMax: 2, colormapType: 0, isTransparentBelowCalMin: true, opacity: 1, isColorbarVisible: false });
        hasMarker = true;
      });
    },
    setOpacity(opacity) {
      return change(async () => {
        if (surface && hasMap && nv.meshes[0].layers.length > mapLayer) await nv.setMeshLayerProperty(0, mapLayer, { opacity });
      });
    },
    setView(view, hemisphere) {
      const { azimuth, elevation } = cameraFor(view, hemisphere);
      nv.azimuth = azimuth;
      nv.elevation = elevation;
    },
  };
}
