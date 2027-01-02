export type Dims3 = readonly [number, number, number];
export type TypedArrayCtor<T extends ArrayBufferView = Float32Array> = new (length: number) => T;

export interface BBox3D {
  origin: [number, number, number];
  end: [number, number, number];
}

export interface COrderBox {
  lo: [number, number, number];
  hi: [number, number, number];
  shape: [number, number, number];
}

export interface OrderStats {
  low: number;
  high: number;
  min: number;
  max: number;
  finiteCount: number;
  constant: boolean;
}

export function voxelCount(dims: readonly number[]): number;
export function index3D(x: number, y: number, z: number, dims: readonly number[]): number;
export function assertDims(dims: readonly number[]): void;
export function getOrientationTransform(affine: readonly (readonly number[] | Float64Array)[]): {
  perm: [number, number, number];
  flip: [boolean, boolean, boolean];
};
export function orientToRAS<T extends ArrayBufferView & ArrayLike<number>>(
  data: T,
  dims: readonly number[],
  perm: readonly number[],
  flip: readonly boolean[],
  OutputCtor?: TypedArrayCtor<T>,
): { data: T; dims: [number, number, number] };
export function inverseOrient<T extends ArrayBufferView & ArrayLike<number>>(
  data: T,
  dims: readonly number[],
  perm: readonly number[],
  flip: readonly boolean[],
  originalDims: readonly number[],
  OutputCtor?: TypedArrayCtor<T>,
): T;
export function computeForegroundBBox(data: ArrayLike<number>, dims: readonly number[], margin?: number): BBox3D | null;
export function cropVolume<T extends ArrayBufferView & ArrayLike<number>>(
  data: T,
  dims: readonly number[],
  bbox: BBox3D,
  OutputCtor?: TypedArrayCtor<T>,
): { data: T; dims: [number, number, number]; origin: [number, number, number] };
export function uncropVolume<T extends ArrayBufferView & ArrayLike<number>>(
  croppedData: T,
  croppedDims: readonly number[],
  fullDims: readonly number[],
  origin: readonly number[],
  OutputCtor?: TypedArrayCtor<T>,
): T;
export function nonzeroBoundingBox(data: ArrayLike<number>, shape: readonly number[]): COrderBox | null;
export function cropBox<T extends ArrayBufferView & ArrayLike<number>>(
  data: T,
  shape: readonly number[],
  box: COrderBox,
  OutType?: TypedArrayCtor<T>,
): T;
export function uncropBox<T extends ArrayBufferView & ArrayLike<number>>(
  cropped: T,
  fullShape: readonly number[],
  box: COrderBox,
  OutType?: TypedArrayCtor<T>,
): T;
export function niftiToCOrder<T extends ArrayBufferView & ArrayLike<number>>(
  data: T,
  dims: readonly number[],
  OutputCtor?: TypedArrayCtor<T>,
): T;
export function cOrderToNifti<T extends ArrayBufferView & ArrayLike<number>>(
  data: T,
  dims: readonly number[],
  OutputCtor?: TypedArrayCtor<T>,
): T;
export function transposeXYZToZYX<T extends ArrayBufferView & ArrayLike<number>>(
  data: T,
  dims: readonly number[],
  OutputCtor?: TypedArrayCtor<T>,
): { data: T; dims: [number, number, number] };
export function transposeZYXToXYZ<T extends ArrayBufferView & ArrayLike<number>>(
  data: T,
  dims: readonly number[],
  OutputCtor?: TypedArrayCtor<T>,
): { data: T; dims: [number, number, number] };
export function flipVolumeAxes<T extends ArrayBufferView & ArrayLike<number>>(
  data: T,
  dims: readonly number[],
  axes: readonly number[],
  OutputCtor?: TypedArrayCtor<T>,
): { data: T; dims: [number, number, number] };
export function padVolumeCentered<T extends ArrayBufferView & ArrayLike<number>>(
  data: T,
  sourceDims: readonly number[],
  targetDims: readonly number[],
  OutputCtor?: TypedArrayCtor<T>,
): T;
export function cropCenteredVolume<T extends ArrayBufferView & ArrayLike<number>>(
  data: T,
  sourceDims: readonly number[],
  targetDims: readonly number[],
  OutputCtor?: TypedArrayCtor<T>,
): T;
export function meanVolumes(data: ArrayLike<number>, voxels: number, volumes: readonly number[]): Float32Array;
export function sampleOrderStats(img: ArrayLike<number> | null | undefined, options?: { lowPct?: number; highPct?: number }): OrderStats;
export function sampleOrderStatsAsync(
  img: ArrayLike<number> | null | undefined,
  options?: { lowPct?: number; highPct?: number; budgetMs?: number; signal?: AbortSignal; yieldTask?: () => Promise<void> },
): Promise<OrderStats | null>;
export function computeAutoWindow(
  img: ArrayLike<number> | null | undefined,
  options?: { lowPct?: number; highPct?: number },
): { low: number; high: number; min: number; max: number };
