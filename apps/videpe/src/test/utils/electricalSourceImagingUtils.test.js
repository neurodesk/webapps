import { describe, it, expect } from 'vitest';
import {
  calculateSourcePower,
  getMaxSourcePowerLocation,
  convertSourcePowersToConnectome,
  convertSourcePowersToVolume,
  electricalSourceImaging,
  findSourceGridBasis,
  mapPositionsToGridIndices,
  ijkIndexToFlatIndex,
  buildAffineMatrix,
  buildSourceVolumeGrid,
  matchChannelsToInverseSolution,
  matchVoltagesToInverseSolution,
  findNonEegChannelsAmongNeeded,
  detectInverseSolutionMethod,
} from '@/utils/electricalSourceImagingUtils';
import { ESI_LAYER_URL } from '@/utils/NiiViewer.utils';
import { estimateGridSpacing } from '../../utils/electricalSourceImagingUtils';

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const length = (v) => Math.hypot(v[0], v[1], v[2]);

// ─── Fixtures ────────────────────────────────────────────────────────────────
//
// SINGLE_SOURCE_FILTERS: 1 inside source, 2 channels.
// Filter rows: x=[1,2], y=[3,4], z=[5,6] — small integers so expected powers are
// easy to verify by hand. channelVoltages is intentionally excluded so each test
// can pass its own without repeating the rest.
const SINGLE_SOURCE_FILTERS = {
  flatSourceFilters: new Float64Array([1, 2, 3, 4, 5, 6]),
  nInsideSources: 1,
  nChannels: 2,
};

// TWO_SOURCE_FILTERS: 2 inside sources, 2 channels.
// source 0: x=[1,0], y=[0,1], z=[0,0]  — responds to ch0 in x, ch1 in y
// source 1: x=[0,0], y=[0,0], z=[1,1]  — responds to both channels in z only
// With channelVoltages=[2,3]: source 0 power=13, source 1 power=25 (verified below).
const TWO_SOURCE_FILTERS = {
  flatSourceFilters: new Float64Array([
    1,
    0,
    0,
    1,
    0,
    0, // source 0 (x-row, y-row, z-row)
    0,
    0,
    0,
    0,
    1,
    1, // source 1 (x-row, y-row, z-row)
  ]),
  nInsideSources: 2,
  nChannels: 2,
};

// ─── calculateSourcePower ────────────────────────────────────────────────────
//
// Power at each source = momentX² + momentY² + momentZ²
// where moment = filter_row · channelVoltages (dot product).

describe('calculateSourcePower', () => {
  it('returns a Float64Array of length nInsideSources', () => {
    const result = calculateSourcePower({ ...SINGLE_SOURCE_FILTERS, channelVoltages: [1, 0] });

    expect(result).toBeInstanceOf(Float64Array);
    expect(result).toHaveLength(SINGLE_SOURCE_FILTERS.nInsideSources);
  });

  it('computes the correct power for a single source with one active channel', () => {
    // channelVoltages = [1, 0] — only channel 0 contributes
    // momentX = 1×1 + 2×0 = 1,  momentY = 3×1 + 4×0 = 3,  momentZ = 5×1 + 6×0 = 5
    // power = 1² + 3² + 5² = 35
    const result = calculateSourcePower({ ...SINGLE_SOURCE_FILTERS, channelVoltages: [1, 0] });

    expect(result[0]).toBe(35);
  });

  it('computes the correct power when all channels contribute', () => {
    // channelVoltages = [1, 1] — both channels active
    // momentX = 1+2 = 3,  momentY = 3+4 = 7,  momentZ = 5+6 = 11
    // power = 9 + 49 + 121 = 179
    const result = calculateSourcePower({ ...SINGLE_SOURCE_FILTERS, channelVoltages: [1, 1] });

    expect(result[0]).toBe(179);
  });

  it('computes independent powers for multiple sources and verifies row-major indexing', () => {
    // channelVoltages = [2, 3]
    // source 0: momentX=2×1+3×0=2, momentY=2×0+3×1=3, momentZ=0  → power = 4+9+0 = 13
    // source 1: momentX=0,         momentY=0,           momentZ=2×1+3×1=5 → power = 25
    const result = calculateSourcePower({ ...TWO_SOURCE_FILTERS, channelVoltages: [2, 3] });

    expect(result[0]).toBe(13);
    expect(result[1]).toBe(25);
  });

  it('returns all zeros when channel voltages are all zero', () => {
    const result = calculateSourcePower({ ...SINGLE_SOURCE_FILTERS, channelVoltages: [0, 0] });

    expect(Array.from(result)).toEqual([0]);
  });
});

// ─── getMaxSourcePowerLocation ────────────────────────────────────────────────
//
// Picks out the single inside-brain position with the highest power — used to snap the
// NiiVue 3D crosshair to the peak on each new EEG click. indexOfMax's own argmax
// correctness is covered separately (see arrayAndMatrixMathUtils.test.js) — this only
// needs to verify the position lookup lines up with whichever index it returns.

describe('getMaxSourcePowerLocation', () => {
  it('returns the insideSourcePositions entry at the highest-power index', () => {
    const result = getMaxSourcePowerLocation({
      sourcePowers: [13, 25],
      insideSourcePositions: [
        [-5, 15, 10],
        [0, 10, 15],
      ],
    });

    expect(result).toEqual([0, 10, 15]); // index 1 — the higher-power source
  });
});

// ─── findSourceGridBasis ──────────────────────────────────────────────────────
//
// FieldTrip source grids are warped into subject space, which rotates the grid's own
// axes away from world x/y/z but preserves true 3D spacing exactly (verified against a
// real *_inversefilters.mat sample: nearest-neighbor distance was exact to the mm, but
// per-axis spacing was not — see conversation). findSourceGridBasis recovers that
// rotated basis from an anchor point's neighbor offsets so positions can later be
// mapped to exact integer voxel indices instead of lossy axis-aligned rounding.

