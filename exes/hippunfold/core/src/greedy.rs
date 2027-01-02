use crate::c3d::{gaussian_smooth_mm, gaussian_smooth_vox};
use crate::nifti::{mat4_apply, mat4_identity, mat4_invert, mat4_mul, Mat4, VectorField3D, Volume};
use std::collections::BTreeSet;

/// Symmetric 3x3 Jacobi eigendecomposition returning eigenvalues (descending) and columns as eigenvectors
/// with det(V) = +1.
fn eigen_sym_3x3(mut a: [[f64; 3]; 3]) -> ([f64; 3], [[f64; 3]; 3]) {
    let mut v = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];
    for _ in 0..50 {
        let mut p = 0;
        let mut q = 1;
        let mut max_off = a[0][1].abs();
        if a[0][2].abs() > max_off {
            p = 0;
            q = 2;
            max_off = a[0][2].abs();
        }
        if a[1][2].abs() > max_off {
            p = 1;
            q = 2;
            max_off = a[1][2].abs();
        }
        if max_off < 1e-14 {
            break;
        }
        let app = a[p][p];
        let aqq = a[q][q];
        let apq = a[p][q];
        let tau = (aqq - app) / (2.0 * apq);
        let t = if tau >= 0.0 {
            1.0 / (tau + (1.0 + tau * tau).sqrt())
        } else {
            -1.0 / (-tau + (1.0 + tau * tau).sqrt())
        };
        let c = 1.0 / (1.0 + t * t).sqrt();
        let s = t * c;

        a[p][p] = app - t * apq;
        a[q][q] = aqq + t * apq;
        a[p][q] = 0.0;
        a[q][p] = 0.0;
        let r = 3 - p - q;
        let arp = a[r][p];
        let arq = a[r][q];
        a[r][p] = c * arp - s * arq;
        a[p][r] = a[r][p];
        a[r][q] = s * arp + c * arq;
        a[q][r] = a[r][q];

        for row in &mut v {
            let vp = row[p];
            let vq = row[q];
            row[p] = c * vp - s * vq;
            row[q] = s * vp + c * vq;
        }
    }

    let mut order = [0usize, 1, 2];
    order.sort_by(|&i, &j| {
        a[j][j]
            .partial_cmp(&a[i][i])
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let vals = [
        a[order[0]][order[0]],
        a[order[1]][order[1]],
        a[order[2]][order[2]],
    ];
    let mut vecs = [[0.0; 3]; 3];
    for r in 0..3 {
        for c in 0..3 {
            vecs[r][c] = v[r][order[c]];
        }
    }
    let det = vecs[0][0] * (vecs[1][1] * vecs[2][2] - vecs[1][2] * vecs[2][1])
        - vecs[0][1] * (vecs[1][0] * vecs[2][2] - vecs[1][2] * vecs[2][0])
        + vecs[0][2] * (vecs[1][0] * vecs[2][1] - vecs[1][1] * vecs[2][0]);
    if det < 0.0 {
        for row in &mut vecs {
            row[2] = -row[2];
        }
    }
    (vals, vecs)
}

fn moments_of_channels(channels: &[&Volume]) -> ([f64; 3], [[f64; 3]; 3]) {
    let mut mass = 0.0f64;
    let mut mu = [0.0f64; 3];
    for vol in channels {
        let [nx, ny, nz] = vol.dims;
        for z in 0..nz {
            for y in 0..ny {
                for x in 0..nx {
                    let w = vol.get(x, y, z).max(0.0) as f64;
                    if w > 0.0 {
                        let p = mat4_apply(&vol.affine, [x as f64, y as f64, z as f64]);
                        mass += w;
                        mu[0] += w * p[0];
                        mu[1] += w * p[1];
                        mu[2] += w * p[2];
                    }
                }
            }
        }
    }
    if mass <= 1e-12 {
        return (
            [0.0; 3],
            [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]],
        );
    }
    mu[0] /= mass;
    mu[1] /= mass;
    mu[2] /= mass;

    let mut cov = [[0.0f64; 3]; 3];
    for vol in channels {
        let [nx, ny, nz] = vol.dims;
        for z in 0..nz {
            for y in 0..ny {
                for x in 0..nx {
                    let w = vol.get(x, y, z).max(0.0) as f64;
                    if w > 0.0 {
                        let p = mat4_apply(&vol.affine, [x as f64, y as f64, z as f64]);
                        let d = [p[0] - mu[0], p[1] - mu[1], p[2] - mu[2]];
                        for r in 0..3 {
                            for c in 0..3 {
                                cov[r][c] += w * d[r] * d[c];
                            }
                        }
                    }
                }
            }
        }
    }
    for row in &mut cov {
        for cell in row {
            *cell /= mass;
        }
    }
    (mu, cov)
}

