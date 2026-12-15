//! Streamed `preprocessing.resample_histo_to_mri`: anti-alias the full-resolution (HR)
//! histology with `sitk.RecursiveGaussian` along x then y (sigma = (spacing_mri - spacing_hr) / 4
//! per axis), resample it linearly to the MRI spacing, and resample the mask nearest-neighbour.
//!
//! The full-resolution float image is never held. Each HR row is filtered along x as it arrives
//! and only the columns the linear resampling reads are kept (two per output column), as float32
//! exactly as ITK stores the intermediate image. The y pass then runs over those kept columns.
//! Rows may arrive in any order (a source flipped in y reads its bands bottom up).

use crate::geometry::{Geometry, Mat4, mat4_identity};
use crate::rgauss::Deriche;
use crate::{Result, bail};

/// `preprocessing.anti_alias_sigma_mm`.
pub fn anti_alias_sigma_mm(spacing_hr: [f64; 3], spacing_mri: [f64; 3]) -> [f64; 3] {
    let mut s = [0.0; 3];
    for a in 0..3 {
        s[a] = ((spacing_mri[a] - spacing_hr[a]) / 4.0).max(0.0);
    }
    s
}

/// `preprocessing.voxel_index_affine_hr_to_lr`.
pub fn affine_hr_to_lr(spacing_hr: [f64; 3], spacing_lr: [f64; 3]) -> Mat4 {
    let mut a = mat4_identity();
    for k in 0..3 {
        a[k][k] = spacing_hr[k] / spacing_lr[k];
    }
    a
}

/// One LR sample position along an axis, as ITK's LinearInterpolateImageFunction reads it.
#[derive(Debug, Clone, Copy)]
struct LinearTap {
    inside: bool,
    base: usize,
    distance: f64,
    /// HR index of the second tap, if the interpolation reads one.
    next: Option<usize>,
}

fn linear_taps(n_out: usize, step: f64, n_in: usize) -> Vec<LinearTap> {
    (0..n_out)
        .map(|i| {
            let ci = (i as f64) * step;
            let inside = ci >= -0.5 && ci < (n_in as f64) - 0.5;
            let base = (ci.floor() as i64).max(0) as usize;
            let distance = ci - base as f64;
            let next = if distance > 0.0 && base + 1 < n_in {
                Some(base + 1)
            } else {
                None
            };
            LinearTap {
                inside,
                base: base.min(n_in - 1),
                distance,
                next,
            }
        })
        .collect()
}

fn nearest_taps(n_out: usize, step: f64, n_in: usize) -> Vec<Option<usize>> {
    (0..n_out)
        .map(|i| {
            let ci = (i as f64) * step;
            if ci >= -0.5 && ci < (n_in as f64) - 0.5 {
                Some(((ci + 0.5).floor() as i64).clamp(0, n_in as i64 - 1) as usize)
            } else {
                None
            }
        })
        .collect()
}

/// Result of the HR -> LR step.
#[derive(Debug, Clone)]
pub struct LowRes {
    /// (H, W) float32 histology at MRI spacing, row-major.
    pub image: Vec<f32>,
    /// (H, W) float32 {0, 1} mask.
    pub mask: Vec<f32>,
    pub geometry: Geometry,
    pub a_hr_to_lr: Mat4,
    pub sigma_mm: [f64; 3],
}

/// Streamed resampler from HR rows to the LR grid.
pub struct Downsampler {
    hr: Geometry,
    w_lr: usize,
    h_lr: usize,
    spacing_mri: [f64; 3],
    sigma: [f64; 3],
    dx: Option<Deriche>,
    dy: Option<Deriche>,
    xtaps: Vec<LinearTap>,
    ytaps: Vec<LinearTap>,
    /// HR columns kept from each filtered row (sorted) and, per HR column, its slot.
    cols: Vec<usize>,
    col_slot: Vec<u32>,
    kept: Vec<f32>,
    image_rows: Vec<bool>,
    n_image_rows: usize,
    // Mask: nearest-neighbour taps.
    mx: Vec<Option<usize>>,
    my: Vec<Option<usize>>,
    mask_row_slot: Vec<u32>,
    mask_kept: Vec<f32>,
    mask_rows: Vec<bool>,
    // Scratch buffers for one line.
    line_in: Vec<f64>,
    line_out: Vec<f64>,
    line_scratch: Vec<f64>,
    row_buf: Vec<f32>,
}

const NONE: u32 = u32::MAX;

