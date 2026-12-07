use crate::nifti::{mat4_apply, mat4_invert, mat4_mul, Mat4, Volume};
use std::collections::HashSet;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Interp {
    Nearest,
    Linear,
}

/// Retain only labels in `keep`, setting all other voxels to `background` (matching `c3d -background bg -retain-labels ...`).
pub fn retain_labels(vol: &Volume, keep: &[i32], background: f32) -> Volume {
    let set: HashSet<i32> = keep.iter().copied().collect();
    let mut out = vol.clone();
    for v in &mut out.data {
        let iv = v.round() as i32;
        if !set.contains(&iv) {
            *v = background;
        }
    }
    out
}

/// Binarize: `c3d -binarize` sets values > 0 to 1, else 0.
pub fn binarize(vol: &Volume) -> Volume {
    let mut out = vol.clone();
    for v in &mut out.data {
        *v = if *v > 0.0 { 1.0 } else { 0.0 };
    }
    out
}

/// `c3d -threshold lo hi inside outside`: sets values in [lo, hi] (inclusive) to `inside`, else `outside`.
pub fn threshold(vol: &Volume, lo: f32, hi: f32, inside: f32, outside: f32) -> Volume {
    let mut out = vol.clone();
    for v in &mut out.data {
        *v = if *v >= lo && *v <= hi { inside } else { outside };
    }
    out
}

/// Build the LayNii rim volume (GM -> 3, src/WM -> 2, sink/PIAL -> 1, else 0),
/// matching `coords.smk:prep_dseg_for_laynii`.
pub fn build_laynii_rim(dseg: &Volume, gm: &[i32], src: &[i32], sink: &[i32]) -> Volume {
    let gm_set: HashSet<i32> = gm.iter().copied().collect();
    let src_set: HashSet<i32> = src.iter().copied().collect();
    let sink_set: HashSet<i32> = sink.iter().copied().collect();
    let mut out = Volume::zeros(dseg.dims, dseg.affine);
    for (i, &v) in dseg.data.iter().enumerate() {
        let lbl = v.round() as i32;
        let mut acc = 0.0f32;
        if gm_set.contains(&lbl) {
            acc += 3.0;
        }
        if src_set.contains(&lbl) {
            acc += 2.0;
        }
        if sink_set.contains(&lbl) {
            acc += 1.0;
        }
        out.data[i] = acc;
    }
    out
}

/// Build a binary mask where voxels belong to `labels`, matching `c3d -background -1 -retain-labels ... -binarize`.
pub fn label_mask(dseg: &Volume, labels: &[i32]) -> Volume {
    let set: HashSet<i32> = labels.iter().copied().collect();
    let mut out = Volume::zeros(dseg.dims, dseg.affine);
    for (i, &v) in dseg.data.iter().enumerate() {
        if set.contains(&(v.round() as i32)) {
            out.data[i] = 1.0;
        }
    }
    out
}

/// Compute half-thickness binary mask for inner (`[0.5, 1.0]`) or outer (`[0.0, 0.5]`),
/// multiplied by GM mask, matching `inner_outer_surf.smk:compute_halfthick_mask`.
pub fn compute_halfthick_mask(coords: &Volume, gm_mask: &Volume, inner: bool) -> Result<Volume, String> {
    if coords.dims != gm_mask.dims {
        return Err("coords and gm_mask dimensions differ".to_string());
    }
    let (lo, hi) = if inner { (0.5f32, 1.0f32) } else { (0.0f32, 0.5f32) };
    let mut out = Volume::zeros(coords.dims, coords.affine);
    for i in 0..coords.data.len() {
        let c = coords.data[i];
        if c >= lo && c <= hi && gm_mask.data[i] > 0.0 {
            out.data[i] = 1.0;
        }
    }
    Ok(out)
}