/// Closed-form second-order moments rigid alignment (`greedy -d 3 -m SSD -moments 2 -det 1`).
/// Returns a 4x4 RAS physical affine mapping fixed physical coordinates -> moving physical coordinates.
pub fn moments_rigid_det1(fixed: &[&Volume], moving: &[&Volume]) -> Result<Mat4, String> {
    if fixed.is_empty() || fixed.len() != moving.len() {
        return Err("moments_rigid_det1 requires matching non-empty channel lists".to_string());
    }
    let (mu_f, cov_f) = moments_of_channels(fixed);
    let (mu_m, cov_m) = moments_of_channels(moving);
    let (_, vf) = eigen_sym_3x3(cov_f);
    let (_, vm) = eigen_sym_3x3(cov_m);

    // 4 proper sign combinations preserving det(R) = +1
    let signs = [
        [1.0, 1.0, 1.0],
        [1.0, -1.0, -1.0],
        [-1.0, 1.0, -1.0],
        [-1.0, -1.0, 1.0],
    ];

    let inv_mov: Vec<Mat4> = moving
        .iter()
        .map(|m| mat4_invert(&m.affine))
        .collect::<Result<_, _>>()?;

    let mut best_score = f64::INFINITY;
    let mut best_aff = mat4_identity();
    let total_vox = fixed[0].data.len();
    let stride = if total_vox <= 64 * 64 * 64 {
        1usize
    } else {
        2usize
    };

    for s in signs {
        // R = Vm * diag(s) * Vf^T
        let mut r_mat = [[0.0f64; 3]; 3];
        for i in 0..3 {
            for j in 0..3 {
                r_mat[i][j] = vm[i][0] * s[0] * vf[j][0]
                    + vm[i][1] * s[1] * vf[j][1]
                    + vm[i][2] * s[2] * vf[j][2];
            }
        }
        let mut aff = mat4_identity();
        for i in 0..3 {
            for j in 0..3 {
                aff[i][j] = r_mat[i][j];
            }
            aff[i][3] =
                mu_m[i] - (r_mat[i][0] * mu_f[0] + r_mat[i][1] * mu_f[1] + r_mat[i][2] * mu_f[2]);
        }

        let mut ssd = 0.0f64;
        for (ch, (&fvol, &mvol)) in fixed.iter().zip(moving.iter()).enumerate() {
            let f_to_m = mat4_mul(&inv_mov[ch], &mat4_mul(&aff, &fvol.affine));
            let [nx, ny, nz] = fvol.dims;
            for z in (0..nz).step_by(stride) {
                for y in (0..ny).step_by(stride) {
                    for x in (0..nx).step_by(stride) {
                        let fv = fvol.get(x, y, z) as f64;
                        let mp = mat4_apply(&f_to_m, [x as f64, y as f64, z as f64]);
                        let mv = mvol.sample_trilinear(mp[0], mp[1], mp[2], 0.0) as f64;
                        let diff = fv - mv;
                        ssd += diff * diff;
                    }
                }
            }
        }
        // Tie-break symmetric shapes (equal SSD across 180-deg flips) by preferring smaller rotation
        let tr = r_mat[0][0] + r_mat[1][1] + r_mat[2][2];
        let score = ssd * (1.0 + 1e-6 * (3.0 - tr));
        if score < best_score {
            best_score = score;
            best_aff = aff;
        }
    }
    Ok(best_aff)
}

fn downsample_volume(vol: &Volume, factor: usize) -> Volume {
    if factor <= 1 {
        return vol.clone();
    }
    let sigma = 0.5 * factor as f64;
    let smoothed = gaussian_smooth_vox(vol, [sigma, sigma, sigma]);
    let f = factor as f64;
    let new_dims = [
        (vol.dims[0] / factor).max(1),
        (vol.dims[1] / factor).max(1),
        (vol.dims[2] / factor).max(1),
    ];
    let vox_map: Mat4 = [
        [f, 0.0, 0.0, 0.5 * (f - 1.0)],
        [0.0, f, 0.0, 0.5 * (f - 1.0)],
        [0.0, 0.0, f, 0.5 * (f - 1.0)],
        [0.0, 0.0, 0.0, 1.0],
    ];
    let new_affine = mat4_mul(&vol.affine, &vox_map);
    let mut out = Volume::zeros(new_dims, new_affine);
    for z in 0..new_dims[2] {
        let oz = z as f64 * f + 0.5 * (f - 1.0);
        for y in 0..new_dims[1] {
            let oy = y as f64 * f + 0.5 * (f - 1.0);
            for x in 0..new_dims[0] {
                let ox = x as f64 * f + 0.5 * (f - 1.0);
                out.set(x, y, z, smoothed.sample_trilinear_clamped(ox, oy, oz));
            }
        }
    }
    out
}

