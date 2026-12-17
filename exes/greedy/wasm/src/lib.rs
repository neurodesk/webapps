use greedy_rs_core::{
    AffineMetric, AffineStart, Channel, DEFAULT_AFFINE_JITTER, DeformableUpdate, Interpolation,
    Mat4, NiftiImage, SvfMetric, Transform, UNRESTRICTED, decode_image, decode_vector_field,
    encode_image, encode_vector_field, encode_vector_field_with_precision, grids_match,
    invert_warp, read_matrix, register_affine, register_affine_masked,
    register_affine_multichannel, register_deformable_multichannel, register_nmi_svf,
    register_rigid_masked, register_rigid_multichannel, register_svf, reslice,
    reslice_with_background, reslice_with_interpolation,
};
use wasm_bindgen::prelude::*;

// Exposes async `initThreadPool` to the browser glue. It must be called before
// registration so the core's existing Rayon slab loops use Web Workers. Without
// the `threads` feature the module runs single-threaded, as in Node.
#[cfg(feature = "threads")]
pub use wasm_bindgen_rayon::init_thread_pool;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_namespace = console, js_name = error)]
    fn report_panic(message: &str);
}

#[wasm_bindgen(start)]
pub fn initialize_diagnostics() {
    std::panic::set_hook(Box::new(|info| report_panic(&info.to_string())));
}

fn wasm_error(error: greedy_rs_core::Error) -> JsValue {
    JsValue::from_str(&error.to_string())
}

fn parse_radius(value: &str) -> Result<[usize; 3], JsValue> {
    let invalid = || JsValue::from_str("NCC radius must be an integer or RxRxR, such as 2x2x2");
    let values = value
        .split('x')
        .map(str::parse::<usize>)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| invalid())?;
    let parsed = match values[..] {
        [r] => [r; 3],
        [x, y, z] => [x, y, z],
        _ => return Err(invalid()),
    };
    if parsed == [0, 0, 0] {
        return Err(JsValue::from_str(
            "NCC radius must have at least one non-zero component",
        ));
    }
    Ok(parsed)
}

fn parse_metric(metric: &str) -> Result<AffineMetric, JsValue> {
    let mut words = metric.split_whitespace();
    match (
        words.next().map(str::to_ascii_uppercase).as_deref(),
        words.next(),
        words.next(),
    ) {
        (Some("SSD"), None, None) => Ok(AffineMetric::Ssd),
        (Some("NMI"), None, None) => Ok(AffineMetric::Nmi),
        (Some("NCC"), Some(radius), None) => Ok(AffineMetric::Ncc(parse_radius(radius)?)),
        _ => Err(JsValue::from_str(
            "metric must be SSD, NMI, or NCC with a radius such as NCC 2x2x2",
        )),
    }
}

fn parse_interpolation(value: &str) -> Result<Interpolation, JsValue> {
    let mut words = value.split_whitespace();
    match (
        words.next().map(str::to_ascii_uppercase).as_deref(),
        words.next(),
        words.next(),
        words.next(),
    ) {
        (Some("LINEAR"), None, None, None) => Ok(Interpolation::Linear),
        (Some("NN" | "NEAREST"), None, None, None) => Ok(Interpolation::Nearest),
        (Some("BSPLINE"), None, None, None) => Ok(Interpolation::BSpline { order: 3 }),
        (Some("BSPLINE"), Some(order), None, None) => {
            let order = order
                .parse::<u8>()
                .ok()
                .filter(|&order| order <= 5)
                .ok_or_else(|| JsValue::from_str("BSPLINE order must be an integer from 0 to 5"))?;
            Ok(Interpolation::BSpline { order })
        }
        (Some("GAUSSIAN"), Some(sigma), alpha, None) => {
            let sigma = sigma
                .parse::<f64>()
                .ok()
                .filter(|value| value.is_finite() && *value > 0.0)
                .ok_or_else(|| JsValue::from_str("GAUSSIAN sigma must be finite and positive"))?;
            let alpha = match alpha {
                Some(alpha) => alpha
                    .parse::<f64>()
                    .ok()
                    .filter(|value| value.is_finite() && *value > 0.0)
                    .ok_or_else(|| {
                        JsValue::from_str("GAUSSIAN alpha must be finite and positive")
                    })?,
                None => 1.0,
            };
            Ok(Interpolation::Gaussian { sigma, alpha })
        }
        _ => Err(JsValue::from_str(
            "interpolation must be LINEAR, NN, BSPLINE [ORDER], or GAUSSIAN SIGMA [ALPHA]",
        )),
    }
}

