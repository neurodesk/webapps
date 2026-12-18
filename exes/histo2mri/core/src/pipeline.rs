//! `pipeline._register`, Steps 1A-1C: load and preprocess (1A), match (1B), outliers, plane,
//! canvas, robust TPS and the initial curved sheet (1C). Each step is a separate call so that a
//! host (CLI threads or browser workers) can run the shortlist scans of Step 1B in parallel.

use crate::downsample::{Downsampler, LowRes};
use crate::geometry::{Geometry, Mat4};
use crate::nifti::{MriFrame, Volume, load_mri, read_nifti};
use crate::preprocess::{ProcHisto, Slab, prepare_histology, prepare_mri_slab};
use crate::rotate::{HistologyFrame, Sampler, loaded_image_row, loaded_mask_row};
use crate::{Result, bail};

/// `PAD_MULTIPLE` of the default profile.
pub const PAD_MULTIPLE: usize = 64;
/// `pclip` of the default profile.
pub const PCLIP: (f64, f64) = (1.0, 99.0);

/// How the section was cut and mounted. There are no defaults: a wrong flip registers onto the
/// wrong side without any error, so the caller must state all three.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct Mounting {
    /// "axial", "coronal" or "sagittal".
    pub orientation: String,
    /// SectionRotation, degrees counter-clockwise (rotated about the image centre, then flipped).
    pub rotation_deg: f64,
    /// SectionFlip letters, e.g. "", "x", "y", "xy".
    pub flip: String,
}

impl Mounting {
    pub fn flip_axes(&self) -> Result<[bool; 3]> {
        let mut f = [false; 3];
        for c in self.flip.chars() {
            match c.to_ascii_lowercase() {
                'x' => f[0] = true,
                'y' => f[1] = true,
                'z' => f[2] = true,
                ' ' | ',' => {}
                other => bail!("SectionFlip letter {other:?} is not one of x, y, z"),
            }
        }
        Ok(f)
    }
}

/// Histology pixel size in micrometres (x, y); the section is given z = x, as `io` does.
pub fn spacing_mm(pixel_size_um: [f64; 2]) -> Result<[f64; 3]> {
    for v in pixel_size_um {
        if !(v.is_finite() && v > 0.0) {
            bail!("Pixel size must be positive, got {v}");
        }
    }
    let sx = pixel_size_um[0] * 1e-3;
    let sy = pixel_size_um[1] * 1e-3;
    Ok([sx, sy, sx])
}

/// Geometry of the loaded (rotated, then flipped) full-resolution histology, as
/// `io.load_files` builds it.
pub fn hr_geometry(
    width: usize,
    height: usize,
    pixel_size_um: [f64; 2],
    m: &Mounting,
) -> Result<Geometry> {
    Ok(histology_frame(width, height, pixel_size_um, m)?.loaded)
}

/// The rotate-then-flip frame of a `width` x `height` TIFF and its `A_hr_to_tif`.
pub fn histology_frame(
    width: usize,
    height: usize,
    pixel_size_um: [f64; 2],
    m: &Mounting,
) -> Result<HistologyFrame> {
    if !m.rotation_deg.is_finite() {
        bail!(
            "SectionRotation must be a finite number of degrees, got {}",
            m.rotation_deg
        );
    }
    let spacing = spacing_mm(pixel_size_um)?;
    Ok(HistologyFrame::new(
        width,
        height,
        spacing,
        m.rotation_deg,
        m.flip_axes()?,
    ))
}

/// A rotated section's source, held whole: every loaded row reads from anywhere in it.
struct RotatedSource {
    image: Vec<u8>,
    mask: Vec<u8>,
    image_rows: Vec<bool>,
    mask_rows: Vec<bool>,
}

/// Streams the full-resolution histology (image and mask rows in file order) into the
/// HR -> LR resampler, applying the mounting on the fly. Without a rotation, rows go straight
/// to the resampler (flips only reorder them); with one, the 8-bit TIFF and mask are held and
/// the rotated rows are produced at `finish` (`io.rotate_in_plane`: linear for the image,
/// nearest-neighbour for the mask).
pub struct HistologyStream {
    pub width: usize,
    pub height: usize,
    flip_x: bool,
    flip_y: bool,
    ds: Downsampler,
    rev: Vec<u8>,
    frame: HistologyFrame,
    rotated: Option<RotatedSource>,
    /// `A_hr_to_tif`: loaded (rotated, flipped) HR pixel index -> TIFF pixel index.
    pub a_hr_to_tif: Mat4,
}

impl HistologyStream {
    pub fn new(
        width: usize,
        height: usize,
        pixel_size_um: [f64; 2],
        m: &Mounting,
        mri_spacing: [f64; 3],
    ) -> Result<HistologyStream> {
        let frame = histology_frame(width, height, pixel_size_um, m)?;
        let f = frame.flip;
        let rotated = frame.rotation.is_some().then(|| RotatedSource {
            image: vec![0; width * height],
            mask: vec![0; width * height],
            image_rows: vec![false; height],
            mask_rows: vec![false; height],
        });
        Ok(HistologyStream {
            width,
            height,
            flip_x: f[0],
            flip_y: f[1],
            ds: Downsampler::new(frame.loaded.clone(), mri_spacing)?,
            rev: vec![0; width],
            a_hr_to_tif: frame.a_hr_to_tif,
            frame,
            rotated,
        })
    }