fn smooth_vector_field_vox(field: &VectorField3D, sigma_vox: f64) -> VectorField3D {
    if sigma_vox <= 1e-6 {
        return field.clone();
    }
    let n = field.dims[0] * field.dims[1] * field.dims[2];
    let mut out = VectorField3D::zeros(field.dims, field.affine);
    let mut comp_vol = Volume::zeros(field.dims, field.affine);
    for c in 0..3 {
        for i in 0..n {
            comp_vol.data[i] = field.data[3 * i + c];
        }
        let sm = gaussian_smooth_vox(&comp_vol, [sigma_vox, sigma_vox, sigma_vox]);
        for i in 0..n {
            out.data[3 * i + c] = sm.data[i];
        }
    }
    out
}

fn upsample_vector_field(
    field: &VectorField3D,
    target_dims: [usize; 3],
    target_affine: Mat4,
) -> Result<VectorField3D, String> {
    let inv_src = mat4_invert(&field.affine)?;
    let tgt_to_src = mat4_mul(&inv_src, &target_affine);
    let mut out = VectorField3D::zeros(target_dims, target_affine);
    let [nx, ny, nz] = target_dims;
    for z in 0..nz {
        for y in 0..ny {
            for x in 0..nx {
                let p = mat4_apply(&tgt_to_src, [x as f64, y as f64, z as f64]);
                let v = field.sample_trilinear(
                    p[0].clamp(0.0, (field.dims[0] - 1) as f64),
                    p[1].clamp(0.0, (field.dims[1] - 1) as f64),
                    p[2].clamp(0.0, (field.dims[2] - 1) as f64),
                );
                out.set(x, y, z, [v[0] as f32, v[1] as f32, v[2] as f32]);
            }
        }
    }
    Ok(out)
}

/// Sample moving volume and its gradient in moving voxel coordinates via trilinear interpolation.
fn sample_trilinear_with_grad(vol: &Volume, x: f64, y: f64, z: f64) -> (f64, [f64; 3]) {
    let [nx, ny, nz] = vol.dims;
    if x < 0.0
        || y < 0.0
        || z < 0.0
        || x >= (nx as f64 - 1.0)
        || y >= (ny as f64 - 1.0)
        || z >= (nz as f64 - 1.0)
    {
        return (0.0, [0.0, 0.0, 0.0]);
    }
    let x0 = x.floor() as usize;
    let y0 = y.floor() as usize;
    let z0 = z.floor() as usize;
    let x1 = x0 + 1;
    let y1 = y0 + 1;
    let z1 = z0 + 1;
    let fx = x - x0 as f64;
    let fy = y - y0 as f64;
    let fz = z - z0 as f64;
    let mx = 1.0 - fx;
    let my = 1.0 - fy;
    let mz = 1.0 - fz;

    let c000 = vol.get(x0, y0, z0) as f64;
    let c100 = vol.get(x1, y0, z0) as f64;
    let c010 = vol.get(x0, y1, z0) as f64;
    let c110 = vol.get(x1, y1, z0) as f64;
    let c001 = vol.get(x0, y0, z1) as f64;
    let c101 = vol.get(x1, y0, z1) as f64;
    let c011 = vol.get(x0, y1, z1) as f64;
    let c111 = vol.get(x1, y1, z1) as f64;

    let val = c000 * mx * my * mz
        + c100 * fx * my * mz
        + c010 * mx * fy * mz
        + c110 * fx * fy * mz
        + c001 * mx * my * fz
        + c101 * fx * my * fz
        + c011 * mx * fy * fz
        + c111 * fx * fy * fz;

    let gx = (c100 - c000) * my * mz
        + (c110 - c010) * fy * mz
        + (c101 - c001) * my * fz
        + (c111 - c011) * fy * fz;
    let gy = (c010 - c000) * mx * mz
        + (c110 - c100) * fx * mz
        + (c011 - c001) * mx * fz
        + (c111 - c101) * fx * fz;
    let gz = (c001 - c000) * mx * my
        + (c101 - c100) * fx * my
        + (c011 - c010) * mx * fy
        + (c111 - c110) * fx * fy;

    (val, [gx, gy, gz])
}