fn parse_iterations(value: &str) -> Result<[usize; 3], JsValue> {
    value
        .split('x')
        .map(str::parse::<usize>)
        .collect::<Result<Vec<_>, _>>()
        .ok()
        .and_then(|values| values.try_into().ok())
        .ok_or_else(|| JsValue::from_str("iterations must be three x-separated integers"))
}

fn affine_start(image_centers: bool) -> AffineStart {
    if image_centers {
        AffineStart::ImageCenters
    } else {
        AffineStart::Identity
    }
}

/// Register moving to fixed using the light 3-D affine interface. `metric` is
/// `SSD` or `NMI`; `iterations` uses Greedy's `100x50x10` notation;
/// `image_centers` is Greedy's `-ia-image-centers` (otherwise the identity).
#[wasm_bindgen]
pub fn register_affine_wasm(
    fixed: &[u8],
    moving: &[u8],
    metric: &str,
    iterations: &str,
    image_centers: bool,
) -> Result<String, JsValue> {
    let fixed = decode_image(fixed).map_err(wasm_error)?;
    let moving = decode_image(moving).map_err(wasm_error)?;
    let matrix = register_affine(
        fixed,
        moving,
        affine_start(image_centers),
        parse_metric(metric)?,
        parse_iterations(iterations)?,
        false,
        DEFAULT_AFFINE_JITTER,
    )
    .map_err(wasm_error)?;
    Ok(matrix
        .0
        .iter()
        .map(|row| format!("{} {} {} {}", row[0], row[1], row[2], row[3]))
        .collect::<Vec<_>>()
        .join("\n"))
}

/// Register moving to fixed with NMI stationary velocity. `matrix` is the
/// optional affine initialization in RAS text form; pass an identity matrix
/// when the images are already aligned. Inputs and output are raw `.nii`
/// bytes; browser callers should use CompressionStream for `.nii.gz`. The
/// returned NIfTI is the residual physical-LPS displacement field used before
/// that affine.
#[wasm_bindgen]
pub fn register_nmi_svf_wasm(
    fixed: &[u8],
    moving: &[u8],
    matrix: &str,
    iterations: &str,
) -> Result<Vec<u8>, JsValue> {
    let fixed = decode_image(fixed).map_err(wasm_error)?;
    let moving = decode_image(moving).map_err(wasm_error)?;
    let matrix = read_matrix(matrix).map_err(wasm_error)?;
    let moving =
        reslice(&fixed.grid, &moving, &[Transform::Affine(matrix)], None).map_err(wasm_error)?;
    let warp = register_nmi_svf(
        fixed,
        moving,
        parse_iterations(iterations)?,
        false,
        |_, _| {},
    )
    .map_err(wasm_error)?;
    encode_vector_field(&warp, false).map_err(wasm_error)
}

/// `greedy -a [-gm MASK] [-ia-image-centers | -ia FILE]` (12 DOF): the RAS matrix text exactly
/// as the CLI writes `-o aff.mat`. Inputs are raw `.nii` bytes; `mask` restricts the metric to
/// the fixed image's mask; `initial`, the text of an `-ia` matrix, overrides `image_centers`.
#[wasm_bindgen]
pub fn register_affine_masked_wasm(
    fixed: &[u8],
    moving: &[u8],
    mask: Option<Vec<u8>>,
    metric: &str,
    iterations: &str,
    image_centers: bool,
    initial: Option<String>,
) -> Result<String, JsValue> {
    register_linear(
        12,
        fixed,
        moving,
        mask,
        metric,
        iterations,
        image_centers,
        initial,
    )
}

/// `greedy -a -dof 6`, otherwise as `register_affine_masked_wasm`: a rigid RAS matrix as the CLI
/// writes it.
#[wasm_bindgen]
pub fn register_rigid_masked_wasm(
    fixed: &[u8],
    moving: &[u8],
    mask: Option<Vec<u8>>,
    metric: &str,
    iterations: &str,
    image_centers: bool,
    initial: Option<String>,
) -> Result<String, JsValue> {
    register_linear(
        6,
        fixed,
        moving,
        mask,
        metric,
        iterations,
        image_centers,
        initial,
    )
}