    /// Size (width, height) of the loaded, rotated grid.
    pub fn loaded_size(&self) -> (usize, usize) {
        (self.frame.loaded.size[0], self.frame.loaded.size[1])
    }

    fn loaded_row(&self, file_row: usize) -> usize {
        if self.flip_y {
            self.height - 1 - file_row
        } else {
            file_row
        }
    }

    /// Image row `file_row` of the TIFF (8-bit grey, channel 0).
    pub fn push_image_row(&mut self, file_row: usize, row: &[u8]) -> Result<()> {
        if let Some(r) = self.rotated.as_mut() {
            if row.len() != self.width || file_row >= self.height {
                bail!(
                    "Image row {file_row} has {} values, expected {}.",
                    row.len(),
                    self.width
                );
            }
            r.image[file_row * self.width..(file_row + 1) * self.width].copy_from_slice(row);
            r.image_rows[file_row] = true;
            return Ok(());
        }
        let y = self.loaded_row(file_row);
        if self.flip_x {
            let mut rev = std::mem::take(&mut self.rev);
            rev.clear();
            rev.extend(row.iter().rev());
            let r = self.ds.push_image_row_u8(y, &rev);
            self.rev = rev;
            r
        } else {
            self.ds.push_image_row_u8(y, row)
        }
    }

    /// Whether the mask row in file order is read at all (every row when rotating).
    pub fn mask_row_needed(&self, file_row: usize) -> bool {
        if self.rotated.is_some() {
            return file_row < self.height;
        }
        self.ds.mask_row_needed(self.loaded_row(file_row))
    }

    pub fn push_mask_row(&mut self, file_row: usize, row: &[u8]) -> Result<()> {
        if let Some(r) = self.rotated.as_mut() {
            if row.len() != self.width || file_row >= self.height {
                bail!(
                    "Mask row {file_row} has {} values, expected {}.",
                    row.len(),
                    self.width
                );
            }
            r.mask[file_row * self.width..(file_row + 1) * self.width].copy_from_slice(row);
            r.mask_rows[file_row] = true;
            return Ok(());
        }
        let y = self.loaded_row(file_row);
        if !self.ds.mask_row_needed(y) {
            return Ok(());
        }
        if self.flip_x {
            let mut rev = std::mem::take(&mut self.rev);
            rev.clear();
            rev.extend(row.iter().rev());
            let r = self.ds.push_mask_row_u8(y, &rev);
            self.rev = rev;
            r
        } else {
            self.ds.push_mask_row_u8(y, row)
        }
    }

    pub fn held_bytes(&self) -> usize {
        self.ds.held_bytes()
            + self
                .rotated
                .as_ref()
                .map(|r| r.image.len() + r.mask.len())
                .unwrap_or(0)
    }

    /// Feed the rotated rows (when rotating) to the resampler.
    fn drain_rotated(&mut self) -> Result<()> {
        let Some(r) = self.rotated.take() else {
            return Ok(());
        };
        if let Some(y) = r.image_rows.iter().position(|&v| !v) {
            bail!("Histology row {y} was not read.");
        }
        if let Some(y) = r.mask_rows.iter().position(|&v| !v) {
            bail!("Mask row {y} was not read.");
        }
        let (nx, ny) = self.loaded_size();
        let img = Sampler {
            data: &r.image,
            width: self.width,
            height: self.height,
        };
        let msk = Sampler {
            data: &r.mask,
            width: self.width,
            height: self.height,
        };
        let mut row = vec![0f32; nx];
        let mut mrow = vec![0u8; nx];
        for y in 0..ny {
            loaded_image_row(&self.frame, &img, y, &mut row);
            self.ds.push_image_row(y, &row)?;
            if self.ds.mask_row_needed(y) {
                loaded_mask_row(&self.frame, &msk, y, &mut mrow);
                self.ds.push_mask_row_u8(y, &mrow)?;
            }
        }
        Ok(())
    }

    pub fn finish(mut self) -> Result<LowRes> {
        self.drain_rotated()?;
        self.ds.finish()
    }

    fn finish_with_tif(mut self) -> Result<(LowRes, Mat4)> {
        self.drain_rotated()?;
        let a = self.a_hr_to_tif;
        Ok((self.ds.finish()?, a))
    }
}

/// Stream a slide cleaned in the browser (`cleanslide::CleanedSlide`, at its working pixel
/// size) into Step 1A, exactly as a cleaned TIFF and its mask would be read.
pub fn stream_cleaned(
    c: &crate::cleanslide::CleanedSlide,
    m: &Mounting,
    mri_spacing: [f64; 3],
) -> Result<HistologyStream> {
    let r = &c.result;
    let px = c.working_pixel_size_um;
    let mut s = HistologyStream::new(r.width, r.height, [px, px], m, mri_spacing)?;
    let w = r.width;
    for y in 0..r.height {
        s.push_image_row(y, &r.clean[y * w..(y + 1) * w])?;
        if s.mask_row_needed(y) {
            s.push_mask_row(y, &r.mask[y * w..(y + 1) * w])?;
        }
    }
    Ok(s)
}