describe('findSourceGridBasis', () => {
  it('returns an estimatedGridSpacing of 6 for a 6mm cube', () => {
    const positions = [];
    for (let i = 0; i < 3; i++)
      for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) positions.push([i * 6, j * 6, k * 6]);

    const result = estimateGridSpacing(positions);
    expect(result).not.toBeNull();
    expect(result).toBeCloseTo(6, 5);
  });

  it('recovers spacing and an orthogonal basis for a simple axis-aligned grid', () => {
    // 3×3×3 grid, 2mm spacing, no rotation — the simplest possible case.
    const positions = [];
    for (let i = 0; i < 3; i++)
      for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) positions.push([i * 2, j * 2, k * 2]);

    const result = findSourceGridBasis(positions);

    expect(result).not.toBeNull();
    expect(result.gridSpacing).toBeCloseTo(2, 5);
    for (const v of result.basis) expect(length(v)).toBeCloseTo(2, 5);
  });

  it('recovers the rotated basis for a grid rotated 30° about the z-axis', () => {
    const angle = Math.PI / 6;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const rotate = ([x, y, z]) => [x * cos - y * sin, x * sin + y * cos, z];

    const positions = [];
    for (let i = -1; i <= 1; i++)
      for (let j = -1; j <= 1; j++)
        for (let k = -1; k <= 1; k++) positions.push(rotate([i * 5, j * 5, k * 5]));

    const result = findSourceGridBasis(positions);

    expect(result).not.toBeNull();
    expect(result.gridSpacing).toBeCloseTo(5, 5);
    const [e1, e2, e3] = result.basis;
    for (const v of result.basis) expect(length(v)).toBeCloseTo(5, 5);
    // it's a rotation of a cube, so the basis vectors must stay mutually orthogonal
    expect(dot(e1, e2)).toBeCloseTo(0, 5);
    expect(dot(e1, e3)).toBeCloseTo(0, 5);
    expect(dot(e2, e3)).toBeCloseTo(0, 5);
  });

  it('returns null for a point cloud with no regular grid structure', () => {
    const positions = [
      [0, 0, 0],
      [1, 7, 3],
      [9, 2, 8],
      [4, 4, 4],
    ];

    expect(findSourceGridBasis(positions)).toBeNull();
  });

  it('returns null when there are too few points to form a grid', () => {
    expect(
      findSourceGridBasis([
        [0, 0, 0],
        [1, 0, 0],
        [0, 1, 0],
      ])
    ).toBeNull();
  });
});

// ─── mapPositionsToGridIndices ────────────────────────────────────────────────
//
// Given the {anchor, basis} findSourceGridBasis already found, projects every source
// position onto the basis to get its integer (i,j,k) grid index — solving
// offset = i*b1 + j*b2 + k*b3 for (i,j,k), then shifting so the minimum index in
// each axis lands at 0 (indices are relative to an arbitrary anchor point, which
// could sit anywhere inside the grid, not necessarily at its corner).

