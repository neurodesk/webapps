// Theme-aware interactive 3-panel MPR canvas overlays and frozen-snapshot PNG renderer
// for Mandibular Canal Tracer, powered by `@neurodesk/dental-core/mprViewer`.
import {
  extractOrthoSlice,
  voxelToWorld,
  worldToVoxel,
} from "@neurodesk/dental-core/volume3d";
import {
  createMprCanvasViewer as createSharedMprViewer,
  drawMprCrosshair,
  drawMprMarker,
  drawMprPolyline,
  drawSliceInPanel,
  extractMaskOrthoSlice,
  layoutMprPanels,
  projectVoxelToOrthoPanel,
  renderMprSnapshotPng as renderSharedSnapshotPng,
} from "@neurodesk/dental-core/mprViewer";
import { DEFAULTS } from "./config.js";

export { extractMaskOrthoSlice };

const PLANES = ["axial", "sagittal", "coronal"];
const MASK_COLOR = [34, 197, 94, 130];

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function drawPanelAnnotations(ctx, { plane, rect, transform, volume, slices, palette }, {
  seeds,
  profile,
  rootApexClearance,
  drawCrosshair = false,
}) {
  const { dims, spacing, invAffine } = volume;
  ctx.save();
  ctx.beginPath();
  ctx.rect(rect.x, rect.y, rect.w, rect.h);
  ctx.clip();

  if (drawCrosshair) {
    const cross = projectVoxelToOrthoPanel(plane, slices.sagittal, slices.coronal, slices.axial, dims, spacing, slices);
    const [crossX, crossY] = transform.toCanvas(cross.col, cross.row);
    drawMprCrosshair(ctx, rect, crossX, crossY, palette.info, { alpha: 0.5 });
  }

  // Traced canal centerline projection (full dashed path + highlighted in-plane segments)
  if (Array.isArray(profile) && profile.length >= 2) {
    const projected = profile.map((st) => {
      const [fi, fj, fk] = worldToVoxel(invAffine, st.pointMm[0], st.pointMm[1], st.pointMm[2]);
      const p = projectVoxelToOrthoPanel(plane, fi, fj, fk, dims, spacing, slices);
      const [cx, cy] = transform.toCanvas(p.col, p.row);
      return { cx, cy, deltaMm: p.deltaMm };
    });

    drawMprPolyline(ctx, projected.map((p) => [p.cx, p.cy]), palette.warn, {
      lineWidth: 1.5,
      alpha: 0.45,
      dash: [3, 3],
    });

    ctx.strokeStyle = palette.accent;
    ctx.lineWidth = 2.5;
    ctx.globalAlpha = 0.95;
    ctx.beginPath();
    let drawing = false;
    for (const pt of projected) {
      if (pt.deltaMm <= 2.5) {
        if (!drawing) {
          ctx.moveTo(pt.cx, pt.cy);
          drawing = true;
        } else {
          ctx.lineTo(pt.cx, pt.cy);
        }
      } else {
        drawing = false;
      }
    }
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  // Optional root-apex clearance line
  if (rootApexClearance?.rootApexMm && rootApexClearance?.closestCenterlineMm) {
    const [ai, aj, ak] = worldToVoxel(invAffine, ...rootApexClearance.rootApexMm);
    const [ci, cj, ck] = worldToVoxel(invAffine, ...rootApexClearance.closestCenterlineMm);
    const pa = projectVoxelToOrthoPanel(plane, ai, aj, ak, dims, spacing, slices);
    const pc = projectVoxelToOrthoPanel(plane, ci, cj, ck, dims, spacing, slices);
    const [ax, ay] = transform.toCanvas(pa.col, pa.row);
    const [bx, by] = transform.toCanvas(pc.col, pc.row);
    drawMprPolyline(ctx, [[ax, ay], [bx, by]], palette.danger, { lineWidth: 1.75, dash: [4, 3] });
    ctx.font = "600 11px Inter, system-ui, sans-serif";
    ctx.fillStyle = palette.danger;
    const label = rootApexClearance.wallClearanceMm !== null
      ? `${rootApexClearance.wallClearanceMm.toFixed(1)} mm`
      : `${rootApexClearance.centerlineDistanceMm.toFixed(1)} mm (CL)`;
    ctx.fillText(label, (ax + bx) * 0.5 + 4, (ay + by) * 0.5 - 4);
  }

  const seedSpecs = [
    { key: "startMm", label: "MF", color: palette.accent },
    { key: "endMm", label: "MnF", color: palette.warn },
    { key: "rootApexMm", label: "RA", color: palette.danger },
  ];
  for (const spec of seedSpecs) {
    const pt = seeds?.[spec.key];
    if (!pt) continue;
    const [fi, fj, fk] = worldToVoxel(invAffine, pt[0], pt[1], pt[2]);
    const p = projectVoxelToOrthoPanel(plane, fi, fj, fk, dims, spacing, slices);
    const [cx, cy] = transform.toCanvas(p.col, p.row);
    drawMprMarker(ctx, cx, cy, spec.label, spec.color, { ...palette, fg: spec.color }, {
      radius: p.deltaMm <= 2.5 ? 5 : 4,
      hollow: p.deltaMm > 2.5,
    });
  }

  ctx.restore();
}

export function renderMprSnapshotPng({
  volume,
  seeds,
  profile,
  mask,
  rootApexClearance,
  windowWidth = DEFAULTS.windowWidth,
  windowCenter = DEFAULTS.windowCenter,
  invert = false,
  slices = null,
}) {
  let snapSlices = slices;
  if (!snapSlices) {
    const focusPt =
      rootApexClearance?.closestCenterlineMm ||
      profile?.[Math.floor(profile.length / 2)]?.pointMm ||
      seeds?.startMm ||
      voxelToWorld(
        volume.affine,
        Math.floor(volume.dims[0] / 2),
        Math.floor(volume.dims[1] / 2),
        Math.floor(volume.dims[2] / 2),
      );
    const [fi, fj, fk] = worldToVoxel(volume.invAffine, focusPt[0], focusPt[1], focusPt[2]);
    snapSlices = {
      sagittal: clamp(Math.round(fi), 0, volume.dims[0] - 1),
      coronal: clamp(Math.round(fj), 0, volume.dims[1] - 1),
      axial: clamp(Math.round(fk), 0, volume.dims[2] - 1),
    };
  }

  return renderSharedSnapshotPng(1200, 420, (ctx, { width, height, palette }) => {
    const rects = layoutMprPanels(width, height, "three-up");
    const titles = {
      axial: `Axial Z ${snapSlices.axial + 1}/${volume.dims[2]}`,
      sagittal: `Sagittal X ${snapSlices.sagittal + 1}/${volume.dims[0]}`,
      coronal: `Coronal Y ${snapSlices.coronal + 1}/${volume.dims[1]}`,
    };
    for (const plane of PLANES) {
      const idx = snapSlices[plane];
      const slice = extractOrthoSlice(volume, plane, idx);
      const maskSlice = extractMaskOrthoSlice(mask, volume.dims, plane, idx);
      const transform = drawSliceInPanel(ctx, slice, rects[plane], {
        windowWidth,
        windowCenter,
        maskData: maskSlice,
        maskColor: MASK_COLOR,
        invert,
        title: titles[plane],
        colors: palette,
      });
      drawPanelAnnotations(
        ctx,
        { plane, rect: rects[plane], transform, volume, slices: snapSlices, palette },
        { seeds, profile, rootApexClearance, drawCrosshair: true },
      );
    }
  });
}

export function createMprCanvasViewer(
  canvas,
  { getState, onSliceChange, onPickWorldMm, onHover } = {},
) {
  const viewer = createSharedMprViewer(canvas, {
    layout: "three-up",
    perPanelPan: true,
    wheelMode: "slice",
    panButtons: "shift-or-aux",
    windowWidth: DEFAULTS.windowWidth,
    windowCenter: DEFAULTS.windowCenter,
    zoomRange: [0.5, 4.0],
    maskColor: MASK_COLOR,
    getMaskData: () => getState?.()?.mask ?? null,
    getPanelOverlay: (ctx, panel) => {
      const state = getState?.() || {};
      drawPanelAnnotations(ctx, panel, {
        seeds: state.seeds,
        profile: state.profile,
        rootApexClearance: state.rootApexClearance,
      });
    },
    onSliceChange,
    onPick: (hit) => {
      if (hit.worldMm) onPickWorldMm?.({ plane: hit.plane, voxel: hit.voxel, worldMm: hit.worldMm });
    },
    onHover: (hit) => {
      if (hit.worldMm) onHover?.({ plane: hit.plane, voxel: hit.voxel, worldMm: hit.worldMm, greyValue: hit.intensity });
    },
  });

  return {
    ...viewer,
    setVolume: (vol, focusWorldMm = null) => viewer.setVolume(vol, { focusWorldMm }),
  };
}
