// NiiVue 1.0.0-rc.33 integration bridge for TractStudio.
//
// Owns:
// - NiiVue instance lifecycle, layout modes (3D, 3-Plane, Axial, Coronal, Sagittal)
// - Anatomical / scalar MRI volume loading and 3D render mode (Slices / Composite / Off)
// - Non-destructive multi-layer tract rendering:
//     [0] Main retained/visible streamlines (direction RGB, bundle colors, review colors, length, or scalar)
//     [1] Rejected streamlines overlay (muted red, toggled cleanly)
//     [2] Selected streamlines highlight overlay (fast incremental updates without re-tessellating main tracts)
//     [3] 3D Spherical Brush translucent preview mesh (live 60fps updates via updateMeshPositions)
//     [4] Optional endpoints / ROI preview meshes
// - Cached MVP projection helpers from `viewer.getScreenTiles()`

import NiiVue, { MULTIPLANAR_TYPE, SHOW_RENDER, SLICE_TYPE, VOLUME_RENDER_MODE } from "@niivue/niivue";
import { COLOR_MODE, RENDER_COLORS, REVIEW_STATE } from "../config.js";
import { extractSubsetData } from "../tractogram/model.js";

function makeDegenerateTriangleMesh(name, center = [0, 0, 0], color = [1, 1, 1, 1], opacity = 0) {
  const [x, y, z] = center;
  return {
    kind: "mesh",
    name,
    positions: new Float32Array([x, y, z, x, y, z, x, y, z]),
    indices: new Uint32Array([0, 1, 2]),
    colors: new Uint32Array(3),
    extentsMin: new Float32Array([x, y, z]),
    extentsMax: new Float32Array([x, y, z]),
    clipPlane: new Float32Array([0, 0, 0, 2]),
    opacity,
    visible: false,
    shaderType: "phong",
    sliceShaderType: "",
    color,
    isColorbarVisible: false,
    isLegendVisible: false,
    layers: [],
    perVertexColors: null,
    mz3: {
      positions: new Float32Array([x, y, z, x, y, z, x, y, z]),
      indices: new Uint32Array([0, 1, 2]),
    },
    trx: null,
    jcon: null,
    tractOptions: null,
    connectomeOptions: null,
  };
}

/** Generate a triangulated UV-sphere (unit radius centered at origin) + reusable template. */
export function buildUnitSphereGeometry(latBands = 14, lonBands = 20) {
  const unitPositions = [];
  const indices = [];
  for (let lat = 0; lat <= latBands; lat += 1) {
    const theta = (lat * Math.PI) / latBands;
    const sinT = Math.sin(theta);
    const cosT = Math.cos(theta);
    for (let lon = 0; lon <= lonBands; lon += 1) {
      const phi = (lon * 2 * Math.PI) / lonBands;
      unitPositions.push(Math.cos(phi) * sinT, Math.sin(phi) * sinT, cosT);
    }
  }
  const stride = lonBands + 1;
  for (let lat = 0; lat < latBands; lat += 1) {
    for (let lon = 0; lon < lonBands; lon += 1) {
      const first = lat * stride + lon;
      const second = first + stride;
      indices.push(first, second, first + 1);
      indices.push(second, second + 1, first + 1);
    }
  }
  return {
    unitPositions: new Float32Array(unitPositions),
    indices: new Uint32Array(indices),
  };
}

function buildSpherePositions(unitPositions, center, radius) {
  const out = new Float32Array(unitPositions.length);
  const [cx, cy, cz] = center;
  for (let i = 0; i < unitPositions.length; i += 3) {
    out[i] = cx + unitPositions[i] * radius;
    out[i + 1] = cy + unitPositions[i + 1] * radius;
    out[i + 2] = cz + unitPositions[i + 2] * radius;
  }
  return out;
}

function buildBoxGeometry(center, halfExtents) {
  const [cx, cy, cz] = center;
  const [hx, hy, hz] = halfExtents;
  const positions = new Float32Array([
    cx - hx, cy - hy, cz - hz,
    cx + hx, cy - hy, cz - hz,
    cx + hx, cy + hy, cz - hz,
    cx - hx, cy + hy, cz - hz,
    cx - hx, cy - hy, cz + hz,
    cx + hx, cy - hy, cz + hz,
    cx + hx, cy + hy, cz + hz,
    cx - hx, cy + hy, cz + hz,
  ]);
  const indices = new Uint32Array([
    0, 2, 1, 0, 3, 2,
    4, 5, 6, 4, 6, 7,
    0, 1, 5, 0, 5, 4,
    2, 3, 7, 2, 7, 6,
    0, 4, 7, 0, 7, 3,
    1, 2, 6, 1, 6, 5,
  ]);
  return { positions, indices };
}