#[allow(clippy::too_many_arguments)]
fn register_linear(
    dof: u8,
    fixed: &[u8],
    moving: &[u8],
    mask: Option<Vec<u8>>,
    metric: &str,
    iterations: &str,
    image_centers: bool,
    initial: Option<String>,
) -> Result<String, JsValue> {
    let start = match initial {
        Some(text) => AffineStart::Matrix(read_matrix(&text).map_err(wasm_error)?),
        None => affine_start(image_centers),
    };
    let fixed = decode_image(fixed).map_err(wasm_error)?;
    let moving = decode_image(moving).map_err(wasm_error)?;
    let mask = mask
        .map(|m| decode_image(&m))
        .transpose()
        .map_err(wasm_error)?;
    let register = if dof == 6 {
        register_rigid_masked
    } else {
        register_affine_masked
    };
    let matrix = register(
        fixed,
        moving,
        mask,
        start,
        parse_metric(metric)?,
        parse_iterations(iterations)?,
        false,
        DEFAULT_AFFINE_JITTER,
    )
    .map_err(wasm_error)?;
    Ok(matrix
        .0
        .iter()
        .map(|row| format!("{} {} {} {}\n", row[0], row[1], row[2], row[3]))
        .collect())
}

/// `greedy -sv -m NMI [-gm MASK] [-it aff.mat]`: raw `.nii` displacement field, as the CLI writes `-o`.
/// Without `matrix` the moving image is used as given (no initial transform).
#[wasm_bindgen]
pub fn register_nmi_svf_masked_wasm(
    fixed: &[u8],
    moving: &[u8],
    mask: Option<Vec<u8>>,
    matrix: Option<String>,
    iterations: &str,
) -> Result<Vec<u8>, JsValue> {
    register_svf_masked_wasm(fixed, moving, mask, matrix, "NMI", iterations)
}

/// `greedy -sv -m METRIC [-gm MASK] [-it aff.mat]` with `metric` `NMI` or `NCC 2x2x2` (the
/// box-window radius in voxels): raw `.nii` displacement field, as the CLI writes `-o`.
#[wasm_bindgen]
pub fn register_svf_masked_wasm(
    fixed: &[u8],
    moving: &[u8],
    mask: Option<Vec<u8>>,
    matrix: Option<String>,
    metric: &str,
    iterations: &str,
) -> Result<Vec<u8>, JsValue> {
    let metric = parse_svf_metric(metric)?;
    let fixed = decode_image(fixed).map_err(wasm_error)?;
    let mut moving = decode_image(moving).map_err(wasm_error)?;
    if let Some(m) = matrix {
        let affine = read_matrix(&m).map_err(wasm_error)?;
        moving = reslice(&fixed.grid, &moving, &[Transform::Affine(affine)], None)
            .map_err(wasm_error)?;
    }
    let mask = mask
        .map(|m| decode_image(&m))
        .transpose()
        .map_err(wasm_error)?;
    let warp = register_svf(
        fixed,
        moving,
        mask,
        metric,
        parse_iterations(iterations)?,
        false,
        |_, _| {},
    )
    .map_err(wasm_error)?;
    encode_vector_field(&warp, false).map_err(wasm_error)
}

fn parse_svf_metric(value: &str) -> Result<SvfMetric, JsValue> {
    let invalid =
        || JsValue::from_str("metric must be NMI or NCC with a radius, such as NCC 2x2x2");
    let mut words = value.split_whitespace();
    match (
        words.next().map(str::to_ascii_uppercase).as_deref(),
        words.next(),
        words.next(),
    ) {
        (Some("NMI"), None, None) => Ok(SvfMetric::Nmi),
        (Some("NCC"), Some(radius), None) => Ok(SvfMetric::Ncc(parse_radius(radius)?)),
        _ => Err(invalid()),
    }
}

/// Reslice a NIfTI moving image into the fixed image's grid through one RAS affine.
#[wasm_bindgen]
pub fn reslice_affine(fixed: &[u8], moving: &[u8], matrix: &str) -> Result<Vec<u8>, JsValue> {
    let fixed = decode_image(fixed).map_err(wasm_error)?;
    let moving = decode_image(moving).map_err(wasm_error)?;
    let matrix = read_matrix(matrix).map_err(wasm_error)?;
    let output =
        reslice(&fixed.grid, &moving, &[Transform::Affine(matrix)], None).map_err(wasm_error)?;
    encode_image(&output, false).map_err(wasm_error)
}

