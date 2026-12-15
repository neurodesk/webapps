//! PyTorch CPU float32 kernels the reference calls, with their exact arithmetic:
//! `F.interpolate` (bilinear, align_corners=False; nearest), and `F.grid_sample`
//! (align_corners=True, zero padding; 2D bilinear / nearest, 3D trilinear).

/// Output size `max(32, round(side * scale))` of `resize_hist_pair` / `rescale_histology`.
pub fn scaled_size(side: usize, scale: f64) -> usize {
    let v = side as f64 * scale;
    // Python round(): half to even.
    let r = v.round();
    let r = if (v - v.trunc()).abs() == 0.5 && (r as i64) % 2 != 0 {
        r - 1.0
    } else {
        r
    };
    (r as usize).max(32)
}

/// `compute_source_index_and_lambda` for one axis (align_corners=False, size given).
fn linear_axis(in_size: usize, out_size: usize) -> Vec<(usize, usize, f32, f32)> {
    let scale = in_size as f32 / out_size as f32;
    (0..out_size)
        .map(|i| {
            if in_size == out_size {
                return (i, i, 1.0f32, 0.0f32);
            }
            let mut src = scale * (i as f32 + 0.5) - 0.5;
            if src < 0.0 {
                src = 0.0;
            }
            let i0 = (src.floor() as i64).min(in_size as i64 - 1) as usize;
            let l1 = (src - i0 as f32).clamp(0.0, 1.0);
            let i1 = if i0 < in_size - 1 { i0 + 1 } else { i0 };
            (i0, i1, 1.0 - l1, l1)
        })
        .collect()
}

/// `F.interpolate(x, size=(oh, ow), mode="bilinear", align_corners=False)` of an (h, w) image.
pub fn resize_bilinear(img: &[f32], h: usize, w: usize, oh: usize, ow: usize) -> Vec<f32> {
    let ys = linear_axis(h, oh);
    let xs = linear_axis(w, ow);
    let mut out = vec![0f32; oh * ow];
    for (j, &(y0, y1, wy0, wy1)) in ys.iter().enumerate() {
        let r0 = &img[y0 * w..(y0 + 1) * w];
        let r1 = &img[y1 * w..(y1 + 1) * w];
        for (i, &(x0, x1, wx0, wx1)) in xs.iter().enumerate() {
            let t0 = r0[x0] * wx0 + r0[x1] * wx1;
            let t1 = r1[x0] * wx0 + r1[x1] * wx1;
            out[j * ow + i] = t0 * wy0 + t1 * wy1;
        }
    }
    out
}

/// `nearest_idx` of ATen's upsample_nearest (no scale factor given).
fn nearest_axis(in_size: usize, out_size: usize) -> Vec<usize> {
    (0..out_size)
        .map(|i| {
            if out_size == in_size {
                i
            } else if out_size == 2 * in_size {
                i >> 1
            } else {
                let scale = in_size as f32 / out_size as f32;
                ((i as f32 * scale).floor() as i64).min(in_size as i64 - 1) as usize
            }
        })
        .collect()
}

/// `F.interpolate(x, size=(oh, ow), mode="nearest")` of an (h, w) image.
pub fn resize_nearest<T: Copy + Default>(
    img: &[T],
    h: usize,
    w: usize,
    oh: usize,
    ow: usize,
) -> Vec<T> {
    let ys = nearest_axis(h, oh);
    let xs = nearest_axis(w, ow);
    let mut out = vec![T::default(); oh * ow];
    for (j, &y) in ys.iter().enumerate() {
        for (i, &x) in xs.iter().enumerate() {
            out[j * ow + i] = img[y * w + x];
        }
    }
    out
}

/// `F.grid_sample(img[None, None], grid, mode="bilinear", padding_mode="zeros",
/// align_corners=True)` at one normalised (x, y) location (vectorised CPU 2D kernel).
pub fn grid_sample_2d_bilinear(img: &[f32], h: usize, w: usize, gx: f32, gy: f32) -> f32 {
    let sx = (w as f32 - 1.0) / 2.0;
    let sy = (h as f32 - 1.0) / 2.0;
    let x = (gx + 1.0) * sx;
    let y = (gy + 1.0) * sy;
    let x_w = x.floor();
    let y_n = y.floor();
    let fw = x - x_w;
    let fe = 1.0 - fw;
    let fn_ = y - y_n;
    let fs = 1.0 - fn_;
    let nw = fs * fe;
    let ne = fs * fw;
    let sw = fn_ * fe;
    let se = fn_ * fw;
    let get = |yy: f32, xx: f32| -> f32 {
        if xx >= 0.0 && xx < w as f32 && yy >= 0.0 && yy < h as f32 {
            img[yy as usize * w + xx as usize]
        } else {
            0.0
        }
    };
    let nw_v = get(y_n, x_w);
    let ne_v = get(y_n, x_w + 1.0);
    let sw_v = get(y_n + 1.0, x_w);
    let se_v = get(y_n + 1.0, x_w + 1.0);
    nw_v * nw + ne_v * ne + sw_v * sw + se_v * se
}