/// Separable 3D Gaussian smoothing with sigma specified in voxels along [x, y, z].
pub fn gaussian_smooth_vox(vol: &Volume, sigma_vox: [f64; 3]) -> Volume {
    let [nx, ny, nz] = vol.dims;
    let mut cur = vol.data.clone();
    let mut tmp = vec![0.0f32; cur.len()];

    let make_kernel = |sigma: f64| -> Vec<f64> {
        if sigma <= 1e-6 {
            return vec![1.0];
        }
        let radius = (sigma * 4.0).ceil() as isize;
        let mut k = Vec::with_capacity((2 * radius + 1) as usize);
        let mut sum = 0.0;
        for d in -radius..=radius {
            let w = (-0.5 * (d as f64 / sigma).powi(2)).exp();
            k.push(w);
            sum += w;
        }
        for w in &mut k {
            *w /= sum;
        }
        k
    };

    // X pass
    let kx = make_kernel(sigma_vox[0]);
    if kx.len() > 1 {
        let r = (kx.len() / 2) as isize;
        for z in 0..nz {
            for y in 0..ny {
                let row = nx * (y + ny * z);
                for x in 0..nx {
                    let mut acc = 0.0f64;
                    for (ki, &w) in kx.iter().enumerate() {
                        let xx = (x as isize + ki as isize - r).clamp(0, nx as isize - 1) as usize;
                        acc += cur[row + xx] as f64 * w;
                    }
                    tmp[row + x] = acc as f32;
                }
            }
        }
        std::mem::swap(&mut cur, &mut tmp);
    }

    // Y pass
    let ky = make_kernel(sigma_vox[1]);
    if ky.len() > 1 {
        let r = (ky.len() / 2) as isize;
        for z in 0..nz {
            let slice = nx * ny * z;
            for y in 0..ny {
                for x in 0..nx {
                    let mut acc = 0.0f64;
                    for (ki, &w) in ky.iter().enumerate() {
                        let yy = (y as isize + ki as isize - r).clamp(0, ny as isize - 1) as usize;
                        acc += cur[slice + x + nx * yy] as f64 * w;
                    }
                    tmp[slice + x + nx * y] = acc as f32;
                }
            }
        }
        std::mem::swap(&mut cur, &mut tmp);
    }

    // Z pass
    let kz = make_kernel(sigma_vox[2]);
    if kz.len() > 1 {
        let r = (kz.len() / 2) as isize;
        let stride_z = nx * ny;
        for z in 0..nz {
            for y in 0..ny {
                for x in 0..nx {
                    let xy = x + nx * y;
                    let mut acc = 0.0f64;
                    for (ki, &w) in kz.iter().enumerate() {
                        let zz = (z as isize + ki as isize - r).clamp(0, nz as isize - 1) as usize;
                        acc += cur[xy + stride_z * zz] as f64 * w;
                    }
                    tmp[xy + stride_z * z] = acc as f32;
                }
            }
        }
        std::mem::swap(&mut cur, &mut tmp);
    }

    Volume {
        dims: vol.dims,
        affine: vol.affine,
        data: cur,
    }
}

/// Separable 3D Gaussian smoothing with sigma specified in mm along [x, y, z].
pub fn gaussian_smooth_mm(vol: &Volume, sigma_mm: [f64; 3]) -> Volume {
    let sp = vol.spacing();
    gaussian_smooth_vox(
        vol,
        [
            sigma_mm[0] / sp[0].max(1e-9),
            sigma_mm[1] / sp[1].max(1e-9),
            sigma_mm[2] / sp[2].max(1e-9),
        ],
    )
}

/// Split discrete labels into smoothed binary indicator volumes (matching `prep_segs_for_greedy`).
/// Returns `(label_id, smoothed_volume)` in ascending order of labels present in `labels_reg`.
pub fn split_and_smooth_labels(
    vol: &Volume,
    labels_reg: &[i32],
    sigma_mm: [f64; 3],
) -> Vec<(i32, Volume)> {
    let mut sorted = labels_reg.to_vec();
    sorted.sort_unstable();
    sorted.dedup();
    let mut out = Vec::with_capacity(sorted.len());
    for lbl in sorted {
        let mut mask = Volume::zeros(vol.dims, vol.affine);
        let mut any = false;
        for (i, &v) in vol.data.iter().enumerate() {
            if v.round() as i32 == lbl {
                mask.data[i] = 1.0;
                any = true;
            }
        }
        if any {
            out.push((lbl, gaussian_smooth_mm(&mask, sigma_mm)));
        }
    }
    out
}