function makeTriMesh(name, positions, indices, color, opacity, visible = true) {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    if (positions[i] < minX) minX = positions[i];
    if (positions[i + 1] < minY) minY = positions[i + 1];
    if (positions[i + 2] < minZ) minZ = positions[i + 2];
    if (positions[i] > maxX) maxX = positions[i];
    if (positions[i + 1] > maxY) maxY = positions[i + 1];
    if (positions[i + 2] > maxZ) maxZ = positions[i + 2];
  }
  if (!Number.isFinite(minX)) {
    minX = minY = minZ = maxX = maxY = maxZ = 0;
  }
  return {
    kind: "mesh",
    name,
    positions,
    indices,
    colors: new Uint32Array(positions.length / 3),
    extentsMin: new Float32Array([minX, minY, minZ]),
    extentsMax: new Float32Array([maxX, maxY, maxZ]),
    clipPlane: new Float32Array([0, 0, 0, 2]),
    opacity,
    visible,
    shaderType: "phong",
    sliceShaderType: "",
    color,
    isColorbarVisible: false,
    isLegendVisible: false,
    layers: [],
    perVertexColors: null,
    mz3: { positions, indices },
    trx: null,
    jcon: null,
    tractOptions: null,
    connectomeOptions: null,
  };
}

function makeTractMeshShell(name, trxData, tractOptions, { opacity = 1, visible = true } = {}) {
  const defaultOpts = {
    fiberRadius: 0.45,
    fiberSides: 6,
    minLength: 0,
    decimation: 1,
    colormap: "viridis",
    colormapNegative: "",
    colorBy: "",
    calMin: 0,
    calMax: 0,
    calMinNeg: 0,
    calMaxNeg: 0,
    fixedColor: [255, 255, 255, 255],
    groupColors: null,
    ...tractOptions,
  };
  return {
    kind: "tract",
    name,
    positions: new Float32Array(0),
    indices: new Uint32Array(0),
    colors: new Uint32Array(0),
    extentsMin: new Float32Array([0, 0, 0]),
    extentsMax: new Float32Array([0, 0, 0]),
    clipPlane: new Float32Array([0, 0, 0, 2]),
    opacity,
    visible,
    shaderType: "phong",
    sliceShaderType: "",
    color: [1, 1, 1, 1],
    isColorbarVisible: false,
    isLegendVisible: false,
    layers: [],
    perVertexColors: null,
    mz3: null,
    trx: trxData,
    jcon: null,
    tractOptions: defaultOpts,
    connectomeOptions: null,
  };
}

function computeScalarRange(arr) {
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < arr.length; i += 1) {
    const v = arr[i];
    if (Number.isFinite(v)) {
      if (v < min) min = v;
      if (v > max) max = v;
    }
  }
  return {
    globalMin: Number.isFinite(min) ? min : 0,
    globalMax: Number.isFinite(max) ? max : 1,
  };
}

function emptyTrxAt(center) {
  const [x, y, z] = center;
  return {
    vertices: new Float32Array([x, y, z, x + 1e-4, y, z]),
    offsets: new Uint32Array([0, 2]),
    dpv: {},
    dps: {},
    groups: {},
    dpvMeta: {},
    dpsMeta: {},
  };
}

