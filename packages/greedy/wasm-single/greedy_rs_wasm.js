/* @ts-self-types="./greedy_rs_wasm.d.ts" */

/**
 * Multichannel registration builder supporting repeated `-w W -i FIXED MOVING`
 * pairs plus optional fixed (`-gm`) and moving (`-mm`) masks for affine,
 * rigid, and stationary-velocity deformable registration.
 */
export class RegistrationChannels {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        RegistrationChannelsFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_registrationchannels_free(ptr, 0);
    }
    /**
     * @param {number} weight
     * @param {Uint8Array} fixed
     * @param {Uint8Array} moving
     */
    add_channel(weight, fixed, moving) {
        const ptr0 = passArray8ToWasm0(fixed, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArray8ToWasm0(moving, wasm.__wbindgen_malloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.registrationchannels_add_channel(this.__wbg_ptr, weight, ptr0, len0, ptr1, len1);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    constructor() {
        const ret = wasm.registrationchannels_new();
        this.__wbg_ptr = ret;
        RegistrationChannelsFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * Runs 6-DOF (rigid) or 12-DOF (affine) multichannel registration and
     * returns the RAS matrix text.
     * @param {number} dof
     * @param {string} metric
     * @param {string} iterations
     * @param {boolean} image_centers
     * @param {string | null} [initial]
     * @returns {string}
     */
    register_affine(dof, metric, iterations, image_centers, initial) {
        let deferred5_0;
        let deferred5_1;
        try {
            const ptr0 = passStringToWasm0(metric, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ptr1 = passStringToWasm0(iterations, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len1 = WASM_VECTOR_LEN;
            var ptr2 = isLikeNone(initial) ? 0 : passStringToWasm0(initial, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len2 = WASM_VECTOR_LEN;
            const ret = wasm.registrationchannels_register_affine(this.__wbg_ptr, dof, ptr0, len0, ptr1, len1, image_centers, ptr2, len2);
            var ptr4 = ret[0];
            var len4 = ret[1];
            if (ret[3]) {
                ptr4 = 0; len4 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred5_0 = ptr4;
            deferred5_1 = len4;
            return getStringFromWasm0(ptr4, len4);
        } finally {
            wasm.__wbindgen_free(deferred5_0, deferred5_1, 1);
        }
    }
    /**
     * Runs multichannel deformable registration with Greedy's default compositive update
     * (no `-sv`), as `register_svf` otherwise does. The inverse warp is solved per voxel, as
     * Greedy's `-iw` does.
     * @param {string} metric
     * @param {string} iterations
     * @param {string | null | undefined} initial_matrix
     * @param {number} warp_precision
     * @returns {SvfResult}
     */
    register_compositive(metric, iterations, initial_matrix, warp_precision) {
        const ptr0 = passStringToWasm0(metric, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(iterations, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        var ptr2 = isLikeNone(initial_matrix) ? 0 : passStringToWasm0(initial_matrix, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        var len2 = WASM_VECTOR_LEN;
        const ret = wasm.registrationchannels_register_compositive(this.__wbg_ptr, ptr0, len0, ptr1, len1, ptr2, len2, warp_precision);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return SvfResult.__wrap(ret[0]);
    }
    /**
     * Runs multichannel stationary-velocity deformable registration (Greedy's `-sv`) and
     * returns both forward and inverse warps encoded at `warp_precision`
     * (`0.0` for lossless float32, `0.1` for Greedy's default).
     * @param {string} metric
     * @param {string} iterations
     * @param {string | null | undefined} initial_matrix
     * @param {number} warp_precision
     * @returns {SvfResult}
     */
    register_svf(metric, iterations, initial_matrix, warp_precision) {
        const ptr0 = passStringToWasm0(metric, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(iterations, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        var ptr2 = isLikeNone(initial_matrix) ? 0 : passStringToWasm0(initial_matrix, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        var len2 = WASM_VECTOR_LEN;
        const ret = wasm.registrationchannels_register_svf(this.__wbg_ptr, ptr0, len0, ptr1, len1, ptr2, len2, warp_precision);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return SvfResult.__wrap(ret[0]);
    }
    /**
     * @param {Uint8Array} mask
     */
    set_fixed_mask(mask) {
        const ptr0 = passArray8ToWasm0(mask, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.registrationchannels_set_fixed_mask(this.__wbg_ptr, ptr0, len0);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * @param {Uint8Array} mask
     */
    set_moving_mask(mask) {
        const ptr0 = passArray8ToWasm0(mask, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.registrationchannels_set_moving_mask(this.__wbg_ptr, ptr0, len0);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * ANTs' `--restrict-deformation` for `register_svf` and `register_compositive`: weights on
     * the fixed grid's i, j, k axes (finite, non-negative, not all zero). `[1, 1, 1]` is unrestricted.
     * @param {Float64Array} weights
     */
    set_restrict_deformation(weights) {
        const ptr0 = passArrayF64ToWasm0(weights, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.registrationchannels_set_restrict_deformation(this.__wbg_ptr, ptr0, len0);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
}
if (Symbol.dispose) RegistrationChannels.prototype[Symbol.dispose] = RegistrationChannels.prototype.free;

/**
 * Composed transform chain for reslicing with optional transform inversion
 * (`aff.mat,-1`, `warp,-1`) and higher-order interpolation (`BSPLINE`, `GAUSSIAN`).
 */
export class ResliceChain {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        ResliceChainFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_reslicechain_free(ptr, 0);
    }
    /**
     * @param {string} matrix
     * @param {boolean} invert
     */
    add_affine(matrix, invert) {
        const ptr0 = passStringToWasm0(matrix, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.reslicechain_add_affine(this.__wbg_ptr, ptr0, len0, invert);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * @param {Uint8Array} warp
     * @param {boolean} invert
     */
    add_warp(warp, invert) {
        const ptr0 = passArray8ToWasm0(warp, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.reslicechain_add_warp(this.__wbg_ptr, ptr0, len0, invert);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    constructor() {
        const ret = wasm.reslicechain_new();
        this.__wbg_ptr = ret;
        ResliceChainFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * @param {Uint8Array} fixed
     * @param {Uint8Array} moving
     * @param {string} interpolation
     * @param {number} background
     * @returns {Uint8Array}
     */
    reslice(fixed, moving, interpolation, background) {
        const ptr0 = passArray8ToWasm0(fixed, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArray8ToWasm0(moving, wasm.__wbindgen_malloc);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passStringToWasm0(interpolation, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len2 = WASM_VECTOR_LEN;
        const ret = wasm.reslicechain_reslice(this.__wbg_ptr, ptr0, len0, ptr1, len1, ptr2, len2, background);
        if (ret[3]) {
            throw takeFromExternrefTable0(ret[2]);
        }
        var v4 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v4;
    }
}
if (Symbol.dispose) ResliceChain.prototype[Symbol.dispose] = ResliceChain.prototype.free;

/**
 * Forward and inverse displacement fields (raw `.nii` bytes) from a
 * stationary-velocity registration.
 */
export class SvfResult {
    static __wrap(ptr) {
        const obj = Object.create(SvfResult.prototype);
        obj.__wbg_ptr = ptr;
        SvfResultFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        SvfResultFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_svfresult_free(ptr, 0);
    }
    /**
     * @returns {Uint8Array}
     */
    get forward() {
        const ret = wasm.svfresult_forward(this.__wbg_ptr);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * @returns {Uint8Array}
     */
    get inverse() {
        const ret = wasm.svfresult_inverse(this.__wbg_ptr);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
}
if (Symbol.dispose) SvfResult.prototype[Symbol.dispose] = SvfResult.prototype.free;

export function initialize_diagnostics() {
    wasm.initialize_diagnostics();
}

/**
 * Standalone warp inversion (`greedy -iw INWARP OUTWARP`).
 * @param {Uint8Array} warp
 * @param {number} warp_precision
 * @returns {Uint8Array}
 */
export function invert_warp_wasm(warp, warp_precision) {
    const ptr0 = passArray8ToWasm0(warp, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.invert_warp_wasm(ptr0, len0, warp_precision);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v2 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v2;
}

/**
 * `greedy -a [-gm MASK] [-ia-image-centers | -ia FILE]` (12 DOF): the RAS matrix text exactly
 * as the CLI writes `-o aff.mat`. Inputs are raw `.nii` bytes; `mask` restricts the metric to
 * the fixed image's mask; `initial`, the text of an `-ia` matrix, overrides `image_centers`.
 * @param {Uint8Array} fixed
 * @param {Uint8Array} moving
 * @param {Uint8Array | null | undefined} mask
 * @param {string} metric
 * @param {string} iterations
 * @param {boolean} image_centers
 * @param {string | null} [initial]
 * @returns {string}
 */
export function register_affine_masked_wasm(fixed, moving, mask, metric, iterations, image_centers, initial) {
    let deferred8_0;
    let deferred8_1;
    try {
        const ptr0 = passArray8ToWasm0(fixed, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArray8ToWasm0(moving, wasm.__wbindgen_malloc);
        const len1 = WASM_VECTOR_LEN;
        var ptr2 = isLikeNone(mask) ? 0 : passArray8ToWasm0(mask, wasm.__wbindgen_malloc);
        var len2 = WASM_VECTOR_LEN;
        const ptr3 = passStringToWasm0(metric, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len3 = WASM_VECTOR_LEN;
        const ptr4 = passStringToWasm0(iterations, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len4 = WASM_VECTOR_LEN;
        var ptr5 = isLikeNone(initial) ? 0 : passStringToWasm0(initial, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        var len5 = WASM_VECTOR_LEN;
        const ret = wasm.register_affine_masked_wasm(ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4, image_centers, ptr5, len5);
        var ptr7 = ret[0];
        var len7 = ret[1];
        if (ret[3]) {
            ptr7 = 0; len7 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred8_0 = ptr7;
        deferred8_1 = len7;
        return getStringFromWasm0(ptr7, len7);
    } finally {
        wasm.__wbindgen_free(deferred8_0, deferred8_1, 1);
    }
}

/**
 * Register moving to fixed using the light 3-D affine interface. `metric` is
 * `SSD` or `NMI`; `iterations` uses Greedy's `100x50x10` notation;
 * `image_centers` is Greedy's `-ia-image-centers` (otherwise the identity).
 * @param {Uint8Array} fixed
 * @param {Uint8Array} moving
 * @param {string} metric
 * @param {string} iterations
 * @param {boolean} image_centers
 * @returns {string}
 */
export function register_affine_wasm(fixed, moving, metric, iterations, image_centers) {
    let deferred6_0;
    let deferred6_1;
    try {
        const ptr0 = passArray8ToWasm0(fixed, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArray8ToWasm0(moving, wasm.__wbindgen_malloc);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passStringToWasm0(metric, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len2 = WASM_VECTOR_LEN;
        const ptr3 = passStringToWasm0(iterations, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len3 = WASM_VECTOR_LEN;
        const ret = wasm.register_affine_wasm(ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, image_centers);
        var ptr5 = ret[0];
        var len5 = ret[1];
        if (ret[3]) {
            ptr5 = 0; len5 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred6_0 = ptr5;
        deferred6_1 = len5;
        return getStringFromWasm0(ptr5, len5);
    } finally {
        wasm.__wbindgen_free(deferred6_0, deferred6_1, 1);
    }
}

/**
 * `greedy -sv -m NMI [-gm MASK] [-it aff.mat]`: raw `.nii` displacement field, as the CLI writes `-o`.
 * Without `matrix` the moving image is used as given (no initial transform).
 * @param {Uint8Array} fixed
 * @param {Uint8Array} moving
 * @param {Uint8Array | null | undefined} mask
 * @param {string | null | undefined} matrix
 * @param {string} iterations
 * @returns {Uint8Array}
 */
export function register_nmi_svf_masked_wasm(fixed, moving, mask, matrix, iterations) {
    const ptr0 = passArray8ToWasm0(fixed, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passArray8ToWasm0(moving, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    var ptr2 = isLikeNone(mask) ? 0 : passArray8ToWasm0(mask, wasm.__wbindgen_malloc);
    var len2 = WASM_VECTOR_LEN;
    var ptr3 = isLikeNone(matrix) ? 0 : passStringToWasm0(matrix, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    var len3 = WASM_VECTOR_LEN;
    const ptr4 = passStringToWasm0(iterations, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len4 = WASM_VECTOR_LEN;
    const ret = wasm.register_nmi_svf_masked_wasm(ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v6 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v6;
}

/**
 * Register moving to fixed with NMI stationary velocity. `matrix` is the
 * optional affine initialization in RAS text form; pass an identity matrix
 * when the images are already aligned. Inputs and output are raw `.nii`
 * bytes; browser callers should use CompressionStream for `.nii.gz`. The
 * returned NIfTI is the residual physical-LPS displacement field used before
 * that affine.
 * @param {Uint8Array} fixed
 * @param {Uint8Array} moving
 * @param {string} matrix
 * @param {string} iterations
 * @returns {Uint8Array}
 */
export function register_nmi_svf_wasm(fixed, moving, matrix, iterations) {
    const ptr0 = passArray8ToWasm0(fixed, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passArray8ToWasm0(moving, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    const ptr2 = passStringToWasm0(matrix, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len2 = WASM_VECTOR_LEN;
    const ptr3 = passStringToWasm0(iterations, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len3 = WASM_VECTOR_LEN;
    const ret = wasm.register_nmi_svf_wasm(ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v5 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v5;
}

/**
 * `greedy -a -dof 6`, otherwise as `register_affine_masked_wasm`: a rigid RAS matrix as the CLI
 * writes it.
 * @param {Uint8Array} fixed
 * @param {Uint8Array} moving
 * @param {Uint8Array | null | undefined} mask
 * @param {string} metric
 * @param {string} iterations
 * @param {boolean} image_centers
 * @param {string | null} [initial]
 * @returns {string}
 */
export function register_rigid_masked_wasm(fixed, moving, mask, metric, iterations, image_centers, initial) {
    let deferred8_0;
    let deferred8_1;
    try {
        const ptr0 = passArray8ToWasm0(fixed, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArray8ToWasm0(moving, wasm.__wbindgen_malloc);
        const len1 = WASM_VECTOR_LEN;
        var ptr2 = isLikeNone(mask) ? 0 : passArray8ToWasm0(mask, wasm.__wbindgen_malloc);
        var len2 = WASM_VECTOR_LEN;
        const ptr3 = passStringToWasm0(metric, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len3 = WASM_VECTOR_LEN;
        const ptr4 = passStringToWasm0(iterations, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len4 = WASM_VECTOR_LEN;
        var ptr5 = isLikeNone(initial) ? 0 : passStringToWasm0(initial, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        var len5 = WASM_VECTOR_LEN;
        const ret = wasm.register_rigid_masked_wasm(ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4, image_centers, ptr5, len5);
        var ptr7 = ret[0];
        var len7 = ret[1];
        if (ret[3]) {
            ptr7 = 0; len7 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred8_0 = ptr7;
        deferred8_1 = len7;
        return getStringFromWasm0(ptr7, len7);
    } finally {
        wasm.__wbindgen_free(deferred8_0, deferred8_1, 1);
    }
}

/**
 * `greedy -sv -m METRIC [-gm MASK] [-it aff.mat]` with `metric` `NMI` or `NCC 2x2x2` (the
 * box-window radius in voxels): raw `.nii` displacement field, as the CLI writes `-o`.
 * @param {Uint8Array} fixed
 * @param {Uint8Array} moving
 * @param {Uint8Array | null | undefined} mask
 * @param {string | null | undefined} matrix
 * @param {string} metric
 * @param {string} iterations
 * @returns {Uint8Array}
 */
export function register_svf_masked_wasm(fixed, moving, mask, matrix, metric, iterations) {
    const ptr0 = passArray8ToWasm0(fixed, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passArray8ToWasm0(moving, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    var ptr2 = isLikeNone(mask) ? 0 : passArray8ToWasm0(mask, wasm.__wbindgen_malloc);
    var len2 = WASM_VECTOR_LEN;
    var ptr3 = isLikeNone(matrix) ? 0 : passStringToWasm0(matrix, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    var len3 = WASM_VECTOR_LEN;
    const ptr4 = passStringToWasm0(metric, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len4 = WASM_VECTOR_LEN;
    const ptr5 = passStringToWasm0(iterations, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len5 = WASM_VECTOR_LEN;
    const ret = wasm.register_svf_masked_wasm(ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4, ptr5, len5);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v7 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v7;
}

/**
 * Single-channel stationary-velocity registration returning both forward and
 * inverse warps, with optional fixed (`-gm`) and moving (`-mm`) masks and
 * configurable `-wp` warp precision.
 * @param {Uint8Array} fixed
 * @param {Uint8Array} moving
 * @param {Uint8Array | null | undefined} fixed_mask
 * @param {Uint8Array | null | undefined} moving_mask
 * @param {string | null | undefined} matrix
 * @param {string} metric
 * @param {string} iterations
 * @param {number} warp_precision
 * @returns {SvfResult}
 */
export function register_svf_with_inverse_wasm(fixed, moving, fixed_mask, moving_mask, matrix, metric, iterations, warp_precision) {
    const ptr0 = passArray8ToWasm0(fixed, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passArray8ToWasm0(moving, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    var ptr2 = isLikeNone(fixed_mask) ? 0 : passArray8ToWasm0(fixed_mask, wasm.__wbindgen_malloc);
    var len2 = WASM_VECTOR_LEN;
    var ptr3 = isLikeNone(moving_mask) ? 0 : passArray8ToWasm0(moving_mask, wasm.__wbindgen_malloc);
    var len3 = WASM_VECTOR_LEN;
    var ptr4 = isLikeNone(matrix) ? 0 : passStringToWasm0(matrix, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    var len4 = WASM_VECTOR_LEN;
    const ptr5 = passStringToWasm0(metric, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len5 = WASM_VECTOR_LEN;
    const ptr6 = passStringToWasm0(iterations, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len6 = WASM_VECTOR_LEN;
    const ret = wasm.register_svf_with_inverse_wasm(ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4, ptr5, len5, ptr6, len6, warp_precision);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return SvfResult.__wrap(ret[0]);
}

/**
 * Reslice a NIfTI moving image into the fixed image's grid through one RAS affine.
 * @param {Uint8Array} fixed
 * @param {Uint8Array} moving
 * @param {string} matrix
 * @returns {Uint8Array}
 */
export function reslice_affine(fixed, moving, matrix) {
    const ptr0 = passArray8ToWasm0(fixed, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passArray8ToWasm0(moving, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    const ptr2 = passStringToWasm0(matrix, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len2 = WASM_VECTOR_LEN;
    const ret = wasm.reslice_affine(ptr0, len0, ptr1, len1, ptr2, len2);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v4 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v4;
}

/**
 * Reslice through one affine with any supported interpolation (`LINEAR`, `NN`,
 * `BSPLINE [ORDER]`, `GAUSSIAN SIGMA [ALPHA]`) and background fill.
 * @param {Uint8Array} fixed
 * @param {Uint8Array} moving
 * @param {string} matrix
 * @param {string} interpolation
 * @param {number} background
 * @returns {Uint8Array}
 */
export function reslice_affine_interpolated(fixed, moving, matrix, interpolation, background) {
    const ptr0 = passArray8ToWasm0(fixed, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passArray8ToWasm0(moving, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    const ptr2 = passStringToWasm0(matrix, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len2 = WASM_VECTOR_LEN;
    const ptr3 = passStringToWasm0(interpolation, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len3 = WASM_VECTOR_LEN;
    const ret = wasm.reslice_affine_interpolated(ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, background);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v5 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v5;
}

/**
 * Reslice through one affine with an explicit interpolation and background.
 * The ANTs adapter uses this to place a pathological image in the primary
 * image grid before applying its nonlinear transform.
 * @param {Uint8Array} fixed
 * @param {Uint8Array} moving
 * @param {string} matrix
 * @param {boolean} nearest
 * @param {number} background
 * @returns {Uint8Array}
 */
export function reslice_affine_options(fixed, moving, matrix, nearest, background) {
    const ptr0 = passArray8ToWasm0(fixed, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passArray8ToWasm0(moving, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    const ptr2 = passStringToWasm0(matrix, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len2 = WASM_VECTOR_LEN;
    const ret = wasm.reslice_affine_options(ptr0, len0, ptr1, len1, ptr2, len2, nearest, background);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v4 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v4;
}

/**
 * Matches the production `-r warp.nii.gz aff.mat` transform order.
 * @param {Uint8Array} fixed
 * @param {Uint8Array} moving
 * @param {Uint8Array} warp
 * @param {string} matrix
 * @returns {Uint8Array}
 */
export function reslice_warp_affine(fixed, moving, warp, matrix) {
    const ptr0 = passArray8ToWasm0(fixed, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passArray8ToWasm0(moving, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    const ptr2 = passArray8ToWasm0(warp, wasm.__wbindgen_malloc);
    const len2 = WASM_VECTOR_LEN;
    const ptr3 = passStringToWasm0(matrix, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len3 = WASM_VECTOR_LEN;
    const ret = wasm.reslice_warp_affine(ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v5 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v5;
}

/**
 * Reslice through warp + affine (+ optional preceding affine) with any
 * supported interpolation (`LINEAR`, `NN`, `BSPLINE [ORDER]`, `GAUSSIAN SIGMA [ALPHA]`).
 * @param {Uint8Array} fixed
 * @param {Uint8Array} moving
 * @param {Uint8Array} warp
 * @param {string} matrix
 * @param {string | null | undefined} preceding_matrix
 * @param {string} interpolation
 * @param {number} background
 * @returns {Uint8Array}
 */
export function reslice_warp_affine_interpolated(fixed, moving, warp, matrix, preceding_matrix, interpolation, background) {
    const ptr0 = passArray8ToWasm0(fixed, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passArray8ToWasm0(moving, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    const ptr2 = passArray8ToWasm0(warp, wasm.__wbindgen_malloc);
    const len2 = WASM_VECTOR_LEN;
    const ptr3 = passStringToWasm0(matrix, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len3 = WASM_VECTOR_LEN;
    var ptr4 = isLikeNone(preceding_matrix) ? 0 : passStringToWasm0(preceding_matrix, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    var len4 = WASM_VECTOR_LEN;
    const ptr5 = passStringToWasm0(interpolation, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len5 = WASM_VECTOR_LEN;
    const ret = wasm.reslice_warp_affine_interpolated(ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4, ptr5, len5, background);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v7 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v7;
}

/**
 * Reslice through the standard warp/affine pair and an optional preceding
 * moving-to-anatomical affine. This matches SYNcro's single-pass transform
 * chain for a pathological scan and its lesion mask.
 * @param {Uint8Array} fixed
 * @param {Uint8Array} moving
 * @param {Uint8Array} warp
 * @param {string} matrix
 * @param {string | null | undefined} preceding_matrix
 * @param {boolean} nearest
 * @param {number} background
 * @returns {Uint8Array}
 */
export function reslice_warp_affine_options(fixed, moving, warp, matrix, preceding_matrix, nearest, background) {
    const ptr0 = passArray8ToWasm0(fixed, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passArray8ToWasm0(moving, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    const ptr2 = passArray8ToWasm0(warp, wasm.__wbindgen_malloc);
    const len2 = WASM_VECTOR_LEN;
    const ptr3 = passStringToWasm0(matrix, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len3 = WASM_VECTOR_LEN;
    var ptr4 = isLikeNone(preceding_matrix) ? 0 : passStringToWasm0(preceding_matrix, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    var len4 = WASM_VECTOR_LEN;
    const ret = wasm.reslice_warp_affine_options(ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4, nearest, background);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v6 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v6;
}
function __wbg_get_imports() {
    const import0 = {
        __proto__: null,
        __wbg___wbindgen_throw_5d9e815e6fdf150f: function(arg0, arg1) {
            throw new Error(getStringFromWasm0(arg0, arg1));
        },
        __wbg_error_b186ceda640066df: function(arg0, arg1) {
            console.error(getStringFromWasm0(arg0, arg1));
        },
        __wbindgen_generic_0000000000000001: function(arg0, arg1) {
            // Cast intrinsic for `Ref(String) -> Externref`.
            const ret = getStringFromWasm0(arg0, arg1);
            return ret;
        },
        __wbindgen_init_externref_table: function() {
            const table = wasm.__wbindgen_externrefs;
            const offset = table.grow(4);
            table.set(0, undefined);
            table.set(offset + 0, undefined);
            table.set(offset + 1, null);
            table.set(offset + 2, true);
            table.set(offset + 3, false);
        },
    };
    return {
        __proto__: null,
        "./greedy_rs_wasm_bg.js": import0,
    };
}

const RegistrationChannelsFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_registrationchannels_free(ptr, 1));
const ResliceChainFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_reslicechain_free(ptr, 1));
const SvfResultFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_svfresult_free(ptr, 1));

function getArrayU8FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getUint8ArrayMemory0().subarray(ptr / 1, ptr / 1 + len);
}

let cachedFloat64ArrayMemory0 = null;
function getFloat64ArrayMemory0() {
    if (cachedFloat64ArrayMemory0 === null || cachedFloat64ArrayMemory0.byteLength === 0) {
        cachedFloat64ArrayMemory0 = new Float64Array(wasm.memory.buffer);
    }
    return cachedFloat64ArrayMemory0;
}

function getStringFromWasm0(ptr, len) {
    return decodeText(ptr >>> 0, len);
}

let cachedUint8ArrayMemory0 = null;
function getUint8ArrayMemory0() {
    if (cachedUint8ArrayMemory0 === null || cachedUint8ArrayMemory0.byteLength === 0) {
        cachedUint8ArrayMemory0 = new Uint8Array(wasm.memory.buffer);
    }
    return cachedUint8ArrayMemory0;
}

function isLikeNone(x) {
    return x === undefined || x === null;
}

function passArray8ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 1, 1) >>> 0;
    getUint8ArrayMemory0().set(arg, ptr / 1);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passArrayF64ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 8, 8) >>> 0;
    getFloat64ArrayMemory0().set(arg, ptr / 8);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passStringToWasm0(arg, malloc, realloc) {
    if (realloc === undefined) {
        const buf = cachedTextEncoder.encode(arg);
        const ptr = malloc(buf.length, 1) >>> 0;
        getUint8ArrayMemory0().subarray(ptr, ptr + buf.length).set(buf);
        WASM_VECTOR_LEN = buf.length;
        return ptr;
    }

    let len = arg.length;
    let ptr = malloc(len, 1) >>> 0;

    const mem = getUint8ArrayMemory0();

    let offset = 0;

    for (; offset < len; offset++) {
        const code = arg.charCodeAt(offset);
        if (code > 0x7F) break;
        mem[ptr + offset] = code;
    }
    if (offset !== len) {
        if (offset !== 0) {
            arg = arg.slice(offset);
        }
        ptr = realloc(ptr, len, len = offset + arg.length * 3, 1) >>> 0;
        const view = getUint8ArrayMemory0().subarray(ptr + offset, ptr + len);
        const ret = cachedTextEncoder.encodeInto(arg, view);

        offset += ret.written;
        ptr = realloc(ptr, len, offset, 1) >>> 0;
    }

    WASM_VECTOR_LEN = offset;
    return ptr;
}

function takeFromExternrefTable0(idx) {
    const value = wasm.__wbindgen_externrefs.get(idx);
    wasm.__externref_table_dealloc(idx);
    return value;
}

let cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
cachedTextDecoder.decode();
const MAX_SAFARI_DECODE_BYTES = 2146435072;
let numBytesDecoded = 0;
function decodeText(ptr, len) {
    numBytesDecoded += len;
    if (numBytesDecoded >= MAX_SAFARI_DECODE_BYTES) {
        cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
        cachedTextDecoder.decode();
        numBytesDecoded = len;
    }
    return cachedTextDecoder.decode(getUint8ArrayMemory0().subarray(ptr, ptr + len));
}

const cachedTextEncoder = new TextEncoder();

if (!('encodeInto' in cachedTextEncoder)) {
    cachedTextEncoder.encodeInto = function (arg, view) {
        const buf = cachedTextEncoder.encode(arg);
        view.set(buf);
        return {
            read: arg.length,
            written: buf.length
        };
    };
}

let WASM_VECTOR_LEN = 0;

let wasmModule, wasmInstance, wasm;
function __wbg_finalize_init(instance, module) {
    wasmInstance = instance;
    wasm = instance.exports;
    wasmModule = module;
    cachedFloat64ArrayMemory0 = null;
    cachedUint8ArrayMemory0 = null;
    wasm.__wbindgen_start();
    return wasm;
}

async function __wbg_load(module, imports) {
    if (typeof Response === 'function' && module instanceof Response) {
        if (!module.ok) {
            throw new Error(`failed to fetch Wasm: ${module.status} ${module.statusText} fetching '${module.url}'`);
        }

        if (typeof WebAssembly.instantiateStreaming === 'function') {
            try {
                return await WebAssembly.instantiateStreaming(module, imports);
            } catch (e) {
                const validResponse = expectedResponseType(module.type);

                if (validResponse && module.headers.get('Content-Type') !== 'application/wasm') {
                    console.warn("`WebAssembly.instantiateStreaming` failed because your server does not serve Wasm with `application/wasm` MIME type. Falling back to `WebAssembly.instantiate` which is slower. Original error:\n", e);

                } else { throw e; }
            }
        }

        const bytes = await module.arrayBuffer();
        return await WebAssembly.instantiate(bytes, imports);
    } else {
        const instance = await WebAssembly.instantiate(module, imports);

        if (instance instanceof WebAssembly.Instance) {
            return { instance, module };
        } else {
            return instance;
        }
    }

    function expectedResponseType(type) {
        switch (type) {
            case 'basic': case 'cors': case 'default': return true;
        }
        return false;
    }
}

function initSync(module) {
    if (wasm !== undefined) return wasm;


    if (module !== undefined) {
        if (Object.getPrototypeOf(module) === Object.prototype) {
            ({module} = module)
        } else {
            console.warn('using deprecated parameters for `initSync()`; pass a single object instead')
        }
    }

    const imports = __wbg_get_imports();
    if (!(module instanceof WebAssembly.Module)) {
        module = new WebAssembly.Module(module);
    }
    const instance = new WebAssembly.Instance(module, imports);
    return __wbg_finalize_init(instance, module);
}

async function __wbg_init(module_or_path) {
    if (wasm !== undefined) return wasm;


    if (module_or_path !== undefined) {
        if (Object.getPrototypeOf(module_or_path) === Object.prototype) {
            ({module_or_path} = module_or_path)
        } else {
            console.warn('using deprecated parameters for the initialization function; pass a single object instead')
        }
    }

    if (module_or_path === undefined) {
        module_or_path = new URL('greedy_rs_wasm_bg.wasm', import.meta.url);
    }
    const imports = __wbg_get_imports();

    if (typeof module_or_path === 'string' || (typeof Request === 'function' && module_or_path instanceof Request) || (typeof URL === 'function' && module_or_path instanceof URL)) {
        module_or_path = fetch(module_or_path);
    }

    const { instance, module } = await __wbg_load(await module_or_path, imports);

    return __wbg_finalize_init(instance, module);
}

export { initSync, __wbg_init as default };