#[derive(Clone, Debug)]
pub struct GreedyDeformableParams {
    /// Iterations per pyramid level from coarsest to finest (e.g. `[100, 100]` or `[50, 50, 50]`).
    pub iterations: Vec<usize>,
    /// Gradient smoothing sigma in voxels (`-s sigma1 ...`, default `1.732`).
    pub grad_sigma_vox: f64,
    /// Warp smoothing sigma in voxels (`-s ... sigma2`, default `0.7071`).
    pub warp_sigma_vox: f64,
    /// Step size in voxels per iteration (default `1.0`).
    pub epsilon: f64,
}

impl Default for GreedyDeformableParams {
    fn default() -> Self {
        Self {
            iterations: vec![100, 100],
            grad_sigma_vox: 1.732,
            warp_sigma_vox: std::f64::consts::FRAC_1_SQRT_2,
            epsilon: 1.0,
        }
    }
}

/// Multi-channel non-SVF Greedy SSD deformable registration (`greedy -d 3 -m SSD -s ... -n ... [-it aff]`).
/// Returns a RAS-world displacement field `u_ras` on the fixed grid such that
/// `p_moving_ras = init_affine * (p_fixed_ras + u_ras(p_fixed_ras))`.
pub fn greedy_deformable_ssd(
    fixed: &[&Volume],
    moving: &[&Volume],
    init_affine: &Mat4,
    params: &GreedyDeformableParams,
) -> Result<VectorField3D, String> {
    if fixed.is_empty() || fixed.len() != moving.len() {
        return Err("greedy_deformable_ssd requires matching non-empty channel lists".to_string());
    }
    let n_levels = params.iterations.len();
    if n_levels == 0 {
        return Ok(VectorField3D::zeros(fixed[0].dims, fixed[0].affine));
    }

    let mut warp: Option<VectorField3D> = None;

    for (lvl, &n_iter) in params.iterations.iter().enumerate() {
        let factor = 1usize << (n_levels - 1 - lvl);
        let f_lvl: Vec<Volume> = fixed.iter().map(|v| downsample_volume(v, factor)).collect();
        let m_lvl: Vec<Volume> = moving
            .iter()
            .map(|v| downsample_volume(v, factor))
            .collect();

        let dims = f_lvl[0].dims;
        let f_aff = f_lvl[0].affine;
        let inv_f_aff = mat4_invert(&f_aff)?;
        let sp = f_lvl[0].spacing();
        let min_sp = sp[0].min(sp[1]).min(sp[2]).max(1e-6);

        let inv_m_affs: Vec<Mat4> = m_lvl
            .iter()
            .map(|m| mat4_invert(&m.affine))
            .collect::<Result<_, _>>()?;
        // Chain: fixed_ras -> moving_vox = inv_m_aff * init_affine
        let phys_to_mvox: Vec<Mat4> = inv_m_affs
            .iter()
            .map(|im| mat4_mul(im, init_affine))
            .collect();

        let mut u = match warp {
            None => VectorField3D::zeros(dims, f_aff),
            Some(prev) => upsample_vector_field(&prev, dims, f_aff)?,
        };

        let [nx, ny, nz] = dims;
        let mut grad = VectorField3D::zeros(dims, f_aff);
        let mut next_u = VectorField3D::zeros(dims, f_aff);
        let mut best_u = u.clone();
        let mut best_ssd = f64::INFINITY;
        let mut cur_eps = params.epsilon;
        let mut stale = 0usize;

        for _iter in 0..n_iter {
            grad.data.fill(0.0);
            let mut ssd = 0.0f64;

            for z in 0..nz {
                for y in 0..ny {
                    for x in 0..nx {
                        let p_f = mat4_apply(&f_aff, [x as f64, y as f64, z as f64]);
                        let uv = u.get(x, y, z);
                        let p_w = [
                            p_f[0] + uv[0] as f64,
                            p_f[1] + uv[1] as f64,
                            p_f[2] + uv[2] as f64,
                        ];
                        let mut g_ras = [0.0f64; 3];
                        for ch in 0..f_lvl.len() {
                            let fv = f_lvl[ch].get(x, y, z) as f64;
                            let pm = &phys_to_mvox[ch];
                            let vm = mat4_apply(pm, p_w);
                            let (mv, g_mv) =
                                sample_trilinear_with_grad(&m_lvl[ch], vm[0], vm[1], vm[2]);
                            let diff = fv - mv;
                            ssd += diff * diff;
                            // Chain rule: dM/dp_w = pm[0..3, 0..3]^T * g_mv
                            let gx = pm[0][0] * g_mv[0] + pm[1][0] * g_mv[1] + pm[2][0] * g_mv[2];
                            let gy = pm[0][1] * g_mv[0] + pm[1][1] * g_mv[1] + pm[2][1] * g_mv[2];
                            let gz = pm[0][2] * g_mv[0] + pm[1][2] * g_mv[1] + pm[2][2] * g_mv[2];
                            g_ras[0] += diff * gx;
                            g_ras[1] += diff * gy;
                            g_ras[2] += diff * gz;
                        }
                        grad.set(x, y, z, [g_ras[0] as f32, g_ras[1] as f32, g_ras[2] as f32]);
                    }
                }
            }

            if ssd < best_ssd {
                best_ssd = ssd;
                best_u = u.clone();
                stale = 0;
            } else {
                stale += 1;
                cur_eps = (cur_eps * 0.75).max(0.25);
                if stale >= 12 {
                    break;
                }
            }

            let sm_grad = smooth_vector_field_vox(&grad, params.grad_sigma_vox);
            let mut max_norm = 0.0f64;
            for chunk in sm_grad.data.as_chunks::<3>().0 {
                let n2 = (chunk[0] as f64).powi(2)
                    + (chunk[1] as f64).powi(2)
                    + (chunk[2] as f64).powi(2);
                if n2 > max_norm {
                    max_norm = n2;
                }
            }
            let max_norm = max_norm.sqrt();
            if max_norm < 1e-10 {
                break;
            }
            let step_scale = (cur_eps * min_sp) / max_norm;

            // Compose: u_new(x) = u(x + delta_vox) + delta_ras
            for z in 0..nz {
                for y in 0..ny {
                    for x in 0..nx {
                        let g = sm_grad.get(x, y, z);
                        let dx_ras = g[0] as f64 * step_scale;
                        let dy_ras = g[1] as f64 * step_scale;
                        let dz_ras = g[2] as f64 * step_scale;
                        // Convert delta_ras to delta_vox using linear part of inv_f_aff
                        let dx_v = inv_f_aff[0][0] * dx_ras
                            + inv_f_aff[0][1] * dy_ras
                            + inv_f_aff[0][2] * dz_ras;
                        let dy_v = inv_f_aff[1][0] * dx_ras
                            + inv_f_aff[1][1] * dy_ras
                            + inv_f_aff[1][2] * dz_ras;
                        let dz_v = inv_f_aff[2][0] * dx_ras
                            + inv_f_aff[2][1] * dy_ras
                            + inv_f_aff[2][2] * dz_ras;
                        let prev_u = u.sample_trilinear(
                            (x as f64 + dx_v).clamp(0.0, (nx - 1) as f64),
                            (y as f64 + dy_v).clamp(0.0, (ny - 1) as f64),
                            (z as f64 + dz_v).clamp(0.0, (nz - 1) as f64),
                        );
                        next_u.set(
                            x,
                            y,
                            z,
                            [
                                (prev_u[0] + dx_ras) as f32,
                                (prev_u[1] + dy_ras) as f32,
                                (prev_u[2] + dz_ras) as f32,
                            ],
                        );
                    }
                }
            }

            u = smooth_vector_field_vox(&next_u, params.warp_sigma_vox);
        }
        warp = Some(best_u);
    }

    Ok(warp.unwrap())
}

