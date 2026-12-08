// The cortical surface and volumetric slice viewer in NiiVue:
// - Surface mode: one mesh, curvature shading as its first layer, displayed map as second, vertex marker as third.
// - Volume mode: 3D mean functional or map background volume, thresholded map overlay as volume 1,
//   crosshair picking converted through the inverse native affine so LAS/oblique volumes map accurately.
import NiiVue, { SLICE_TYPE } from "@niivue/niivue";
import { readFreeSurferCurv, writeMz3, writeMz3Scalars } from "@neurodesk/webapp-components/file-io/mesh";
import { hemisphereOf as fileHemisphere } from "@neurodesk/samsrf/inputs";
import { POLAR_COLORMAP, POLAR_COLORMAP_POINTS, cameraFor } from "./display.js";
import {
  combineMeshes,
  combineScalars,
  indexToVoxel,
  invertAffine,
  mmToVoxel,
  nvertLhFromFaces,
  readSurfaceMesh,
  voxelToIndex,
  voxelToMm,
  writeFloat32Nifti,
} from "./engine.js";

// Gyri (negative curvature) light and sulci (positive) dark, as FreeSurfer shades them,
// encoded into [1, 2] like the maps because NiiVue's layer lookup starts at zero.
const CURVATURE_RANGE = 0.15;
const CURVATURE = { colormap: "gray", calMin: 1, calMax: 2, colormapType: 0, isTransparentBelowCalMin: false, opacity: 0.6, isColorbarVisible: false };

const VOLUME_SLICE_TYPES = Object.freeze({
  multiplanar: SLICE_TYPE.MULTIPLANAR,
  axial: SLICE_TYPE.AXIAL,
  coronal: SLICE_TYPE.CORONAL,
  sagittal: SLICE_TYPE.SAGITTAL,
  render: SLICE_TYPE.RENDER,
});

function shadeCurvature(curvature) {
  return curvature.map((value) => 1.5 - Math.max(-CURVATURE_RANGE, Math.min(CURVATURE_RANGE, value)) / (2 * CURVATURE_RANGE));
}