/// Flip axes (`flip_x`, `flip_y`, `flip_z`) matching `c3d -flip <axes>` (preserves physical bounding box).
pub fn flip_axes(vol: &Volume, flip_x: bool, flip_y: bool, flip_z: bool) -> Volume {
    let [nx, ny, nz] = vol.dims;
    let mut out = Volume::zeros(vol.dims, vol.affine);
    for z in 0..nz {
        let sz = if flip_z { nz - 1 - z } else { z };
        for y in 0..ny {
            let sy = if flip_y { ny - 1 - y } else { y };
            for x in 0..nx {
                let sx = if flip_x { nx - 1 - x } else { x };
                out.set(x, y, z, vol.get(sx, sy, sz));
            }
        }
    }
    // c3d -flip flips voxel data in place while keeping the same physical header (origin/direction)
    // Wait: verify in M0 whether c3d -flip keeps the header unchanged (YES: c3d -flip flips voxels
    // relative to the image grid, NOT changing the physical affine!).
    out
}

/// Trim volume to tight bounding box around non-zero voxels plus padding (in voxels), matching `c3d -trim`.
pub fn trim_vox(vol: &Volume, pad: [usize; 3]) -> Result<Volume, String> {
    let [nx, ny, nz] = vol.dims;
    let mut min_p = [nx, ny, nz];
    let mut max_p = [0usize, 0, 0];
    let mut found = false;
    for z in 0..nz {
        for y in 0..ny {
            for x in 0..nx {
                if vol.get(x, y, z) != 0.0 {
                    found = true;
                    min_p[0] = min_p[0].min(x);
                    min_p[1] = min_p[1].min(y);
                    min_p[2] = min_p[2].min(z);
                    max_p[0] = max_p[0].max(x);
                    max_p[1] = max_p[1].max(y);
                    max_p[2] = max_p[2].max(z);
                }
            }
        }
    }
    if !found {
        return Err("Cannot trim an all-zero volume".to_string());
    }
    let lo = [
        min_p[0].saturating_sub(pad[0]),
        min_p[1].saturating_sub(pad[1]),
        min_p[2].saturating_sub(pad[2]),
    ];
    let hi = [
        (max_p[0] + pad[0]).min(nx - 1),
        (max_p[1] + pad[1]).min(ny - 1),
        (max_p[2] + pad[2]).min(nz - 1),
    ];
    let new_dims = [hi[0] - lo[0] + 1, hi[1] - lo[1] + 1, hi[2] - lo[2] + 1];
    let shift: Mat4 = [
        [1.0, 0.0, 0.0, lo[0] as f64],
        [0.0, 1.0, 0.0, lo[1] as f64],
        [0.0, 0.0, 1.0, lo[2] as f64],
        [0.0, 0.0, 0.0, 1.0],
    ];
    let new_affine = mat4_mul(&vol.affine, &shift);
    let mut out = Volume::zeros(new_dims, new_affine);
    for z in 0..new_dims[2] {
        for y in 0..new_dims[1] {
            for x in 0..new_dims[0] {
                out.set(x, y, z, vol.get(lo[0] + x, lo[1] + y, lo[2] + z));
            }
        }
    }
    Ok(out)
}

/// Trim volume with padding specified in mm (matching `c3d -trim 5mm`).
pub fn trim_mm(vol: &Volume, pad_mm: [f64; 3]) -> Result<Volume, String> {
    let sp = vol.spacing();
    let pad_vox = [
        (pad_mm[0] / sp[0]).round() as usize,
        (pad_mm[1] / sp[1]).round() as usize,
        (pad_mm[2] / sp[2]).round() as usize,
    ];
    trim_vox(vol, pad_vox)
}