export class TractViewerBridge {
  constructor(canvasId, { onLocationChange = null } = {}) {
    this.canvasId = canvasId;
    this.onLocationChange = onLocationChange;
    this.viewer = new NiiVue({
      isDragDropEnabled: false,
      backgroundColor: [0.06, 0.07, 0.08, 1],
      crosshairColor: [0.42, 0.65, 0.26, 0.85],
    });
    this.ready = false;
    this.unitSphere = buildUnitSphereGeometry(14, 20);

    // Track mesh slot indices in `viewer.meshes`.
    this.mainMeshIdx = -1;
    this.rejectedMeshIdx = -1;
    this.selectedMeshIdx = -1;
    this.brushMeshIdx = -1;
    this.endpointMeshIdx = -1;
    this.roiMeshIndices = [];

    this.displayOpts = {
      fiberRadius: 0.45,
      opacity: 1.0,
      decimation: 1,
      colorMode: COLOR_MODE.LOCAL_DIRECTION,
      scalarKey: "",
      showRejected: false,
      showUncertain: true,
      showEndpoints: false,
      volumeRender3D: "slices",
      clipEnabled: false,
      clipDepth: 0.0,
      clipAzimuth: 180,
      clipElevation: 0,
    };

    this._lastCenter = [0, 0, 0];
    this._brushVisible = false;
  }

  async attach() {
    if (this.ready) return;
    await this.viewer.attachTo(this.canvasId);
    this.viewer.multiplanarType = MULTIPLANAR_TYPE.GRID;
    this.viewer.sliceType = SLICE_TYPE.RENDER;
    this.viewer.showRender = SHOW_RENDER.ALWAYS;
    this.viewer.isLegendVisible = false;
    this.viewer.volumeRenderMode = VOLUME_RENDER_MODE.SLICES;
    if (this.onLocationChange) {
      this.viewer.createExtensionContext().on("locationChange", (event) => {
        this.onLocationChange(event.detail);
      });
    }
    this.ready = true;
  }

  setLayout(layoutId) {
    if (!this.ready) return;
    const map = {
      render: SLICE_TYPE.RENDER,
      multiplanar: SLICE_TYPE.MULTIPLANAR,
      axial: SLICE_TYPE.AXIAL,
      coronal: SLICE_TYPE.CORONAL,
      sagittal: SLICE_TYPE.SAGITTAL,
    };
    this.viewer.sliceType = map[layoutId] ?? SLICE_TYPE.RENDER;
    this.viewer.drawScene();
  }

  setVolumeRender3D(mode) {
    this.displayOpts.volumeRender3D = mode;
    if (!this.ready) return;
    if (mode === "slices") {
      this.viewer.volumeRenderMode = VOLUME_RENDER_MODE.SLICES;
    } else if (mode === "composite") {
      this.viewer.volumeRenderMode = VOLUME_RENDER_MODE.COMPOSITE;
    }
    if (this.viewer.volumes.length > 0) {
      const targetOpacity = mode === "off" ? 0 : 1;
      void this.viewer.setVolume(0, { opacity: targetOpacity });
    }
    this.viewer.drawScene();
  }

  setClipPlane({ enabled, depth, azimuth, elevation }) {
    this.displayOpts.clipEnabled = Boolean(enabled);
    if (depth !== undefined) this.displayOpts.clipDepth = Number(depth);
    if (azimuth !== undefined) this.displayOpts.clipAzimuth = Number(azimuth);
    if (elevation !== undefined) this.displayOpts.clipElevation = Number(elevation);
    if (!this.ready) return;
    if (this.displayOpts.clipEnabled) {
      this.viewer.setClipPlanes([
        [this.displayOpts.clipDepth, this.displayOpts.clipAzimuth, this.displayOpts.clipElevation],
      ]);
    } else {
      this.viewer.setClipPlanes([]);
    }
    this.viewer.drawScene();
  }

  async loadVolumes(volumeEntries) {
    if (!this.ready) await this.attach();
    if (!volumeEntries.length) {
      await this.viewer.removeAllVolumes();
      return false;
    }
    const specs = volumeEntries.map((entry, idx) => ({
      url: entry.file,
      name: entry.name,
      colormap: entry.colormap ?? (idx === 0 ? "gray" : "viridis"),
      opacity: idx === 0 && this.displayOpts.volumeRender3D === "off" ? 0 : (entry.opacity ?? (idx === 0 ? 1 : 0.65)),
    }));
    await this.viewer.loadVolumes(specs);
    this.setVolumeRender3D(this.displayOpts.volumeRender3D);
    if (this.viewer.sliceType === SLICE_TYPE.RENDER) {
      this.viewer.sliceType = SLICE_TYPE.MULTIPLANAR;
      this.viewer.drawScene();
      return true;
    }
    return false;
  }

