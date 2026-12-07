/* tslint:disable */
/* eslint-disable */

export function build_crop_ref(subfields_orig_nii: Uint8Array | number[]): Uint8Array;

/**
 * Compute subfield volumes (in mm³) directly from a discrete NIfTI segmentation
 * (e.g. `space-crop{T1w|T2w}` matching upstream `qc.smk:compute_subfield_volumes`).
 */
export function compute_subfield_volumes_nifti(dseg_nii: Uint8Array | number[]): string;

export function decode_nifti_f32(nii: Uint8Array | number[]): object;

export function encode_nifti_u8(dims_3: Uint32Array | number[], affine_16: Float64Array | number[], data: Uint8Array | number[], compress: boolean): Uint8Array;

export function native_surfaces_and_unfold(dseg_nii: Uint8Array | number[], io_coords_nii: Uint8Array | number[], is_left: boolean, is_dentate: boolean): object;

export function prep_laynii_rim(dseg_nii: Uint8Array | number[], is_dentate: boolean): Uint8Array;

export function prep_noinject(pred_dseg_nii: Uint8Array | number[], is_dentate: boolean): Uint8Array;

export function shape_inject(pred_dseg_nii: Uint8Array | number[], tpl_hipp_nii: Uint8Array | number[], tpl_dentate_nii: Uint8Array | number[] | null | undefined, smoothing_factor: number, include_dentate: boolean): object;

/**
 * Transform a GIFTI `.surf.gii` surface mesh by a 4x4 row-major RAS affine matrix.
 */
export function transform_surface_affine(surf_gii: Uint8Array | number[], affine_16: Float64Array | number[]): Uint8Array;

export function unfoldreg_resample_and_subfields(inner_gii: Uint8Array | number[], mid_gii: Uint8Array | number[], outer_gii: Uint8Array | number[], unfold_mid_gii: Uint8Array | number[], thickness_gii: Uint8Array | number[], curvature_gii: Uint8Array | number[], gyrification_gii: Uint8Array | number[], warp2d_nii: Uint8Array | number[] | null | undefined, atlas_unfold_gii: Uint8Array | number[], atlas_subfields_gii: Uint8Array | number[], hipp_dseg_corobl_nii: Uint8Array | number[], corobl_to_orig_ras_16: Float64Array | number[], is_left: boolean): object;

export function version(): string;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly build_crop_ref: (a: number, b: number) => [number, number, number, number];
    readonly compute_subfield_volumes_nifti: (a: number, b: number) => [number, number, number, number];
    readonly decode_nifti_f32: (a: number, b: number) => [number, number, number];
    readonly encode_nifti_u8: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly native_surfaces_and_unfold: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number];
    readonly prep_laynii_rim: (a: number, b: number, c: number) => [number, number, number, number];
    readonly prep_noinject: (a: number, b: number, c: number) => [number, number, number, number];
    readonly shape_inject: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => [number, number, number];
    readonly transform_surface_affine: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly unfoldreg_resample_and_subfields: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: number, r: number, s: number, t: number, u: number, v: number, w: number, x: number, y: number) => [number, number, number];
    readonly version: () => [number, number];
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