describe('mapPositionsToGridIndices', () => {
  // 3×3×3 grid, 2mm spacing, axis-aligned — same shape as findSourceGridBasis's simplest
  // test case, but the basis is supplied directly here so this function is tested in isolation.
  const AXIS_ALIGNED_POSITIONS = [];
  for (let i = 0; i < 3; i++)
    for (let j = 0; j < 3; j++)
      for (let k = 0; k < 3; k++) AXIS_ALIGNED_POSITIONS.push([i * 2, j * 2, k * 2]);
  const AXIS_ALIGNED_BASIS = [
    [2, 0, 0],
    [0, 2, 0],
    [0, 0, 2],
  ];
  // anchor is the grid's own centre point [2,2,2] (i=j=k=1), not a corner — indices found
  // relative to it are expected to include negatives before the zero-shift is applied.
  const AXIS_ALIGNED_ANCHOR = [2, 2, 2];

  it('returns one grid index per source position, in the same order', () => {
    const { sourceVolumeIndices } = mapPositionsToGridIndices(
      AXIS_ALIGNED_POSITIONS,
      AXIS_ALIGNED_ANCHOR,
      AXIS_ALIGNED_BASIS
    );

    expect(sourceVolumeIndices).toHaveLength(AXIS_ALIGNED_POSITIONS.length);
  });

  it('shifts indices so the minimum lands at [0,0,0] and the maximum at [2,2,2] for a 3×3×3 grid', () => {
    const { sourceVolumeIndices } = mapPositionsToGridIndices(
      AXIS_ALIGNED_POSITIONS,
      AXIS_ALIGNED_ANCHOR,
      AXIS_ALIGNED_BASIS
    );

    const min = [0, 1, 2].map((axis) =>
      Math.min(...sourceVolumeIndices.map((index) => index[axis]))
    );
    const max = [0, 1, 2].map((axis) =>
      Math.max(...sourceVolumeIndices.map((index) => index[axis]))
    );
    expect(min).toEqual([0, 0, 0]);
    expect(max).toEqual([2, 2, 2]);
  });

  it('returns exact, zero-based integer indices for known corner and centre positions', () => {
    const { sourceVolumeIndices } = mapPositionsToGridIndices(
      AXIS_ALIGNED_POSITIONS,
      AXIS_ALIGNED_ANCHOR,
      AXIS_ALIGNED_BASIS
    );

    // AXIS_ALIGNED_POSITIONS is built with i outermost, k innermost, each 0..2 — so
    // position [0,0,0] is index 0, the anchor [2,2,2] is index 13 (i=j=k=1), and the
    // far corner [4,4,4] is the last index, 26 (i=j=k=2).
    expect(sourceVolumeIndices[0]).toEqual([0, 0, 0]); // lowest corner
    expect(sourceVolumeIndices[13]).toEqual([1, 1, 1]); // the anchor itself → centre of the shifted grid
    expect(sourceVolumeIndices[26]).toEqual([2, 2, 2]); // far corner
  });

  it('rounds near-integer floating-point solutions to exact integers for a rotated basis', () => {
    // Same rotated-30°-about-z setup as findSourceGridBasis's rotation test — the linear
    // solve involves cos/sin, so raw results land close to but not exactly on integers
    // (e.g. 1.9999999998) until Math.round is applied.
    const angle = Math.PI / 6;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const rotate = ([x, y, z]) => [x * cos - y * sin, x * sin + y * cos, z];

    const positions = [];
    for (let i = -1; i <= 1; i++)
      for (let j = -1; j <= 1; j++)
        for (let k = -1; k <= 1; k++) positions.push(rotate([i * 5, j * 5, k * 5]));

    const anchor = rotate([0, 0, 0]); // = [0,0,0], the grid's own centre point
    const basis = [rotate([5, 0, 0]), rotate([0, 5, 0]), rotate([0, 0, 5])];

    const { sourceVolumeIndices } = mapPositionsToGridIndices(positions, anchor, basis);

    for (const [i, j, k] of sourceVolumeIndices) {
      expect(Number.isInteger(i)).toBe(true);
      expect(Number.isInteger(j)).toBe(true);
      expect(Number.isInteger(k)).toBe(true);
    }
    const min = [0, 1, 2].map((axis) =>
      Math.min(...sourceVolumeIndices.map((index) => index[axis]))
    );
    const max = [0, 1, 2].map((axis) =>
      Math.max(...sourceVolumeIndices.map((index) => index[axis]))
    );
    expect(min).toEqual([0, 0, 0]);
    expect(max).toEqual([2, 2, 2]);
  });

  it('returns gridDimensions of [3,3,3] for a 3×3×3 grid, regardless of anchor position', () => {
    // dimensions = (max index - min index + 1) per axis — since indices span 0..2 on
    // every axis after the zero-shift, each dimension should be 3, not 2 (max) or off by one.
    const { gridDimensions } = mapPositionsToGridIndices(
      AXIS_ALIGNED_POSITIONS,
      AXIS_ALIGNED_ANCHOR,
      AXIS_ALIGNED_BASIS
    );

    expect(gridDimensions).toEqual([3, 3, 3]);
  });

  it('returns gridDimensions matching a non-cubic grid', () => {
    // 2×3×4 grid (different point count per axis) — dimensions must track each axis
    // independently, not assume a cube.
    const positions = [];
    for (let i = 0; i < 2; i++)
      for (let j = 0; j < 3; j++) for (let k = 0; k < 4; k++) positions.push([i * 2, j * 2, k * 2]);
    const basis = [
      [2, 0, 0],
      [0, 2, 0],
      [0, 0, 2],
    ];
    const anchor = [0, 0, 0]; // corner anchor this time, not centre

    const { gridDimensions } = mapPositionsToGridIndices(positions, anchor, basis);

    expect(gridDimensions).toEqual([2, 3, 4]);
  });

  it('returns minCorner reflecting how far the zero-shift moved things relative to the anchor', () => {
    // AXIS_ALIGNED_ANCHOR is the grid's centre point (i=j=k=1 in the 3×3×3 grid), so raw
    // anchor-relative indices span -1..1 on every axis before the zero-shift — minCorner
    // should be exactly that pre-shift minimum, [-1,-1,-1].
    const { minCorner } = mapPositionsToGridIndices(
      AXIS_ALIGNED_POSITIONS,
      AXIS_ALIGNED_ANCHOR,
      AXIS_ALIGNED_BASIS
    );

    expect(minCorner).toEqual([-1, -1, -1]);
  });

  it('returns minCorner of [0,0,0] when the anchor itself is already the grid corner', () => {
    const positions = [];
    for (let i = 0; i < 2; i++)
      for (let j = 0; j < 3; j++) for (let k = 0; k < 4; k++) positions.push([i * 2, j * 2, k * 2]);
    const basis = [
      [2, 0, 0],
      [0, 2, 0],
      [0, 0, 2],
    ];
    const anchor = [0, 0, 0];

    const { minCorner } = mapPositionsToGridIndices(positions, anchor, basis);

    expect(minCorner).toEqual([0, 0, 0]);
  });
});

// ─── buildAffineMatrix ────────────────────────────────────────────────────────
//
// Builds the NIfTI-style vox2mm affine [b1 b2 b3 | origin; 0 0 0 1] that maps a voxel
// index (i,j,k) to its real-world mm position — origin is voxel [0,0,0]'s mm position,
// which is the anchor walked back by minCorner basis-steps (see the function's own comment).