/// Crop origin (x, y) and shape (h, w) in raw-slide pixels, and the box factor.
pub type RawExportFields = (Option<[i64; 2]>, Option<[i64; 2]>, Option<usize>);

/// The export fields of a slide cleaned at a reduced working resolution: crop origin (x, y) and
/// shape (h, w) in raw-slide pixels, and the box factor (`ExportMeta::tif_factor`).
pub fn cleaned_export_fields(c: &crate::cleanslide::CleanedSlide) -> RawExportFields {
    (
        c.raw_crop_origin_xy.map(|[x, y]| [x as i64, y as i64]),
        Some([c.raw_shape_hw[0] as i64, c.raw_shape_hw[1] as i64]),
        Some(c.factor),
    )
}

/// MRI and brain mask in the pipeline frame.
pub struct LoadedMri {
    pub image: Volume,
    pub mask: Volume,
    pub frame: MriFrame,
    /// Geometry of the stored file (for the export).
    pub raw_geometry: Geometry,
    /// Section orientation the MRI was loaded for ("axial", "coronal", "sagittal").
    pub orientation: String,
}

/// `io.load_files` for the MRI and its brain mask (NIfTI, optionally gzipped).
pub fn load_mri_pair(mri_bytes: &[u8], mask_bytes: &[u8], orientation: &str) -> Result<LoadedMri> {
    let raw = read_nifti(mri_bytes)?;
    let raw_m = read_nifti(mask_bytes)?;
    if raw.geometry.size != raw_m.geometry.size {
        bail!(
            "The MRI ({:?}) and its brain mask ({:?}) differ in size.",
            raw.geometry.size,
            raw_m.geometry.size
        );
    }
    let raw_geometry = raw.geometry.clone();
    let (image, frame) = load_mri(&raw, orientation)?;
    drop(raw);
    let (mut mask, _) = load_mri(&raw_m, orientation)?;
    for v in mask.data.iter_mut() {
        *v = if *v != 0.0 { 1.0 } else { 0.0 };
    }
    Ok(LoadedMri {
        image,
        mask,
        frame,
        raw_geometry,
        orientation: orientation.to_string(),
    })
}

/// Output of Step 1A.
pub struct Stage1 {
    pub lr: LowRes,
    pub proc: ProcHisto,
    pub slab: Slab,
    pub mri_frame: MriFrame,
    pub mri_geometry: Geometry,
    pub mri_raw_geometry: Geometry,
    /// `A_hr_to_tif` of the export.
    pub a_hr_to_tif: Mat4,
    /// Section orientation (`mri_orientation` of the export).
    pub orientation: String,
}

impl Stage1 {
    pub fn a_hr_to_lr(&self) -> &Mat4 {
        &self.lr.a_hr_to_lr
    }
}

/// Finish Step 1A from the streamed histology and the loaded MRI.
pub fn stage1(histo: HistologyStream, mri: LoadedMri) -> Result<Stage1> {
    let (lr, a_hr_to_tif) = histo.finish_with_tif()?;
    let proc = prepare_histology(
        &lr.image,
        &lr.mask,
        &lr.geometry,
        &lr.a_hr_to_lr,
        PAD_MULTIPLE,
    );
    let slab = prepare_mri_slab(&mri.image, &mri.mask, PCLIP);
    Ok(Stage1 {
        lr,
        proc,
        mri_frame: mri.frame,
        mri_geometry: mri.image.geometry.clone(),
        mri_raw_geometry: mri.raw_geometry,
        slab,
        a_hr_to_tif,
        orientation: mri.orientation,
    })
}

// ---------------------------------------------------------------- Step 1B

use crate::matching::{
    self, ConfigOutcome, ConfigSearch, Match, MatcherSettings, ScaleOutcome, ScaleSearch,
};
use crate::outliers::{KnnParams, OutlierResult, filter_outliers};
use crate::shortlist::{ShortlistJob, ShortlistResult};

/// `outlier_plane_dist` of the default profile.
pub const OUTLIER_PLANE_DIST: f64 = 20.0;

/// Proc histology as (image, bool mask, h, w).
pub fn proc_inputs(s1: &Stage1) -> (&[f32], Vec<bool>, usize, usize) {
    (
        &s1.proc.image,
        s1.proc.mask.iter().map(|&v| v > 0.0).collect(),
        s1.proc.height,
        s1.proc.width,
    )
}

/// Output of Step 1B.
pub struct Stage2 {
    pub settings: MatcherSettings,
    pub scale: ScaleOutcome,
    pub config: ConfigOutcome,
    /// Patch configuration search state (rescaled histology, patch sets).
    pub cs: ConfigSearch,
    pub fine_all: Vec<Match>,
    pub outliers: OutlierResult,
    pub fine_clean: Vec<Match>,
    /// MRI patches scanned per pass (scale pass, config pass), for the log.
    pub bank_counts: Vec<Vec<u64>>,
}

impl Stage2 {
    pub fn best_patch(&self) -> (usize, usize, usize) {
        self.cs.configs[self.config.chosen]
    }
}

/// Step 1B, first pass: the scale search job.
pub fn stage2_scale_prepare(s1: &Stage1, s: &MatcherSettings) -> Result<ScaleSearch> {
    let (img, mask, h, w) = proc_inputs(s1);
    matching::scale_search_prepare(img, &mask, h, w, &s1.slab, s)
}

