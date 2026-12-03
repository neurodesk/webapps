/** Environment-neutral golden-case model (loaded by Node fs or browser fetch). */

export interface GoldenArray {
  shape: number[];
  data: Float32Array | Int32Array | Uint8Array;
}

export interface GoldenMeta {
  name: string;
  params: Record<string, unknown>;
  arrays: Record<string, { file: string; dtype: string; shape: number[] }>;
}

export interface GoldenCase {
  params: Record<string, unknown>;
  has(key: string): boolean;
  get(key: string): GoldenArray;
  f32(key: string): Float32Array;
  keys(): string[];
}

export type GoldenLoader = (name: string) => Promise<GoldenCase>;

export function typed(dtype: string, ab: ArrayBuffer): GoldenArray["data"] {
  return dtype === "f32" ? new Float32Array(ab) : dtype === "i32" ? new Int32Array(ab) : new Uint8Array(ab);
}

/** Build a case from its meta and a reader for each array file (all read up front). */
export async function buildCase(meta: GoldenMeta, readFile: (file: string) => Promise<ArrayBuffer>): Promise<GoldenCase> {
  const arrays = new Map<string, GoldenArray>();
  await Promise.all(
    Object.entries(meta.arrays).map(async ([k, a]) => {
      arrays.set(k, { shape: a.shape, data: typed(a.dtype, await readFile(a.file)) });
    }),
  );
  const get = (k: string): GoldenArray => {
    const a = arrays.get(k);
    if (!a) throw new Error(`golden ${meta.name} has no array ${k}`);
    return a;
  };
  return {
    params: meta.params,
    has: (k) => arrays.has(k),
    get,
    f32: (k) => get(k).data as Float32Array,
    keys: () => [...arrays.keys()],
  };
}

/** max |a-b| and max |b|. */
export function maxAbsDiff(a: ArrayLike<number>, b: ArrayLike<number>): { max: number; ref: number } {
  if (a.length !== b.length) throw new Error(`length ${a.length} != ${b.length}`);
  let max = 0;
  let ref = 0;
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i] - b[i]);
    if (!(d <= max)) max = d; // NaN propagates as a failure
    ref = Math.max(ref, Math.abs(b[i]));
  }
  return { max, ref };
}