describe('buildAffineMatrix', () => {
  it('sets basis vectors as the first 3 columns, for a simple axis-aligned grid', () => {
    const anchor = [10, 20, 30];
    const basis = [
      [2, 0, 0],
      [0, 2, 0],
      [0, 0, 2],
    ];
    const minCorner = [0, 0, 0]; // anchor is already voxel [0,0,0]

    const affine = buildAffineMatrix(anchor, basis, minCorner);

    expect(affine[0]).toEqual([2, 0, 0, 10]);
    expect(affine[1]).toEqual([0, 2, 0, 20]);
    expect(affine[2]).toEqual([0, 0, 2, 30]);
    expect(affine[3]).toEqual([0, 0, 0, 1]);
  });

  it('shifts the origin back from the anchor by minCorner basis-steps when the anchor is not voxel [0,0,0]', () => {
    // anchor = grid centre, minCorner = [-1,-1,-1] (same setup as mapPositionsToGridIndices's
    // centre-anchor test) — origin should be 1 basis-step in the negative direction from anchor
    // on every axis: origin = anchor + (-1)*b1 + (-1)*b2 + (-1)*b3.
    const anchor = [2, 2, 2];
    const basis = [
      [2, 0, 0],
      [0, 2, 0],
      [0, 0, 2],
    ];
    const minCorner = [-1, -1, -1];

    const affine = buildAffineMatrix(anchor, basis, minCorner);

    // origin = [2,2,2] + (-1)*[2,0,0] + (-1)*[0,2,0] + (-1)*[0,0,2] = [0,0,0]
    expect(affine[0][3]).toBe(0);
    expect(affine[1][3]).toBe(0);
    expect(affine[2][3]).toBe(0);
  });

  it('recovers the correct real-world position for a known voxel via the affine, for a rotated basis', () => {
    // Same rotated-30°-about-z grid as findSourceGridBasis/mapPositionsToGridIndices's rotation
    // tests. Applying the affine to voxel [1,1,1] should land back on the original mm position
    // of the source that mapped to that voxel — proving the affine correctly inverts the
    // index→mm relationship mapPositionsToGridIndices solves, including the zero-shift.
    const angle = Math.PI / 6;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const rotate = ([x, y, z]) => [x * cos - y * sin, x * sin + y * cos, z];

    const anchor = rotate([0, 0, 0]);
    const basis = [rotate([5, 0, 0]), rotate([0, 5, 0]), rotate([0, 0, 5])];
    const knownPosition = rotate([5, 5, 5]); // i=j=k=1 relative to the anchor, before shifting

    const { sourceVolumeIndices, minCorner } = mapPositionsToGridIndices(
      [knownPosition],
      anchor,
      basis
    );
    const affine = buildAffineMatrix(anchor, basis, minCorner);
    const [i, j, k] = sourceVolumeIndices[0];

    // affine * [i,j,k,1] should reproduce knownPosition
    const recoveredPosition = [0, 1, 2].map(
      (row) => affine[row][0] * i + affine[row][1] * j + affine[row][2] * k + affine[row][3]
    );

    expect(recoveredPosition[0]).toBeCloseTo(knownPosition[0], 5);
    expect(recoveredPosition[1]).toBeCloseTo(knownPosition[1], 5);
    expect(recoveredPosition[2]).toBeCloseTo(knownPosition[2], 5);
  });
});

// ─── ijkIndexToFlatIndex ──────────────────────────────────────────────────────
//
// Converts a (i,j,k) grid index into a single flat array index, one scalar per voxel,
// in i-fastest/k-slowest order — matching NIfTI's on-disk voxel data layout.

describe('ijkIndexToFlatIndex', () => {
  it('maps the origin to flat index 0', () => {
    expect(ijkIndexToFlatIndex(0, 0, 0, [2, 2, 2])).toBe(0);
  });

  it('steps through i fastest, before j or k advance', () => {
    expect(ijkIndexToFlatIndex(0, 0, 0, [2, 2, 2])).toBe(0);
    expect(ijkIndexToFlatIndex(1, 0, 0, [2, 2, 2])).toBe(1);
  });

  it('advances j only once i has wrapped around dimI', () => {
    expect(ijkIndexToFlatIndex(0, 1, 0, [2, 2, 2])).toBe(2);
    expect(ijkIndexToFlatIndex(1, 1, 0, [2, 2, 2])).toBe(3);
  });

  it('advances k only once both i and j have wrapped', () => {
    expect(ijkIndexToFlatIndex(0, 0, 1, [2, 2, 2])).toBe(4);
    expect(ijkIndexToFlatIndex(1, 1, 1, [2, 2, 2])).toBe(7);
  });

  it('maps the far corner to the last flat index (total voxel count - 1)', () => {
    const gridDimensions = [2, 3, 4];
    const totalVoxels = gridDimensions[0] * gridDimensions[1] * gridDimensions[2];

    expect(ijkIndexToFlatIndex(1, 2, 3, gridDimensions)).toBe(totalVoxels - 1);
  });

  it('produces a unique flat index for every (i,j,k) in a non-cubic grid, covering the full range', () => {
    const gridDimensions = [2, 3, 4];
    const seen = new Set();
    for (let k = 0; k < gridDimensions[2]; k++)
      for (let j = 0; j < gridDimensions[1]; j++)
        for (let i = 0; i < gridDimensions[0]; i++)
          seen.add(ijkIndexToFlatIndex(i, j, k, gridDimensions));

    const totalVoxels = gridDimensions[0] * gridDimensions[1] * gridDimensions[2];
    expect(seen.size).toBe(totalVoxels);
    expect(Math.min(...seen)).toBe(0);
    expect(Math.max(...seen)).toBe(totalVoxels - 1);
  });
});

// ─── buildSourceVolumeGrid ────────────────────────────────────────────────────
//
// Pure fill step: takes already-computed sourceVolumeIndices + gridDimensions (as
// mapPositionsToGridIndices would produce, precomputed once at parse time) plus per-click
// sourcePowers, and places each source's power into a flat Float32Array voxel grid
// (summing when sources share a voxel). No longer calls findSourceGridBasis itself.