/// Step 1B, second pass: the configuration search job at the chosen scale.
pub fn stage2_config_prepare(
    s1: &Stage1,
    scale: &ScaleOutcome,
    s: &MatcherSettings,
) -> Result<ConfigSearch> {
    let (img, mask, h, w) = proc_inputs(s1);
    matching::config_search_prepare(img, &mask, h, w, scale.best_scale, &s1.slab, s)
}

/// Step 1B end: rank configurations, fine-match in the z window, filter outliers.
pub fn stage2_finish(
    s1: &Stage1,
    s: MatcherSettings,
    scale: ScaleOutcome,
    scale_counts: Vec<u64>,
    cs: ConfigSearch,
    res: &ShortlistResult,
    profile: Profile,
) -> Result<Stage2> {
    let config = matching::config_search_finish(&cs, res, &s1.slab, &s)?;
    let (z0, z1) = config.fine_z;
    let fine_all = matching::plain_matches(
        &cs,
        config.chosen,
        res,
        &s1.slab,
        Some((z0 as usize, z1 as usize)),
        &s,
    );
    let outliers = filter_outliers(
        &fine_all,
        Some(z0),
        Some(z1),
        OUTLIER_PLANE_DIST,
        &profile.knn(),
    )?;
    let fine_clean = outliers
        .clean_idx
        .iter()
        .map(|&i| fine_all[i].clone())
        .collect();
    Ok(Stage2 {
        settings: s,
        scale,
        config,
        cs,
        fine_all,
        outliers,
        fine_clean,
        bank_counts: vec![scale_counts, res.bank_counts.clone()],
    })
}

/// Step 1B with a caller-supplied scan (native threads or browser workers). `scan` must return
/// the merged result of the job over all slab slices.
pub fn stage2(
    s1: &Stage1,
    profile: Profile,
    mut scan: impl FnMut(&ShortlistJob) -> Result<ShortlistResult>,
) -> Result<Stage2> {
    let s = MatcherSettings::default();
    let ss = stage2_scale_prepare(s1, &s)?;
    let r1 = scan(&ss.job)?;
    let scale = matching::scale_search_finish(&ss, &r1, &s1.slab, &s);
    let counts = r1.bank_counts.clone();
    drop(r1);
    drop(ss);
    let cs = stage2_config_prepare(s1, &scale, &s)?;
    let r2 = scan(&cs.job)?;
    stage2_finish(s1, s, scale, counts, cs, &r2, profile)
}

// ---------------------------------------------------------------- Step 1C

use crate::canvas::{Canvas, RoiPlane, create_common_canvas, extract_roi_plane};
use crate::plane::{
    CanvasMatch, GlobalPlane, fit_global_plane, matches_to_common_canvas, plane_tilt_deg,
};
use crate::sheet::{sheet_folding_pct, tps_sheet_xyz_norm};
use crate::tps::{
    CanvasUv, HistSurface, ResidualTps, RobustMethod, RobustTps, SheetResidual,
    adaptive_inlier_thresh, canvas_uv, fit_residual_tps2d, fit_residual_tps3d, fit_tps_robust,
    resample_histology_on_surface,
};

/// `FOLD_FIX_INPLANE_SCALES`.
pub const FOLD_FIX_INPLANE_SCALES: [f64; 2] = [0.5, 0.25];
/// In-plane filter of the initial surface, voxels (`INPLANE_MAX`).
pub const INPLANE_MAX: f32 = 30.0;
/// Warning threshold of the plane tilt (`PLANE_TILT_WARN_DEG`).
pub const PLANE_TILT_WARN_DEG: f64 = 45.0;

/// Settings of Step 1C that a caller may change (`--ransac-sample-size`, default 5).
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct Stage3Settings {
    pub ransac_sample_size: usize,
}

impl Default for Stage3Settings {
    fn default() -> Self {
        Stage3Settings {
            ransac_sample_size: 5,
        }
    }
}

/// Output of Step 1C.
pub struct Stage3 {
    pub plane: RoiPlane,
    pub canvas: Canvas,
    pub clean_common: Vec<CanvasMatch>,
    pub g: GlobalPlane,
    pub tilt_deg: f64,
    pub tps_diag: RobustTps,
    pub tps_ransac: RobustTps,
    pub tps_refit: RobustTps,
    pub adaptive_thresh: f64,
    /// (kept, before, max in-plane distance) of the in-plane filter.
    pub inplane: (usize, usize, f32),
    pub matches_final: Vec<CanvasMatch>,
    pub uv_in2: Vec<[f32; 2]>,
    pub xyz_in2: Vec<[f32; 3]>,
    pub hist_xy_in2: Vec<[f32; 2]>,
    pub res3d: ResidualTps,
    pub res2d: ResidualTps,
    pub clamp_vox: f64,
    pub cuv: CanvasUv,
    pub hist_surface: HistSurface,
    pub hist_mask: Vec<bool>,
    /// Folding % in call order (initial, then each in-plane scale tried).
    pub folds: Vec<f64>,
    /// In-plane scale of the residual that removed the folds (None: no fold, or not fixed).
    pub fold_fix_scale: Option<f64>,
    /// Initial sheets (normalised xyz) in call order: the original residual, then each scale.
    pub sheets: Vec<Vec<[f32; 3]>>,
    pub warnings: Vec<String>,
}