  /**
   * Build the full mesh stack for a newly loaded tractogram (initializes slots once so
   * subsequent selection/edit updates never shift camera pivot or scene extents).
   */
  async mountTractogram(tractogram, metrics = null) {
    if (!this.ready) await this.attach();
    await this.viewer.removeAllMeshes();
    this.roiMeshIndices = [];
    this._lastCenter = [...tractogram.bounds.center];

    const placeholderTrx = emptyTrxAt(this._lastCenter);

    // Slot 0: Main retained/visible streamlines
    const mainMesh = makeTractMeshShell("Tractogram", placeholderTrx, {
      fiberRadius: this.displayOpts.fiberRadius,
      decimation: this.displayOpts.decimation,
    });
    await this.viewer.addMesh(mainMesh);
    this.mainMeshIdx = 0;

    // Slot 1: Rejected streamlines
    const rejMesh = makeTractMeshShell(
      "Rejected",
      placeholderTrx,
      {
        fiberRadius: Math.max(0.15, this.displayOpts.fiberRadius * 0.8),
        colorBy: "fixed",
        fixedColor: RENDER_COLORS.rejected,
        decimation: this.displayOpts.decimation,
      },
      { opacity: 0.3, visible: false },
    );
    await this.viewer.addMesh(rejMesh);
    this.rejectedMeshIdx = 1;

    // Slot 2: Selected streamlines highlight
    const selMesh = makeTractMeshShell(
      "Selected",
      placeholderTrx,
      {
        fiberRadius: this.displayOpts.fiberRadius * 1.35 + 0.12,
        colorBy: "fixed",
        fixedColor: RENDER_COLORS.selected,
        decimation: 1,
      },
      { opacity: 1.0, visible: false },
    );
    await this.viewer.addMesh(selMesh);
    this.selectedMeshIdx = 2;

    // Slot 3: Live 3D spherical brush preview mesh (collapsed at center until hovered)
    const initBrushPos = buildSpherePositions(this.unitSphere.unitPositions, this._lastCenter, 0.001);
    const brushMesh = makeTriMesh(
      "BrushSphere",
      initBrushPos,
      new Uint32Array(this.unitSphere.indices),
      RENDER_COLORS.brushMesh,
      0.32,
      false,
    );
    await this.viewer.addMesh(brushMesh);
    this.brushMeshIdx = 3;

    // Slot 4: Endpoint markers mesh
    const epMesh = makeDegenerateTriangleMesh("Endpoints", this._lastCenter, [1.0, 0.78, 0.24, 0.95], 0.95);
    await this.viewer.addMesh(epMesh);
    this.endpointMeshIdx = 4;

    await this.syncTractogram(tractogram, metrics, { full: true });
    // Re-center camera pivot once after initial full tessellation if no volume is loaded.
    if (this.viewer.volumes.length === 0 && typeof this.viewer.model?._setupPivot3D === "function") {
      this.viewer.model._setupPivot3D();
    }
    this.viewer.drawScene();
  }