describe('buildSourceVolumeGrid', () => {
  // 2×2×2 grid — small and fully deterministic since indices are supplied directly rather
  // than discovered via findSourceGridBasis's search order.
  const GRID_DIMENSIONS = [2, 2, 2];

  it('returns a Float32Array sized to the total voxel count', () => {
    const sourceVolumeIndices = [
      [0, 0, 0],
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ];
    const sourcePowers = [10, 20, 30, 40];

    const sourceVolumeGrid = buildSourceVolumeGrid(
      sourceVolumeIndices,
      sourcePowers,
      GRID_DIMENSIONS
    );

    expect(sourceVolumeGrid).toBeInstanceOf(Float32Array);
    expect(sourceVolumeGrid).toHaveLength(8); // 2×2×2
  });

  it('places each source power at its correct flat voxel index', () => {
    // flatIndex = i + j*dimI + k*dimI*dimJ, dims=[2,2,2] → dimI=dimJ=2
    const sourceVolumeIndices = [
      [0, 0, 0], // flatIndex 0
      [1, 0, 0], // flatIndex 1
      [0, 1, 0], // flatIndex 2
      [0, 0, 1], // flatIndex 4
    ];
    const sourcePowers = [10, 20, 30, 40];

    const sourceVolumeGrid = buildSourceVolumeGrid(
      sourceVolumeIndices,
      sourcePowers,
      GRID_DIMENSIONS
    );

    expect(sourceVolumeGrid[0]).toBe(10);
    expect(sourceVolumeGrid[1]).toBe(20);
    expect(sourceVolumeGrid[2]).toBe(30);
    expect(sourceVolumeGrid[4]).toBe(40);
  });

  it('sums powers when two sources land in the same voxel instead of overwriting', () => {
    const sourceVolumeIndices = [
      [1, 1, 1],
      [1, 1, 1], // same voxel as above
    ];
    const sourcePowers = [14, 100];

    const sourceVolumeGrid = buildSourceVolumeGrid(
      sourceVolumeIndices,
      sourcePowers,
      GRID_DIMENSIONS
    );

    // flatIndex for (1,1,1) in [2,2,2] = 1 + 1*2 + 1*2*2 = 7
    expect(sourceVolumeGrid[7]).toBe(114);
  });

  it('leaves voxels with no matching source at 0', () => {
    const sourceVolumeIndices = [[0, 0, 0]]; // only voxel 0 gets filled
    const sourcePowers = [5];

    const sourceVolumeGrid = buildSourceVolumeGrid(
      sourceVolumeIndices,
      sourcePowers,
      GRID_DIMENSIONS
    );

    expect(sourceVolumeGrid[7]).toBe(0); // never touched
  });

  it('throws when sourceVolumeIndices and sourcePowers have different lengths', () => {
    const sourceVolumeIndices = [
      [0, 0, 0],
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ];

    expect(() => buildSourceVolumeGrid(sourceVolumeIndices, [1, 2, 3], GRID_DIMENSIONS)).toThrow(
      /unequal number/
    );
  });
});

// ─── convertSourcePowersToConnectome ─────────────────────────────────────────

// Two inside-brain source positions and pre-verified power values
// (same as the TWO_SOURCE_FILTERS + channelVoltages=[2,3] case above).
const CONNECTOME_POSITIONS = [
  [-5, 15, 10],
  [0, 10, 15],
];
const CONNECTOME_POWERS = new Float64Array([13, 25]);

describe('convertSourcePowersToConnectome', () => {
  it('returns an object with the correct NiiVue connectome layer shape', () => {
    const result = convertSourcePowersToConnectome(CONNECTOME_POSITIONS, CONNECTOME_POWERS);

    expect(result.url).toBe(ESI_LAYER_URL);
    expect(result.kind).toBe('connectome');
    expect(result.type).toBe('Electrical Source Imaging');
    expect(result.name).toBe('ESI Source Power');
    expect(result.edges).toEqual([]);
    expect(result.nodes).toBeDefined();
    expect(result.boundMin).toBe(0);
    expect(result.boundMax).toBeDefined();
  });

  it('creates one node per inside-brain source', () => {
    const result = convertSourcePowersToConnectome(CONNECTOME_POSITIONS, CONNECTOME_POWERS);

    expect(result.nodes).toHaveLength(CONNECTOME_POSITIONS.length);
  });

  it('sets node x/y/z from insideSourcePositions', () => {
    const result = convertSourcePowersToConnectome(CONNECTOME_POSITIONS, CONNECTOME_POWERS);

    expect(result.nodes[0]).toMatchObject({ x: -5, y: 15, z: 10 });
    expect(result.nodes[1]).toMatchObject({ x: 0, y: 10, z: 15 });
  });

  it('sets node colorValue from sourcePowers and sizeValue proportional to power', () => {
    // CONNECTOME_POWERS = [13, 25], boundMax = 25
    const result = convertSourcePowersToConnectome(CONNECTOME_POSITIONS, CONNECTOME_POWERS);

    expect(result.nodes[0].colorValue).toBe(13);
    expect(result.nodes[1].colorValue).toBe(25);
    expect(result.nodes[0].sizeValue).toBeCloseTo(13 / 25); // 0.52 — lower power, smaller sphere
    expect(result.nodes[1].sizeValue).toBe(1); // highest power → full nodeScale size
  });

  it('sets boundMax to the maximum source power', () => {
    const result = convertSourcePowersToConnectome(CONNECTOME_POSITIONS, CONNECTOME_POWERS);

    expect(result.boundMax).toBe(25);
  });

  it('floors boundMax at 1e-9 when all powers are zero to prevent NiiVue color-scale division-by-zero', () => {
    const result = convertSourcePowersToConnectome(CONNECTOME_POSITIONS, new Float64Array([0, 0]));

    expect(result.boundMax).toBe(1e-9);
  });

  it('sets subtype to the given inverse solution method, shown after the type on the settings card', () => {
    const result = convertSourcePowersToConnectome(
      CONNECTOME_POSITIONS,
      CONNECTOME_POWERS,
      'eLORETA'
    );

    expect(result.subtype).toBe('eLORETA');
  });

  it('sets subtype to null when no inverse solution method is given', () => {
    const result = convertSourcePowersToConnectome(CONNECTOME_POSITIONS, CONNECTOME_POWERS);

    expect(result.subtype).toBeNull();
  });
});

// ─── convertSourcePowersToVolume ─────────────────────────────────────────────