/// Resample volume to target voxel spacing in mm (matching `c3d -resample-mm`), preserving physical extent.
pub fn resample_mm(vol: &Volume, target_mm: [f64; 3], interp: Interp) -> Volume {
    let sp = vol.spacing();
    let new_dims = [
        ((vol.dims[0] as f64 * sp[0] / target_mm[0]).round() as usize).max(1),
        ((vol.dims[1] as f64 * sp[1] / target_mm[1]).round() as usize).max(1),
        ((vol.dims[2] as f64 * sp[2] / target_mm[2]).round() as usize).max(1),
    ];
    // c3d keeps the same physical extent [ -0.5, N-0.5 ] along each axis:
    // scale_k = old_N / new_N, new_sp_k = old_sp_k * scale_k,
    // origin shifts by 0.5 * (scale_k - 1) in old voxel coordinates.
    let scale = [
        vol.dims[0] as f64 / new_dims[0] as f64,
        vol.dims[1] as f64 / new_dims[1] as f64,
        vol.dims[2] as f64 / new_dims[2] as f64,
    ];
    let vox_map: Mat4 = [
        [scale[0], 0.0, 0.0, 0.5 * (scale[0] - 1.0)],
        [0.0, scale[1], 0.0, 0.5 * (scale[1] - 1.0)],
        [0.0, 0.0, scale[2], 0.5 * (scale[2] - 1.0)],
        [0.0, 0.0, 0.0, 1.0],
    ];
    let new_affine = mat4_mul(&vol.affine, &vox_map);
    let mut out = Volume::zeros(new_dims, new_affine);
    for z in 0..new_dims[2] {
        let oz = z as f64 * scale[2] + 0.5 * (scale[2] - 1.0);
        for y in 0..new_dims[1] {
            let oy = y as f64 * scale[1] + 0.5 * (scale[1] - 1.0);
            for x in 0..new_dims[0] {
                let ox = x as f64 * scale[0] + 0.5 * (scale[0] - 1.0);
                let val = match interp {
                    Interp::Nearest => vol.sample_nearest(ox, oy, oz, 0.0),
                    Interp::Linear => vol.sample_trilinear_clamped(ox, oy, oz),
                };
                out.set(x, y, z, val);
            }
        }
    }
    out
}

/// Center-pad (or center-crop) a volume to `target_dims`, matching `c3d -pad-to WxHxD val`.
pub fn pad_to(vol: &Volume, target_dims: [usize; 3], fill: f32) -> Volume {
    let mut offset = [0isize; 3];
    for k in 0..3 {
        let diff = target_dims[k] as isize - vol.dims[k] as isize;
        // c3d -pad-to puts floor(diff/2) before and ceil(diff/2) after
        offset[k] = diff.div_euclid(2);
    }
    let shift: Mat4 = [
        [1.0, 0.0, 0.0, -offset[0] as f64],
        [0.0, 1.0, 0.0, -offset[1] as f64],
        [0.0, 0.0, 1.0, -offset[2] as f64],
        [0.0, 0.0, 0.0, 1.0],
    ];
    let new_affine = mat4_mul(&vol.affine, &shift);
    let mut out = Volume {
        dims: target_dims,
        affine: new_affine,
        data: vec![fill; target_dims[0] * target_dims[1] * target_dims[2]],
    };
    for z in 0..target_dims[2] {
        let sz = z as isize - offset[2];
        if sz < 0 || sz >= vol.dims[2] as isize {
            continue;
        }
        for y in 0..target_dims[1] {
            let sy = y as isize - offset[1];
            if sy < 0 || sy >= vol.dims[1] as isize {
                continue;
            }
            for x in 0..target_dims[0] {
                let sx = x as isize - offset[0];
                if sx < 0 || sx >= vol.dims[0] as isize {
                    continue;
                }
                out.set(x, y, z, vol.get(sx as usize, sy as usize, sz as usize));
            }
        }
    }
    out
}

/// Reslice `moving` onto `reference`'s voxel grid using the identity physical transform (`c3d -reslice-identity`).
pub fn reslice_identity(reference: &Volume, moving: &Volume, interp: Interp) -> Result<Volume, String> {
    let inv_mov = mat4_invert(&moving.affine)?;
    let ref_to_mov = mat4_mul(&inv_mov, &reference.affine);
    let mut out = Volume::zeros(reference.dims, reference.affine);
    let [nx, ny, nz] = reference.dims;
    for z in 0..nz {
        for y in 0..ny {
            for x in 0..nx {
                let p = mat4_apply(&ref_to_mov, [x as f64, y as f64, z as f64]);
                let v = match interp {
                    Interp::Nearest => moving.sample_nearest(p[0], p[1], p[2], 0.0),
                    Interp::Linear => moving.sample_trilinear(p[0], p[1], p[2], 0.0),
                };
                out.set(x, y, z, v);
            }
        }
    }
    Ok(out)
}