  /**
   * Synchronize main + rejected + selected + endpoints layers from current session state.
   * Pass `{ selectionOnly: true }` when ONLY selection changed so large base tractograms
   * are NOT re-tessellated!
   */
  async syncTractogram(tractogram, metrics = null, { selectionOnly = false } = {}) {
    if (!this.ready || !tractogram || this.mainMeshIdx < 0) return;

    // Always update the lightweight selection highlight layer.
    await this._syncSelectionLayer(tractogram);
    if (selectionOnly) {
      this.viewer.drawScene();
      return;
    }

    const n = tractogram.streamlineCount;
    const states = tractogram.reviewState;
    const visibleBundles = tractogram.bundles.filter((b) => b.visible);
    const bundleOwner = new Int32Array(n).fill(-1);
    for (let bi = 0; bi < visibleBundles.length; bi += 1) {
      const idx = visibleBundles[bi].indices;
      for (let i = 0; i < idx.length; i += 1) {
        if (idx[i] < n) bundleOwner[idx[i]] = bi;
      }
    }

    const mainIndices = [];
    const rejectedIndices = [];
    for (let s = 0; s < n; s += 1) {
      if (bundleOwner[s] === -1) continue;
      const st = states[s];
      if (st === REVIEW_STATE.REJECTED) {
        rejectedIndices.push(s);
      } else if (st === REVIEW_STATE.UNCERTAIN && !this.displayOpts.showUncertain) {
        continue;
      } else {
        mainIndices.push(s);
      }
    }

    // Update Slot 0 (Main retained streamlines)
    const mainMesh = this.viewer.meshes[this.mainMeshIdx];
    if (mainIndices.length === 0) {
      mainMesh.trx = emptyTrxAt(this._lastCenter);
      mainMesh.visible = false;
      await this.viewer.setTractOptions(this.mainMeshIdx, { groupColors: null });
    } else {
      const uMain = Uint32Array.from(mainIndices);
      const sub = extractSubsetData(tractogram, uMain);
      const dps = { ...sub.dps };
      const dpv = { ...sub.dpv };
      const groups = {};
      const dpvMeta = {};
      const dpsMeta = {};

      if (metrics?.lengthMm) {
        const lenArr = new Float32Array(uMain.length);
        for (let i = 0; i < uMain.length; i += 1) lenArr[i] = metrics.lengthMm[uMain[i]];
        dps.length_mm = lenArr;
      }

      // Build review-state and per-bundle groups mapped to subset indices 0..uMain.length-1.
      const revGroups = { unreviewed: [], accepted: [], uncertain: [] };
      const bundleGroups = visibleBundles.map(() => []);
      for (let i = 0; i < uMain.length; i += 1) {
        const origId = uMain[i];
        const st = states[origId];
        if (st === REVIEW_STATE.ACCEPTED) revGroups.accepted.push(i);
        else if (st === REVIEW_STATE.UNCERTAIN) revGroups.uncertain.push(i);
        else revGroups.unreviewed.push(i);
        const bi = bundleOwner[origId];
        if (bi >= 0) bundleGroups[bi].push(i);
      }
      groups.unreviewed = Uint32Array.from(revGroups.unreviewed);
      groups.accepted = Uint32Array.from(revGroups.accepted);
      groups.uncertain = Uint32Array.from(revGroups.uncertain);
      visibleBundles.forEach((b, bi) => {
        groups[b.id] = Uint32Array.from(bundleGroups[bi]);
      });

      for (const [k, v] of Object.entries(dpv)) dpvMeta[k] = computeScalarRange(v);
      for (const [k, v] of Object.entries(dps)) dpsMeta[k] = computeScalarRange(v);

      mainMesh.trx = {
        vertices: sub.vertices,
        offsets: sub.offsets,
        dpv,
        dps,
        groups,
        dpvMeta,
        dpsMeta,
      };
      mainMesh.visible = true;
      mainMesh.opacity = this.displayOpts.opacity;

      const tractOpts = {
        fiberRadius: this.displayOpts.fiberRadius,
        fiberSides: this.displayOpts.decimation > 1 ? 5 : 6,
        decimation: this.displayOpts.decimation,
        groupColors: null,
        colorBy: "",
        colormap: "viridis",
        calMin: 0,
        calMax: 0,
      };
      const cm = this.displayOpts.colorMode;
      if (cm === COLOR_MODE.GLOBAL_DIRECTION) {
        tractOpts.colorBy = "global";
      } else if (cm === COLOR_MODE.BUNDLE) {
        const gc = {};
        for (const b of visibleBundles) gc[b.id] = b.color;
        tractOpts.groupColors = gc;
      } else if (cm === COLOR_MODE.REVIEW_STATE) {
        tractOpts.groupColors = {
          unreviewed: RENDER_COLORS.unreviewed,
          accepted: RENDER_COLORS.accepted,
          uncertain: RENDER_COLORS.uncertain,
        };
      } else if (cm === COLOR_MODE.LENGTH && dps.length_mm) {
        tractOpts.colorBy = "dps:length_mm";
      } else if (cm === COLOR_MODE.SCALAR && this.displayOpts.scalarKey) {
        const key = this.displayOpts.scalarKey;
        if (key.startsWith("dpv:") && dpv[key.slice(4)]) tractOpts.colorBy = key;
        else if (key.startsWith("dps:") && dps[key.slice(4)]) tractOpts.colorBy = key;
      }
      await this.viewer.setTractOptions(this.mainMeshIdx, tractOpts);
    }

    // Update Slot 1 (Rejected streamlines)
    const rejMesh = this.viewer.meshes[this.rejectedMeshIdx];
    if (!this.displayOpts.showRejected || rejectedIndices.length === 0) {
      rejMesh.visible = false;
      rejMesh.trx = emptyTrxAt(this._lastCenter);
      await this.viewer.setTractOptions(this.rejectedMeshIdx, { groupColors: null });
    } else {
      const subRej = extractSubsetData(tractogram, Uint32Array.from(rejectedIndices));
      rejMesh.trx = {
        vertices: subRej.vertices,
        offsets: subRej.offsets,
        dpv: {},
        dps: {},
        groups: {},
        dpvMeta: {},
        dpsMeta: {},
      };
      rejMesh.visible = true;
      rejMesh.opacity = 0.28;
      await this.viewer.setTractOptions(this.rejectedMeshIdx, {
        fiberRadius: Math.max(0.12, this.displayOpts.fiberRadius * 0.75),
        decimation: this.displayOpts.decimation,
        colorBy: "fixed",
        fixedColor: RENDER_COLORS.rejected,
        groupColors: null,
      });
    }

    // Update Slot 4 (Endpoints overlay when enabled)
    await this._syncEndpointsLayer(tractogram, mainIndices);
    this.viewer.drawScene();
  }