describe('convertSourcePowersToVolume', () => {
  const VOLUME_INDICES = [
    [0, 0, 0],
    [1, 0, 0],
  ];
  const VOLUME_POWERS = [13, 25];
  const VOLUME_DIMENSIONS = [2, 2, 2];
  const VOLUME_PIX_DIMS = [1, 1, 1];
  const VOLUME_AFFINE = [
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
  ];

  it('returns an object with the correct NiiVue volume layer shape', () => {
    const result = convertSourcePowersToVolume(
      VOLUME_INDICES,
      VOLUME_POWERS,
      VOLUME_DIMENSIONS,
      VOLUME_PIX_DIMS,
      VOLUME_AFFINE
    );

    expect(result.url).toBe(ESI_LAYER_URL);
    expect(result.kind).toBe('volume');
    expect(result.type).toBe('Electrical Source Imaging');
    expect(result.bytes).toBeInstanceOf(Uint8Array);
    expect(result.boundMin).toBe(0);
    expect(result.boundMax).toBe(25);
  });

  // NiiVue's addVolumesFromUrl infers the file type from this name's extension — a bare
  // name with no '.' crashes with "Cannot read properties of undefined (reading 'toUpperCase')".
  it('gives the layer a name with a NIfTI file extension', () => {
    const result = convertSourcePowersToVolume(
      VOLUME_INDICES,
      VOLUME_POWERS,
      VOLUME_DIMENSIONS,
      VOLUME_PIX_DIMS,
      VOLUME_AFFINE
    );

    expect(result.name).toMatch(/\.nii$/);
  });

  it('sets subtype to the given inverse solution method, shown after the type on the settings card', () => {
    const result = convertSourcePowersToVolume(
      VOLUME_INDICES,
      VOLUME_POWERS,
      VOLUME_DIMENSIONS,
      VOLUME_PIX_DIMS,
      VOLUME_AFFINE,
      'eLORETA'
    );

    expect(result.subtype).toBe('eLORETA');
  });

  it('sets subtype to null when no inverse solution method is given', () => {
    const result = convertSourcePowersToVolume(
      VOLUME_INDICES,
      VOLUME_POWERS,
      VOLUME_DIMENSIONS,
      VOLUME_PIX_DIMS,
      VOLUME_AFFINE
    );

    expect(result.subtype).toBeNull();
  });
});

// ─── detectInverseSolutionMethod ─────────────────────────────────────────────

describe('detectInverseSolutionMethod', () => {
  it.each([
    ['sub-01_meth-lcmv_inversefilters.mat', 'LCMV'],
    ['sub-01_meth-mne_inversefilters.mat', 'MNE'],
    ['sub-01_meth-wmne_inversefilters.mat', 'wMNE'],
    ['sub-01_meth-eloreta_inversefilters.mat', 'eLORETA'],
    ['sub-01_meth-loreta_inversefilters.mat', 'LORETA'],
    ['sub-01_meth-sloreta_inversefilters.mat', 'sLORETA'],
    ['sub-01_meth-dspm_inversefilters.mat', 'dSPM'],
    ['sub-01_meth-laura_inversefilters.mat', 'LAURA'],
  ])('detects the method in %s', (fileName, expected) => {
    expect(detectInverseSolutionMethod(fileName)).toBe(expected);
  });

  it('matches case-insensitively', () => {
    expect(detectInverseSolutionMethod('sub-01_eLORETA_inversefilters.mat')).toBe('eLORETA');
    expect(detectInverseSolutionMethod('sub-01_LCMV_inversefilters.mat')).toBe('LCMV');
  });

  // Whole-token matching — a substring match would read 'wmne' as MNE and 'eloreta'/'sloreta'
  // as LORETA, or find 'mne' inside an unrelated word.
  it('does not mistake a method for another method that contains it', () => {
    expect(detectInverseSolutionMethod('sub-01_wmne_inversefilters.mat')).toBe('wMNE');
    expect(detectInverseSolutionMethod('sub-01_eloreta_inversefilters.mat')).toBe('eLORETA');
    expect(detectInverseSolutionMethod('sub-01_sloreta_inversefilters.mat')).toBe('sLORETA');
    expect(detectInverseSolutionMethod('sub-amnesia_inversefilters.mat')).toBeNull();
  });

  it('returns the method from the real sample filenames', () => {
    expect(detectInverseSolutionMethod('sub-19_meth-eloreta_desc-nonorm_inversefilters.mat')).toBe(
      'eLORETA'
    );
    expect(detectInverseSolutionMethod('sub-synth_desc-unitnoiselcmv_inversefilters.mat')).toBe(
      'LCMV (unit-noise-gain)'
    );
  });

  // LCMV's weight normalization (FieldTrip's cfg.lcmv.weightnorm) changes the power map
  // considerably — unit-gain is depth-biased, the others compensate — so it's part of the label.
  it.each([
    ['unitnoisegainlcmv', 'unit-noise-gain'],
    ['unitnoiselcmv', 'unit-noise-gain'],
    ['arraygainlcmv', 'array-gain'],
    ['arraylcmv', 'array-gain'],
    ['unitgainlcmv', 'unit-gain'],
    ['unitlcmv', 'unit-gain'],
    ['nailcmv', 'NAI'],
  ])('detects the LCMV weight normalization glued onto the method: %s', (token, normalization) => {
    expect(detectInverseSolutionMethod(`sub-01_desc-${token}_inversefilters.mat`)).toBe(
      `LCMV (${normalization})`
    );
  });

  it('detects the LCMV weight normalization as its own filename token', () => {
    expect(detectInverseSolutionMethod('sub-01_meth-lcmv_desc-arraygain_inversefilters.mat')).toBe(
      'LCMV (array-gain)'
    );
  });

  it('leaves LCMV unqualified when no known weight normalization is in the filename', () => {
    // 'constructor' exists on Object.prototype — must not be read as a normalization
    expect(
      detectInverseSolutionMethod('sub-01_meth-lcmv_desc-constructor_inversefilters.mat')
    ).toBe('LCMV');
  });

  it('ignores a weight normalization token when the method is not LCMV', () => {
    expect(detectInverseSolutionMethod('sub-01_meth-mne_desc-unitnoise_inversefilters.mat')).toBe(
      'MNE'
    );
  });

  it('returns null when no known method is in the filename', () => {
    expect(detectInverseSolutionMethod('sub-19_inversefilters.mat')).toBeNull();
  });
});

