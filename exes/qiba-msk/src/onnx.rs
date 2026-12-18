//! Pure-Rust CPU ONNX 2D U-Net inference for DOSMA `goyal_sagittal` DESS knee segmentation.
//!
//! Runs via `tract-onnx` with zero external DLLs or Visual C++ runtime dependencies.
//! Reorients volumes into canonical DOSMA sagittal orientation (`SAGITTAL = ("SI", "AP", "LR")`:
//! rows = Superior->Inferior `-Z`, columns = Anterior->Posterior `+Y`, slices = Left->Right `-X`
//! in DICOM LPS) before slicing and inverts the exact permutation/flip back onto the native DESS
//! grid.
//!
//! Enforces the DOSMA `StanfordQDessBoneUNet2DSagittal` multi-class output contract (`>= 5`
//! channels: `0` = background, `1..=4` = patellar/femoral/medial tibial/lateral tibial cartilage,
//! and any non-cartilage channels `>= 5` such as meniscus/bone are mapped strictly to background
//! `0` after argmax across all channels).

use std::io::Cursor;
use std::num::NonZeroUsize;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::thread;

use crate::geometry::{SingleVolume, StackGeometry};
use ndarray::Array3;
use tract_onnx::prelude::*;
use tract_onnx::tract_hir::infer::Factoid;
use tract_onnx::tract_hir::internal::DimLike;

use crate::compartments::{
    DOSMA_FEMORAL_CARTILAGE, DOSMA_LATERAL_TIBIAL_CARTILAGE, DOSMA_MEDIAL_TIBIAL_CARTILAGE,
    DOSMA_PATELLAR_CARTILAGE,
};
use crate::{QibaError, Result};

const WHITEN_EPS: f64 = 1e-8;
const DOSMA_DEFAULT_NET_SIZE: usize = 512;
const MIN_DOSMA_MULTICLASS_CHANNELS: usize = 5;
const MAX_ONNX_SLICE_WORKERS: usize = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ChannelLayout {
    Nhwc,
    Nchw,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct OnnxInputSpec {
    layout: ChannelLayout,
    height: Option<usize>,
    width: Option<usize>,
}

/// Validate that `model_bytes` is a runnable, f32 2D multi-class ONNX segmentation model matching
/// the DOSMA `StanfordQDessBoneUNet2DSagittal` contract (`>= 5` channels, finite outputs,
/// unambiguous NHWC or NCHW single-channel input) by optimizing the graph and executing a
/// deterministic 1-slice smoke forward pass during `self-check`.
///
/// # Errors
/// Returns [`QibaError::Onnx`] if parsing, layout inspection, optimization, dtype, output channel
/// count, finiteness, or execution fails.
pub fn validate_onnx_model(model_bytes: &[u8]) -> Result<()> {
    let mut cursor = Cursor::new(model_bytes);
    let mut model = tract_onnx::onnx()
        .model_for_read(&mut cursor)
        .map_err(|err| QibaError::Onnx {
            detail: format!("parsing ONNX model: {err}"),
        })?;
    let spec = inspect_input_spec(&model)?;
    let layout = spec.layout;
    let h = spec.height.unwrap_or(DOSMA_DEFAULT_NET_SIZE);
    let w = spec.width.unwrap_or(DOSMA_DEFAULT_NET_SIZE);
    let input_fact = match layout {
        ChannelLayout::Nhwc => InferenceFact::dt_shape(f32::datum_type(), tvec!(1, h, w, 1)),
        ChannelLayout::Nchw => InferenceFact::dt_shape(f32::datum_type(), tvec!(1, 1, h, w)),
    };
    model
        .set_input_fact(0, input_fact)
        .map_err(|err| QibaError::Onnx {
            detail: format!("setting ONNX preflight input shape ({h}x{w}): {err}"),
        })?;
    let runnable = model
        .into_optimized()
        .map_err(|err| QibaError::Onnx {
            detail: format!("optimizing ONNX graph during self-check: {err}"),
        })?
        .into_runnable()
        .map_err(|err| QibaError::Onnx {
            detail: format!("building runnable ONNX plan during self-check: {err}"),
        })?;

    let zeros = vec![0.0_f32; h * w];
    let tensor = match layout {
        ChannelLayout::Nhwc => {
            Tensor::from_shape(&[1, h, w, 1], &zeros).map_err(|err| QibaError::Onnx {
                detail: format!("allocating preflight NHWC tensor: {err}"),
            })?
        }
        ChannelLayout::Nchw => {
            Tensor::from_shape(&[1, 1, h, w], &zeros).map_err(|err| QibaError::Onnx {
                detail: format!("allocating preflight NCHW tensor: {err}"),
            })?
        }
    };
    let outputs = runnable
        .run(tvec!(tensor.into()))
        .map_err(|err| QibaError::Onnx {
            detail: format!("executing ONNX preflight smoke forward pass: {err}"),
        })?;
    let out_tensor = outputs.first().ok_or_else(|| QibaError::Onnx {
        detail: "ONNX model produced zero output tensors during self-check".to_string(),
    })?;
    let out_view = out_tensor
        .to_plain_array_view::<f32>()
        .map_err(|err| QibaError::Onnx {
            detail: format!("ONNX output is not f32 during self-check: {err}"),
        })?;
    let _ = decode_output_slice(out_view.shape(), out_view.as_slice(), h, w, layout)?;
    Ok(())
}

/// Canonical DOSMA sagittal reorientation mapping between canonical
/// `(row=S->I, col=A->P, slice=L->R)` and native volume axes `(axis0, axis1, axis2)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SagittalReorientation {
    /// Native axis index corresponding to canonical `(row, col, slice)`.
    native_axis_for: [usize; 3],
    /// Whether each canonical axis runs opposite to the corresponding native axis.
    flip: [bool; 3],
    /// Native volume shape `(nx, ny, nz)`.
    native_dims: [usize; 3],
    /// Canonical volume shape `(rows_si, cols_ap, slices_lr)`.
    canon_dims: [usize; 3],
}