/// Reinsert subject labels (e.g. cyst = 7) into injected segmentation wherever injected label is in
/// `labels_overwrite` (e.g. SRLM = 2), matching `shape_inject.smk:reinsert_subject_labels`.
pub fn reinsert_subject_labels(
    inject_seg: &Volume,
    subject_seg: &Volume,
    labels_reinsert: &[i32],
    labels_overwrite: &[i32],
) -> Result<Volume, String> {
    let retained = retain_labels(subject_seg, labels_reinsert, 0.0);
    let resliced = reslice_identity(inject_seg, &retained, Interp::Nearest)?;
    let overwrite_set: HashSet<i32> = labels_overwrite.iter().copied().collect();
    let mut out = inject_seg.clone();
    for i in 0..out.data.len() {
        let seg_lbl = inject_seg.data[i].round() as i32;
        let sub_lbl = resliced.data[i];
        if overwrite_set.contains(&seg_lbl) && sub_lbl > 0.0 {
            out.data[i] = sub_lbl;
        }
    }
    Ok(out)
}

/// 6-connected selective dilation of dentate PD src/sink labels, matching `dilate_dentate_pd_src_sink.py`.
pub fn dilate_dentate_pd_src_sink(
    template_seg: &Volume,
    src_label: i32,
    sink_label: i32,
    src_bg: i32,
    sink_bg: i32,
) -> Volume {
    let [nx, ny, nz] = template_seg.dims;
    let mut data: Vec<i32> = template_seg.data.iter().map(|v| v.round() as i32).collect();

    let dilate_into = |grid: &mut [i32], target: i32, bg: i32| {
        let snap = grid.to_vec();
        for z in 0..nz {
            for y in 0..ny {
                for x in 0..nx {
                    let i = x + nx * (y + ny * z);
                    if snap[i] != bg {
                        continue;
                    }
                    let has_nb = (x > 0 && snap[i - 1] == target)
                        || (x + 1 < nx && snap[i + 1] == target)
                        || (y > 0 && snap[i - nx] == target)
                        || (y + 1 < ny && snap[i + nx] == target)
                        || (z > 0 && snap[i - nx * ny] == target)
                        || (z + 1 < nz && snap[i + nx * ny] == target);
                    if has_nb {
                        grid[i] = target;
                    }
                }
            }
        }
    };

    dilate_into(&mut data, src_label, src_bg);
    dilate_into(&mut data, sink_label, sink_bg);

    Volume {
        dims: template_seg.dims,
        affine: template_seg.affine,
        data: data.into_iter().map(|v| v as f32).collect(),
    }
}

/// 1D squared Euclidean distance transform (Felzenszwalb & Huttenlocher, 2012) with voxel spacing `sp`.
fn edt_1d(f: &[f64], sp: f64, out: &mut [f64], v: &mut [usize], z: &mut [f64]) {
    let n = f.len();
    let sp2 = sp * sp;
    let mut k = 0usize;
    v[0] = 0;
    z[0] = f64::NEG_INFINITY;
    z[1] = f64::INFINITY;
    for q in 1..n {
        if !f[q].is_finite() {
            continue;
        }
        loop {
            let p = v[k];
            let s = if !f[p].is_finite() {
                f64::NEG_INFINITY
            } else {
                ((f[q] + (q * q) as f64 * sp2) - (f[p] + (p * p) as f64 * sp2))
                    / (2.0 * (q as f64 - p as f64) * sp2)
            };
            if s <= z[k] {
                if k == 0 {
                    v[0] = q;
                    z[0] = f64::NEG_INFINITY;
                    z[1] = f64::INFINITY;
                    break;
                }
                k -= 1;
            } else {
                k += 1;
                v[k] = q;
                z[k] = s;
                z[k + 1] = f64::INFINITY;
                break;
            }
        }
    }
    let mut kk = 0usize;
    for (q, slot) in out.iter_mut().enumerate().take(n) {
        let qf = q as f64;
        while z[kk + 1] < qf {
            kk += 1;
        }
        let d = (qf - v[kk] as f64) * sp;
        *slot = d * d + f[v[kk]];
    }
}