// ─── electricalSourceImaging ─────────────────────────────────────────────────
//
// Minimal model matching parseInverseSolutionFieldtrip's return shape.
// Uses the same 2-source, 2-channel setup as TWO_SOURCE_FILTERS above
// so expected powers are already verified: source 0 → 13, source 1 → 25.

const MINIMAL_MODEL = {
  format: 'FieldTrip',
  ...TWO_SOURCE_FILTERS,
  insideSourcePositions: [
    [-5, 15, 10],
    [0, 10, 15],
  ],
  inverseSolutionChannelNames: ['1', '2'],
  // Volume-grid structure, as parseInverseSolutionFieldtrip would precompute once at parse
  // time — doesn't need to geometrically correspond to insideSourcePositions above, since
  // convertSourcePowersToVolume/buildSourceVolumeGrid only consume these, not the raw positions.
  sourceVolumeIndices: [
    [0, 0, 0],
    [1, 0, 0],
  ],
  gridDimensions: [2, 1, 1],
  pixDims: [1, 1, 1],
  affine: [
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
  ],
};

// channelSnapshot fixtures — the per-click EEG state lifted from EegViewer
const SCALP_SNAPSHOT = { isIntracranial: false, channelNames: ['1', '2'], voltages: [2, 3] };
describe('matchChannelsToInverseSolution', () => {
  it('reports a full match when every channelLabel has a same-named recording channel', () => {
    const result = matchChannelsToInverseSolution(['1', '2', 'ECG'], ['1', '2']);
    expect(result).toEqual({
      matchCount: 2,
      totalCount: 2,
      isGoodMatch: true,
      duplicateChannelNames: [],
    });
  });

  it('reports a partial match and isGoodMatch: false when a channelLabel has no match', () => {
    const result = matchChannelsToInverseSolution(['1'], ['1', '2']);
    expect(result).toEqual({
      matchCount: 1,
      totalCount: 2,
      isGoodMatch: false,
      duplicateChannelNames: [],
    });
  });

  it('matches names using the same normalization as electrode-position matching', () => {
    // "1-Ref" normalizes to "1" — the recording-side "-Ref" suffix convention
    // normalizeChannelName already strips for electrode-position matching, not a montage-editor
    // artifact (montage row labels never reach channelSnapshot.channelNames — see PatientView.jsx).
    const result = matchChannelsToInverseSolution(['1-Ref', '2-Ref'], ['1', '2']);
    expect(result).toEqual({
      matchCount: 2,
      totalCount: 2,
      isGoodMatch: true,
      duplicateChannelNames: [],
    });
  });

  it('treats a duplicated recording channel name as unmatchable (fail closed, not last-wins), and reports it in duplicateChannelNames', () => {
    // Two recording channels both named "1" (e.g. a SEEG and an EEG channel sharing a
    // name) — can't tell which one the model's "1" refers to, so it must not match either.
    const result = matchChannelsToInverseSolution(['1', '1', '2'], ['1', '2']);
    expect(result).toEqual({
      matchCount: 1,
      totalCount: 2,
      isGoodMatch: false,
      duplicateChannelNames: ['1'],
    });
  });
});

describe('findNonEegChannelsAmongNeeded', () => {
  it('returns empty when every needed channel is typed eeg', () => {
    const result = findNonEegChannelsAmongNeeded(['1', '2'], ['eeg', 'eeg'], ['1', '2']);
    expect(result).toEqual([]);
  });

  it.each(['seeg', 'other'])(
    'reports the model channel name for a needed channel typed %s',
    (type) => {
      const result = findNonEegChannelsAmongNeeded(['1', '2'], [type, 'eeg'], ['1', '2']);
      expect(result).toEqual(['1']);
    }
  );

  it('ignores non-EEG channels the model does not need', () => {
    // "B1" and "ECG" aren't among the model's own channels — irrelevant.
    const result = findNonEegChannelsAmongNeeded(
      ['1', '2', 'B1', 'ECG'],
      ['eeg', 'eeg', 'seeg', 'other'],
      ['1', '2']
    );
    expect(result).toEqual([]);
  });

  it('does not flag a channel with no type info (undefined)', () => {
    const result = findNonEegChannelsAmongNeeded(['1', '2'], [undefined, 'eeg'], ['1', '2']);
    expect(result).toEqual([]);
  });
});

describe('matchVoltagesToInverseSolution', () => {
  it('reorders voltages into the inverseSolutionChannelNames order when the recording order differs', () => {
    // channel '2' (voltage 3) listed before channel '1' (voltage 2) — the model wants ['1','2'].
    const result = matchVoltagesToInverseSolution(['2', '1'], [3, 2], ['1', '2']);
    expect(result).toEqual([2, 3]);
  });

  it('ignores recording channels the model does not need', () => {
    const result = matchVoltagesToInverseSolution(['1', 'ECG', '2'], [2, 999, 3], ['1', '2']);
    expect(result).toEqual([2, 3]);
  });

  it('returns null when a channelLabel has no matching recording channel', () => {
    const result = matchVoltagesToInverseSolution(['1'], [2], ['1', '2']);
    expect(result).toBeNull();
  });

  it('returns null rather than picking either voltage when a recording channel name is duplicated', () => {
    const result = matchVoltagesToInverseSolution(['1', '1', '2'], [2, 999, 3], ['1', '2']);
    expect(result).toBeNull();
  });
});