impl Stage3 {
    pub fn dims_xyz(s1: &Stage1) -> [usize; 3] {
        [s1.slab.nx, s1.slab.ny, s1.slab.nz]
    }
    pub fn xyz_norm_init(&self) -> &[[f32; 3]] {
        &self.sheets[0]
    }
}

pub fn stage3(s1: &Stage1, s2: &Stage2, st: &Stage3Settings) -> Result<Stage3> {
    let mut warnings = vec![];
    let plane = extract_roi_plane(&s2.outliers.pts_clean, &s1.slab)?;
    let (sim, smk, sh, sw) = &s2.cs.scaled;
    let canvas = create_common_canvas(sim, smk, *sh, *sw, &plane);
    let (x0, y0) = (plane.x0 as f64, plane.y0 as f64);
    let xr = (
        x0 - canvas.ox_m as f64,
        x0 + (canvas.wc as f64 - 1.0 - canvas.ox_m as f64),
    );
    let yr = (
        y0 - canvas.oy_m as f64,
        y0 + (canvas.hc as f64 - 1.0 - canvas.oy_m as f64),
    );
    let clean_common = matches_to_common_canvas(&s2.fine_clean, canvas.oy_h, canvas.ox_h);
    let ymax = clean_common
        .iter()
        .map(|m| m.mri_center_zyx.1 as f32)
        .fold(f32::NEG_INFINITY, f32::max);
    let xmax = clean_common
        .iter()
        .map(|m| m.mri_center_zyx.2 as f32)
        .fold(f32::NEG_INFINITY, f32::max);
    let g = fit_global_plane(
        &clean_common,
        xr,
        yr,
        (ymax.ceil() as i64 + 1, xmax.ceil() as i64 + 1),
        (canvas.hc, canvas.wc),
    )?;
    let tilt_deg = plane_tilt_deg(&g);
    if tilt_deg > PLANE_TILT_WARN_DEG {
        warnings.push(format!(
            "Initial global plane G is steeply tilted ({tilt_deg:.1} deg > {PLANE_TILT_WARN_DEG:.0} deg, {} matches); check the QC figures — sparse or noisy matches may have produced a degenerate plane.",
            clean_common.len()
        ));
    }
    let tps_diag = fit_tps_robust(
        &clean_common,
        &g,
        &RobustMethod::Mad {
            thresh: 2.5,
            iterations: 3,
        },
        1e-2,
        1e-2,
    )?;
    let adaptive_thresh = adaptive_inlier_thresh(&tps_diag.residuals);
    let tps_ransac = fit_tps_robust(
        &clean_common,
        &g,
        &RobustMethod::Ransac {
            n_iters: 300,
            sample_size: st.ransac_sample_size,
            inlier_thresh: adaptive_thresh,
            min_inliers: 30,
            seed: 0,
        },
        1e-2,
        1e-2,
    )?;
    if tps_ransac.inlier_mask.len() != clean_common.len() {
        bail!("TPS inlier mask does not line up with the match list");
    }
    let inl: Vec<CanvasMatch> = clean_common
        .iter()
        .zip(&tps_ransac.inlier_mask)
        .filter(|k| *k.1)
        .map(|k| k.0.clone())
        .collect();
    let tps_refit = fit_tps_robust(
        &inl,
        &g,
        &RobustMethod::Mad {
            thresh: 2.5,
            iterations: 2,
        },
        1e-2,
        1e-2,
    )?;
    if tps_refit.inlier_mask.len() != inl.len() {
        bail!("TPS inlier mask does not line up with the match list");
    }
    let mfinal: Vec<CanvasMatch> = inl
        .iter()
        .zip(&tps_refit.inlier_mask)
        .filter(|k| *k.1)
        .map(|k| k.0.clone())
        .collect();
    let hist_xy: Vec<[f32; 2]> = mfinal
        .iter()
        .map(|m| [m.hist_center_yx.1 as f32, m.hist_center_yx.0 as f32])
        .collect();
    // In-plane filter (float32).
    let inp: Vec<f32> = tps_refit
        .uv_in
        .iter()
        .zip(&tps_refit.xyz_in)
        .map(|(p, x)| {
            let q = g.xyz(p[0], p[1]);
            let r = [x[0] - q[0], x[1] - q[1], x[2] - q[2]];
            let n = g.n;
            let d = r[2].mul_add(n[2], r[1].mul_add(n[1], r[0] * n[0]));
            let t = [r[0] - d * n[0], r[1] - d * n[1], r[2] - d * n[2]];
            (t[0] * t[0] + t[1] * t[1] + t[2] * t[2]).sqrt()
        })
        .collect();
    let keep: Vec<bool> = inp.iter().map(|&v| v <= INPLANE_MAX).collect();
    if !keep.iter().any(|&kept| kept) {
        bail!("Registration could not continue because no matches passed the in-plane filter.");
    }
    let inp_max = inp.iter().cloned().fold(f32::NEG_INFINITY, f32::max);
    let pick = |i: usize| keep[i];
    let uv_in2: Vec<[f32; 2]> = (0..keep.len())
        .filter(|&i| pick(i))
        .map(|i| tps_refit.uv_in[i])
        .collect();
    let xyz_in2: Vec<[f32; 3]> = (0..keep.len())
        .filter(|&i| pick(i))
        .map(|i| tps_refit.xyz_in[i])
        .collect();
    let hist_xy_in2: Vec<[f32; 2]> = (0..keep.len())
        .filter(|&i| pick(i))
        .map(|i| hist_xy[i])
        .collect();
    let matches_final: Vec<CanvasMatch> = (0..keep.len())
        .filter(|&i| pick(i))
        .map(|i| mfinal[i].clone())
        .collect();
    let inplane = (uv_in2.len(), keep.len(), inp_max);
    let res3d = fit_residual_tps3d(&uv_in2, &xyz_in2, &g, 1e-1)?;
    let res2d = fit_residual_tps2d(&uv_in2, &hist_xy_in2, &g, 2e-1)?;
    // clamp_vox = clip(1.25 * p99 |xyz - G(uv)|, 8, 60) in float32.
    let mag: Vec<f32> = uv_in2
        .iter()
        .zip(&xyz_in2)
        .map(|(p, x)| {
            let q = g.xyz(p[0], p[1]);
            let r = [x[0] - q[0], x[1] - q[1], x[2] - q[2]];
            (r[0] * r[0] + r[1] * r[1] + r[2] * r[2]).sqrt()
        })
        .collect();
    let clamp_vox = (1.25f32 * crate::stats::quantile_weak_f32(&mag, 0.99)).clamp(8.0, 60.0) as f64;
    let cuv = canvas_uv(&g, canvas.hc, canvas.wc);
    let hist_surface = resample_histology_on_surface(
        &canvas.hist,
        canvas.hc,
        canvas.wc,
        &g,
        &res2d.tps,
        &uv_in2,
        &cuv,
        false,
    );
    let hm = resample_histology_on_surface(
        &canvas.mask,
        canvas.hc,
        canvas.wc,
        &g,
        &res2d.tps,
        &uv_in2,
        &cuv,
        true,
    );
    let hist_mask: Vec<bool> = hm.hist.iter().map(|&v| v > 0.5).collect();
    // Fold check of the initial sheet.
    let dims = Stage3::dims_xyz(s1);
    let mut sheets = vec![];
    let mut folds = vec![];
    let mut fold_of = |r: &SheetResidual| -> f64 {
        let xyz = tps_sheet_xyz_norm(r, &g, &cuv, dims, &uv_in2, 20.0, 0.25, clamp_vox);
        let valid: Vec<bool> = (0..xyz.len())
            .map(|i| {
                xyz[i].iter().all(|&c| (0.0..=1.0).contains(&c))
                    && hist_surface.valid[i]
                    && hist_mask[i]
            })
            .collect();
        let f = sheet_folding_pct(&xyz, &valid, canvas.hc, canvas.wc, dims, &g);
        sheets.push(xyz);
        folds.push(f);
        f
    };
    let fold_initial = fold_of(&SheetResidual::new(&res3d.tps));
    let mut fold_fix_scale = None;
    if fold_initial > 0.0 {
        for &s in &FOLD_FIX_INPLANE_SCALES {
            let f = fold_of(&SheetResidual::scaled(&res3d.tps, &g.n, s));
            fold_fix_scale = Some(s);
            if f <= 0.0 {
                break;
            }
        }
    }
    Ok(Stage3 {
        plane,
        canvas,
        clean_common,
        g,
        tilt_deg,
        tps_diag,
        tps_ransac,
        tps_refit,
        adaptive_thresh,
        inplane,
        matches_final,
        uv_in2,
        xyz_in2,
        hist_xy_in2,
        res3d,
        res2d,
        clamp_vox,
        cuv,
        hist_surface,
        hist_mask,
        folds,
        fold_fix_scale,
        sheets,
        warnings,
    })
}