/// Matches the production `-r warp.nii.gz aff.mat` transform order.
#[wasm_bindgen]
pub fn reslice_warp_affine(
    fixed: &[u8],
    moving: &[u8],
    warp: &[u8],
    matrix: &str,
) -> Result<Vec<u8>, JsValue> {
    let fixed = decode_image(fixed).map_err(wasm_error)?;
    let moving = decode_image(moving).map_err(wasm_error)?;
    let warp = decode_vector_field(warp).map_err(wasm_error)?;
    let matrix = read_matrix(matrix).map_err(wasm_error)?;
    let output = reslice(
        &fixed.grid,
        &moving,
        &[Transform::Warp(warp), Transform::Affine(matrix)],
        None,
    )
    .map_err(wasm_error)?;
    encode_image(&output, false).map_err(wasm_error)
}

/// Reslice through the standard warp/affine pair and an optional preceding
/// moving-to-anatomical affine. This matches SYNcro's single-pass transform
/// chain for a pathological scan and its lesion mask.
#[wasm_bindgen]
pub fn reslice_warp_affine_options(
    fixed: &[u8],
    moving: &[u8],
    warp: &[u8],
    matrix: &str,
    preceding_matrix: Option<String>,
    nearest: bool,
    background: f32,
) -> Result<Vec<u8>, JsValue> {
    let fixed = decode_image(fixed).map_err(wasm_error)?;
    let moving = decode_image(moving).map_err(wasm_error)?;
    let warp = decode_vector_field(warp).map_err(wasm_error)?;
    let mut chain = vec![
        Transform::Warp(warp),
        Transform::Affine(read_matrix(matrix).map_err(wasm_error)?),
    ];
    if let Some(value) = preceding_matrix {
        chain.push(Transform::Affine(read_matrix(&value).map_err(wasm_error)?));
    }
    let interpolation = if nearest {
        Interpolation::Nearest
    } else {
        Interpolation::Linear
    };
    let output = reslice_with_background(
        &fixed.grid,
        &moving,
        &chain,
        None,
        interpolation,
        background,
    )
    .map_err(wasm_error)?;
    encode_image(&output, false).map_err(wasm_error)
}

/// Reslice through one affine with an explicit interpolation and background.
/// The ANTs adapter uses this to place a pathological image in the primary
/// image grid before applying its nonlinear transform.
#[wasm_bindgen]
pub fn reslice_affine_options(
    fixed: &[u8],
    moving: &[u8],
    matrix: &str,
    nearest: bool,
    background: f32,
) -> Result<Vec<u8>, JsValue> {
    let fixed = decode_image(fixed).map_err(wasm_error)?;
    let moving = decode_image(moving).map_err(wasm_error)?;
    let chain = [Transform::Affine(read_matrix(matrix).map_err(wasm_error)?)];
    let interpolation = if nearest {
        Interpolation::Nearest
    } else {
        Interpolation::Linear
    };
    let output = reslice_with_background(
        &fixed.grid,
        &moving,
        &chain,
        None,
        interpolation,
        background,
    )
    .map_err(wasm_error)?;
    encode_image(&output, false).map_err(wasm_error)
}

/// Forward and inverse displacement fields (raw `.nii` bytes) from a
/// stationary-velocity registration.
#[wasm_bindgen]
pub struct SvfResult {
    forward: Vec<u8>,
    inverse: Vec<u8>,
}

#[wasm_bindgen]
impl SvfResult {
    #[wasm_bindgen(getter)]
    pub fn forward(&self) -> Vec<u8> {
        self.forward.clone()
    }

    #[wasm_bindgen(getter)]
    pub fn inverse(&self) -> Vec<u8> {
        self.inverse.clone()
    }
}

/// Multichannel registration builder supporting repeated `-w W -i FIXED MOVING`
/// pairs plus optional fixed (`-gm`) and moving (`-mm`) masks for affine,
/// rigid, and stationary-velocity deformable registration.
#[wasm_bindgen]
pub struct RegistrationChannels {
    channels: Vec<Channel>,
    fixed_mask: Option<NiftiImage>,
    moving_mask: Option<NiftiImage>,
    restrict: [f64; 3],
}