  async _syncSelectionLayer(tractogram) {
    const selMesh = this.viewer.meshes[this.selectedMeshIdx];
    if (!selMesh) return;
    const sel = tractogram.selection;
    const selIndices = [];
    for (let s = 0; s < sel.length; s += 1) {
      if (sel[s]) selIndices.push(s);
    }
    if (selIndices.length === 0) {
      selMesh.visible = false;
      selMesh.trx = emptyTrxAt(this._lastCenter);
      await this.viewer.setTractOptions(this.selectedMeshIdx, { groupColors: null });
      return;
    }
    const subSel = extractSubsetData(tractogram, Uint32Array.from(selIndices));
    selMesh.trx = {
      vertices: subSel.vertices,
      offsets: subSel.offsets,
      dpv: {},
      dps: {},
      groups: {},
      dpvMeta: {},
      dpsMeta: {},
    };
    selMesh.visible = true;
    selMesh.opacity = 1.0;
    await this.viewer.setTractOptions(this.selectedMeshIdx, {
      fiberRadius: Math.max(this.displayOpts.fiberRadius * 1.4, this.displayOpts.fiberRadius + 0.15),
      fiberSides: 6,
      decimation: 1,
      colorBy: "fixed",
      fixedColor: RENDER_COLORS.selected,
      groupColors: null,
    });
  }

  async _syncEndpointsLayer(tractogram, mainIndices) {
    const epMesh = this.viewer.meshes[this.endpointMeshIdx];
    if (!epMesh) return;
    if (!this.displayOpts.showEndpoints || mainIndices.length === 0) {
      epMesh.visible = false;
      return;
    }
    // Build lightweight octahedron markers at both endpoints (capped to 4000 streamlines for interactivity).
    const step = Math.max(1, Math.ceil(mainIndices.length / 4000));
    const count = Math.ceil(mainIndices.length / step) * 2;
    const r = Math.max(0.25, this.displayOpts.fiberRadius * 1.6);
    const positions = new Float32Array(count * 6 * 3);
    const indices = new Uint32Array(count * 8 * 3);
    const octVerts = [
      [r, 0, 0], [-r, 0, 0], [0, r, 0], [0, -r, 0], [0, 0, r], [0, 0, -r],
    ];
    const octTris = [
      0, 2, 4, 2, 1, 4, 1, 3, 4, 3, 0, 4,
      2, 0, 5, 1, 2, 5, 3, 1, 5, 0, 3, 5,
    ];
    let pOff = 0;
    let iOff = 0;
    let vBase = 0;
    const addPoint = (x, y, z) => {
      for (let k = 0; k < 6; k += 1) {
        positions[pOff++] = x + octVerts[k][0];
        positions[pOff++] = y + octVerts[k][1];
        positions[pOff++] = z + octVerts[k][2];
      }
      for (let k = 0; k < 24; k += 1) indices[iOff++] = vBase + octTris[k];
      vBase += 6;
    };
    const { vertices, offsets } = tractogram;
    for (let i = 0; i < mainIndices.length; i += step) {
      const s = mainIndices[i];
      const a = offsets[s] * 3;
      const b = (offsets[s + 1] - 1) * 3;
      addPoint(vertices[a], vertices[a + 1], vertices[a + 2]);
      addPoint(vertices[b], vertices[b + 1], vertices[b + 2]);
    }
    epMesh.positions = positions;
    epMesh.indices = indices;
    epMesh.colors = new Uint32Array(vBase);
    epMesh.mz3 = { positions, indices };
    epMesh.visible = true;
    epMesh._dataVersion = (epMesh._dataVersion ?? 0) + 1;
    await this.viewer.setMesh(this.endpointMeshIdx, { visible: true, opacity: 0.95 });
  }