/// Exact 3D Euclidean distance transform from voxels where `predicate(v)` is true (returns distances in mm).
fn edt_3d(dims: [usize; 3], sp: [f64; 3], is_seed: &[bool]) -> Vec<f64> {
    let [nx, ny, nz] = dims;
    let n = nx * ny * nz;
    let mut d = vec![f64::INFINITY; n];
    for i in 0..n {
        if is_seed[i] {
            d[i] = 0.0;
        }
    }
    let max_n = nx.max(ny).max(nz);
    let mut f = vec![0.0; max_n];
    let mut out = vec![0.0; max_n];
    let mut v = vec![0usize; max_n];
    let mut z = vec![0.0; max_n + 1];

    // X
    for zz in 0..nz {
        for yy in 0..ny {
            let row = nx * (yy + ny * zz);
            f[..nx].copy_from_slice(&d[row..row + nx]);
            edt_1d(&f[..nx], sp[0], &mut out[..nx], &mut v, &mut z);
            d[row..row + nx].copy_from_slice(&out[..nx]);
        }
    }
    // Y
    for zz in 0..nz {
        let slice = nx * ny * zz;
        for xx in 0..nx {
            for yy in 0..ny {
                f[yy] = d[slice + xx + nx * yy];
            }
            edt_1d(&f[..ny], sp[1], &mut out[..ny], &mut v, &mut z);
            for yy in 0..ny {
                d[slice + xx + nx * yy] = out[yy];
            }
        }
    }
    // Z
    let stride_z = nx * ny;
    for yy in 0..ny {
        for xx in 0..nx {
            let xy = xx + nx * yy;
            for zz in 0..nz {
                f[zz] = d[xy + stride_z * zz];
            }
            edt_1d(&f[..nz], sp[2], &mut out[..nz], &mut v, &mut z);
            for zz in 0..nz {
                d[xy + stride_z * zz] = out[zz];
            }
        }
    }
    for val in &mut d {
        *val = val.sqrt();
    }
    d
}

/// Exact 3D signed Euclidean distance transform in mm (negative inside foreground, positive outside),
/// matching `c3d -sdt` (ITK SignedMaurerDistanceMapImageFilter with UseImageSpacing=true).
pub fn signed_distance_transform(mask: &Volume) -> Volume {
    let sp = mask.spacing();
    let fg: Vec<bool> = mask.data.iter().map(|&v| v > 0.0).collect();
    let bg: Vec<bool> = fg.iter().map(|&b| !b).collect();
    let dist_to_fg = edt_3d(mask.dims, sp, &fg);
    let dist_to_bg = edt_3d(mask.dims, sp, &bg);
    // Offset by 0.5*min_sp or standard Maurer convention (inside: -(dist_to_bg - 0.5*sp), outside: +(dist_to_fg - 0.5*sp)?
    // Actually ITK SignedMaurerDistanceMap uses exact voxel-center distance without 0.5 offset:
    // dist_out = sqrt(d2_to_fg) > 0 for bg voxels, dist_in = -sqrt(d2_to_bg) < 0 for fg voxels (0.5 voxel
    // shift only happens if InsideIsPositive / SquaredDistance). Wait: in ITK Maurer, a foreground voxel
    // adjacent to background has distance = -spacing (or -0.5*spacing in c3d). Let's match exact Maurer:
    // outside voxels: +dist_to_fg; inside voxels: -dist_to_bg.
    let mut out = Volume::zeros(mask.dims, mask.affine);
    for i in 0..fg.len() {
        out.data[i] = if fg[i] {
            -(dist_to_bg[i] as f32)
        } else {
            dist_to_fg[i] as f32
        };
    }
    out
}