#[wasm_bindgen]
impl RegistrationChannels {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self {
            channels: Vec::new(),
            fixed_mask: None,
            moving_mask: None,
            restrict: UNRESTRICTED,
        }
    }

    pub fn add_channel(&mut self, weight: f64, fixed: &[u8], moving: &[u8]) -> Result<(), JsValue> {
        if !weight.is_finite() || weight <= 0.0 {
            return Err(JsValue::from_str(
                "channel weight must be finite and positive",
            ));
        }
        let fixed = decode_image(fixed).map_err(wasm_error)?;
        let moving = decode_image(moving).map_err(wasm_error)?;
        self.channels.push(Channel {
            fixed,
            moving,
            weight,
        });
        Ok(())
    }

    pub fn set_fixed_mask(&mut self, mask: &[u8]) -> Result<(), JsValue> {
        self.fixed_mask = Some(decode_image(mask).map_err(wasm_error)?);
        Ok(())
    }

    pub fn set_moving_mask(&mut self, mask: &[u8]) -> Result<(), JsValue> {
        self.moving_mask = Some(decode_image(mask).map_err(wasm_error)?);
        Ok(())
    }

    /// ANTs' `--restrict-deformation` for `register_svf` and `register_compositive`: weights on
    /// the fixed grid's i, j, k axes (finite, non-negative, not all zero). `[1, 1, 1]` is unrestricted.
    pub fn set_restrict_deformation(&mut self, weights: &[f64]) -> Result<(), JsValue> {
        let weights: [f64; 3] = weights
            .try_into()
            .map_err(|_| JsValue::from_str("restrict_deformation takes three weights"))?;
        let weights_f32 = weights.map(|w| w as f32);
        if weights.iter().any(|w| !w.is_finite() || *w < 0.0)
            || weights_f32.iter().any(|w| !w.is_finite())
            || weights_f32.iter().all(|w| *w == 0.0)
        {
            return Err(JsValue::from_str(
                "restrict_deformation weights must be finite, non-negative and not all zero",
            ));
        }
        self.restrict = weights;
        Ok(())
    }

    /// Runs 6-DOF (rigid) or 12-DOF (affine) multichannel registration and
    /// returns the RAS matrix text.
    pub fn register_affine(
        &self,
        dof: u8,
        metric: &str,
        iterations: &str,
        image_centers: bool,
        initial: Option<String>,
    ) -> Result<String, JsValue> {
        if !matches!(dof, 6 | 12) {
            return Err(JsValue::from_str("dof must be 6 or 12"));
        }
        let start = match initial {
            Some(text) => AffineStart::Matrix(read_matrix(&text).map_err(wasm_error)?),
            None => affine_start(image_centers),
        };
        let register = if dof == 6 {
            register_rigid_multichannel
        } else {
            register_affine_multichannel
        };
        let matrix = register(
            self.channels.clone(),
            self.fixed_mask.clone(),
            self.moving_mask.clone(),
            start,
            parse_metric(metric)?,
            parse_iterations(iterations)?,
            false,
            DEFAULT_AFFINE_JITTER,
        )
        .map_err(wasm_error)?;
        Ok(matrix
            .0
            .iter()
            .map(|row| format!("{} {} {} {}\n", row[0], row[1], row[2], row[3]))
            .collect())
    }

    /// Runs multichannel stationary-velocity deformable registration (Greedy's `-sv`) and
    /// returns both forward and inverse warps encoded at `warp_precision`
    /// (`0.0` for lossless float32, `0.1` for Greedy's default).
    pub fn register_svf(
        &self,
        metric: &str,
        iterations: &str,
        initial_matrix: Option<String>,
        warp_precision: f64,
    ) -> Result<SvfResult, JsValue> {
        self.register_deformable(
            metric,
            iterations,
            initial_matrix,
            warp_precision,
            DeformableUpdate::Stationary,
        )
    }

    /// Runs multichannel deformable registration with Greedy's default compositive update
    /// (no `-sv`), as `register_svf` otherwise does. The inverse warp is solved per voxel, as
    /// Greedy's `-iw` does.
    pub fn register_compositive(
        &self,
        metric: &str,
        iterations: &str,
        initial_matrix: Option<String>,
        warp_precision: f64,
    ) -> Result<SvfResult, JsValue> {
        self.register_deformable(
            metric,
            iterations,
            initial_matrix,
            warp_precision,
            DeformableUpdate::Compositive,
        )
    }
}