impl Downsampler {
    /// `hr` is the loaded (rotated and flipped) histology geometry; `spacing_mri` the MRI's.
    pub fn new(hr: Geometry, spacing_mri: [f64; 3]) -> Result<Downsampler> {
        let [w, h, _] = hr.size;
        if w < 4 || h < 4 {
            bail!("The histology must be at least 4 x 4 pixels, got {w} x {h}.");
        }
        let mut size_lr = [0usize; 3];
        for a in 0..3 {
            size_lr[a] = ((hr.size[a] as f64) * (hr.spacing[a] / spacing_mri[a])).ceil() as usize;
        }
        if size_lr[2] != 1 {
            bail!("The histology must be a single section.");
        }
        let sigma = anti_alias_sigma_mm(hr.spacing, spacing_mri);
        let dx = (sigma[0] > 0.0).then(|| Deriche::new(sigma[0], hr.spacing[0]));
        let dy = (sigma[1] > 0.0).then(|| Deriche::new(sigma[1], hr.spacing[1]));
        // Output index i -> input continuous index i * spacing_mri / spacing_hr (shared origin
        // and direction).
        let step_x = spacing_mri[0] / hr.spacing[0];
        let step_y = spacing_mri[1] / hr.spacing[1];
        let xtaps = linear_taps(size_lr[0], step_x, w);
        let ytaps = linear_taps(size_lr[1], step_y, h);
        let mut used = vec![false; w];
        for t in &xtaps {
            if t.inside {
                used[t.base] = true;
                if let Some(n) = t.next {
                    used[n] = true;
                }
            }
        }
        let cols: Vec<usize> = (0..w).filter(|&c| used[c]).collect();
        let mut col_slot = vec![NONE; w];
        for (k, &c) in cols.iter().enumerate() {
            col_slot[c] = k as u32;
        }
        let mx = nearest_taps(size_lr[0], step_x, w);
        let my = nearest_taps(size_lr[1], step_y, h);
        let mut mask_row_slot = vec![NONE; h];
        let mut n_mask_rows = 0;
        for r in my.iter().flatten() {
            if mask_row_slot[*r] == NONE {
                mask_row_slot[*r] = n_mask_rows;
                n_mask_rows += 1;
            }
        }
        let kept = vec![0f32; h * cols.len()];
        Ok(Downsampler {
            w_lr: size_lr[0],
            h_lr: size_lr[1],
            spacing_mri,
            sigma,
            dx,
            dy,
            xtaps,
            ytaps,
            col_slot,
            kept,
            image_rows: vec![false; h],
            n_image_rows: 0,
            mask_kept: vec![0f32; n_mask_rows as usize * size_lr[0]],
            mask_rows: vec![false; h],
            mx,
            my,
            mask_row_slot,
            line_in: vec![0.0; w.max(h)],
            line_out: vec![0.0; w.max(h)],
            line_scratch: vec![0.0; w.max(h)],
            row_buf: Vec::with_capacity(w),
            cols,
            hr,
        })
    }

    pub fn lr_size(&self) -> (usize, usize) {
        (self.w_lr, self.h_lr)
    }

    /// Bytes held by the resampler (the kept columns and the mask rows).
    pub fn held_bytes(&self) -> usize {
        4 * (self.kept.len() + self.mask_kept.len()) + 24 * self.line_in.len()
    }

    /// Feed HR image row `y` (loaded orientation; `row.len()` = HR width), as float values.
    pub fn push_image_row(&mut self, y: usize, row: &[f32]) -> Result<()> {
        let w = self.hr.size[0];
        if row.len() != w || y >= self.hr.size[1] {
            bail!("Image row {y} has {} values, expected {w}.", row.len());
        }
        let ncols = self.cols.len();
        let dst = &mut self.kept[y * ncols..(y + 1) * ncols];
        match &self.dx {
            Some(d) => {
                for (o, &v) in self.line_in[..w].iter_mut().zip(row) {
                    *o = v as f64;
                }
                d.filter(
                    &mut self.line_out[..w],
                    &self.line_in[..w],
                    &mut self.line_scratch[..w],
                );
                for (k, &c) in self.cols.iter().enumerate() {
                    dst[k] = self.line_out[c] as f32;
                }
            }
            None => {
                for (k, &c) in self.cols.iter().enumerate() {
                    dst[k] = row[c];
                }
            }
        }
        if !self.image_rows[y] {
            self.image_rows[y] = true;
            self.n_image_rows += 1;
        }
        Ok(())
    }

    /// Same as `push_image_row` for an 8-bit row.
    pub fn push_image_row_u8(&mut self, y: usize, row: &[u8]) -> Result<()> {
        let mut buf = std::mem::take(&mut self.row_buf);
        buf.clear();
        buf.extend(row.iter().map(|&v| v as f32));
        let r = self.push_image_row(y, &buf);
        self.row_buf = buf;
        r
    }

    /// Feed HR mask row `y`; non-zero is tissue (`io.load_slide(as_mask=True)`).
    pub fn push_mask_row_u8(&mut self, y: usize, row: &[u8]) -> Result<()> {
        if row.len() != self.hr.size[0] || y >= self.hr.size[1] {
            bail!(
                "Mask row {y} has {} values, expected {}.",
                row.len(),
                self.hr.size[0]
            );
        }
        let slot = self.mask_row_slot[y];
        if slot != NONE {
            let dst =
                &mut self.mask_kept[slot as usize * self.w_lr..(slot as usize + 1) * self.w_lr];
            for (i, t) in self.mx.iter().enumerate() {
                dst[i] = match t {
                    Some(c) => (row[*c] > 0) as u8 as f32,
                    None => 0.0,
                };
            }
        }
        self.mask_rows[y] = true;
        Ok(())
    }