// ---------------------------------------------------------------- Step 1D

use crate::bspline::Ctrl;
use crate::refine::{
    BlockRecord, Progress, RefineCtx, RefineInputs, RefineSettings, Refinement, SheetOutputs,
    WarmMatch, base_sheet, sheet_outputs, uv_norm_axes, warm_start_fit,
};
use crate::sheetops::MriVol;

/// `PROFILES`: the named parameter sets of the reference.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub enum Profile {
    #[serde(rename = "default")]
    Default,
    #[serde(rename = "he-cblock")]
    HeCblock,
}

impl Profile {
    pub fn parse(s: &str) -> Result<Profile> {
        match s {
            "default" => Ok(Profile::Default),
            "he-cblock" => Ok(Profile::HeCblock),
            _ => bail!("unknown profile {s:?} (default, he-cblock)"),
        }
    }
    pub fn name(self) -> &'static str {
        match self {
            Profile::Default => "default",
            Profile::HeCblock => "he-cblock",
        }
    }
    /// `outlier_knn`.
    pub fn knn(self) -> KnnParams {
        match self {
            Profile::Default => KnnParams::default(),
            Profile::HeCblock => KnnParams {
                k: 3,
                plane_mad_k: 2.0,
                tukey_k: 1.5,
                cc_radius_scale: 2.0,
                ..KnnParams::default()
            },
        }
    }
    /// `refine_similarity_weights` (w_ssim, w_mind).
    pub fn similarity(self) -> (f64, f64) {
        match self {
            Profile::Default => (1.0, 0.0),
            Profile::HeCblock => (0.0, 1.0),
        }
    }
}

