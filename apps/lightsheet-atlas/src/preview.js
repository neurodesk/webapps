// Fast, memory-bounded NIfTI preview of a loaded light-sheet stack so users can inspect
// orientation and image quality before launching registration or cell detection.
import { createNiftiFromData } from "@neurodesk/webapp-components/file-io/nifti";
import { displayWindow } from "@neurodesk/lightsheet-atlas/outputs";
import { gridHeader } from "@neurodesk/lightsheet-atlas/registration";
import { atlasOrderShape, parseOrientation } from "@neurodesk/lightsheet-atlas/space";

export const PREVIEW_MAX_VOXELS = 4_000_000;
const AXES = ["z", "y", "x"];

function positiveNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function positiveSpacing(raw) {
  return raw.map((v) => positiveNumber(v) ?? 1);
}

/**
 * Picks the finest OME-Zarr level fitting inside `maxVoxels`, or the coarsest level if all
 * exceed it. Plain TIFF stacks always use level 0.
 */
export function choosePreviewLevel(stack, { voxelSizeUm, maxVoxels = PREVIEW_MAX_VOXELS } = {}) {
  const baseSpacing = positiveSpacing(
    voxelSizeUm ?? [stack.voxelSizeUm?.z, stack.voxelSizeUm?.y, stack.voxelSizeUm?.x],
  );
  if (!Array.isArray(stack.levels) || stack.levels.length <= 1) {
    return { level: 0, shape: stack.shape, voxelSizeUm: baseSpacing, levelScale: [1, 1, 1] };
  }
  const top = stack.levels[0];
  const levelInfo = (level, index) => {
    const levelScale = AXES.map((axis, k) => {
      const declared = level.scale?.[axis];
      const base = top.scale?.[axis];
      return declared > 0 && base > 0 ? declared / base : top.shape[k] / level.shape[k];
    });
    const spacing = baseSpacing.map((v, k) => v * levelScale[k]);
    return { level: index, shape: level.shape, voxelSizeUm: spacing, levelScale };
  };
  for (let i = 0; i < stack.levels.length; i++) {
    const candidate = stack.levels[i];
    const voxels = candidate.shape[0] * candidate.shape[1] * candidate.shape[2];
    if (voxels <= maxVoxels) return levelInfo(candidate, i);
  }
  return levelInfo(stack.levels[stack.levels.length - 1], stack.levels.length - 1);
}

/** Integer [sz, sy, sx] subsampling strides keeping thin z-stacks intact while bounding voxels. */
export function previewStrides(shape, maxVoxels = PREVIEW_MAX_VOXELS) {
  const [nz, ny, nx] = shape;
  const total = nz * ny * nx;
  if (total <= maxVoxels) return [1, 1, 1];
  const sz = nz <= 64
    ? 1
    : Math.max(1, Math.min(Math.floor(nz / 32), Math.ceil(Math.cbrt(total / maxVoxels))));
  const outZ = Math.ceil(nz / sz);
  const sxy = Math.max(1, Math.ceil(Math.sqrt((outZ * ny * nx) / maxVoxels)));
  return [sz, sxy, sxy];
}

/**
 * Reads a strided Float32 preview volume from `stack` (z slowest, x fastest) without loading
 * the full-resolution stack into memory.
 */