async function curvatureLayer(file, partnerFile = null, { nvertLh = null, nvertRh = null } = {}) {
  if (partnerFile || (nvertLh !== null && nvertRh !== null)) {
    const lhCurv = file ? readFreeSurferCurv(new Uint8Array(await file.arrayBuffer())) : new Float32Array(nvertLh);
    const rhCurv = partnerFile ? readFreeSurferCurv(new Uint8Array(await partnerFile.arrayBuffer())) : new Float32Array(nvertRh);
    const combined = combineScalars(lhCurv, rhCurv, { expectedLh: nvertLh, expectedRh: nvertRh, label: "Curvature" });
    return new File([writeMz3Scalars(shadeCurvature(combined))], `${file?.name ?? partnerFile.name}.bi.mz3`);
  }
  const curvature = readFreeSurferCurv(new Uint8Array(await file.arrayBuffer()));
  return new File([writeMz3Scalars(shadeCurvature(curvature))], `${file.name}.mz3`);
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

/** Convert physical mm coordinates to a native 0-based flat voxel index using the inverse header affine. */
export function mmToFlatVoxel(mm, volumeDesc, invAffine = volumeDesc?.affine ? invertAffine(volumeDesc.affine) : null) {
  if (!volumeDesc?.dims || !invAffine) return null;
  const ijk = mmToVoxel(mm, invAffine, volumeDesc.dims);
  if (!ijk) return null;
  return voxelToIndex(ijk[0], ijk[1], ijk[2], volumeDesc.dims);
}

// NiiVue's FreeSurfer reader needs the optional tags after the faces, which MATLAB's
// write_surf leaves out, so every surface is read by the engine and drawn from mz3.
async function meshFile(file, partnerFile = null, role = "mesh") {
  if (partnerFile) {
    const [lh, rh] = await Promise.all([
      readSurfaceMesh({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) }),
      readSurfaceMesh({ name: partnerFile.name, bytes: new Uint8Array(await partnerFile.arrayBuffer()) }),
    ]);
    const combined = combineMeshes(lh, rh, role);
    return {
      url: new File([writeMz3(combined.vertices, combined.faces)], `${file.name}+${partnerFile.name}.mz3`),
      vertices: combined.vertices,
      faces: combined.faces,
      nvertLh: combined.nvertLh,
      nvertRh: combined.nvertRh,
      bilateral: true,
    };
  }
  const { vertices, faces } = await readSurfaceMesh({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) });
  const isBi = fileHemisphere(file.name) === "bi";
  const nvertLh = isBi ? nvertLhFromFaces(faces, vertices.length / 3) : null;
  return {
    url: new File([writeMz3(vertices, faces)], `${file.name}.mz3`),
    vertices,
    faces,
    nvertLh,
    nvertRh: nvertLh !== null ? vertices.length / 3 - nvertLh : null,
    bilateral: isBi,
  };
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
  let partnerSurface = null;
  let surfaceNvertLh = null;
  let surfaceBilateral = false;
  let meshData = null;
  let mapLayer = -1;
  let hasMap = false;
  let hasMarker = false;
  let volumeDesc = null;
  let invAffine = null;
  let hasVolumeOverlay = false;
  let suppressLocationPick = false;

  function ensureColormap(name, cmapPoints) {
    if (!cmapPoints || typeof nv.addColormap !== "function") return name;
    const canonical = nv.addColormap(name, cmapPoints);
    return typeof canonical === "string" && canonical ? canonical : name;
  }

  // NiiVue's mesh/volume calls await file reads and GPU uploads, and calls that overlap act on each
  // other's scene, so each change of the scene starts when the one before it has finished.
  let scene = Promise.resolve();
  function change(step) {
    const next = scene.then(async () => {
      await ready;
      return step();
    });
    scene = next.catch(() => {});
    return next;
  }
  // Single monotonic revision across surface, volume, and clear requests so an older in-flight
  // surface read can never overwrite a newer volume (and vice versa).
  let sceneCalls = 0;
  let committedSceneCall = 0;
  const pickListeners = new Set();

  const handleLocation = (event) => {
    if (suppressLocationPick || !volumeDesc || committedSceneCall !== sceneCalls || !pickListeners.size) return;
    const location = event?.detail ?? event;
    const flat = mmToFlatVoxel(location?.mm, volumeDesc, invAffine);
    if (flat !== null) {
      for (const listener of pickListeners) listener(flat);
    }
  };
  if (typeof nv.addEventListener === "function") {
    nv.addEventListener("locationChange", handleLocation);
  } else if (typeof nv.on === "function") {
    nv.on("locationChange", handleLocation);
  }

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
      if (movedSq > 25 || !pickListeners.size || volumeDesc) return;
      void pickVertex(event.clientX, event.clientY).then((vertex) => {
        if (vertex !== null) for (const listener of pickListeners) listener(vertex);
      }).catch(() => {});
    });
  }

  async function pickVertex(clientX, clientY) {
    // Reject picks when no surface is committed or a replacement scene load is in flight.
    if (!surface || committedSceneCall !== sceneCalls || !nv.meshes?.[0]?.positions?.length) return null;
    const call = committedSceneCall;
    await ready;
    if (call !== sceneCalls || call !== committedSceneCall || !surface) return null;
    const coords = typeof nv.clientToCanvas === "function" ? nv.clientToCanvas(clientX, clientY) : null;
    if (!coords) return null;
    const world = typeof nv.view?.depthPick === "function" ? await nv.view.depthPick(coords[0], coords[1]) : null;
    if (call !== sceneCalls || call !== committedSceneCall || !surface || !world) return null;
    const index = nearestVertex(nv.meshes[0].positions, world);
    return index >= 0 ? index : null;
  }

  return {
    nv,
    ready,
    get hasSurface() {
      return Boolean(surface && committedSceneCall === sceneCalls);
    },
    get hasVolume() {
      return Boolean(volumeDesc && committedSceneCall === sceneCalls);
    },
    get hasScene() {
      return committedSceneCall === sceneCalls && (Boolean(surface) || Boolean(volumeDesc));
    },
    get surfaceFile() {
      return committedSceneCall === sceneCalls ? surface : null;
    },
    get partnerSurfaceFile() {
      return committedSceneCall === sceneCalls ? partnerSurface : null;
    },
    get nvertLh() {
      return committedSceneCall === sceneCalls ? surfaceNvertLh : null;
    },
    get isBilateral() {
      return committedSceneCall === sceneCalls && surfaceBilateral;
    },
    get volumeDescriptor() {
      return committedSceneCall === sceneCalls ? volumeDesc : null;
    },
    get vertexCount() {
      if (volumeDesc && committedSceneCall === sceneCalls) {
        return volumeDesc.dims[0] * volumeDesc.dims[1] * volumeDesc.dims[2];
      }
      return surface && committedSceneCall === sceneCalls && nv.meshes[0]?.positions?.length ? nv.meshes[0].positions.length / 3 : 0;
    },
    onVertexPick(listener) {
      pickListeners.add(listener);
      return () => pickListeners.delete(listener);
    },
    pickVertex,
    /**
     * Show a single or paired bilateral surface, shaded by curvature when given, or none for null.
     * Drops any map or volume. A replaced load resolves false without mutating state or throwing.
     */
    async showSurface(mesh, curvature, { partnerMesh = null, partnerCurvature = null, role = "mesh" } = {}) {
      const call = ++sceneCalls;
      const replaced = () => call !== sceneCalls;
      // Files are read outside the queue, so a slow read cannot hold up the scene that replaces it.
      const files = await (async () => {
        if (!mesh) return { urls: [null, null] };
        const built = await meshFile(mesh, partnerMesh, role);
        const hasAnyCurv = Boolean(curvature || partnerCurvature);
        const curvUrl = hasAnyCurv
          ? await curvatureLayer(curvature, partnerCurvature, {
            nvertLh: partnerMesh ? built.nvertLh : null,
            nvertRh: partnerMesh ? built.nvertRh : null,
          })
          : null;
        return { urls: [built, curvUrl] };
      })().catch((error) => ({ error }));
      if (replaced()) return false;
      return change(async () => {
        if (replaced()) return false;
        if (typeof nv.removeAllVolumes === "function") await nv.removeAllVolumes();
        volumeDesc = null;
        invAffine = null;
        hasVolumeOverlay = false;
        await nv.removeAllMeshes();
        surface = null;
        partnerSurface = null;
        surfaceNvertLh = null;
        surfaceBilateral = false;
        meshData = null;
        mapLayer = -1;
        hasMap = false;
        hasMarker = false;
        nv.sliceType = SLICE_TYPE.RENDER;
        nv.is3DCrosshairVisible = false;
        if (files.error) throw files.error;
        if (!mesh) {
          committedSceneCall = call;
          return true;
        }
        const [meshBuilt, curvatureUrl] = files.urls;
        const meshName = partnerMesh ? `${mesh.name}+${partnerMesh.name}` : mesh.name;
        await nv.addMesh({ url: meshBuilt.url, name: meshName, color: [0.7, 0.7, 0.7, 1] });
        // NiiVue logs a mesh it cannot load and resolves without adding it.
        if (!nv.meshes[0]?.positions?.length) {
          await nv.removeAllMeshes();
          throw new Error(`${meshName}: the viewer could not draw this surface.`);
        }
        if (curvatureUrl) await nv.addMeshLayer(0, { url: curvatureUrl, name: curvature?.name ?? partnerCurvature?.name ?? "curv", ...CURVATURE });
        if (replaced()) return false;
        surface = mesh;
        partnerSurface = partnerMesh;
        surfaceNvertLh = meshBuilt.nvertLh;
        surfaceBilateral = meshBuilt.bilateral;
        committedSceneCall = call;
        meshData = { vertices: meshBuilt.vertices, faces: meshBuilt.faces };
        mapLayer = curvatureUrl ? 1 : 0;
        return true;
      }).catch((error) => {
        if (replaced()) return false;
        throw error;
      });
    },
    /**
     * Load a 3D volumetric background NIfTI (mean functional volume or scalar fallback) into
     * multiplanar slice view, clearing any cortical surface. Pass null to clear volumes.
     */
    showVolume(niftiBytes, name, descriptor, sliceView = "multiplanar") {
      const call = ++sceneCalls;
      const replaced = () => call !== sceneCalls;
      return change(async () => {
        if (replaced()) return false;
        await nv.removeAllMeshes();
        surface = null;
        partnerSurface = null;
        surfaceNvertLh = null;
        surfaceBilateral = false;
        meshData = null;
        mapLayer = -1;
        hasMap = false;
        hasMarker = false;
        if (typeof nv.removeAllVolumes === "function") await nv.removeAllVolumes();
        volumeDesc = null;
        invAffine = null;
        hasVolumeOverlay = false;
        if (!niftiBytes || !descriptor) {
          committedSceneCall = call;
          return true;
        }
        const file = new File([niftiBytes], name || "background.nii", { type: "application/octet-stream" });
        suppressLocationPick = true;
        try {
          await nv.loadVolumes([{ url: file, name: file.name, colormap: "gray", isColorbarVisible: false }]);
        } finally {
          suppressLocationPick = false;
        }
        if (replaced()) return false;
        volumeDesc = descriptor;
        invAffine = invertAffine(descriptor.affine);
        committedSceneCall = call;
        nv.is3DCrosshairVisible = true;
        nv.sliceType = VOLUME_SLICE_TYPES[sliceView] ?? SLICE_TYPE.MULTIPLANAR;
        return true;
      }).catch((error) => {
        if (replaced()) return false;
        throw error;
      });
    },
    /** Draw an encoded map (display.js encodeOverlay/encodePolarOverlay) on the surface or volume, or remove it with null. */
    showMap(encoded, colormap, opacity = 1, cmapPoints = null) {
      return change(async () => {
        const resolvedCmap = encoded ? ensureColormap(colormap, cmapPoints) : colormap;
        if (volumeDesc && committedSceneCall === sceneCalls) {
          if (hasVolumeOverlay && nv.volumes?.length > 1 && typeof nv.removeVolume === "function") {
            await nv.removeVolume(1);
            hasVolumeOverlay = false;
          }
          if (!encoded) return;
          const expected = volumeDesc.dims[0] * volumeDesc.dims[1] * volumeDesc.dims[2];
          if (encoded.length !== expected) {
            throw new Error(`The maps have ${encoded.length} voxels but the volume has ${expected}.`);
          }
          const overlayBytes = writeFloat32Nifti(encoded, volumeDesc, { viewerSafe: true });
          const url = new File([overlayBytes], "map.nii", { type: "application/octet-stream" });
          suppressLocationPick = true;
          try {
            await nv.addVolume({
              url,
              name: "map.nii",
              colormap: resolvedCmap,
              calMin: 1,
              calMax: 2,
              colormapType: 0,
              isTransparentBelowCalMin: true,
              opacity,
              isColorbarVisible: false,
              isNearestInterpolation: true,
            });
          } finally {
            suppressLocationPick = false;
          }
          hasVolumeOverlay = true;
          return;
        }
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
          const meshName = partnerSurface ? `${surface.name}+${partnerSurface.name}` : surface.name;
          throw new Error(`The maps have ${encoded.length} vertices but ${meshName} has ${nv.meshes[0].positions.length / 3}.`);
        }
        const url = new File([writeMz3Scalars(encoded)], "map.mz3");
        await nv.addMeshLayer(0, { url, name: "map", colormap: resolvedCmap, calMin: 1, calMax: 2, colormapType: 0, isTransparentBelowCalMin: true, opacity, isColorbarVisible: false });
        hasMap = true;
      });
    },
    /** Highlight a selected vertex (surface) or move crosshair to voxel world mm (volume), or clear with null. */
    showMarker(vertex) {
      return change(async () => {
        if (volumeDesc && committedSceneCall === sceneCalls) {
          if (vertex === null || vertex === undefined || !nv.volumes?.[0]) return;
          const count = volumeDesc.dims[0] * volumeDesc.dims[1] * volumeDesc.dims[2];
          if (!Number.isInteger(vertex) || vertex < 0 || vertex >= count) return;
          const [i, j, k] = indexToVoxel(vertex, volumeDesc.dims);
          // NiiVue 1.0 setCrosshairPos expects world mm coordinates (converted to scene fractions internally).
          const mm = voxelToMm(i, j, k, volumeDesc.affine);
          if (typeof nv.setCrosshairPos === "function" && mm.every(Number.isFinite)) {
            suppressLocationPick = true;
            try {
              nv.setCrosshairPos([mm[0], mm[1], mm[2]]);
            } finally {
              suppressLocationPick = false;
            }
          }
          return;
        }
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
        if (volumeDesc && committedSceneCall === sceneCalls) {
          if (hasVolumeOverlay && nv.volumes?.length > 1 && typeof nv.setVolume === "function") {
            await nv.setVolume(1, { opacity });
          }
          return;
        }
        if (surface && hasMap && nv.meshes[0].layers.length > mapLayer) await nv.setMeshLayerProperty(0, mapLayer, { opacity });
      });
    },
    setView(view, hemisphere) {
      if (volumeDesc && committedSceneCall === sceneCalls) {
        if (Object.hasOwn(VOLUME_SLICE_TYPES, view)) {
          nv.sliceType = VOLUME_SLICE_TYPES[view];
        }
        return;
      }
      const { azimuth, elevation } = cameraFor(view, hemisphere);
      nv.azimuth = azimuth;
      nv.elevation = elevation;
    },
  };
}