/// The MRI slab as the refinement samples it.
pub fn mri_vol(s1: &Stage1) -> MriVol<'_> {
    MriVol {
        nz: s1.slab.nz,
        ny: s1.slab.ny,
        nx: s1.slab.nx,
        img: &s1.slab.image,
        mask: &s1.slab.mask,
    }
}

/// The base of one `refine_curved_sheet` call (before `pyramid_refinement`).
pub struct RefineBase {
    pub warm_ctrl: Ctrl,
    pub xyz_norm_tps: Vec<[f32; 3]>,
    pub inputs: RefineInputs,
}

/// `refine_curved_sheet` up to `pyramid_refinement`: warm start, base sheet, normal, conf.
/// `call` indexes `s3.sheets` (0: the original residual, else the in-plane-scaled one).
pub fn refine_base(s1: &Stage1, s3: &Stage3, call: usize) -> RefineBase {
    let (h, w) = (s3.canvas.hc, s3.canvas.wc);
    let dims = Stage3::dims_xyz(s1);
    let g = &s3.g;
    let residual = if call == 0 {
        SheetResidual::new(&s3.res3d.tps)
    } else {
        SheetResidual::scaled(
            &s3.res3d.tps,
            &g.n,
            s3.fold_fix_scale.unwrap_or(FOLD_FIX_INPLANE_SCALES[0]),
        )
    };
    // Warm start (`warm_start_residual_ctrl_from_matches`, float32).
    let ms: Vec<WarmMatch> = s3
        .matches_final
        .iter()
        .filter(|m| m.mri_center_zyx != (-1, -1, -1))
        .map(|m| WarmMatch {
            hist_xy: [m.hist_center_yx.1 as f32, m.hist_center_yx.0 as f32],
            xyz: [
                m.mri_center_zyx.2 as f32,
                m.mri_center_zyx.1 as f32,
                m.mri_center_zyx.0 as f32,
            ],
        })
        .collect();
    let ai = g.a2_inv_t;
    let uv_ctrl: Vec<[f32; 2]> = ms
        .iter()
        .map(|m| {
            let (x, y) = (m.hist_xy[0] - g.t_xy[0], m.hist_xy[1] - g.t_xy[1]);
            [y.mul_add(ai[2], x * ai[0]), y.mul_add(ai[3], x * ai[1])]
        })
        .collect();
    let pred: Vec<[f32; 3]> = uv_ctrl
        .iter()
        .map(|&[u, v]| {
            let xg = g.xyz(u, v);
            let d = residual.eval(u, v);
            [xg[0] + d[0], xg[1] + d[1], xg[2] + d[2]]
        })
        .collect();
    let (u0, v0, step) = (g.x_range.0 as f32, g.y_range.0 as f32, g.plane_step as f32);
    let wm = ((g.x_range.1 - g.x_range.0) / g.plane_step).round() as i64 + 1;
    let hm = ((g.y_range.1 - g.y_range.0) / g.plane_step).round() as i64 + 1;
    let ox = (w as i64 - wm).div_euclid(2) as f32;
    let oy = (h as i64 - hm).div_euclid(2) as f32;
    let (wd, hd) = ((w.max(2) - 1) as f32, (h.max(2) - 1) as f32);
    let uv_norm: Vec<[f32; 2]> = uv_ctrl
        .iter()
        .map(|&[u, v]| [((u - u0) / step + ox) / wd, ((v - v0) / step + oy) / hd])
        .collect();
    let warm_ctrl = warm_start_fit(&pred, &ms, &uv_norm, dims, 300, 1e-2, 1e-4);
    // Base sheet.
    let xyz_norm_tps = s3.sheets[call].clone();
    let (u_cols, v_rows) = uv_norm_axes(h, w);
    let (xyz_base, n0_base) = base_sheet(&xyz_norm_tps, &warm_ctrl, &u_cols, &v_rows);
    let conf: Vec<f32> = s3
        .cuv
        .uv
        .iter()
        .map(|&[u, v]| crate::tps::support_conf(&s3.uv_in2, u, v, 20.0, 0.25, 2.0).0)
        .collect();
    RefineBase {
        warm_ctrl,
        xyz_norm_tps,
        inputs: RefineInputs {
            h,
            w,
            hist: s3.hist_surface.hist.clone(),
            hist_mask: vec![1.0; h * w],
            xyz_base,
            n0_base,
            conf,
            u_cols,
            v_rows,
        },
    }
}

/// One finished `refine_curved_sheet` call.
pub struct RefineCall {
    pub call: usize,
    pub base: RefineBase,
    pub out: SheetOutputs,
    pub fold: f64,
    pub records: Vec<BlockRecord>,
}

/// Output of Step 1D.
pub struct Stage4 {
    pub calls: Vec<RefineCall>,
    /// Index into `calls` of the sheet that is kept.
    pub chosen: usize,
    /// Folding % in call order (final sheets).
    pub folds: Vec<f64>,
}