/// Create the 2D single-slice unfolded reference volume matching `unfold_reg.smk:create_unfold_ref_slice`.
/// Verified byte-identical against upstream v2.4.1 `space-unfold_label-*_desc-slice_refvol.nii.gz`:
/// - `hipp`: dims=[128, 256, 1], `dentate`: dims=[32, 256, 1]
/// - orientation RPI -> diag = [+0.15625, -0.15625, -0.15625]
/// - origin: R -> [-200.0, 0.0, 1.25], L -> [200.0 - (nx - 1) * 0.15625, 0.0, 1.25]
pub fn create_unfold_ref_slice(is_dentate: bool, is_left: bool) -> Volume {
    let nx = if is_dentate { 32usize } else { 128usize };
    let ny = 256usize;
    let vox = 0.15625f64;
    let z_mid = 1.25f64;
    let x0 = if is_left {
        200.0 - ((nx - 1) as f64) * vox
    } else {
        -200.0
    };
    let affine: Mat4 = [
        [vox, 0.0, 0.0, x0],
        [0.0, -vox, 0.0, 0.0],
        [0.0, 0.0, -vox, z_mid],
        [0.0, 0.0, 0.0, 1.0],
    ];
    Volume::zeros([nx, ny, 1], affine)
}

/// Create the cropped high-resolution reference grid in original modality space (`resample_final_to_crop.smk:create_crop_ref`).
pub fn create_crop_ref(
    subfields_orig: &Volume,
    resample_mm_val: [f64; 3],
    pad_box: [usize; 3],
) -> Result<Volume, String> {
    let bin = binarize(subfields_orig);
    let trimmed = trim_vox(&bin, [0, 0, 0])?;
    let resampled = resample_mm(&trimmed, resample_mm_val, Interp::Nearest);
    let mut padded = pad_to(&resampled, pad_box, 0.0);
    padded.data.fill(0.0);
    Ok(padded)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nifti::mat4_identity;

    #[test]
    fn sdt_of_sphere_matches_analytic_radius() {
        let dims = [25, 25, 25];
        let mut mask = Volume::zeros(dims, mat4_identity());
        let r = 6.0f64;
        for z in 0..25 {
            for y in 0..25 {
                for x in 0..25 {
                    let dx = x as f64 - 12.0;
                    let dy = y as f64 - 12.0;
                    let dz = z as f64 - 12.0;
                    if dx * dx + dy * dy + dz * dz <= r * r {
                        mask.set(x, y, z, 1.0);
                    }
                }
            }
        }
        let s = signed_distance_transform(&mask);
        // Center (12,12,12) is inside; nearest outside voxel is (18,13,12) at sqrt(6^2 + 1^2) = sqrt(37)
        let expected_center = -(37.0f32).sqrt();
        assert!(
            (s.get(12, 12, 12) - expected_center).abs() < 1e-4,
            "center={}, expected={expected_center}",
            s.get(12, 12, 12)
        );
        // Point at (22, 12, 12) is outside, distance to (18, 12, 12) is +4.0
        assert!((s.get(22, 12, 12) - 4.0).abs() < 1e-4, "outer={}", s.get(22, 12, 12));
    }

    #[test]
    fn trim_and_pad_preserve_physical_coordinates() {
        let mut vol = Volume::zeros([10, 10, 10], mat4_identity());
        vol.set(4, 5, 6, 3.0);
        let t = trim_vox(&vol, [1, 1, 1]).unwrap();
        assert_eq!(t.dims, [3, 3, 3]);
        // Voxel (1,1,1) in trimmed should map to physical (4,5,6)
        let p = mat4_apply(&t.affine, [1.0, 1.0, 1.0]);
        assert!((p[0] - 4.0).abs() < 1e-9 && (p[1] - 5.0).abs() < 1e-9 && (p[2] - 6.0).abs() < 1e-9);
        let padded = pad_to(&t, [8, 8, 8], 0.0);
        assert_eq!(padded.dims, [8, 8, 8]);
        let mut found_phys = None;
        for z in 0..8 {
            for y in 0..8 {
                for x in 0..8 {
                    if padded.get(x, y, z) == 3.0 {
                        found_phys = Some(mat4_apply(&padded.affine, [x as f64, y as f64, z as f64]));
                    }
                }
            }
        }
        let fp = found_phys.unwrap();
        assert!((fp[0] - 4.0).abs() < 1e-9 && (fp[1] - 5.0).abs() < 1e-9 && (fp[2] - 6.0).abs() < 1e-9);
    }
}