impl SagittalReorientation {
    fn from_geometry(geom: &StackGeometry) -> Result<Self> {
        let (nx, ny, nz) = geom.shape();
        let native_dims = [nx, ny, nz];
        let affine_lps = geom.lps_affine();
        // Unit LPS basis vector for each native volume axis.
        let mut basis = [[0.0_f64; 3]; 3];
        for (axis, b) in basis.iter_mut().enumerate() {
            let v = [
                affine_lps[0][axis],
                affine_lps[1][axis],
                affine_lps[2][axis],
            ];
            let len = (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt();
            if !len.is_finite() || len <= 1e-12 {
                return Err(QibaError::Onnx {
                    detail: format!("degenerate affine basis on axis {axis}"),
                });
            }
            *b = [v[0] / len, v[1] / len, v[2] / len];
        }

        // Canonical DOSMA sagittal targets (`SAGITTAL = ("SI", "AP", "LR")`) in DICOM LPS:
        //   canonical 0 (row):   Superior -> Inferior = (0, 0, -1)
        //   canonical 1 (col):   Anterior -> Posterior = (0, +1, 0)
        //   canonical 2 (slice): Left -> Right         = (-1, 0, 0)
        let targets = [[0.0, 0.0, -1.0], [0.0, 1.0, 0.0], [-1.0, 0.0, 0.0]];

        // Choose the permutation of native axes maximizing sum of |dot(basis, target)|.
        let perms = [
            [0, 1, 2],
            [0, 2, 1],
            [1, 0, 2],
            [1, 2, 0],
            [2, 0, 1],
            [2, 1, 0],
        ];
        let mut best_perm = [0, 1, 2];
        let mut best_score = -1.0_f64;
        for perm in perms {
            let score = (0..3)
                .map(|c| {
                    let b = basis[perm[c]];
                    let t = targets[c];
                    (b[0] * t[0] + b[1] * t[1] + b[2] * t[2]).abs()
                })
                .sum::<f64>();
            if score > best_score {
                best_score = score;
                best_perm = perm;
            }
        }

        let mut flip = [false; 3];
        for c in 0..3 {
            let b = basis[best_perm[c]];
            let t = targets[c];
            let d = b[0] * t[0] + b[1] * t[1] + b[2] * t[2];
            flip[c] = d < 0.0;
        }
        let canon_dims = [
            native_dims[best_perm[0]],
            native_dims[best_perm[1]],
            native_dims[best_perm[2]],
        ];

        Ok(Self {
            native_axis_for: best_perm,
            flip,
            native_dims,
            canon_dims,
        })
    }

    fn canon_to_native(&self, r: usize, c: usize, s: usize) -> [usize; 3] {
        let canon = [r, c, s];
        let mut native = [0usize; 3];
        for (ci, &coord) in canon.iter().enumerate() {
            let na = self.native_axis_for[ci];
            native[na] = if self.flip[ci] {
                self.native_dims[na] - 1 - coord
            } else {
                coord
            };
        }
        native
    }
}

/// Segment a 3D DESS (or RSS) volume into DOSMA knee cartilage labels (`1..=4`; non-cartilage
/// classes `>= 5` such as meniscus and bone are suppressed to background `0`) using a pinned
/// multi-class ONNX 2D sagittal U-Net model (`model_bytes`).
///
/// # Errors
/// Returns [`QibaError::Onnx`] or [`QibaError::DimensionMismatch`] if model loading,
/// optimization, layout validation, finiteness, or tensor execution fails.
pub fn segment_dess_onnx(dess_rss: &SingleVolume, model_bytes: &[u8]) -> Result<Array3<u16>> {
    let mut cursor = Cursor::new(model_bytes);
    let mut model = tract_onnx::onnx()
        .model_for_read(&mut cursor)
        .map_err(|err| QibaError::Onnx {
            detail: format!("loading ONNX model: {err}"),
        })?;

    let spec = inspect_input_spec(&model)?;
    let layout = spec.layout;
    let (nx, ny, nz) = dess_rss.geometry.shape();
    if nx == 0 || ny == 0 || nz == 0 {
        return Err(QibaError::Onnx {
            detail: "cannot segment an empty DESS volume".to_string(),
        });
    }
    if dess_rss.data.dim() != (nx, ny, nz) {
        return Err(QibaError::DimensionMismatch {
            reason: format!(
                "DESS data shape {:?} does not match geometry shape {:?}",
                dess_rss.data.dim(),
                (nx, ny, nz)
            ),
        });
    }

    let reorient = SagittalReorientation::from_geometry(&dess_rss.geometry)?;
    let [native_h, native_w, num_slices] = reorient.canon_dims;
    let net_h = spec.height.unwrap_or(DOSMA_DEFAULT_NET_SIZE);
    let net_w = spec.width.unwrap_or(DOSMA_DEFAULT_NET_SIZE);

    let input_fact = match layout {
        ChannelLayout::Nhwc => {
            InferenceFact::dt_shape(f32::datum_type(), tvec!(1, net_h, net_w, 1))
        }
        ChannelLayout::Nchw => {
            InferenceFact::dt_shape(f32::datum_type(), tvec!(1, 1, net_h, net_w))
        }
    };
    model
        .set_input_fact(0, input_fact)
        .map_err(|err| QibaError::Onnx {
            detail: format!("setting ONNX input shape ({net_h}x{net_w}): {err}"),
        })?;

    let runnable = model
        .into_optimized()
        .map_err(|err| QibaError::Onnx {
            detail: format!("optimizing ONNX graph: {err}"),
        })?
        .into_runnable()
        .map_err(|err| QibaError::Onnx {
            detail: format!("building runnable ONNX plan: {err}"),
        })?;

    // Reorient to canonical DOSMA sagittal order, compute full-volume clipping bounds across all
    // slices (matching DOSMA's 3D `skimage.transform.resize(..., clip=True)`), bicubic-resize
    // every slice to `(net_h, net_w)`, then whiten across the resized 3D volume.
    let (mut vol_min, mut vol_max) = (f64::INFINITY, f64::NEG_INFINITY);
    for &raw in &dess_rss.data {
        let vf = if raw.is_finite() { f64::from(raw) } else { 0.0 };
        if vf < vol_min {
            vol_min = vf;
        }
        if vf > vol_max {
            vol_max = vf;
        }
    }
    let clip_bounds = if vol_min.is_finite() && vol_max.is_finite() {
        Some((vol_min, vol_max))
    } else {
        None
    };

    let mut resized_slices: Vec<Vec<f32>> = Vec::with_capacity(num_slices);
    for s in 0..num_slices {
        let mut slice_2d = vec![0.0_f32; native_h * native_w];
        for h in 0..native_h {
            for w in 0..native_w {
                let [ix, iy, iz] = reorient.canon_to_native(h, w, s);
                let v = dess_rss.data[[ix, iy, iz]];
                slice_2d[h * native_w + w] = if v.is_finite() { v } else { 0.0 };
            }
        }
        let resized = if (net_h, net_w) == (native_h, native_w) {
            slice_2d
        } else {
            resize_bicubic(&slice_2d, native_h, native_w, net_h, net_w, clip_bounds)
        };
        resized_slices.push(resized);
    }
    whiten_slices_in_place(&mut resized_slices);

    let slice_spec = SliceInferenceSpec {
        layout,
        net_h,
        net_w,
        native_h,
        native_w,
    };

    let slice_preds = run_onnx_slices_parallel(&runnable, &resized_slices, slice_spec)?;

    // Assemble in canonical DOSMA sagittal order `(SI, AP, LR)` and run 6-connected largest
    // component filtering BEFORE reformatting back to native volume coordinates, matching
    // upstream `StanfordQDessBoneUNet2DSagittal.__postprocess_segmentation__` (including exact
    // tie-breaking when two components have equal voxel counts).
    let mut canon_labels = Array3::<u16>::zeros((native_h, native_w, num_slices));
    for (s, pred_native) in slice_preds.into_iter().enumerate() {
        for h in 0..native_h {
            for w in 0..native_w {
                canon_labels[[h, w, s]] = pred_native[h * native_w + w];
            }
        }
    }
    keep_largest_connected_component_per_label(&mut canon_labels);

    let mut raw_labels = Array3::<u16>::zeros((nx, ny, nz));
    for s in 0..num_slices {
        for h in 0..native_h {
            for w in 0..native_w {
                let [ix, iy, iz] = reorient.canon_to_native(h, w, s);
                raw_labels[[ix, iy, iz]] = canon_labels[[h, w, s]];
            }
        }
    }

    Ok(raw_labels)
}

type RunnableOnnxPlan = std::sync::Arc<TypedRunnableModel>;
type SliceBatch = Vec<(usize, Vec<u16>)>;

#[derive(Debug, Clone, Copy)]
struct SliceInferenceSpec {
    layout: ChannelLayout,
    net_h: usize,
    net_w: usize,
    native_h: usize,
    native_w: usize,
}

fn run_single_onnx_slice(
    runnable: &RunnableOnnxPlan,
    slice_idx: usize,
    net_in: &[f32],
    spec: SliceInferenceSpec,
) -> Result<Vec<u16>> {
    let SliceInferenceSpec {
        layout,
        net_h,
        net_w,
        native_h,
        native_w,
    } = spec;
    let tensor = match layout {
        ChannelLayout::Nhwc => {
            Tensor::from_shape(&[1, net_h, net_w, 1], net_in).map_err(|err| QibaError::Onnx {
                detail: format!("creating NHWC input tensor: {err}"),
            })?
        }
        ChannelLayout::Nchw => {
            Tensor::from_shape(&[1, 1, net_h, net_w], net_in).map_err(|err| QibaError::Onnx {
                detail: format!("creating NCHW input tensor: {err}"),
            })?
        }
    };

    let outputs = runnable
        .run(tvec!(tensor.into()))
        .map_err(|err| QibaError::Onnx {
            detail: format!("running ONNX inference on slice {slice_idx}: {err}"),
        })?;
    let out_tensor = outputs.first().ok_or_else(|| QibaError::Onnx {
        detail: "ONNX model produced zero output tensors".to_string(),
    })?;
    let out_view = out_tensor
        .to_plain_array_view::<f32>()
        .map_err(|err| QibaError::Onnx {
            detail: format!("reading f32 ONNX output tensor: {err}"),
        })?;

    let pred_net =
        decode_output_slice(out_view.shape(), out_view.as_slice(), net_h, net_w, layout)?;
    let pred_native = if (net_h, net_w) == (native_h, native_w) {
        pred_net
    } else {
        resize_nearest_u16(&pred_net, net_h, net_w, native_h, native_w)
    };
    Ok(pred_native)
}

fn run_onnx_slices_parallel(
    runnable: &RunnableOnnxPlan,
    resized_slices: &[Vec<f32>],
    spec: SliceInferenceSpec,
) -> Result<Vec<Vec<u16>>> {
    let num_slices = resized_slices.len();
    let workers = thread::available_parallelism()
        .map(NonZeroUsize::get)
        .unwrap_or(1)
        .clamp(1, MAX_ONNX_SLICE_WORKERS)
        .min(num_slices.max(1));

    if workers <= 1 {
        let mut out = Vec::with_capacity(num_slices);
        for (s, net_in) in resized_slices.iter().enumerate() {
            out.push(run_single_onnx_slice(runnable, s, net_in, spec)?);
        }
        return Ok(out);
    }

    let next_slice = AtomicUsize::new(0);
    let cancelled = AtomicBool::new(false);
    let worker_results: Result<Vec<SliceBatch>> = thread::scope(|scope| {
        let mut handles = Vec::with_capacity(workers);
        let mut spawn_error: Option<QibaError> = None;
        for worker_idx in 0..workers {
            let spawn_res = thread::Builder::new()
                .name(format!("qiba-onnx-{worker_idx}"))
                .spawn_scoped(scope, || -> Result<SliceBatch> {
                    let mut local = Vec::new();
                    loop {
                        if cancelled.load(Ordering::Relaxed) {
                            break;
                        }
                        let s = next_slice.fetch_add(1, Ordering::Relaxed);
                        if s >= num_slices {
                            break;
                        }
                        match run_single_onnx_slice(runnable, s, &resized_slices[s], spec) {
                            Ok(pred) => local.push((s, pred)),
                            Err(err) => {
                                cancelled.store(true, Ordering::Relaxed);
                                return Err(err);
                            }
                        }
                    }
                    Ok(local)
                });
            match spawn_res {
                Ok(handle) => handles.push(handle),
                Err(err) => {
                    cancelled.store(true, Ordering::Relaxed);
                    spawn_error = Some(QibaError::Onnx {
                        detail: format!(
                            "spawning ONNX slice worker thread {worker_idx}/{workers}: {err}"
                        ),
                    });
                    break;
                }
            }
        }

        let mut batches = Vec::with_capacity(handles.len());
        let mut first_worker_err: Option<QibaError> = None;
        for handle in handles {
            match handle.join() {
                Ok(Ok(batch)) => batches.push(batch),
                Ok(Err(err)) => {
                    if first_worker_err.is_none() {
                        first_worker_err = Some(err);
                    }
                }
                Err(_) => {
                    if first_worker_err.is_none() {
                        first_worker_err = Some(QibaError::Onnx {
                            detail: "ONNX slice worker thread terminated unexpectedly".to_string(),
                        });
                    }
                }
            }
        }
        if let Some(err) = spawn_error {
            return Err(err);
        }
        if let Some(err) = first_worker_err {
            return Err(err);
        }
        Ok(batches)
    });

    let mut ordered: Vec<Option<Vec<u16>>> = vec![None; num_slices];
    for batch in worker_results? {
        for (s, pred) in batch {
            ordered[s] = Some(pred);
        }
    }
    ordered
        .into_iter()
        .enumerate()
        .map(|(s, maybe)| {
            maybe.ok_or_else(|| QibaError::Onnx {
                detail: format!("missing ONNX segmentation output for slice {s}"),
            })
        })
        .collect()
}

fn inspect_input_spec(model: &InferenceModel) -> Result<OnnxInputSpec> {
    let fact = model.input_fact(0).map_err(|err| QibaError::Onnx {
        detail: format!("inspecting ONNX input 0: {err}"),
    })?;
    if let Some(dt) = fact.datum_type.concretize() {
        if dt != f32::datum_type() {
            return Err(QibaError::Onnx {
                detail: format!("expected f32 ONNX input tensor; got {dt:?}"),
            });
        }
    }
    let dims: Vec<Option<usize>> = fact
        .shape
        .dims()
        .map(|d| d.concretize().and_then(|v| v.to_usize().ok()))
        .collect();
    if dims.len() != 4 {
        return Err(QibaError::Onnx {
            detail: format!(
                "expected 4D 2D-UNet ONNX input tensor (NHWC or NCHW); got {}D",
                dims.len()
            ),
        });
    }
    match (dims[1] == Some(1), dims[3] == Some(1)) {
        (false, true) => Ok(OnnxInputSpec {
            layout: ChannelLayout::Nhwc,
            height: dims[1],
            width: dims[2],
        }),
        (true, false) => Ok(OnnxInputSpec {
            layout: ChannelLayout::Nchw,
            height: dims[2],
            width: dims[3],
        }),
        _ => Err(QibaError::Onnx {
            detail: format!(
                "ambiguous or unsupported 4D ONNX input channel layout {dims:?}; expected \
                 single-channel NHWC [N,H,W,1] or NCHW [N,1,H,W]"
            ),
        }),
    }
}

/// Map a winning multi-class channel index under the DOSMA `StanfordQDessBoneUNet2DSagittal`
/// schema into a cartilage label (`1..=4`), mapping background (`0`) and all non-cartilage tissue
/// classes (`>= 5`, e.g. meniscus and bone) strictly to `0`.
fn map_dosma_channel_to_cartilage_label(winning_channel: usize) -> u16 {
    match winning_channel {
        1 => DOSMA_PATELLAR_CARTILAGE,
        2 => DOSMA_FEMORAL_CARTILAGE,
        3 => DOSMA_MEDIAL_TIBIAL_CARTILAGE,
        4 => DOSMA_LATERAL_TIBIAL_CARTILAGE,
        _ => 0,
    }
}

fn decode_output_slice(
    shape: &[usize],
    flat_opt: Option<&[f32]>,
    h: usize,
    w: usize,
    input_layout: ChannelLayout,
) -> Result<Vec<u16>> {
    let flat = flat_opt.ok_or_else(|| QibaError::Onnx {
        detail: "ONNX output tensor is not contiguous in memory".to_string(),
    })?;

    // Check input_layout FIRST so square cases where `channels == h == w` are decoded
    // unambiguously in the model's declared channel layout.
    let (channels, is_nhwc) = match input_layout {
        ChannelLayout::Nhwc => match shape {
            [1, oh, ow, c] if *oh == h && *ow == w => (*c, true),
            [1, c, oh, ow] if *oh == h && *ow == w => (*c, false),
            other => {
                return Err(QibaError::Onnx {
                    detail: format!(
                        "unexpected ONNX output shape {other:?} for spatial size ({h}, {w})"
                    ),
                });
            }
        },
        ChannelLayout::Nchw => match shape {
            [1, c, oh, ow] if *oh == h && *ow == w => (*c, false),
            [1, oh, ow, c] if *oh == h && *ow == w => (*c, true),
            other => {
                return Err(QibaError::Onnx {
                    detail: format!(
                        "unexpected ONNX output shape {other:?} for spatial size ({h}, {w})"
                    ),
                });
            }
        },
    };

    if channels < MIN_DOSMA_MULTICLASS_CHANNELS {
        return Err(QibaError::Onnx {
            detail: format!(
                "unsupported ONNX segmentation output channel count {channels}; production DOSMA \
                 contract requires >= {MIN_DOSMA_MULTICLASS_CHANNELS} multi-class channels \
                 (0=background, 1=patellar, 2=femoral, 3=medial tibial, 4=lateral tibial, \
                 >=5 non-cartilage suppressed to 0)"
            ),
        });
    }

    if flat.iter().any(|v| !v.is_finite()) {
        return Err(QibaError::Onnx {
            detail: "ONNX segmentation output contains non-finite (NaN/Inf) values".to_string(),
        });
    }

    let get_val = |y: usize, x: usize, ch: usize| -> f32 {
        let idx = if is_nhwc {
            (y * w + x) * channels + ch
        } else {
            (ch * h + y) * w + x
        };
        flat.get(idx).copied().unwrap_or(f32::NEG_INFINITY)
    };

    let mut out = vec![0_u16; h * w];
    for y in 0..h {
        for x in 0..w {
            let mut best_ch = 0usize;
            let mut best_val = get_val(y, x, 0);
            for ch in 1..channels {
                let v = get_val(y, x, ch);
                if v > best_val {
                    best_val = v;
                    best_ch = ch;
                }
            }
            out[y * w + x] = map_dosma_channel_to_cartilage_label(best_ch);
        }
    }

    Ok(out)
}

fn whiten_slices_in_place(slices: &mut [Vec<f32>]) {
    let mut sum = 0.0_f64;
    let mut count = 0usize;
    for slice in slices.iter() {
        for &v in slice {
            if v.is_finite() {
                sum += f64::from(v);
                count += 1;
            }
        }
    }
    if count == 0 {
        for slice in slices.iter_mut() {
            slice.fill(0.0);
        }
        return;
    }
    let mean = sum / (count as f64);
    let mut var_sum = 0.0_f64;
    for slice in slices.iter() {
        for &v in slice {
            if v.is_finite() {
                let d = f64::from(v) - mean;
                var_sum += d * d;
            }
        }
    }
    let std = (var_sum / (count as f64)).sqrt() + WHITEN_EPS;
    for slice in slices.iter_mut() {
        for v in slice.iter_mut() {
            *v = if v.is_finite() {
                ((f64::from(*v) - mean) / std) as f32
            } else {
                0.0
            };
        }
    }
}

/// Cubic B-spline basis function `B_3(t)` matching `scipy.ndimage` `order=3`.
fn bspline3(t: f64) -> f64 {
    let x = t.abs();
    if x < 1.0 {
        (4.0 - 6.0 * x * x + 3.0 * x * x * x) / 6.0
    } else if x < 2.0 {
        let m = 2.0 - x;
        (m * m * m) / 6.0
    } else {
        0.0
    }
}

/// Non-duplicating reflection index (`c b | a b c d | c b`) matching `skimage.transform.resize`
/// `mode='reflect'` (which maps to `scipy.ndimage` `mode='mirror'`).
fn mirror_index(mut idx: isize, len: usize) -> usize {
    if len <= 1 {
        return 0;
    }
    let last = (len - 1) as isize;
    while idx < 0 || idx > last {
        if idx < 0 {
            idx = -idx;
        }
        if idx > last {
            idx = 2 * last - idx;
        }
    }
    idx as usize
}

/// 1D Gaussian antialiasing filter along a single line matching `scipy.ndimage.gaussian_filter1d`
/// (`truncate = 4.0`, `mode = 'mirror'`, `sigma = (src_len / dst_len - 1.0) / 2.0`).
fn gaussian_blur_1d_mirror(line: &[f64], sigma: f64) -> Vec<f64> {
    let n = line.len();
    if n <= 1 || !sigma.is_finite() || sigma <= 0.0 {
        return line.to_vec();
    }
    let radius = (4.0 * sigma + 0.5).floor() as isize;
    if radius <= 0 {
        return line.to_vec();
    }
    let inv_2s2 = 1.0 / (2.0 * sigma * sigma);
    let mut kernel = Vec::with_capacity((2 * radius + 1) as usize);
    let mut sum = 0.0_f64;
    for k in -radius..=radius {
        let w = (-(k as f64) * (k as f64) * inv_2s2).exp();
        kernel.push(w);
        sum += w;
    }
    for w in &mut kernel {
        *w /= sum;
    }
    let mut out = vec![0.0_f64; n];
    for (i, dst) in out.iter_mut().enumerate() {
        let mut acc = 0.0_f64;
        for (ki, &w) in kernel.iter().enumerate() {
            let src_idx = mirror_index(i as isize + (ki as isize) - radius, n);
            acc += w * line[src_idx];
        }
        *dst = acc;
    }
    out
}

/// Exact 1D cubic B-spline prefilter (`order = 3`, `mode = 'mirror'`, matching
/// `scipy.ndimage.spline_filter1d`) solving `(1/6) c[k-1] + (4/6) c[k] + (1/6) c[k+1] = x[k]`
/// under whole-sample symmetric (`mirror`) boundary conditions.
fn spline_prefilter_1d_mirror(line: &[f64]) -> Vec<f64> {
    let n = line.len();
    if n <= 1 {
        return line.to_vec();
    }
    let z = -2.0 + 3.0_f64.sqrt(); // unique pole inside unit circle
    let scaled: Vec<f64> = line.iter().map(|&v| 6.0 * v).collect();

    // Exact causal initialization for whole-sample symmetric period 2*(n - 1).
    let c0 = if n <= 32 {
        let z_n = z.powi((n - 1) as i32);
        let denom = 1.0 - z_n * z_n;
        let mut exact_sum = 0.0_f64;
        let mut zp = 1.0_f64;
        for &s in &scaled {
            exact_sum += s * zp;
            zp *= z;
        }
        // Mirror tail wraps back through scaled[n-2..1]
        let mut zp_tail = z_n * z;
        for k in (1..n - 1).rev() {
            exact_sum += scaled[k] * zp_tail;
            zp_tail *= z;
        }
        exact_sum / denom
    } else {
        // |z|^64 < 1e-36, so truncated infinite series matches to IEEE-754 machine epsilon.
        let max_k = n.min(64);
        let mut sum = scaled[0];
        let mut zp = z;
        for &s in scaled.iter().take(max_k).skip(1) {
            sum += s * zp;
            zp *= z;
        }
        sum
    };

    let mut c_plus = vec![0.0_f64; n];
    c_plus[0] = c0;
    for k in 1..n {
        c_plus[k] = scaled[k] + z * c_plus[k - 1];
    }

    let mut c = vec![0.0_f64; n];
    // Exact anti-causal initialization for mirror boundary (Unser 1993 / scipy.ndimage C_MIRROR).
    c[n - 1] = (-z / (1.0 - z * z)) * (2.0 * c_plus[n - 1] - scaled[n - 1]);
    for k in (0..n - 1).rev() {
        c[k] = z * (c[k + 1] - c_plus[k]);
    }
    c
}

/// Evaluate a 1D mirror-boundary cubic B-spline line at unclamped scikit-image resize coordinates
/// `f = (d + 0.5) * (src_len / dst_len) - 0.5`.
fn resample_1d_bspline3_mirror(line: &[f64], dst_len: usize) -> Vec<f64> {
    let src_len = line.len();
    if src_len == 0 || dst_len == 0 {
        return vec![0.0; dst_len];
    }
    if src_len == 1 {
        return vec![line[0]; dst_len];
    }
    let filtered = if src_len > dst_len {
        let sigma = ((src_len as f64) / (dst_len as f64) - 1.0) / 2.0;
        gaussian_blur_1d_mirror(line, sigma)
    } else {
        line.to_vec()
    };
    let coeffs = spline_prefilter_1d_mirror(&filtered);
    let scale = (src_len as f64) / (dst_len as f64);
    let mut out = vec![0.0_f64; dst_len];
    for (d, dst) in out.iter_mut().enumerate() {
        let f = ((d as f64) + 0.5) * scale - 0.5;
        let i0 = f.floor() as isize;
        let mut acc = 0.0_f64;
        for offset in -1_isize..=2 {
            let k = i0 + offset;
            let w = bspline3(f - (k as f64));
            if w != 0.0 {
                acc += w * coeffs[mirror_index(k, src_len)];
            }
        }
        *dst = acc;
    }
    out
}

/// 2D slice resize matching `skimage.transform.resize(img, (dh, dw), order=3, mode='reflect',
/// clip=True, preserve_range=True, anti_aliasing=True-when-downsampling)`.
///
/// When `clip_bounds` is `Some((min, max))`, cubic overshoot is clipped against those full-volume
/// bounds (matching DOSMA's 3D `skimage.transform.resize` call); otherwise it falls back to the
/// slice's own finite range.
fn resize_bicubic(
    src: &[f32],
    sh: usize,
    sw: usize,
    dh: usize,
    dw: usize,
    clip_bounds: Option<(f64, f64)>,
) -> Vec<f32> {
    let mut dst = vec![0.0_f32; dh * dw];
    if sh == 0 || sw == 0 || dh == 0 || dw == 0 {
        return dst;
    }
    let (src_min, src_max) = match clip_bounds {
        Some((lo, hi)) if lo.is_finite() && hi.is_finite() && lo <= hi => (lo, hi),
        _ => {
            let (mut lo, mut hi) = (f64::INFINITY, f64::NEG_INFINITY);
            for &v in src {
                if v.is_finite() {
                    let vf = f64::from(v);
                    if vf < lo {
                        lo = vf;
                    }
                    if vf > hi {
                        hi = vf;
                    }
                }
            }
            if !lo.is_finite() || !hi.is_finite() {
                return dst;
            }
            (lo, hi)
        }
    };

    // Separable 2D resize: first along columns (width sw -> dw), then along rows (height sh -> dh).
    let mut horiz = vec![0.0_f64; sh * dw];
    let mut row_buf = vec![0.0_f64; sw];
    for y in 0..sh {
        for x in 0..sw {
            let v = src[y * sw + x];
            row_buf[x] = if v.is_finite() { f64::from(v) } else { 0.0 };
        }
        let resampled_row = if sw == dw {
            row_buf.clone()
        } else {
            resample_1d_bspline3_mirror(&row_buf, dw)
        };
        horiz[y * dw..(y + 1) * dw].copy_from_slice(&resampled_row);
    }

    let mut col_buf = vec![0.0_f64; sh];
    for x in 0..dw {
        for y in 0..sh {
            col_buf[y] = horiz[y * dw + x];
        }
        let resampled_col = if sh == dh {
            col_buf.clone()
        } else {
            resample_1d_bspline3_mirror(&col_buf, dh)
        };
        for y in 0..dh {
            dst[y * dw + x] = resampled_col[y].clamp(src_min, src_max) as f32;
        }
    }
    dst
}

fn resize_nearest_u16(src: &[u16], sh: usize, sw: usize, dh: usize, dw: usize) -> Vec<u16> {
    let mut dst = vec![0_u16; dh * dw];
    let sy_scale = (sh as f64) / (dh as f64);
    let sx_scale = (sw as f64) / (dw as f64);
    for dy in 0..dh {
        let sy = ((((dy as f64) + 0.5) * sy_scale).floor() as usize).min(sh.saturating_sub(1));
        for dx in 0..dw {
            let sx = ((((dx as f64) + 0.5) * sx_scale).floor() as usize).min(sw.saturating_sub(1));
            dst[dy * dw + dx] = src[sy * sw + sx];
        }
    }
    dst
}

/// Retain only the largest 6-connected (face-connected) 3D component for each DOSMA cartilage
/// label (`1..=4`), zeroing smaller detached islands.
///
/// Matches upstream DOSMA `StanfordQDessBoneUNet2DSagittal.__postprocess_segmentation__`, which
/// calls `get_connected_segments` -> `largest_cc` -> `scipy.ndimage.label` (default 3D
/// face-connectivity, `generate_binary_structure(3, 1)`).
fn keep_largest_connected_component_per_label(labels: &mut Array3<u16>) {
    let (nx, ny, nz) = labels.dim();
    let total = nx.saturating_mul(ny).saturating_mul(nz);
    if total == 0 {
        return;
    }

    let flat_index = |x: usize, y: usize, z: usize| -> usize { (x * ny + y) * nz + z };
    let mut visited = vec![false; total];
    // Mutually exclusive cartilage labels 1..=4 map to slots 0..4.
    let mut best: [Vec<[usize; 3]>; 4] = [Vec::new(), Vec::new(), Vec::new(), Vec::new()];
    let mut stack: Vec<[usize; 3]> = Vec::new();

    for x in 0..nx {
        for y in 0..ny {
            for z in 0..nz {
                let lbl = labels[[x, y, z]];
                if !(DOSMA_PATELLAR_CARTILAGE..=DOSMA_LATERAL_TIBIAL_CARTILAGE).contains(&lbl) {
                    continue;
                }
                let start_idx = flat_index(x, y, z);
                if visited[start_idx] {
                    continue;
                }

                visited[start_idx] = true;
                stack.clear();
                stack.push([x, y, z]);
                let mut component: Vec<[usize; 3]> = Vec::new();

                while let Some([cx, cy, cz]) = stack.pop() {
                    component.push([cx, cy, cz]);
                    let mut try_push = |nx_i: usize, ny_i: usize, nz_i: usize| {
                        let nidx = flat_index(nx_i, ny_i, nz_i);
                        if !visited[nidx] && labels[[nx_i, ny_i, nz_i]] == lbl {
                            visited[nidx] = true;
                            stack.push([nx_i, ny_i, nz_i]);
                        }
                    };
                    if cx > 0 {
                        try_push(cx - 1, cy, cz);
                    }
                    if cx + 1 < nx {
                        try_push(cx + 1, cy, cz);
                    }
                    if cy > 0 {
                        try_push(cx, cy - 1, cz);
                    }
                    if cy + 1 < ny {
                        try_push(cx, cy + 1, cz);
                    }
                    if cz > 0 {
                        try_push(cx, cy, cz - 1);
                    }
                    if cz + 1 < nz {
                        try_push(cx, cy, cz + 1);
                    }
                }

                let slot = usize::from(lbl - 1);
                if component.len() > best[slot].len() {
                    for [px, py, pz] in best[slot].drain(..) {
                        labels[[px, py, pz]] = 0;
                    }
                    best[slot] = component;
                } else {
                    for [px, py, pz] in component {
                        labels[[px, py, pz]] = 0;
                    }
                }
            }
        }
    }
}

/// Build a tiny valid 6-channel NCHW ONNX protobuf model (`(1, 1, 8, 8) -> (1, 6, 8, 8)`) using an
/// asymmetric `3x3` `Conv` (with `pads=[1,1,1,1]`) and 6-channel bias matching the production DOSMA
/// multi-class contract:
/// - Channel 0 (background): baseline `0.25`
/// - Channel 1 (patellar): suppressed (`-10.0`)
/// - Channel 2 (femoral): positive weight `+1.0` at center + asymmetric `+0.5` right neighbor (wins
///   on bright interior regions)
/// - Channel 3 (medial tibial): suppressed (`-10.0`)
/// - Channel 4 (lateral tibial): suppressed (`-10.0`)
/// - Channel 5 (non-cartilage meniscus/bone): negative weight `-2.0` on strong negative whitened
///   signal with bias `-2.0` (wins on very dark/negative voxels and MUST be suppressed to `0` by
///   the decoder!)
#[cfg(any(test, feature = "test-helpers"))]
pub fn build_synthetic_test_onnx_model() -> Vec<u8> {
    fn varint(mut v: u64, out: &mut Vec<u8>) {
        loop {
            let mut b = (v & 0x7F) as u8;
            v >>= 7;
            if v != 0 {
                b |= 0x80;
            }
            out.push(b);
            if v == 0 {
                break;
            }
        }
    }
    fn tag_bytes(field: u32, payload: &[u8], out: &mut Vec<u8>) {
        varint(((field as u64) << 3) | 2, out);
        varint(payload.len() as u64, out);
        out.extend_from_slice(payload);
    }
    fn tag_varint(field: u32, val: u64, out: &mut Vec<u8>) {
        varint((field as u64) << 3, out);
        varint(val, out);
    }
    fn value_info(name: &str, dims: &[u64]) -> Vec<u8> {
        let mut shape = Vec::new();
        for &d in dims {
            let mut dim = Vec::new();
            tag_varint(1, d, &mut dim);
            tag_bytes(1, &dim, &mut shape);
        }
        let mut tensor_type = Vec::new();
        tag_varint(1, 1, &mut tensor_type); // FLOAT = 1
        tag_bytes(2, &shape, &mut tensor_type);
        let mut type_proto = Vec::new();
        tag_bytes(1, &tensor_type, &mut type_proto);
        let mut vi = Vec::new();
        tag_bytes(1, name.as_bytes(), &mut vi);
        tag_bytes(2, &type_proto, &mut vi);
        vi
    }
    fn tensor_f32(name: &str, dims: &[u64], values: &[f32]) -> Vec<u8> {
        let mut t = Vec::new();
        for &d in dims {
            tag_varint(1, d, &mut t);
        }
        tag_varint(2, 1, &mut t); // FLOAT = 1
        tag_bytes(8, name.as_bytes(), &mut t);
        let mut raw = Vec::with_capacity(values.len() * 4);
        for &v in values {
            raw.extend_from_slice(&v.to_le_bytes());
        }
        tag_bytes(9, &raw, &mut t);
        t
    }
    fn attr_ints(name: &str, vals: &[u64]) -> Vec<u8> {
        let mut a = Vec::new();
        tag_bytes(1, name.as_bytes(), &mut a);
        for &v in vals {
            tag_varint(8, v, &mut a); // AttributeProto.ints = 8
        }
        tag_varint(20, 7, &mut a); // AttributeType::INTS = 7
        a
    }

    // Conv weights shape [6, 1, 3, 3]:
    let mut weights = vec![0.0_f32; 6 * 9];
    // Channel 2 (femoral cartilage): asymmetric kernel (center=+1.0, right=+0.5)
    weights[2 * 9 + 4] = 1.0;
    weights[2 * 9 + 5] = 0.5;
    // Channel 5 (non-cartilage meniscus/bone): activates strongly on negative whitened pixels
    weights[5 * 9 + 4] = -2.0;

    let bias: [f32; 6] = [0.25, -10.0, 0.0, -10.0, -10.0, -2.0];

    let mut node = Vec::new();
    tag_bytes(1, b"x", &mut node);
    tag_bytes(1, b"w", &mut node);
    tag_bytes(1, b"b", &mut node);
    tag_bytes(2, b"y", &mut node);
    tag_bytes(4, b"Conv", &mut node);
    tag_bytes(5, &attr_ints("pads", &[1, 1, 1, 1]), &mut node);

    let mut graph = Vec::new();
    tag_bytes(1, &node, &mut graph);
    tag_bytes(2, b"test_dosma_6ch_conv", &mut graph);
    tag_bytes(5, &tensor_f32("w", &[6, 1, 3, 3], &weights), &mut graph);
    tag_bytes(5, &tensor_f32("b", &[6], &bias), &mut graph);
    tag_bytes(11, &value_info("x", &[1, 1, 8, 8]), &mut graph);
    tag_bytes(12, &value_info("y", &[1, 6, 8, 8]), &mut graph);

    let mut opset = Vec::new();
    tag_bytes(1, b"", &mut opset);
    tag_varint(2, 13, &mut opset);

    let mut model = Vec::new();
    tag_varint(1, 7, &mut model);
    tag_bytes(7, &graph, &mut model);
    tag_bytes(8, &opset, &mut model);
    model
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_oriented_geometry(
        nx: usize,
        ny: usize,
        nz: usize,
        iop: [f64; 6],
        slice_step: [f64; 3],
    ) -> StackGeometry {
        let lps_affine = [
            [iop[0] * 0.5, iop[3] * 0.5, slice_step[0], 0.0],
            [iop[1] * 0.5, iop[4] * 0.5, slice_step[1], 0.0],
            [iop[2] * 0.5, iop[5] * 0.5, slice_step[2], 0.0],
            [0.0, 0.0, 0.0, 1.0],
        ];
        StackGeometry::from_lps_affine((nx, ny, nz), lps_affine, "2.25.10.99".to_string()).unwrap()
    }

    #[test]
    fn sagittal_reorientation_maps_axial_coronal_sagittal_flipped_and_oblique_and_roundtrips() {
        let cases: &[(&str, [f64; 6], [f64; 3])] = &[
            ("axial", [1.0, 0.0, 0.0, 0.0, 1.0, 0.0], [0.0, 0.0, 1.0]),
            ("coronal", [1.0, 0.0, 0.0, 0.0, 0.0, -1.0], [0.0, 1.0, 0.0]),
            (
                "sagittal_lr",
                [0.0, 1.0, 0.0, 0.0, 0.0, 1.0],
                [1.0, 0.0, 0.0],
            ),
            (
                "sagittal_flipped",
                [0.0, -1.0, 0.0, 0.0, 0.0, -1.0],
                [1.0, 0.0, 0.0],
            ),
            // 15-degree oblique sagittal
            (
                "oblique_sagittal",
                [0.258_819, 0.965_926, 0.0, 0.0, 0.0, 1.0],
                [0.965_926, -0.258_819, 0.0],
            ),
        ];

        for &(name, iop, step) in cases {
            let geom = make_oriented_geometry(6, 5, 4, iop, step);
            let reorient = SagittalReorientation::from_geometry(&geom).unwrap();
            let [ch, cw, cs] = reorient.canon_dims;
            assert_eq!(ch * cw * cs, 6 * 5 * 4, "case {name}");

            // Canonical row step must move Superior -> Inferior (LPS -Z).
            let p0 = reorient.canon_to_native(0, 0, 0);
            let p_row = reorient.canon_to_native(1, 0, 0);
            let p_col = reorient.canon_to_native(0, 1, 0);
            let p_slc = reorient.canon_to_native(0, 0, 1);

            let lps0 = geom.continuous_voxel_to_lps(p0[0] as f64, p0[1] as f64, p0[2] as f64);
            let lps_r =
                geom.continuous_voxel_to_lps(p_row[0] as f64, p_row[1] as f64, p_row[2] as f64);
            let lps_c =
                geom.continuous_voxel_to_lps(p_col[0] as f64, p_col[1] as f64, p_col[2] as f64);
            let lps_s =
                geom.continuous_voxel_to_lps(p_slc[0] as f64, p_slc[1] as f64, p_slc[2] as f64);

            assert!(lps_r[2] < lps0[2], "case {name}: row must go S->I (-Z)");
            assert!(lps_c[1] > lps0[1], "case {name}: col must go A->P (+Y)");
            assert!(lps_s[0] < lps0[0], "case {name}: slice must go L->R (-X)");

            // Bijection check: every canonical voxel maps to a distinct native voxel.
            let mut visited = Array3::<bool>::from_elem((6, 5, 4), false);
            for s in 0..cs {
                for r in 0..ch {
                    for c in 0..cw {
                        let [ix, iy, iz] = reorient.canon_to_native(r, c, s);
                        assert!(
                            !visited[[ix, iy, iz]],
                            "case {name}: duplicate native coord"
                        );
                        visited[[ix, iy, iz]] = true;
                    }
                }
            }
            assert!(
                visited.iter().all(|&v| v),
                "case {name}: missed native coord"
            );
        }
    }

    #[test]
    fn decode_output_slice_handles_nhwc_nchw_suppresses_non_cartilage_and_rejects_bad_outputs() {
        // 6-channel NHWC (1, 2, 2, 6):
        // (0,0) -> ch 2 wins (Femoral Cartilage = 2)
        // (0,1) -> ch 5 wins (Meniscus/bone -> MUST map to 0!)
        // (1,0) -> ch 4 wins (Lateral Tibial = 4)
        // (1,1) -> ch 0 wins (Background = 0)
        let mut nhwc = vec![0.0_f32; 2 * 2 * 6];
        nhwc[2] = 5.0;
        nhwc[6 + 5] = 9.0;
        nhwc[12 + 4] = 7.0;
        nhwc[18] = 3.0;
        let out_nhwc =
            decode_output_slice(&[1, 2, 2, 6], Some(&nhwc), 2, 2, ChannelLayout::Nhwc).unwrap();
        assert_eq!(
            out_nhwc,
            vec![
                DOSMA_FEMORAL_CARTILAGE,
                0,
                DOSMA_LATERAL_TIBIAL_CARTILAGE,
                0
            ]
        );

        // Equivalent 6-channel NCHW (1, 6, 2, 2):
        let mut nchw = vec![0.0_f32; 6 * 2 * 2];
        nchw[2 * 4] = 5.0; // (0,0), ch 2
        nchw[5 * 4 + 1] = 9.0; // (0,1), ch 5 (non-cartilage -> 0)
        nchw[4 * 4 + 2] = 7.0; // (1,0), ch 4
        nchw[3] = 3.0; // (1,1), ch 0
        let out_nchw =
            decode_output_slice(&[1, 6, 2, 2], Some(&nchw), 2, 2, ChannelLayout::Nchw).unwrap();
        assert_eq!(out_nchw, out_nhwc);

        // Channels < 5 (including 1-channel and 4-channel) MUST be rejected.
        assert!(
            decode_output_slice(&[1, 2, 2, 4], Some(&[0.0; 16]), 2, 2, ChannelLayout::Nhwc)
                .is_err()
        );
        assert!(
            decode_output_slice(&[1, 1, 2, 2], Some(&[0.0; 4]), 2, 2, ChannelLayout::Nchw).is_err()
        );

        // Non-finite (NaN / Inf) outputs MUST be rejected.
        let mut with_nan = nhwc.clone();
        with_nan[1] = f32::NAN;
        assert!(
            decode_output_slice(&[1, 2, 2, 6], Some(&with_nan), 2, 2, ChannelLayout::Nhwc).is_err()
        );
    }

    #[test]
    fn loads_and_runs_asymmetric_multiclass_onnx_and_suppresses_non_cartilage_channel() {
        let model_bytes = build_synthetic_test_onnx_model();
        validate_onnx_model(&model_bytes).unwrap();

        let (nx, ny, nz) = (8, 8, 4);
        let mut data = Array3::<f32>::from_elem((nx, ny, nz), 50.0);
        // Bright cartilage region on cols 2..5, rows 2..5
        for c in 2..5 {
            for r in 2..5 {
                for k in 1..3 {
                    data[[c, r, k]] = 300.0;
                }
            }
        }
        // Very dark non-cartilage (bone/meniscus) pocket at [0, 0, 1] -> strongly negative whitened
        // value so channel 5 wins over background, testing that channel 5 is mapped to 0!
        data[[0, 0, 1]] = -500.0;

        let geometry =
            make_oriented_geometry(nx, ny, nz, [0.0, 1.0, 0.0, 0.0, 0.0, 1.0], [1.0, 0.0, 0.0]);
        let dess = SingleVolume {
            data,
            geometry,
            echo_count: 2,
            reference_slice_paths: Vec::new(),
            reference_frame_indices: Vec::new(),
        };

        let seg = segment_dess_onnx(&dess, &model_bytes).unwrap();
        assert_eq!(seg.dim(), (nx, ny, nz));
        // Interior bright voxel maps to DOSMA_FEMORAL_CARTILAGE (2).
        assert_eq!(seg[[3, 3, 1]], DOSMA_FEMORAL_CARTILAGE);
        // Very dark pocket where channel 5 wins MUST be suppressed to 0 (never 5!).
        assert_eq!(seg[[0, 0, 1]], 0);
        // Verify no label > 4 ever appears anywhere in the output.
        assert!(seg.iter().all(|&lbl| lbl <= 4));
    }

    #[test]
    fn bicubic_resize_matches_skimage_order3_reflect_bspline_and_antialiasing() {
        // Verify exact scipy.ndimage spline_filter1d(order=3, mode='mirror') reconstruction
        // across multiple lengths (n = 2, 5, 40).
        for n in [2usize, 5, 40] {
            let x: Vec<f64> = (0..n).map(|i| ((i * 7 + 3) % 11) as f64 * 0.25).collect();
            let c = spline_prefilter_1d_mirror(&x);
            for i in 0..n {
                let recon = (c[mirror_index(i as isize - 1, n)]
                    + 4.0 * c[i]
                    + c[mirror_index(i as isize + 1, n)])
                    / 6.0;
                assert!(
                    (recon - x[i]).abs() < 1e-11,
                    "n={n} i={i}: recon={recon} expected={}",
                    x[i]
                );
            }
        }

        // Exact upstream skimage.transform.resize([0, 1], (4,), order=3, mode='reflect') golden check:
        // yields [0.15625, 0.15625, 0.84375, 0.84375].
        let up = resize_bicubic(&[0.0_f32, 1.0_f32], 1, 2, 1, 4, None);
        let expected = [0.15625_f32, 0.15625, 0.84375, 0.84375];
        for (a, e) in up.iter().zip(expected.iter()) {
            assert!((a - e).abs() < 1e-6, "got {up:?}, expected {expected:?}");
        }

        // Downsampling a checkerboard (alternating 0 and 1) must apply Gaussian antialiasing
        // (smooth near 0.5 rather than aliasing to pure 0 or pure 1).
        let checker: Vec<f32> = (0..16)
            .map(|i| if i % 2 == 0 { 0.0 } else { 1.0 })
            .collect();
        let down = resize_bicubic(&checker, 1, 16, 1, 4, None);
        for &v in &down {
            assert!(
                (v - 0.5).abs() < 0.15,
                "expected antialiased downsample near 0.5, got {down:?}"
            );
        }
    }

    #[test]
    fn bicubic_resize_clips_to_full_volume_bounds_across_slices() {
        // Multi-slice golden check matching DOSMA's full-volume `skimage.transform.resize`:
        // Slice 0 is [1, 2, 2] upsampled 1x3 -> 1x6; Slice 1 is filled with 3.0 so the volume
        // range is [1.0, 3.0]. The cubic overshoot (2.10546875) must be preserved when clipped
        // against the full volume [1.0, 3.0], whereas per-slice clipping clamps it to 2.0.
        let slice0 = [1.0_f32, 2.0_f32, 2.0_f32];
        let per_slice = resize_bicubic(&slice0, 1, 3, 1, 6, None);
        let per_slice_max = per_slice.iter().copied().fold(f32::NEG_INFINITY, f32::max);
        assert!(
            (per_slice_max - 2.0).abs() < 1e-6,
            "per-slice clip should cap at 2.0, got {per_slice:?}"
        );

        let full_vol = resize_bicubic(&slice0, 1, 3, 1, 6, Some((1.0, 3.0)));
        let full_vol_max = full_vol.iter().copied().fold(f32::NEG_INFINITY, f32::max);
        assert!(
            (f64::from(full_vol_max) - 2.105_468_75_f64).abs() < 1e-6,
            "full-volume clip [1, 3] must preserve cubic overshoot 2.10546875, got {full_vol:?}"
        );
    }

    #[test]
    fn connected_component_filter_keeps_largest_3d_island_per_cartilage_label() {
        let mut labels = Array3::<u16>::zeros((8, 8, 6));

        // Main femoral cartilage (label 2): 8-voxel 2x2x2 block + 1 face-connected voxel at
        // (3, 2, 2) => 9-voxel single 6-connected component. A diagonally-touching voxel at
        // (3, 3, 3) is NOT 6-connected (matching scipy.ndimage.label) and must be pruned.
        for x in 1..=2 {
            for y in 1..=2 {
                for z in 1..=2 {
                    labels[[x, y, z]] = DOSMA_FEMORAL_CARTILAGE;
                }
            }
        }
        labels[[3, 2, 2]] = DOSMA_FEMORAL_CARTILAGE;
        labels[[3, 3, 3]] = DOSMA_FEMORAL_CARTILAGE;

        // Detached smaller femoral cartilage island (2 voxels) far away at (6..=7, 6, 4).
        labels[[6, 6, 4]] = DOSMA_FEMORAL_CARTILAGE;
        labels[[7, 6, 4]] = DOSMA_FEMORAL_CARTILAGE;

        // Independent patellar cartilage (label 1): 4-voxel main component + detached 1-voxel speck.
        for x in 0..4 {
            labels[[x, 7, 0]] = DOSMA_PATELLAR_CARTILAGE;
        }
        labels[[7, 0, 5]] = DOSMA_PATELLAR_CARTILAGE;

        keep_largest_connected_component_per_label(&mut labels);

        // Main 9-voxel face-connected femoral component survives; diagonal-only corner is pruned.
        for x in 1..=2 {
            for y in 1..=2 {
                for z in 1..=2 {
                    assert_eq!(labels[[x, y, z]], DOSMA_FEMORAL_CARTILAGE);
                }
            }
        }
        assert_eq!(labels[[3, 2, 2]], DOSMA_FEMORAL_CARTILAGE);
        assert_eq!(labels[[3, 3, 3]], 0);
        // Detached femoral island is pruned to 0.
        assert_eq!(labels[[6, 6, 4]], 0);
        assert_eq!(labels[[7, 6, 4]], 0);

        // Main 4-voxel patellar component survives; detached 1-voxel speck is pruned.
        for x in 0..4 {
            assert_eq!(labels[[x, 7, 0]], DOSMA_PATELLAR_CARTILAGE);
        }
        assert_eq!(labels[[7, 0, 5]], 0);
    }

    #[test]
    fn equal_sized_component_tie_break_is_invariant_under_native_axis_flips() {
        let model_bytes = build_synthetic_test_onnx_model();
        let (nx, ny, nz) = (8, 8, 4);

        // Two identical bright 2x2 islands on opposite slices (slice 0 and slice 3) in canonical
        // sagittal space, producing two equal-sized femoral cartilage components.
        let mut canon_data = Array3::<f32>::from_elem((nx, ny, nz), 50.0);
        for s in [0usize, 3] {
            for r in 2..4 {
                for c in 2..4 {
                    canon_data[[r, c, s]] = 400.0;
                }
            }
        }

        // Canonical sagittal geometry: row=-Z (S->I), col=+Y (A->P), slice=-X (L->R).
        let geom_canon = make_oriented_geometry(
            nx,
            ny,
            nz,
            [0.0, 1.0, 0.0, 0.0, 0.0, -1.0],
            [-1.0, 0.0, 0.0],
        );
        // Opposite right-handed sagittal geometry: col=+Y, row=+Z (I->S), slice=+X (R->L),
        // so canonical slice 0 maps to native slice 3 (and rows are flipped too).
        let geom_flipped =
            make_oriented_geometry(nx, ny, nz, [0.0, 1.0, 0.0, 0.0, 0.0, 1.0], [1.0, 0.0, 0.0]);

        let build_vol = |geom: StackGeometry| -> SingleVolume {
            let reorient = SagittalReorientation::from_geometry(&geom).unwrap();
            let mut native = Array3::<f32>::zeros((nx, ny, nz));
            for s in 0..nz {
                for r in 0..nx {
                    for c in 0..ny {
                        let [ix, iy, iz] = reorient.canon_to_native(r, c, s);
                        native[[ix, iy, iz]] = canon_data[[r, c, s]];
                    }
                }
            }
            SingleVolume {
                data: native,
                geometry: geom,
                echo_count: 2,
                reference_slice_paths: Vec::new(),
                reference_frame_indices: Vec::new(),
            }
        };

        let seg_canon = segment_dess_onnx(&build_vol(geom_canon.clone()), &model_bytes).unwrap();
        let seg_flipped =
            segment_dess_onnx(&build_vol(geom_flipped.clone()), &model_bytes).unwrap();

        let re_canon = SagittalReorientation::from_geometry(&geom_canon).unwrap();
        let re_flip = SagittalReorientation::from_geometry(&geom_flipped).unwrap();

        let mut any_positive = false;
        for s in 0..nz {
            for r in 0..nx {
                for c in 0..ny {
                    let [ix1, iy1, iz1] = re_canon.canon_to_native(r, c, s);
                    let [ix2, iy2, iz2] = re_flip.canon_to_native(r, c, s);
                    assert_eq!(
                        seg_canon[[ix1, iy1, iz1]],
                        seg_flipped[[ix2, iy2, iz2]],
                        "canonical tie-break mismatch at canonical ({r},{c},{s})"
                    );
                    if seg_canon[[ix1, iy1, iz1]] == DOSMA_FEMORAL_CARTILAGE {
                        any_positive = true;
                        // Canonical slice 0 must win the tie over canonical slice 3.
                        assert_eq!(s, 0);
                    }
                }
            }
        }
        assert!(any_positive);
    }
}