/// Reslice a discrete label volume with `greedy -ri LABEL <sigma_mm>mm -rf ref -rm moving -r warp_ras affine`.
pub fn reslice_label(
    reference: &Volume,
    moving_labels: &Volume,
    warp_ras: &VectorField3D,
    affine: &Mat4,
    sigma_mm: f64,
) -> Result<Volume, String> {
    let mut label_set = BTreeSet::new();
    label_set.insert(0i32);
    for &v in &moving_labels.data {
        label_set.insert(v.round() as i32);
    }
    let labels: Vec<i32> = label_set.into_iter().collect();

    let inv_warp = mat4_invert(&warp_ras.affine)?;
    let ref_to_warp = mat4_mul(&inv_warp, &reference.affine);
    let inv_mov = mat4_invert(&moving_labels.affine)?;
    let phys_to_mvox = mat4_mul(&inv_mov, affine);

    let [nx, ny, nz] = reference.dims;
    let n = nx * ny * nz;
    let mut best_prob = vec![f32::NEG_INFINITY; n];
    let mut best_lbl = vec![0i32; n];

    // Precompute warped moving voxel coordinates once for all labels!
    let mut warped_coords = Vec::with_capacity(n);
    for z in 0..nz {
        for y in 0..ny {
            for x in 0..nx {
                let p_f = mat4_apply(&reference.affine, [x as f64, y as f64, z as f64]);
                let wv = mat4_apply(&ref_to_warp, [x as f64, y as f64, z as f64]);
                let u = warp_ras.sample_trilinear(wv[0], wv[1], wv[2]);
                let p_w = [p_f[0] + u[0], p_f[1] + u[1], p_f[2] + u[2]];
                let vm = mat4_apply(&phys_to_mvox, p_w);
                warped_coords.push([vm[0] as f32, vm[1] as f32, vm[2] as f32]);
            }
        }
    }

    let mut indicator = Volume::zeros(moving_labels.dims, moving_labels.affine);
    for lbl in labels {
        for (i, &v) in moving_labels.data.iter().enumerate() {
            indicator.data[i] = if v.round() as i32 == lbl { 1.0 } else { 0.0 };
        }
        let smoothed = if sigma_mm > 1e-6 {
            gaussian_smooth_mm(&indicator, [sigma_mm, sigma_mm, sigma_mm])
        } else {
            indicator.clone()
        };
        let outside = if lbl == 0 { 1.0 } else { 0.0 };
        for (i, c) in warped_coords.iter().enumerate() {
            let p = smoothed.sample_trilinear(c[0] as f64, c[1] as f64, c[2] as f64, outside);
            if p > best_prob[i] {
                best_prob[i] = p;
                best_lbl[i] = lbl;
            }
        }
    }

    Ok(Volume {
        dims: reference.dims,
        affine: reference.affine,
        data: best_lbl.into_iter().map(|v| v as f32).collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn moments_and_deformable_recover_shifted_ellipsoid() {
        let dims = [24, 24, 24];
        let mut f = Volume::zeros(dims, mat4_identity());
        let mut m = Volume::zeros(dims, mat4_identity());
        for z in 0..24 {
            for y in 0..24 {
                for x in 0..24 {
                    let df = ((x as f64 - 11.0) / 5.0).powi(2)
                        + ((y as f64 - 12.0) / 3.5).powi(2)
                        + ((z as f64 - 12.0) / 2.5).powi(2);
                    if df <= 1.0 {
                        f.set(x, y, z, 1.0);
                    }
                    let dm = ((x as f64 - 14.0) / 5.5).powi(2)
                        + ((y as f64 - 11.0) / 3.5).powi(2)
                        + ((z as f64 - 12.0) / 2.5).powi(2);
                    if dm <= 1.0 {
                        m.set(x, y, z, 1.0);
                    }
                }
            }
        }
        let fs = gaussian_smooth_mm(&f, [0.8, 0.8, 0.8]);
        let ms = gaussian_smooth_mm(&m, [0.8, 0.8, 0.8]);
        let aff = moments_rigid_det1(&[&fs], &[&ms]).unwrap();
        assert!((aff[0][3] - 3.0).abs() < 0.5, "tx={}", aff[0][3]);
        assert!((aff[1][3] + 1.0).abs() < 0.5, "ty={}", aff[1][3]);

        let warp = greedy_deformable_ssd(
            &[&fs],
            &[&ms],
            &aff,
            &GreedyDeformableParams {
                iterations: vec![30, 30],
                ..Default::default()
            },
        )
        .unwrap();
        let warped_lbl = reslice_label(&f, &m, &warp, &aff, 0.3).unwrap();
        let mut inter = 0usize;
        let mut sum = 0usize;
        for i in 0..f.data.len() {
            let a = f.data[i] > 0.5;
            let b = warped_lbl.data[i] > 0.5;
            if a && b {
                inter += 1;
            }
            if a {
                sum += 1;
            }
            if b {
                sum += 1;
            }
        }
        let dice = 2.0 * inter as f64 / sum as f64;
        assert!(dice > 0.94, "expected Dice > 0.94, got {dice}");
    }
}