export async function readPreviewVolume(stack, { voxelSizeUm, maxVoxels = PREVIEW_MAX_VOXELS, signal, onProgress } = {}) {
  const rawMetadata = voxelSizeUm ?? [stack.voxelSizeUm?.z, stack.voxelSizeUm?.y, stack.voxelSizeUm?.x];
  const metadataVoxelSizeUm = [0, 1, 2].map((k) => positiveNumber(rawMetadata[k]));
  const source = choosePreviewLevel(stack, { voxelSizeUm: rawMetadata, maxVoxels });
  const [sz, sy, sx] = previewStrides(source.shape, maxVoxels);
  const [nz, ny, nx] = source.shape;
  const outZ = Math.ceil(nz / sz);
  const outY = Math.ceil(ny / sy);
  const outX = Math.ceil(nx / sx);
  const data = new Float32Array(outZ * outY * outX);
  for (let oz = 0; oz < outZ; oz++) {
    signal?.throwIfAborted();
    const plane = await stack.readPlane(oz * sz, source.level);
    signal?.throwIfAborted();
    const zOffset = oz * outY * outX;
    for (let oy = 0; oy < outY; oy++) {
      const srcRow = oy * sy * nx;
      const dstRow = zOffset + oy * outX;
      for (let ox = 0; ox < outX; ox++) {
        data[dstRow + ox] = plane[srcRow + ox * sx];
      }
    }
    onProgress?.((oz + 1) / outZ);
  }
  const spacingUm = [
    source.voxelSizeUm[0] * sz,
    source.voxelSizeUm[1] * sy,
    source.voxelSizeUm[2] * sx,
  ];
  return {
    data,
    shape: [outZ, outY, outX],
    spacingUm,
    metadataVoxelSizeUm,
    level: source.level,
    levelScale: source.levelScale,
    strides: [sz, sy, sx],
  };
}

/**
 * Resolves physical preview voxel spacing (µm along z, y, x) from current form values,
 * falling back to stack metadata and then 1 µm, scaled by pyramid `levelScale` and `strides`.
 */
export function resolvePreviewSpacingUm(preview, voxelSizeUm) {
  const levelScale = preview.levelScale ?? [1, 1, 1];
  const strides = preview.strides ?? [1, 1, 1];
  const metadata = preview.metadataVoxelSizeUm ?? null;
  return [0, 1, 2].map((k) => {
    const fromForm = positiveNumber(voxelSizeUm?.[k]);
    if (fromForm !== null) return fromForm * levelScale[k] * strides[k];
    const fromMeta = positiveNumber(metadata?.[k]);
    if (fromMeta !== null) return fromMeta * levelScale[k] * strides[k];
    const cached = positiveNumber(preview.spacingUm?.[k]);
    if (cached !== null) return cached;
    return levelScale[k] * strides[k];
  });
}

/** Reorients a preview volume into BrainGlobe `asr` order and encodes display-windowed NIfTI bytes. */
export function buildPreviewNifti(preview, { orientation = "asr", voxelSizeUm } = {}) {
  let effectiveOrientation = "asr";
  let axes;
  try {
    axes = parseOrientation(orientation);
    effectiveOrientation = String(orientation).trim().toLowerCase();
  } catch {
    axes = parseOrientation("asr");
  }
  const [nz, ny, nx] = preview.shape;
  const outShape = [0, 0, 0];
  axes.forEach((axis, i) => {
    outShape[axis.atlasAxis] = preview.shape[i];
  });
  const [A, S] = outShape;
  const reoriented = new Float32Array(preview.data.length);
  const index = [0, 0, 0];
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const src = [z, y, x];
        for (let k = 0; k < 3; k++) {
          index[axes[k].atlasAxis] = axes[k].flip ? preview.shape[k] - 1 - src[k] : src[k];
        }
        reoriented[index[0] + A * (index[1] + S * index[2])] = preview.data[(z * ny + y) * nx + x];
      }
    }
  }
  const sourceSpacingUm = resolvePreviewSpacingUm(preview, voxelSizeUm);
  const spacingUm = atlasOrderShape(sourceSpacingUm, effectiveOrientation);
  const header = gridHeader(outShape, spacingUm);
  const bytes = new Uint8Array(createNiftiFromData(reoriented, header, displayWindow(reoriented)));
  return { bytes, shape: outShape, spacingUm, orientation: effectiveOrientation };
}

/**
 * Serializes async viewer transitions with a monotonic revision counter so rapid form edits
 * or run transitions never overlap `loadVolumes` and superseded updates cannot commit stale state.
 */
export function createViewQueue() {
  let revision = 0;
  let queue = Promise.resolve();
  return {
    get revision() {
      return revision;
    },
    enqueue(task) {
      const myRevision = ++revision;
      const isCurrent = () => myRevision === revision;
      const run = queue.catch(() => {}).then(async () => {
        if (!isCurrent()) return { skipped: true, revision: myRevision };
        const value = await task(isCurrent);
        return { skipped: !isCurrent(), revision: myRevision, value };
      });
      queue = run.catch(() => {});
      return run;
    },
  };
}