    /// Whether the mask row is read at all (a source may skip decoding the others).
    pub fn mask_row_needed(&self, y: usize) -> bool {
        self.mask_row_slot.get(y).is_some_and(|&s| s != NONE)
    }

    /// Run the y pass and the resampling.
    pub fn finish(mut self) -> Result<LowRes> {
        let [w, h, _] = self.hr.size;
        if self.n_image_rows != h {
            bail!(
                "Only {} of {h} histology rows were read.",
                self.n_image_rows
            );
        }
        for (y, &slot) in self.mask_row_slot.iter().enumerate() {
            if slot != NONE && !self.mask_rows[y] {
                bail!("Mask row {y} was not read.");
            }
        }
        let _ = w;
        let ncols = self.cols.len();
        // Rows of the smoothed image the y taps read.
        let mut row_slot = vec![NONE; h];
        let mut nrows = 0u32;
        for t in &self.ytaps {
            if t.inside {
                for r in std::iter::once(t.base).chain(t.next) {
                    if row_slot[r] == NONE {
                        row_slot[r] = nrows;
                        nrows += 1;
                    }
                }
            }
        }
        let mut smooth = vec![0f32; nrows as usize * ncols];
        for k in 0..ncols {
            match &self.dy {
                Some(d) => {
                    for y in 0..h {
                        self.line_in[y] = self.kept[y * ncols + k] as f64;
                    }
                    d.filter(
                        &mut self.line_out[..h],
                        &self.line_in[..h],
                        &mut self.line_scratch[..h],
                    );
                    for y in 0..h {
                        if row_slot[y] != NONE {
                            smooth[row_slot[y] as usize * ncols + k] = self.line_out[y] as f32;
                        }
                    }
                }
                None => {
                    for y in 0..h {
                        if row_slot[y] != NONE {
                            smooth[row_slot[y] as usize * ncols + k] = self.kept[y * ncols + k];
                        }
                    }
                }
            }
        }
        drop(std::mem::take(&mut self.kept));
        let px = |r: usize, c: usize| -> f64 {
            smooth[row_slot[r] as usize * ncols + self.col_slot[c] as usize] as f64
        };
        let mut image = vec![0f32; self.w_lr * self.h_lr];
        for (j, ty) in self.ytaps.iter().enumerate() {
            for (i, tx) in self.xtaps.iter().enumerate() {
                if !(tx.inside && ty.inside) {
                    continue;
                }
                // LinearInterpolateImageFunction::EvaluateOptimized (3D, z distance 0).
                let (b0, b1, d0, d1) = (tx.base, ty.base, tx.distance, ty.distance);
                let v000 = px(b1, b0);
                let v = if d0 <= 0.0 && d1 <= 0.0 {
                    v000
                } else if d1 <= 0.0 {
                    match tx.next {
                        None => v000,
                        Some(c1) => v000 + (px(b1, c1) - v000) * d0,
                    }
                } else if d0 <= 0.0 {
                    match ty.next {
                        None => v000,
                        Some(r1) => v000 + (px(r1, b0) - v000) * d1,
                    }
                } else {
                    match (tx.next, ty.next) {
                        (None, None) => v000,
                        (None, Some(r1)) => v000 + (px(r1, b0) - v000) * d1,
                        (Some(c1), r1) => {
                            let vx00 = v000 + (px(b1, c1) - v000) * d0;
                            match r1 {
                                None => vx00,
                                Some(r1) => {
                                    let v010 = px(r1, b0);
                                    let vx10 = v010 + (px(r1, c1) - v010) * d0;
                                    vx00 + (vx10 - vx00) * d1
                                }
                            }
                        }
                    }
                };
                image[j * self.w_lr + i] = v as f32;
            }
        }
        let mut mask = vec![0f32; self.w_lr * self.h_lr];
        for (j, ty) in self.my.iter().enumerate() {
            if let Some(r) = ty {
                let slot = self.mask_row_slot[*r] as usize;
                mask[j * self.w_lr..(j + 1) * self.w_lr]
                    .copy_from_slice(&self.mask_kept[slot * self.w_lr..(slot + 1) * self.w_lr]);
            }
        }
        let geometry = Geometry {
            size: [self.w_lr, self.h_lr, 1],
            spacing: self.spacing_mri,
            origin: self.hr.origin,
            direction: self.hr.direction,
        };
        Ok(LowRes {
            image,
            mask,
            geometry,
            a_hr_to_lr: affine_hr_to_lr(self.hr.spacing, self.spacing_mri),
            sigma_mm: self.sigma,
        })
    }
}