impl Stage4 {
    pub fn result(&self) -> &RefineCall {
        &self.calls[self.chosen]
    }
    /// `valid_display` = valid_mri & valid_hist & hist_mask.
    pub fn valid_surf(&self, s3: &Stage3) -> Vec<bool> {
        let r = self.result();
        (0..r.out.valid_mri.len())
            .map(|i| r.out.valid_mri[i] && s3.hist_surface.valid[i] && s3.hist_mask[i])
            .collect()
    }
}

/// Folding % of a final sheet (`_refine`'s check).
pub fn final_fold(s1: &Stage1, s3: &Stage3, out: &SheetOutputs) -> f64 {
    let valid: Vec<bool> = (0..out.valid_mri.len())
        .map(|i| out.valid_mri[i] && s3.hist_surface.valid[i] && s3.hist_mask[i])
        .collect();
    sheet_folding_pct(
        &out.xyz_norm_final,
        &valid,
        s3.canvas.hc,
        s3.canvas.wc,
        Stage3::dims_xyz(s1),
        &s3.g,
    )
}

/// Step 1D as a resumable run: one refinement per call (the fold fix adds a second call with
/// the in-plane-scaled residual), stepped a bounded number of iterations at a time.
pub struct Stage4Run {
    profile: Profile,
    pending: Vec<usize>,
    current: Option<(usize, Refinement, RefineBase)>,
    done: Vec<RefineCall>,
    iterations_done_before: usize,
    pub seconds_warm_start: f64,
}

/// Progress of Step 1D for the host.
#[derive(Debug, Clone, serde::Serialize)]
pub struct Stage4Progress {
    pub done: bool,
    pub call: usize,
    pub n_calls: usize,
    pub refinement: Option<Progress>,
    /// Iterations run over all calls, and the maximum (early stopping may end blocks sooner).
    pub iterations_done: usize,
    pub iterations_max: usize,
}

impl Stage4Run {
    pub fn new(s3: &Stage3, profile: Profile) -> Stage4Run {
        let mut pending = vec![0];
        if s3.fold_fix_scale.is_some() {
            pending.push(s3.sheets.len() - 1);
        }
        pending.reverse();
        Stage4Run {
            profile,
            pending,
            current: None,
            done: vec![],
            iterations_done_before: 0,
            seconds_warm_start: 0.0,
        }
    }

    fn n_calls(&self) -> usize {
        self.pending.len() + self.done.len() + usize::from(self.current.is_some())
    }

    pub fn is_done(&self) -> bool {
        self.pending.is_empty() && self.current.is_none()
    }

    pub fn progress(&self) -> Stage4Progress {
        let per_call = RefineSettings::new(self.profile.similarity())
            .levels
            .iter()
            .map(|c| c.n_phi + c.n_alpha + c.n_rf)
            .sum::<usize>();
        let cur = self.current.as_ref().map(|c| c.1.progress());
        Stage4Progress {
            done: self.is_done(),
            call: self.done.len(),
            n_calls: self.n_calls(),
            iterations_done: self.iterations_done_before
                + cur.as_ref().map(|p| p.iterations_done).unwrap_or(0),
            iterations_max: per_call * self.n_calls(),
            refinement: cur,
        }
    }

    /// Run up to `max_iters` refinement iterations (a new call's warm start counts as one).
    pub fn step(&mut self, s1: &Stage1, s3: &Stage3, max_iters: usize) -> Stage4Progress {
        let mut budget = max_iters.max(1);
        while budget > 0 && !self.is_done() {
            if self.current.is_none() {
                let call = self.pending.pop().unwrap();
                let t = now_s();
                let base = refine_base(s1, s3, call);
                self.seconds_warm_start += now_s() - t;
                let ctx = RefineCtx::new(
                    base.inputs.clone(),
                    RefineSettings::new(self.profile.similarity()),
                    Stage3::dims_xyz(s1),
                );
                self.current = Some((call, Refinement::new(ctx), base));
                budget -= 1;
                continue;
            }
            let (_, r, _) = self.current.as_mut().unwrap();
            let before = r.progress().iterations_done;
            let p = r.step(&mri_vol(s1), budget);
            budget = budget.saturating_sub(p.iterations_done - before);
            if p.done {
                let (call, r, base) = self.current.take().unwrap();
                self.iterations_done_before += p.iterations_done;
                let out = sheet_outputs(&mri_vol(s1), r.final_sheet());
                let fold = final_fold(s1, s3, &out);
                self.done.push(RefineCall {
                    call,
                    base,
                    out,
                    fold,
                    records: r.records,
                });
            }
        }
        self.progress()
    }

    /// The finished Step 1D (call only when `is_done`).
    pub fn finish(self) -> Result<Stage4> {
        if !self.is_done() {
            bail!("Step 1D is not finished");
        }
        let folds: Vec<f64> = self.done.iter().map(|c| c.fold).collect();
        // The shrunk residual is used only if its final sheet folds strictly less.
        let chosen = if folds.len() > 1 && folds[1] < folds[0] {
            1
        } else {
            0
        };
        Ok(Stage4 {
            calls: self.done,
            chosen,
            folds,
        })
    }
}

/// Step 1D in one call.
pub fn stage4(s1: &Stage1, s3: &Stage3, profile: Profile) -> Result<Stage4> {
    let mut run = Stage4Run::new(s3, profile);
    while !run.is_done() {
        run.step(s1, s3, 1000);
    }
    run.finish()
}

use crate::refine::now_s;