describe('electricalSourceImaging', () => {
  it('returns null when inverseSolution is null (not yet loaded)', () => {
    expect(electricalSourceImaging(null, SCALP_SNAPSHOT)).toBeNull();
  });

  it('returns null when channelSnapshot is null (no EEG click yet)', () => {
    expect(electricalSourceImaging(MINIMAL_MODEL, null)).toBeNull();
  });

  it('returns null when channelSnapshot voltages are empty (pre-click state)', () => {
    expect(electricalSourceImaging(MINIMAL_MODEL, { ...SCALP_SNAPSHOT, voltages: [] })).toBeNull();
  });

  it.each(['seeg', 'other'])(
    'returns null when a channel the model needs is itself typed %s, even though its name matches',
    (type) => {
      const snapshot = { ...SCALP_SNAPSHOT, channelTypes: [type, 'eeg'] };
      expect(electricalSourceImaging(MINIMAL_MODEL, snapshot)).toBeNull();
    }
  );

  it('computes normally for a recording with unrelated extra non-EEG channels the model does not need', () => {
    // Extra channels "B1" and "ECG" alongside the two EEG channels the model actually needs —
    // majority-by-headcount is irrelevant here; only the model's own channels matter.
    const mixedSnapshot = {
      isIntracranial: false,
      channelNames: ['1', '2', 'B1', 'ECG'],
      channelTypes: ['eeg', 'eeg', 'seeg', 'other'],
      voltages: [2, 3, 999, 999],
    };
    const result = electricalSourceImaging(MINIMAL_MODEL, mixedSnapshot);
    expect(result.sourcePowerConnectomes.boundMax).toBe(25); // same as the plain [2,3] case
  });

  it('returns null when the recording is missing a channel the model needs', () => {
    const snapshot = { isIntracranial: false, channelNames: ['1'], voltages: [2] }; // missing '2'
    expect(electricalSourceImaging(MINIMAL_MODEL, snapshot)).toBeNull();
  });

  it('matches channels by name rather than position, so a shuffled recording order still computes correctly', () => {
    // Same voltages as the happy-path case (channel '1'→2, channel '2'→3), just listed in the
    // opposite order — if this were still positional, source powers would come out wrong.
    const shuffledSnapshot = { isIntracranial: false, channelNames: ['2', '1'], voltages: [3, 2] };
    const result = electricalSourceImaging(MINIMAL_MODEL, shuffledSnapshot);
    expect(result.sourcePowerConnectomes.boundMax).toBe(25); // matches the [2,3]-ordered case
  });

  it('returns [] when flatSourceFilters is empty', () => {
    const inverseSolution = { ...MINIMAL_MODEL, flatSourceFilters: new Float64Array(0) };

    expect(electricalSourceImaging(inverseSolution, SCALP_SNAPSHOT)).toEqual([]);
  });

  it('throws a descriptive error for an unknown format', () => {
    const inverseSolution = { ...MINIMAL_MODEL, format: 'Unknown' };

    expect(() => electricalSourceImaging(inverseSolution, SCALP_SNAPSHOT)).toThrow(/format/);
  });

  it('runs end-to-end and returns both a connectome layer and a NIfTI volume byte array for NiiViewer', () => {
    const result = electricalSourceImaging(MINIMAL_MODEL, SCALP_SNAPSHOT);

    // Powers from this model are already verified: source 0 → 13, source 1 → 25
    expect(result.maxSourcePowerLocation).toEqual([0, 10, 15]); // source 1's position — the higher power

    expect(result.sourcePowerConnectomes.kind).toBe('connectome');
    expect(result.sourcePowerConnectomes.url).toBe(ESI_LAYER_URL);
    expect(result.sourcePowerConnectomes.nodes).toHaveLength(2);
    expect(result.sourcePowerConnectomes.boundMax).toBe(25);

    // convertSourcePowersToVolume now returns a NiiVue-ready volume layer object — same
    // sentinel-URL pattern as the connectome, with the real NIfTI-1 bytes (built by
    // NVImage.createNiftiArray: 352-byte standard header + 8 bytes of voxel data for
    // 2 voxels × 4 bytes/voxel float32 = 360 bytes total) under a separate `bytes` field.
    expect(result.sourcePowerVolume.kind).toBe('volume');
    expect(result.sourcePowerVolume.url).toBe(ESI_LAYER_URL);
    expect(result.sourcePowerVolume.boundMax).toBe(25);
    expect(result.sourcePowerVolume.bytes).toBeInstanceOf(Uint8Array);
    expect(result.sourcePowerVolume.bytes).toHaveLength(360);
  });

  it("labels both representations with the inverse solution's method as subtype", () => {
    const model = { ...MINIMAL_MODEL, inverseSolutionMethod: 'eLORETA' };

    const result = electricalSourceImaging(model, SCALP_SNAPSHOT);

    expect(result.sourcePowerConnectomes.subtype).toBe('eLORETA');
    expect(result.sourcePowerVolume.subtype).toBe('eLORETA');
  });

  it('builds each representation lazily, only when accessed, and caches the result', () => {
    // sourceVolumeIndices deliberately mismatched against sourcePowers (2 sources) so
    // building the volume representation throws (see buildSourceVolumeGrid) — used as an
    // observable signal for whether it was built eagerly or only on access.
    const badVolumeModel = { ...MINIMAL_MODEL, sourceVolumeIndices: [[0, 0, 0]] };

    let result;
    expect(() => {
      result = electricalSourceImaging(badVolumeModel, SCALP_SNAPSHOT);
    }).not.toThrow();

    // Connectome doesn't touch sourceVolumeIndices, so accessing it never triggers the
    // broken volume path, and repeated access returns the same memoized object.
    expect(result.sourcePowerConnectomes.kind).toBe('connectome');
    expect(result.sourcePowerConnectomes).toBe(result.sourcePowerConnectomes);

    // Only actually accessing sourcePowerVolume builds (and fails to build) it.
    expect(() => result.sourcePowerVolume).toThrow(/unequal number/);
  });
});