/// Same with mode="nearest" (round half to even).
pub fn grid_sample_2d_nearest(img: &[f32], h: usize, w: usize, gx: f32, gy: f32) -> f32 {
    let sx = (w as f32 - 1.0) / 2.0;
    let sy = (h as f32 - 1.0) / 2.0;
    let x = ((gx + 1.0) * sx).round_ties_even();
    let y = ((gy + 1.0) * sy).round_ties_even();
    if x >= 0.0 && x < w as f32 && y >= 0.0 && y < h as f32 {
        img[y as usize * w + x as usize]
    } else {
        0.0
    }
}

/// `F.grid_sample(vol[None, None], grid, mode="bilinear", padding_mode="zeros",
/// align_corners=True)` of a (z, y, x) volume at one normalised (x, y, z) location (scalar 3D
/// CPU kernel).
pub fn grid_sample_3d_trilinear(
    vol: &[f32],
    nz: usize,
    ny: usize,
    nx: usize,
    gx: f32,
    gy: f32,
    gz: f32,
) -> f32 {
    let ix = ((gx + 1.0) / 2.0) * (nx as f32 - 1.0);
    let iy = ((gy + 1.0) / 2.0) * (ny as f32 - 1.0);
    let iz = ((gz + 1.0) / 2.0) * (nz as f32 - 1.0);
    let ix_tnw = ix.floor();
    let iy_tnw = iy.floor();
    let iz_tnw = iz.floor();
    let ix_tne = ix_tnw + 1.0;
    let iy_tne = iy_tnw;
    let iz_tne = iz_tnw;
    let ix_tsw = ix_tnw;
    let iy_tsw = iy_tnw + 1.0;
    let iz_tsw = iz_tnw;
    let ix_tse = ix_tnw + 1.0;
    let iy_tse = iy_tnw + 1.0;
    let iz_tse = iz_tnw;
    let ix_bnw = ix_tnw;
    let iy_bnw = iy_tnw;
    let iz_bnw = iz_tnw + 1.0;
    let ix_bne = ix_tnw + 1.0;
    let iy_bne = iy_tnw;
    let iz_bne = iz_tnw + 1.0;
    let ix_bsw = ix_tnw;
    let iy_bsw = iy_tnw + 1.0;
    let iz_bsw = iz_tnw + 1.0;
    let ix_bse = ix_tnw + 1.0;
    let iy_bse = iy_tnw + 1.0;
    let iz_bse = iz_tnw + 1.0;
    let tnw = (ix_bse - ix) * (iy_bse - iy) * (iz_bse - iz);
    let tne = (ix - ix_bsw) * (iy_bsw - iy) * (iz_bsw - iz);
    let tsw = (ix_bne - ix) * (iy - iy_bne) * (iz_bne - iz);
    let tse = (ix - ix_bnw) * (iy - iy_bnw) * (iz_bnw - iz);
    let bnw = (ix_tse - ix) * (iy_tse - iy) * (iz - iz_tse);
    let bne = (ix - ix_tsw) * (iy_tsw - iy) * (iz - iz_tsw);
    let bsw = (ix_tne - ix) * (iy - iy_tne) * (iz - iz_tne);
    let bse = (ix - ix_tnw) * (iy - iy_tnw) * (iz - iz_tnw);
    let get = |z: f32, y: f32, x: f32| -> Option<f32> {
        let (zi, yi, xi) = (z as i64, y as i64, x as i64);
        if zi >= 0 && zi < nz as i64 && yi >= 0 && yi < ny as i64 && xi >= 0 && xi < nx as i64 {
            Some(vol[(zi as usize * ny + yi as usize) * nx + xi as usize])
        } else {
            None
        }
    };
    let mut out = 0f32;
    for (v, wgt) in [
        (get(iz_tnw, iy_tnw, ix_tnw), tnw),
        (get(iz_tne, iy_tne, ix_tne), tne),
        (get(iz_tsw, iy_tsw, ix_tsw), tsw),
        (get(iz_tse, iy_tse, ix_tse), tse),
        (get(iz_bnw, iy_bnw, ix_bnw), bnw),
        (get(iz_bne, iy_bne, ix_bne), bne),
        (get(iz_bsw, iy_bsw, ix_bsw), bsw),
        (get(iz_bse, iy_bse, ix_bse), bse),
    ] {
        if let Some(v) = v {
            out += v * wgt;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn python_round_half_even() {
        assert_eq!(scaled_size(10, 1.25), 32);
        assert_eq!(scaled_size(130, 1.25), 162);
        assert_eq!(scaled_size(128, 1.2000000476837158), 154);
    }

    #[test]
    fn bilinear_identity_size() {
        let img: Vec<f32> = (0..12).map(|v| v as f32).collect();
        assert_eq!(resize_bilinear(&img, 3, 4, 3, 4), img);
    }
}