impl RegistrationChannels {
    fn register_deformable(
        &self,
        metric: &str,
        iterations: &str,
        initial_matrix: Option<String>,
        warp_precision: f64,
        update: DeformableUpdate,
    ) -> Result<SvfResult, JsValue> {
        if self.channels.is_empty() {
            return Err(JsValue::from_str(
                "SV registration requires at least one channel",
            ));
        }
        let metric = parse_svf_metric(metric)?;
        let iterations = parse_iterations(iterations)?;
        let affine = initial_matrix
            .map(|text| read_matrix(&text).map_err(wasm_error))
            .transpose()?;
        let fixed_grid = self.channels[0].fixed.grid.clone();
        let channels = self
            .channels
            .iter()
            .map(|channel| {
                let moving = if let Some(matrix) = affine {
                    reslice(
                        &fixed_grid,
                        &channel.moving,
                        &[Transform::Affine(matrix)],
                        None,
                    )
                    .map_err(wasm_error)?
                } else {
                    channel.moving.clone()
                };
                Ok(Channel {
                    fixed: channel.fixed.clone(),
                    moving,
                    weight: channel.weight,
                })
            })
            .collect::<Result<Vec<_>, JsValue>>()?;
        let moving_mask = self
            .moving_mask
            .as_ref()
            .map(|mask| {
                // Nearest neighbour for NCC, as C++ Greedy resamples the moving mask.
                let interpolation = match metric {
                    SvfMetric::Ncc(_) => Interpolation::Nearest,
                    SvfMetric::Nmi => Interpolation::Linear,
                };
                if let Some(matrix) = affine {
                    reslice_with_interpolation(
                        &fixed_grid,
                        mask,
                        &[Transform::Affine(matrix)],
                        None,
                        interpolation,
                    )
                    .map_err(wasm_error)
                } else if !grids_match(&fixed_grid, &mask.grid, 1e-4) {
                    reslice_with_interpolation(
                        &fixed_grid,
                        mask,
                        &[Transform::Affine(Mat4::IDENTITY)],
                        None,
                        interpolation,
                    )
                    .map_err(wasm_error)
                } else {
                    Ok(mask.clone())
                }
            })
            .transpose()?;
        let (forward, inverse) = register_deformable_multichannel(
            channels,
            self.fixed_mask.clone(),
            moving_mask,
            metric,
            iterations,
            self.restrict,
            update,
            false,
            true,
            |_, _| {},
        )
        .map_err(wasm_error)?;
        let inverse = inverse.expect("inverse warp requested");
        Ok(SvfResult {
            forward: encode_vector_field_with_precision(&forward, false, warp_precision)
                .map_err(wasm_error)?,
            inverse: encode_vector_field_with_precision(&inverse, false, warp_precision)
                .map_err(wasm_error)?,
        })
    }
}

impl Default for RegistrationChannels {
    fn default() -> Self {
        Self::new()
    }
}

/// Composed transform chain for reslicing with optional transform inversion
/// (`aff.mat,-1`, `warp,-1`) and higher-order interpolation (`BSPLINE`, `GAUSSIAN`).
#[wasm_bindgen]
pub struct ResliceChain {
    chain: Vec<Transform>,
}

#[wasm_bindgen]
impl ResliceChain {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self { chain: Vec::new() }
    }

    pub fn add_affine(&mut self, matrix: &str, invert: bool) -> Result<(), JsValue> {
        let matrix = read_matrix(matrix).map_err(wasm_error)?;
        let matrix = if invert {
            matrix.inverse().map_err(wasm_error)?
        } else {
            matrix
        };
        self.chain.push(Transform::Affine(matrix));
        Ok(())
    }

    pub fn add_warp(&mut self, warp: &[u8], invert: bool) -> Result<(), JsValue> {
        let field = decode_vector_field(warp).map_err(wasm_error)?;
        let field = if invert {
            invert_warp(&field, 40).map_err(wasm_error)?
        } else {
            field
        };
        self.chain.push(Transform::Warp(field));
        Ok(())
    }

    pub fn reslice(
        &self,
        fixed: &[u8],
        moving: &[u8],
        interpolation: &str,
        background: f32,
    ) -> Result<Vec<u8>, JsValue> {
        let fixed = decode_image(fixed).map_err(wasm_error)?;
        let moving = decode_image(moving).map_err(wasm_error)?;
        let interpolation = parse_interpolation(interpolation)?;
        let output = reslice_with_background(
            &fixed.grid,
            &moving,
            &self.chain,
            None,
            interpolation,
            background,
        )
        .map_err(wasm_error)?;
        encode_image(&output, false).map_err(wasm_error)
    }
}

