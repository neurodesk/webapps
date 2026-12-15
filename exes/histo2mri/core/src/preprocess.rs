//! `preprocessing.prepare_histology` (pad the LR histology to a multiple of `pad_multiple`) and
//! `preprocessing.prepare_mri_slab` (dilate the brain mask with `ball(1)`, rescale the MRI to
//! [0, 1] between its masked 1st and 99th percentiles).

use crate::geometry::{Geometry, Mat4, mat4_identity, mat4_mul};
use crate::nifti::Volume;
use crate::stats::percentile_linear_f32;

/// Prepared ("proc") histology: LR image and mask padded in x and y.
#[derive(Debug, Clone)]
pub struct ProcHisto {
    pub width: usize,
    pub height: usize,
    pub image: Vec<f32>,
    pub mask: Vec<f32>,
    pub geometry: Geometry,
    pub pad_lower: [usize; 2],
    pub a_lr_to_proc: Mat4,
    pub a_hr_to_proc: Mat4,
}

/// `prepare_histology` with scale_ratio (1, 1): the resample onto the same grid is the identity,
/// then `pad_xy_to_multiple` and `affine_lr_to_proc_voxel`.
pub fn prepare_histology(
    lr_image: &[f32],
    lr_mask: &[f32],
    lr_geometry: &Geometry,
    a_hr_to_lr: &Mat4,
    pad_multiple: usize,
) -> ProcHisto {
    let [w, h, _] = lr_geometry.size;
    let tw = w.div_ceil(pad_multiple) * pad_multiple;
    let th = h.div_ceil(pad_multiple) * pad_multiple;
    let lo = [(tw - w) / 2, (th - h) / 2];
    let mut image = vec![0f32; tw * th];
    let mut mask = vec![0f32; tw * th];
    for y in 0..h {
        let dst = (y + lo[1]) * tw + lo[0];
        image[dst..dst + w].copy_from_slice(&lr_image[y * w..(y + 1) * w]);
        mask[dst..dst + w].copy_from_slice(&lr_mask[y * w..(y + 1) * w]);
    }
    // sitk.ConstantPad moves the origin by -pad_lower along each axis.
    let origin = lr_geometry.index_to_physical([-(lo[0] as f64), -(lo[1] as f64), 0.0]);
    let geometry = Geometry {
        size: [tw, th, 1],
        spacing: lr_geometry.spacing,
        origin,
        direction: lr_geometry.direction,
    };
    let mut a = mat4_identity();
    // s_eff = scaled_size / lr_size = 1 (scale ratio (1, 1)).
    a[0][0] = 1.0;
    a[1][1] = 1.0;
    a[0][3] = lo[0] as f64;
    a[1][3] = lo[1] as f64;
    let a_hr_to_proc = mat4_mul(&a, a_hr_to_lr);
    ProcHisto {
        width: tw,
        height: th,
        image,
        mask,
        geometry,
        pad_lower: lo,
        a_lr_to_proc: a,
        a_hr_to_proc,
    }
}

/// The normalised MRI slab and its dilated mask, both (z, y, x) C order.
#[derive(Debug, Clone)]
pub struct Slab {
    pub nx: usize,
    pub ny: usize,
    pub nz: usize,
    pub image: Vec<f32>,
    pub mask: Vec<u8>,
    pub norm_lo: f64,
    pub norm_hi: f64,
    pub mask_voxels: usize,
    pub raw_mask_voxels: usize,
    pub geometry: Geometry,
}

impl Slab {
    pub fn slice_image(&self, z: usize) -> &[f32] {
        &self.image[z * self.nx * self.ny..(z + 1) * self.nx * self.ny]
    }
    pub fn slice_mask(&self, z: usize) -> &[u8] {
        &self.mask[z * self.nx * self.ny..(z + 1) * self.nx * self.ny]
    }
}

/// `dilate_mask(ball_size=1)` (skimage binary_dilation with ball(1), the 6-neighbourhood).
pub fn dilate_ball1(mask: &[f32], nx: usize, ny: usize, nz: usize) -> Vec<u8> {
    let on = |x: usize, y: usize, z: usize| mask[(z * ny + y) * nx + x] != 0.0;
    let mut out = vec![0u8; nx * ny * nz];
    for z in 0..nz {
        for y in 0..ny {
            for x in 0..nx {
                let v = on(x, y, z)
                    || (x > 0 && on(x - 1, y, z))
                    || (x + 1 < nx && on(x + 1, y, z))
                    || (y > 0 && on(x, y - 1, z))
                    || (y + 1 < ny && on(x, y + 1, z))
                    || (z > 0 && on(x, y, z - 1))
                    || (z + 1 < nz && on(x, y, z + 1));
                out[(z * ny + y) * nx + x] = v as u8;
            }
        }
    }
    out
}

/// `prepare_mri_slab(pclip)`: dilated mask and `robust_intensity_prep` of the MRI inside it.
pub fn prepare_mri_slab(im: &Volume, mm: &Volume, pclip: (f64, f64)) -> Slab {
    let (nx, ny, nz) = im.dims();
    let mask = dilate_ball1(&mm.data, nx, ny, nz);
    let raw_mask_voxels = mm.data.iter().filter(|&&v| v != 0.0).count();
    let img: Vec<f32> = im
        .data
        .iter()
        .map(|&v| if v.is_finite() { v } else { 0.0 })
        .collect();
    let mut vals: Vec<f32> = img
        .iter()
        .zip(&mask)
        .filter(|(_, m)| **m != 0)
        .map(|(v, _)| *v)
        .collect();
    let has_fg = !vals.is_empty();
    if !has_fg {
        vals = img.clone();
    }
    let (mut lo, mut hi) = if vals.is_empty() {
        (0.0, 0.0)
    } else {
        let mut v = vals.clone();
        let lo = percentile_linear_f32(&mut v, pclip.0);
        let hi = percentile_linear_f32(&mut v, pclip.1);
        (lo, hi)
    };
    if hi <= lo {
        lo = vals.iter().fold(f32::INFINITY, |a, &b| a.min(b)) as f64;
        hi = vals.iter().fold(f32::NEG_INFINITY, |a, &b| a.max(b)) as f64;
    }
    let mask_voxels = vals.len();
    drop(vals);
    let denom = hi - lo + 1e-8;
    let mut image = vec![0f32; img.len()];
    for k in 0..img.len() {
        if !has_fg || mask[k] != 0 {
            let v = ((img[k] as f64 - lo) / denom).clamp(0.0, 1.0);
            image[k] = v as f32;
        }
    }
    Slab {
        nx,
        ny,
        nz,
        image,
        mask,
        norm_lo: lo,
        norm_hi: hi,
        mask_voxels: if has_fg { mask_voxels } else { 0 },
        raw_mask_voxels,
        geometry: im.geometry.clone(),
    }
}
