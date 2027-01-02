export const MC_TRI_TABLE: number[][];
export const CUBE_OFFSETS: readonly (readonly [number, number, number])[];
export const MC_EDGE_MID_OFFSETS: readonly (readonly [number, number, number])[];

export function buildCaseAreaTable(dx: number, dy: number, dz: number): Float64Array;
export function computeSurfaceAreaMm2(
  seg: ArrayLike<number>,
  dims: readonly number[],
  spacingMm: readonly number[] | { dx: number; dy: number; dz: number },
  voiMask?: ArrayLike<number> | null,
  options?: { preMaskedVoi?: boolean },
): number;
export function computeIbsiMeshMetrics(
  voxels: readonly (readonly [number, number, number])[],
  bbox: readonly [number, number, number, number, number, number],
  affine: readonly (readonly number[])[],
  originMm: readonly [number, number, number],
): {
  meshVolumeMm3: number;
  meshVolumeMl: number;
  surfaceAreaMm2: number;
  sphericity: number;
  verticesMm: [number, number, number][];
  trianglesMm: [[number, number, number], [number, number, number], [number, number, number]][];
};