  /** Move and resize the live 3D translucent spherical brush mesh without shifting camera. */
  updateBrushSphere(centerMM, radiusMm, visible = true) {
    if (!this.ready || this.brushMeshIdx < 0) return;
    const brushMesh = this.viewer.meshes[this.brushMeshIdx];
    if (!brushMesh) return;
    if (!visible || !centerMM) {
      if (this._brushVisible) {
        this._brushVisible = false;
        brushMesh.visible = false;
        this.viewer.drawScene();
      }
      return;
    }
    const positions = buildSpherePositions(this.unitSphere.unitPositions, centerMM, Math.max(0.05, radiusMm));
    brushMesh.visible = true;
    this._brushVisible = true;
    this.viewer.updateMeshPositions(this.brushMeshIdx, positions);
    this.viewer.drawScene();
  }

  /** Render translucent 3D preview meshes for active Sphere and Box ROIs. */
  async syncRoiMeshes(rois) {
    if (!this.ready) return;
    // Remove previous ROI meshes from highest index downward so base indices stay untouched.
    for (let i = this.roiMeshIndices.length - 1; i >= 0; i -= 1) {
      this.viewer.removeMesh(this.roiMeshIndices[i]);
    }
    this.roiMeshIndices = [];

    for (const roi of rois) {
      if (roi.enabled === false) continue;
      if (roi.type !== "sphere" && roi.type !== "box") continue;
      const color = roi.logic === "not" ? RENDER_COLORS.roiExclude : RENDER_COLORS.roiInclude;
      let mesh;
      if (roi.type === "sphere") {
        const pos = buildSpherePositions(this.unitSphere.unitPositions, roi.center, roi.radiusMm);
        mesh = makeTriMesh(`ROI:${roi.name}`, pos, new Uint32Array(this.unitSphere.indices), color, 0.28, true);
      } else {
        const { positions, indices } = buildBoxGeometry(roi.center, roi.halfExtents);
        mesh = makeTriMesh(`ROI:${roi.name}`, positions, indices, color, 0.28, true);
      }
      await this.viewer.addMesh(mesh);
      this.roiMeshIndices.push(this.viewer.meshes.length - 1);
    }
    this.viewer.drawScene();
  }

  /** Return the active 3D render tile `{ mvpMatrix, leftTopWidthHeight }` or null. */
  getRenderTile() {
    if (!this.ready) return null;
    const tiles = this.viewer.getScreenTiles();
    return tiles.find((t) => t.axCorSag === SLICE_TYPE.RENDER && t.mvpMatrix && t.leftTopWidthHeight) ?? null;
  }

  /** Return whichever tile (2D slice or 3D render) contains canvas backing-store point `(cx, cy)`. */
  getTileAtCanvasPoint(cx, cy) {
    if (!this.ready) return null;
    const tiles = this.viewer.getScreenTiles();
    for (const t of tiles) {
      const rect = t.leftTopWidthHeight;
      if (!rect) continue;
      if (cx >= rect[0] && cx <= rect[0] + rect[2] && cy >= rect[1] && cy <= rect[1] + rect[3]) {
        return t;
      }
    }
    return null;
  }

  /** Convert a DOM PointerEvent to canvas backing-store pixels `[x, y]`. */
  clientToCanvas(clientX, clientY) {
    if (!this.ready) return null;
    return this.viewer.clientToCanvas(clientX, clientY);
  }

  canvasToMM(cx, cy) {
    if (!this.ready) return null;
    return this.viewer.canvasToMM(cx, cy);
  }

  destroy() {
    if (this.ready) {
      this.viewer.destroy();
      this.ready = false;
    }
  }
}
