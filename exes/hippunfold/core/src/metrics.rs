use crate::gifti::SurfaceMesh;
use crate::laplace::{cotangent_laplacian, find_boundary_vertices, solve_cg_spd, CsrMatrix};

#[inline]
fn sub(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

#[inline]
fn cross(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

#[inline]
fn dot(a: [f64; 3], b: [f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

#[inline]
fn norm(a: [f64; 3]) -> f64 {
    dot(a, a).sqrt()
}

pub fn face_areas(points: &[[f64; 3]], faces: &[[usize; 3]]) -> Vec<f64> {
    faces
        .iter()
        .map(|f| {
            0.5 * norm(cross(
                sub(points[f[1]], points[f[0]]),
                sub(points[f[2]], points[f[0]]),
            ))
        })
        .collect()
}

/// Lumped vertex areas: 1/3 of each incident triangle's area (`wb_command -surface-vertex-areas`).
pub fn vertex_areas(
    points: &[[f64; 3]],
    faces: &[[usize; 3]],
    areas_opt: Option<&[f64]>,
) -> Vec<f64> {
    let owned;
    let areas = match areas_opt {
        Some(a) => a,
        None => {
            owned = face_areas(points, faces);
            &owned
        }
    };
    let mut out = vec![0.0f64; points.len()];
    for (f, &a) in faces.iter().zip(areas) {
        let third = a / 3.0;
        out[f[0]] += third;
        out[f[1]] += third;
        out[f[2]] += third;
    }
    out
}

/// Signed mean curvature at each vertex (`wb_command -surface-curvature -mean`).
/// Clean-room Taubin/Rusinkiewicz normal-projection mean curvature:
///   k_ij = dot(n_i - n_j, p_i - p_j) / |p_i - p_j|^2,   H_i = mean_{j in N(i)} k_ij.
/// Exact (+1/R) on a sphere of radius R with outward normals, and immune to tiny-triangle
/// area division spikes.
pub fn mean_curvature(mesh: &SurfaceMesh) -> Vec<f32> {
    let n = mesh.points.len();
    let mut vnorm = vec![[0.0f64; 3]; n];
    let mut adj: Vec<Vec<usize>> = vec![Vec::new(); n];

    for f in &mesh.faces {
        let fn_vec = cross(
            sub(mesh.points[f[1]], mesh.points[f[0]]),
            sub(mesh.points[f[2]], mesh.points[f[0]]),
        );
        for &v in f {
            vnorm[v][0] += fn_vec[0];
            vnorm[v][1] += fn_vec[1];
            vnorm[v][2] += fn_vec[2];
        }
        for k in 0..3 {
            let a = f[k];
            let b = f[(k + 1) % 3];
            adj[a].push(b);
            adj[b].push(a);
        }
    }

    for vn in &mut vnorm {
        let nl = norm(*vn);
        if nl > 1e-12 {
            vn[0] /= nl;
            vn[1] /= nl;
            vn[2] /= nl;
        }
    }

    let mut out = vec![0.0f32; n];
    for i in 0..n {
        adj[i].sort_unstable();
        adj[i].dedup();
        let pi = mesh.points[i];
        let ni = vnorm[i];
        let mut sum_k = 0.0f64;
        let mut cnt = 0.0f64;
        for &j in &adj[i] {
            let dp = sub(pi, mesh.points[j]);
            let d2 = dot(dp, dp);
            if d2 > 1e-16 {
                let dn = sub(ni, vnorm[j]);
                let kij = dot(dn, dp) / d2;
                sum_k += kij;
                cnt += 1.0;
            }
        }
        if cnt > 0.0 {
            out[i] = (sum_k / cnt) as f32;
        }
    }
    out
}

/// Corresponding-vertex Euclidean 3D distance between outer and inner surfaces
/// (`wb_command -surface-to-surface-3d-distance`).
pub fn surface_to_surface_3d_distance(
    outer: &SurfaceMesh,
    inner: &SurfaceMesh,
) -> Result<Vec<f32>, String> {
    if outer.points.len() != inner.points.len() {
        return Err(format!(
            "Surface vertex count mismatch: outer={} vs inner={}",
            outer.points.len(),
            inner.points.len()
        ));
    }
    Ok(outer
        .points
        .iter()
        .zip(&inner.points)
        .map(|(&a, &b)| norm(sub(a, b)) as f32)
        .collect())
}

/// Implicit heat smoother on a surface mesh matching `lib/gyrification.py:HeatSmoother`:
/// `steps` backward-Euler steps of dt = sigma^2 / (2 * steps), with optional pinned vertices.
pub fn heat_smooth_columns(
    points: &[[f64; 3]],
    faces: &[[usize; 3]],
    columns: &[Vec<f64>],
    sigma: f64,
    steps: usize,
    fixed: Option<&[usize]>,
) -> Vec<Vec<f64>> {
    let n = points.len();
    let mass = vertex_areas(points, faces, None);
    let lap = cotangent_laplacian(points, faces, true);
    let dt = (sigma * sigma) / (2.0 * steps.max(1) as f64);

    let mut is_fixed = vec![false; n];
    if let Some(fv) = fixed {
        for &v in fv {
            if v < n {
                is_fixed[v] = true;
            }
        }
    }

    // Build symmetric system on free vertices (fixed rows eliminated into RHS per step).
    let mut free_map = vec![usize::MAX; n];
    let mut free_verts = Vec::new();
    for i in 0..n {
        if !is_fixed[i] {
            free_map[i] = free_verts.len();
            free_verts.push(i);
        }
    }
    let nf = free_verts.len();
    let mut triplets = Vec::with_capacity(lap.data.len());
    for (fi, &r) in free_verts.iter().enumerate() {
        for idx in lap.indptr[r]..lap.indptr[r + 1] {
            let c = lap.indices[idx];
            if !is_fixed[c] {
                let fc = free_map[c];
                let val = if fi == fc {
                    mass[r].max(1e-12) + dt * lap.data[idx]
                } else {
                    dt * lap.data[idx]
                };
                triplets.push((fi, fc, val));
            }
        }
    }
    let sys = CsrMatrix::from_triplets(nf, &triplets);

    let mut results = Vec::with_capacity(columns.len());
    for col in columns {
        let mut cur = col.clone();
        for _ in 0..steps {
            let mut rhs = vec![0.0f64; nf];
            for (fi, &r) in free_verts.iter().enumerate() {
                let mut b = mass[r] * cur[r];
                for idx in lap.indptr[r]..lap.indptr[r + 1] {
                    let c = lap.indices[idx];
                    if is_fixed[c] {
                        b -= dt * lap.data[idx] * cur[c];
                    }
                }
                rhs[fi] = b;
            }
            let sol = solve_cg_spd(&sys, &rhs, 1e-11, (nf * 2).max(2000));
            for (fi, &r) in free_verts.iter().enumerate() {
                cur[r] = sol[fi];
            }
        }
        results.push(cur);
    }
    results
}

/// Smoothing-based gyrification index (sGI), exact port of `lib/gyrification.py:smoothing_gyrification`.
pub fn smoothing_gyrification(
    mesh: &SurfaceMesh,
    scale: f64,
    sigma: f64,
    steps: usize,
) -> Vec<f32> {
    let bverts = find_boundary_vertices(&mesh.faces);
    let cols = vec![
        mesh.points.iter().map(|p| p[0]).collect(),
        mesh.points.iter().map(|p| p[1]).collect(),
        mesh.points.iter().map(|p| p[2]).collect(),
    ];
    let sm_cols = heat_smooth_columns(
        &mesh.points,
        &mesh.faces,
        &cols,
        scale,
        steps,
        Some(&bverts),
    );
    let smoothed_pts: Vec<[f64; 3]> = (0..mesh.points.len())
        .map(|i| [sm_cols[0][i], sm_cols[1][i], sm_cols[2][i]])
        .collect();
    let orig_va = vertex_areas(&mesh.points, &mesh.faces, None);
    let sm_fa = face_areas(&smoothed_pts, &mesh.faces);
    let sm_va = vertex_areas(&mesh.points, &mesh.faces, Some(&sm_fa));
    let density: Vec<f64> = orig_va
        .iter()
        .zip(&sm_va)
        .map(|(&oa, &sa)| if oa > 1e-12 { sa / oa } else { 1.0 })
        .collect();
    let pooled = &heat_smooth_columns(&mesh.points, &mesh.faces, &[density], sigma, steps, None)[0];
    pooled
        .iter()
        .map(|&d| if d > 1e-12 { (1.0 / d) as f32 } else { 1.0 })
        .collect()
}

/// Surface Gaussian metric smoothing (`wb_command -metric-smoothing surface metric fwhm out -fwhm`).
/// Uses heat smoothing with sigma = fwhm / sqrt(8 * ln(2)).
pub fn metric_smoothing_fwhm(mesh: &SurfaceMesh, values: &[f32], fwhm_mm: f64) -> Vec<f32> {
    let sigma = fwhm_mm / (8.0 * 2.0f64.ln()).sqrt();
    let col: Vec<f64> = values.iter().map(|&v| v as f64).collect();
    let sm = &heat_smooth_columns(&mesh.points, &mesh.faces, &[col], sigma, 4, None)[0];
    sm.iter().map(|&v| v as f32).collect()
}

/// Soft tanh outlier normalization (`5 * tanh(x / 5)`), matching `native_metrics.smk:soft_tanh_normalization`.
pub fn soft_tanh_norm(values: &[f32], limit: f32) -> Vec<f32> {
    values.iter().map(|&x| limit * (x / limit).tanh()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    #[test]
    fn flat_sheet_has_unit_sgi_and_zero_curvature() {
        let nx = 9;
        let ny = 9;
        let mut pts = Vec::new();
        let mut faces = Vec::new();
        for j in 0..ny {
            for i in 0..nx {
                pts.push([i as f64 * 0.5, j as f64 * 0.5, 0.0]);
            }
        }
        for j in 0..ny - 1 {
            for i in 0..nx - 1 {
                let a = j * nx + i;
                faces.push([a, a + 1, a + nx + 1]);
                faces.push([a, a + nx + 1, a + nx]);
            }
        }
        let mesh = SurfaceMesh {
            points: pts,
            faces,
            metadata: BTreeMap::new(),
        };
        let sgi = smoothing_gyrification(&mesh, 1.5, 1.5, 4);
        for &v in &sgi {
            assert!((v - 1.0).abs() < 1e-4, "flat sheet sGI={v}");
        }
        let curv = mean_curvature(&mesh);
        for &c in &curv {
            assert!(c.abs() < 1e-6, "flat sheet curv={c}");
        }
    }

    #[test]
    fn sphere_has_mean_curvature_inverse_radius() {
        // Icosahedron subdivided twice projected onto sphere of radius R = 4.0
        let r = 4.0;
        let phi = (1.0 + 5.0f64.sqrt()) * 0.5;
        let mut pts = vec![
            [-1.0, phi, 0.0],
            [1.0, phi, 0.0],
            [-1.0, -phi, 0.0],
            [1.0, -phi, 0.0],
            [0.0, -1.0, phi],
            [0.0, 1.0, phi],
            [0.0, -1.0, -phi],
            [0.0, 1.0, -phi],
            [phi, 0.0, -1.0],
            [phi, 0.0, 1.0],
            [-phi, 0.0, -1.0],
            [-phi, 0.0, 1.0],
        ];
        let mut faces = vec![
            [0, 11, 5],
            [0, 5, 1],
            [0, 1, 7],
            [0, 7, 10],
            [0, 10, 11],
            [1, 5, 9],
            [5, 11, 4],
            [11, 10, 2],
            [10, 7, 6],
            [7, 1, 8],
            [3, 9, 4],
            [3, 4, 2],
            [3, 2, 6],
            [3, 6, 8],
            [3, 8, 9],
            [4, 9, 5],
            [2, 4, 11],
            [6, 2, 10],
            [8, 6, 7],
            [9, 8, 1],
        ];
        for _ in 0..2 {
            let mut mid_cache = std::collections::HashMap::new();
            let mut new_faces = Vec::with_capacity(faces.len() * 4);
            let mut get_mid = |a: usize, b: usize, pts: &mut Vec<[f64; 3]>| -> usize {
                let key = if a < b { (a, b) } else { (b, a) };
                if let Some(&idx) = mid_cache.get(&key) {
                    return idx;
                }
                let p = [
                    0.5 * (pts[a][0] + pts[b][0]),
                    0.5 * (pts[a][1] + pts[b][1]),
                    0.5 * (pts[a][2] + pts[b][2]),
                ];
                let idx = pts.len();
                pts.push(p);
                mid_cache.insert(key, idx);
                idx
            };
            for f in faces {
                let ab = get_mid(f[0], f[1], &mut pts);
                let bc = get_mid(f[1], f[2], &mut pts);
                let ca = get_mid(f[2], f[0], &mut pts);
                new_faces.push([f[0], ab, ca]);
                new_faces.push([f[1], bc, ab]);
                new_faces.push([f[2], ca, bc]);
                new_faces.push([ab, bc, ca]);
            }
            faces = new_faces;
        }
        for p in &mut pts {
            let l = norm(*p);
            *p = [p[0] / l * r, p[1] / l * r, p[2] / l * r];
        }
        let mesh = SurfaceMesh {
            points: pts,
            faces,
            metadata: BTreeMap::new(),
        };
        let curv = mean_curvature(&mesh);
        let mean_h = curv.iter().map(|&v| v as f64).sum::<f64>() / curv.len() as f64;
        assert!(
            (mean_h - 1.0 / r).abs() < 0.02,
            "expected ~{}, got {mean_h}",
            1.0 / r
        );
    }
}