impl Default for ResliceChain {
    fn default() -> Self {
        Self::new()
    }
}

/// Single-channel stationary-velocity registration returning both forward and
/// inverse warps, with optional fixed (`-gm`) and moving (`-mm`) masks and
/// configurable `-wp` warp precision.
#[allow(clippy::too_many_arguments)]
#[wasm_bindgen]
pub fn register_svf_with_inverse_wasm(
    fixed: &[u8],
    moving: &[u8],
    fixed_mask: Option<Vec<u8>>,
    moving_mask: Option<Vec<u8>>,
    matrix: Option<String>,
    metric: &str,
    iterations: &str,
    warp_precision: f64,
) -> Result<SvfResult, JsValue> {
    let mut reg = RegistrationChannels::new();
    reg.add_channel(1.0, fixed, moving)?;
    if let Some(mask) = fixed_mask {
        reg.set_fixed_mask(&mask)?;
    }
    if let Some(mask) = moving_mask {
        reg.set_moving_mask(&mask)?;
    }
    reg.register_svf(metric, iterations, matrix, warp_precision)
}

/// Standalone warp inversion (`greedy -iw INWARP OUTWARP`).
#[wasm_bindgen]
pub fn invert_warp_wasm(warp: &[u8], warp_precision: f64) -> Result<Vec<u8>, JsValue> {
    let field = decode_vector_field(warp).map_err(wasm_error)?;
    let inverted = invert_warp(&field, 40).map_err(wasm_error)?;
    encode_vector_field_with_precision(&inverted, false, warp_precision).map_err(wasm_error)
}

/// Reslice through one affine with any supported interpolation (`LINEAR`, `NN`,
/// `BSPLINE [ORDER]`, `GAUSSIAN SIGMA [ALPHA]`) and background fill.
#[wasm_bindgen]
pub fn reslice_affine_interpolated(
    fixed: &[u8],
    moving: &[u8],
    matrix: &str,
    interpolation: &str,
    background: f32,
) -> Result<Vec<u8>, JsValue> {
    let fixed = decode_image(fixed).map_err(wasm_error)?;
    let moving = decode_image(moving).map_err(wasm_error)?;
    let chain = [Transform::Affine(read_matrix(matrix).map_err(wasm_error)?)];
    let interpolation = parse_interpolation(interpolation)?;
    let output = reslice_with_background(
        &fixed.grid,
        &moving,
        &chain,
        None,
        interpolation,
        background,
    )
    .map_err(wasm_error)?;
    encode_image(&output, false).map_err(wasm_error)
}

/// Reslice through warp + affine (+ optional preceding affine) with any
/// supported interpolation (`LINEAR`, `NN`, `BSPLINE [ORDER]`, `GAUSSIAN SIGMA [ALPHA]`).
#[wasm_bindgen]
pub fn reslice_warp_affine_interpolated(
    fixed: &[u8],
    moving: &[u8],
    warp: &[u8],
    matrix: &str,
    preceding_matrix: Option<String>,
    interpolation: &str,
    background: f32,
) -> Result<Vec<u8>, JsValue> {
    let fixed = decode_image(fixed).map_err(wasm_error)?;
    let moving = decode_image(moving).map_err(wasm_error)?;
    let warp = decode_vector_field(warp).map_err(wasm_error)?;
    let mut chain = vec![
        Transform::Warp(warp),
        Transform::Affine(read_matrix(matrix).map_err(wasm_error)?),
    ];
    if let Some(value) = preceding_matrix {
        chain.push(Transform::Affine(read_matrix(&value).map_err(wasm_error)?));
    }
    let interpolation = parse_interpolation(interpolation)?;
    let output = reslice_with_background(
        &fixed.grid,
        &moving,
        &chain,
        None,
        interpolation,
        background,
    )
    .map_err(wasm_error)?;
    encode_image(&output, false).map_err(wasm_error)
}
