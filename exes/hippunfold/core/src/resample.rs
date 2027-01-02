use crate::gifti::SurfaceMesh;
use crate::mesh::closest_point_on_triangle;
use crate::nifti::{mat4_apply, mat4_invert, VectorField2D, VectorField3D, Volume};
use std::collections::{BTreeMap, HashMap};

/// Sample a scalar 3D volume onto mesh vertices via trilinear interpolation
/// (`wb_command -volume-to-surface-mapping vol surf out -trilinear`).
pub fn volume_to_surface_trilinear(vol: &Volume, mesh: &SurfaceMesh) -> Result<Vec<f32>, String> {
    let inv = mat4_invert(&vol.affine)?;
    let mut out = Vec::with_capacity(mesh.points.len());
    for &p in &mesh.points {
        let ijk = mat4_apply(&inv, p);
        out.push(vol.sample_trilinear(ijk[0], ijk[1], ijk[2], 0.0));
    }
    Ok(out)
}

/// Warp a native surface by sampling a RAS-world 3D displacement field at its vertices and adding
/// (`inner_outer_surf.smk:warp_midthickness_to_inout`).
pub fn warp_surface_by_field_3d(
    mesh: &SurfaceMesh,
    warp_ras: &VectorField3D,
) -> Result<SurfaceMesh, String> {
    let inv = mat4_invert(&warp_ras.affine)?;
    let mut points = Vec::with_capacity(mesh.points.len());
    for &p in &mesh.points {
        let ijk = mat4_apply(&inv, p);
        let d = warp_ras.sample_trilinear(ijk[0], ijk[1], ijk[2]);
        points.push([p[0] + d[0], p[1] + d[1], p[2] + d[2]]);
    }
    Ok(SurfaceMesh {
        points,
        faces: mesh.faces.clone(),
        metadata: mesh.metadata.clone(),
    })
}

/// Apply an ITK 2D displacement field (output of `antsRegistration -d 2`) to an unfolded surface,
/// matching `unfold_reg.smk:warp_unfold_native_to_unfoldreg`.
/// In ITK LPS -> RAS world, 2D displacement flips X and Y: (x - dx_itk, y - dy_itk, z).
pub fn warp_surface_by_itk_2d(
    mesh: &SurfaceMesh,
    warp_2d: &VectorField2D,
    ref_slice: &Volume,
) -> Result<SurfaceMesh, String> {
    // Use ref_slice affine (same header reset as `set_metric_nii_header.py`)
    let inv = mat4_invert(&ref_slice.affine)?;
    let [nx, ny] = warp_2d.dims;
    let sample_2d = |x: f64, y: f64| -> [f64; 2] {
        if x < 0.0 || y < 0.0 || x > (nx as f64 - 1.0) || y > (ny as f64 - 1.0) {
            return [0.0, 0.0];
        }
        let x0 = x.floor() as usize;
        let y0 = y.floor() as usize;
        let x1 = (x0 + 1).min(nx - 1);
        let y1 = (y0 + 1).min(ny - 1);
        let fx = x - x0 as f64;
        let fy = y - y0 as f64;
        let get = |ix: usize, iy: usize| {
            let idx = 2 * (ix + nx * iy);
            [warp_2d.data[idx] as f64, warp_2d.data[idx + 1] as f64]
        };
        let c00 = get(x0, y0);
        let c10 = get(x1, y0);
        let c01 = get(x0, y1);
        let c11 = get(x1, y1);
        let dx = c00[0] * (1.0 - fx) * (1.0 - fy)
            + c10[0] * fx * (1.0 - fy)
            + c01[0] * (1.0 - fx) * fy
            + c11[0] * fx * fy;
        let dy = c00[1] * (1.0 - fx) * (1.0 - fy)
            + c10[1] * fx * (1.0 - fy)
            + c01[1] * (1.0 - fx) * fy
            + c11[1] * fx * fy;
        [dx, dy]
    };

    let mut points = Vec::with_capacity(mesh.points.len());
    for &p in &mesh.points {
        let ijk = mat4_apply(&inv, p);
        let d_itk = sample_2d(ijk[0], ijk[1]);
        // ITK LPS -> RAS world flips X and Y signs
        points.push([p[0] - d_itk[0], p[1] - d_itk[1], p[2]]);
    }
    Ok(SurfaceMesh {
        points,
        faces: mesh.faces.clone(),
        metadata: mesh.metadata.clone(),
    })
}

/// Map vertex metric onto a reference volume by nearest vertex within `max_dist_mm`
/// (`wb_command -metric-to-volume-mapping metric surf ref out -nearest-vertex <max_dist>`).
pub fn metric_to_volume_nearest_vertex(
    values: &[f32],
    mesh: &SurfaceMesh,
    ref_vol: &Volume,
    max_dist_mm: f64,
) -> Volume {
    let cell = (max_dist_mm * 0.5).max(0.5);
    let mut grid: HashMap<(i32, i32, i32), Vec<usize>> = HashMap::new();
    for (vi, &p) in mesh.points.iter().enumerate() {
        let key = (
            (p[0] / cell).floor() as i32,
            (p[1] / cell).floor() as i32,
            (p[2] / cell).floor() as i32,
        );
        grid.entry(key).or_default().push(vi);
    }

    let max_d2 = max_dist_mm * max_dist_mm;
    let search_r = (max_dist_mm / cell).ceil() as i32;
    let [nx, ny, nz] = ref_vol.dims;
    let mut out = Volume::zeros(ref_vol.dims, ref_vol.affine);

    for z in 0..nz {
        for y in 0..ny {
            for x in 0..nx {
                let p = mat4_apply(&ref_vol.affine, [x as f64, y as f64, z as f64]);
                let cx = (p[0] / cell).floor() as i32;
                let cy = (p[1] / cell).floor() as i32;
                let cz = (p[2] / cell).floor() as i32;
                let mut best_d2 = max_d2;
                let mut best_v = None;
                for r in 0..=search_r {
                    for dz in -r..=r {
                        for dy in -r..=r {
                            for dx in -r..=r {
                                if r > 0 && dx.abs() < r && dy.abs() < r && dz.abs() < r {
                                    continue;
                                }
                                if let Some(bucket) = grid.get(&(cx + dx, cy + dy, cz + dz)) {
                                    for &vi in bucket {
                                        let q = mesh.points[vi];
                                        let d2 = (q[0] - p[0]).powi(2)
                                            + (q[1] - p[1]).powi(2)
                                            + (q[2] - p[2]).powi(2);
                                        if d2 < best_d2 {
                                            best_d2 = d2;
                                            best_v = Some(vi);
                                        }
                                    }
                                }
                            }
                        }
                    }
                    if best_v.is_some() && ((r as f64) * cell).powi(2) > best_d2 {
                        break;
                    }
                }
                if let Some(vi) = best_v {
                    out.set(x, y, z, values[vi]);
                }
            }
        }
    }
    out
}

/// Precomputed barycentric mapping from each target vertex onto a triangle `(v0, v1, v2)` of a source
/// planar/2D unfolded mesh with weights `(w0, w1, w2)`.
#[derive(Clone, Debug)]
pub struct BarycentricMap {
    pub entries: Vec<([usize; 3], [f64; 3])>,
    pub fallback_count: usize,
    pub max_fallback_dist: f64,
}

fn barycentric_2d(p: [f64; 2], a: [f64; 2], b: [f64; 2], c: [f64; 2]) -> Option<[f64; 3]> {
    let v0 = [b[0] - a[0], b[1] - a[1]];
    let v1 = [c[0] - a[0], c[1] - a[1]];
    let v2 = [p[0] - a[0], p[1] - a[1]];
    let denom = v0[0] * v1[1] - v1[0] * v0[1];
    if denom.abs() < 1e-14 {
        return None;
    }
    let inv = 1.0 / denom;
    let w1 = (v2[0] * v1[1] - v1[0] * v2[1]) * inv;
    let w2 = (v0[0] * v2[1] - v2[0] * v0[1]) * inv;
    let w0 = 1.0 - w1 - w2;
    Some([w0, w1, w2])
}

fn project_to_triangle_2d(
    p3: [f64; 3],
    src_unfold: &SurfaceMesh,
    f: [usize; 3],
) -> (f64, ([usize; 3], [f64; 3])) {
    let a3 = [src_unfold.points[f[0]][0], src_unfold.points[f[0]][1], 0.0];
    let b3 = [src_unfold.points[f[1]][0], src_unfold.points[f[1]][1], 0.0];
    let c3 = [src_unfold.points[f[2]][0], src_unfold.points[f[2]][1], 0.0];
    let q = closest_point_on_triangle(p3, a3, b3, c3);
    let d2 = (q[0] - p3[0]).powi(2) + (q[1] - p3[1]).powi(2);
    let w = barycentric_2d([q[0], q[1]], [a3[0], a3[1]], [b3[0], b3[1]], [c3[0], c3[1]])
        .unwrap_or([1.0, 0.0, 0.0]);
    let w0 = w[0].clamp(0.0, 1.0);
    let w1 = w[1].clamp(0.0, 1.0);
    let w2 = w[2].clamp(0.0, 1.0);
    let s = (w0 + w1 + w2).max(1e-12);
    (d2, (f, [w0 / s, w1 / s, w2 / s]))
}

/// Build a barycentric resampling map from `src_unfold` to `tgt_unfold` (`-bypass-sphere-check BARYCENTRIC`
/// on flat unfolded surfaces, matching Workbench's barycentric triangle projection in 2D/3D).
pub fn build_barycentric_map(
    src_unfold: &SurfaceMesh,
    tgt_unfold: &SurfaceMesh,
) -> Result<BarycentricMap, String> {
    if src_unfold.points.is_empty() || src_unfold.faces.is_empty() {
        return Err(
            "Source unfolded surface has no vertices or faces for barycentric resampling"
                .to_string(),
        );
    }
    let n_src = src_unfold.points.len();
    for (fi, f) in src_unfold.faces.iter().enumerate() {
        if f[0] >= n_src || f[1] >= n_src || f[2] >= n_src {
            return Err(format!(
                "Source unfolded surface face {fi} references out-of-range vertex {f:?} (n_points={n_src})"
            ));
        }
    }

    // 2D spatial hash over XY bounding boxes of source triangles (unfolded surfaces lie in XY plane).
    let cell = 0.5f64;
    let mut grid: HashMap<(i32, i32), Vec<usize>> = HashMap::new();
    for (fi, f) in src_unfold.faces.iter().enumerate() {
        let xs = [
            src_unfold.points[f[0]][0],
            src_unfold.points[f[1]][0],
            src_unfold.points[f[2]][0],
        ];
        let ys = [
            src_unfold.points[f[0]][1],
            src_unfold.points[f[1]][1],
            src_unfold.points[f[2]][1],
        ];
        let min_x = (xs[0].min(xs[1]).min(xs[2]) / cell).floor() as i32;
        let max_x = (xs[0].max(xs[1]).max(xs[2]) / cell).floor() as i32;
        let min_y = (ys[0].min(ys[1]).min(ys[2]) / cell).floor() as i32;
        let max_y = (ys[0].max(ys[1]).max(ys[2]) / cell).floor() as i32;
        for gy in min_y..=max_y {
            for gx in min_x..=max_x {
                grid.entry((gx, gy)).or_default().push(fi);
            }
        }
    }

    let mut entries = Vec::with_capacity(tgt_unfold.points.len());
    let mut fallback_count = 0usize;
    let mut max_fallback_dist = 0.0f64;
    for &tp in &tgt_unfold.points {
        let p2 = [tp[0], tp[1]];
        let gx = (p2[0] / cell).floor() as i32;
        let gy = (p2[1] / cell).floor() as i32;

        // 1. Exact containing triangle in bucket
        let mut found = None;
        if let Some(bucket) = grid.get(&(gx, gy)) {
            for &fi in bucket {
                let f = src_unfold.faces[fi];
                let a = [src_unfold.points[f[0]][0], src_unfold.points[f[0]][1]];
                let b = [src_unfold.points[f[1]][0], src_unfold.points[f[1]][1]];
                let c = [src_unfold.points[f[2]][0], src_unfold.points[f[2]][1]];
                if let Some(w) = barycentric_2d(p2, a, b, c) {
                    if w[0] >= -1e-6 && w[1] >= -1e-6 && w[2] >= -1e-6 {
                        let sum = w[0].max(0.0) + w[1].max(0.0) + w[2].max(0.0);
                        found = Some((
                            f,
                            [
                                w[0].max(0.0) / sum,
                                w[1].max(0.0) / sum,
                                w[2].max(0.0) / sum,
                            ],
                        ));
                        break;
                    }
                }
            }
        }

        // 2. Nearest-triangle fallback: expanding spatial-hash rings, then exact global scan unless
        //    ring search proved no triangle outside the searched rings can be closer.
        if found.is_none() {
            fallback_count += 1;
            let p3 = [tp[0], tp[1], 0.0];
            let mut best_d2 = f64::INFINITY;
            let mut best_entry: Option<([usize; 3], [f64; 3])> = None;
            let mut proven_optimal = false;
            for r in 0..=8i32 {
                for dy in -r..=r {
                    for dx in -r..=r {
                        if r > 0 && dx.abs() < r && dy.abs() < r {
                            continue;
                        }
                        if let Some(bucket) = grid.get(&(gx + dx, gy + dy)) {
                            for &fi in bucket {
                                let (d2, entry) =
                                    project_to_triangle_2d(p3, src_unfold, src_unfold.faces[fi]);
                                if d2 < best_d2 {
                                    best_d2 = d2;
                                    best_entry = Some(entry);
                                }
                            }
                        }
                    }
                }
                // Any triangle outside ring r lies in a cell at distance >= r * cell from p2.
                if best_entry.is_some() && ((r as f64) * cell).powi(2) >= best_d2 {
                    proven_optimal = true;
                    break;
                }
            }
            if !proven_optimal {
                for &f in &src_unfold.faces {
                    let (d2, entry) = project_to_triangle_2d(p3, src_unfold, f);
                    if d2 < best_d2 {
                        best_d2 = d2;
                        best_entry = Some(entry);
                    }
                }
            }
            let dist = best_d2.sqrt();
            if dist > max_fallback_dist {
                max_fallback_dist = dist;
            }
            found = best_entry;
        }

        entries.push(
            found.ok_or_else(|| "Failed to project target vertex onto source mesh".to_string())?,
        );
    }

    if max_fallback_dist > 10.0 {
        return Err(format!(
            "Unfolded barycentric resampling found vertices far outside the source mesh (max distance {max_fallback_dist:.2} mm across {fallback_count} vertices)"
        ));
    }

    Ok(BarycentricMap {
        entries,
        fallback_count,
        max_fallback_dist,
    })
}

pub fn resample_surface(
    src_surf: &SurfaceMesh,
    tgt_topology: &SurfaceMesh,
    bary: &BarycentricMap,
) -> SurfaceMesh {
    let points: Vec<[f64; 3]> = bary
        .entries
        .iter()
        .map(|&(f, w)| {
            let a = src_surf.points[f[0]];
            let b = src_surf.points[f[1]];
            let c = src_surf.points[f[2]];
            [
                w[0] * a[0] + w[1] * b[0] + w[2] * c[0],
                w[0] * a[1] + w[1] * b[1] + w[2] * c[1],
                w[0] * a[2] + w[1] * b[2] + w[2] * c[2],
            ]
        })
        .collect();
    SurfaceMesh {
        points,
        faces: tgt_topology.faces.clone(),
        metadata: src_surf.metadata.clone(),
    }
}

pub fn resample_metric(src_values: &[f32], bary: &BarycentricMap) -> Vec<f32> {
    bary.entries
        .iter()
        .map(|&(f, w)| {
            (w[0] * src_values[f[0]] as f64
                + w[1] * src_values[f[1]] as f64
                + w[2] * src_values[f[2]] as f64) as f32
        })
        .collect()
}

/// Barycentric label resampling (weighted vote across the 3 enclosing vertices, breaking ties by highest weight).
pub fn resample_labels(src_labels: &[i32], bary: &BarycentricMap) -> Vec<i32> {
    bary.entries
        .iter()
        .map(|&(f, w)| {
            let mut votes: BTreeMap<i32, f64> = BTreeMap::new();
            for k in 0..3 {
                *votes.entry(src_labels[f[k]]).or_insert(0.0) += w[k];
            }
            votes
                .into_iter()
                .max_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal))
                .map(|(lbl, _)| lbl)
                .unwrap_or(0)
        })
        .collect()
}

/// Ribbon-bounded label-to-volume mapping: decomposes each (inner_face, outer_face) triangular prism
/// into 3 tetrahedra, tests voxel centers inside each prism, and assigns the weighted majority label.
pub fn ribbon_label_to_volume(
    labels: &[i32],
    inner: &SurfaceMesh,
    outer: &SurfaceMesh,
    ref_vol: &Volume,
) -> Result<Volume, String> {
    let inv = mat4_invert(&ref_vol.affine)?;
    let [nx, ny, nz] = ref_vol.dims;
    let n = nx * ny * nz;
    let mut voxel_votes: HashMap<usize, BTreeMap<i32, f64>> = HashMap::new();

    // Split each triangular prism (i0,i1,i2)-(o0,o1,o2) into 3 tetrahedra:
    // T1: (i0, i1, i2, o0), T2: (i1, i2, o1, o0), T3: (i2, o2, o1, o0)
    let point_in_tet =
        |p: [f64; 3], a: [f64; 3], b: [f64; 3], c: [f64; 3], d: [f64; 3]| -> Option<[f64; 4]> {
            let sub = |u: [f64; 3], v: [f64; 3]| [u[0] - v[0], u[1] - v[1], u[2] - v[2]];
            let det3 = |u: [f64; 3], v: [f64; 3], w: [f64; 3]| {
                u[0] * (v[1] * w[2] - v[2] * w[1]) - u[1] * (v[0] * w[2] - v[2] * w[0])
                    + u[2] * (v[0] * w[1] - v[1] * w[0])
            };
            let ba = sub(b, a);
            let ca = sub(c, a);
            let da = sub(d, a);
            let vol6 = det3(ba, ca, da);
            if vol6.abs() < 1e-12 {
                return None;
            }
            let pa = sub(p, a);
            let inv6 = 1.0 / vol6;
            let wb = det3(pa, ca, da) * inv6;
            let wc = det3(ba, pa, da) * inv6;
            let wd = det3(ba, ca, pa) * inv6;
            let wa = 1.0 - wb - wc - wd;
            if wa >= -1e-5 && wb >= -1e-5 && wc >= -1e-5 && wd >= -1e-5 {
                Some([wa.max(0.0), wb.max(0.0), wc.max(0.0), wd.max(0.0)])
            } else {
                None
            }
        };

    for f in &inner.faces {
        let i0 = inner.points[f[0]];
        let i1 = inner.points[f[1]];
        let i2 = inner.points[f[2]];
        let o0 = outer.points[f[0]];
        let o1 = outer.points[f[1]];
        let o2 = outer.points[f[2]];
        let corners = [i0, i1, i2, o0, o1, o2];
        let mut min_v = [f64::INFINITY; 3];
        let mut max_v = [f64::NEG_INFINITY; 3];
        for c in corners {
            let vox = mat4_apply(&inv, c);
            for k in 0..3 {
                min_v[k] = min_v[k].min(vox[k]);
                max_v[k] = max_v[k].max(vox[k]);
            }
        }
        let x0 = (min_v[0].floor() as isize).clamp(0, nx as isize - 1) as usize;
        let y0 = (min_v[1].floor() as isize).clamp(0, ny as isize - 1) as usize;
        let z0 = (min_v[2].floor() as isize).clamp(0, nz as isize - 1) as usize;
        let x1 = (max_v[0].ceil() as isize).clamp(0, nx as isize - 1) as usize;
        let y1 = (max_v[1].ceil() as isize).clamp(0, ny as isize - 1) as usize;
        let z1 = (max_v[2].ceil() as isize).clamp(0, nz as isize - 1) as usize;

        let tets = [
            (i0, i1, i2, o0, [f[0], f[1], f[2], f[0]]),
            (i1, i2, o1, o0, [f[1], f[2], f[1], f[0]]),
            (i2, o2, o1, o0, [f[2], f[2], f[1], f[0]]),
        ];

        for z in z0..=z1 {
            for y in y0..=y1 {
                for x in x0..=x1 {
                    let p = mat4_apply(&ref_vol.affine, [x as f64, y as f64, z as f64]);
                    for &(a, b, c, d, vids) in &tets {
                        if let Some(w) = point_in_tet(p, a, b, c, d) {
                            let idx = x + nx * (y + ny * z);
                            let entry = voxel_votes.entry(idx).or_default();
                            for k in 0..4 {
                                *entry.entry(labels[vids[k]]).or_insert(0.0) += w[k];
                            }
                            break;
                        }
                    }
                }
            }
        }
    }

    let mut out = Volume::zeros(ref_vol.dims, ref_vol.affine);
    for (idx, votes) in voxel_votes {
        if idx < n {
            let best = votes
                .into_iter()
                .max_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal))
                .map(|(lbl, _)| lbl)
                .unwrap_or(0);
            out.data[idx] = best as f32;
        }
    }
    Ok(out)
}

/// Ribbon-constrained metric-to-volume mapping (used for atlas metric -> 2D unfolded slice).
pub fn ribbon_metric_to_volume(
    values: &[f32],
    inner: &SurfaceMesh,
    outer: &SurfaceMesh,
    ref_vol: &Volume,
) -> Result<Volume, String> {
    let inv = mat4_invert(&ref_vol.affine)?;
    let [nx, ny, nz] = ref_vol.dims;
    let n = nx * ny * nz;
    let mut sum_val = vec![0.0f64; n];
    let mut sum_w = vec![0.0f64; n];

    let point_in_tet =
        |p: [f64; 3], a: [f64; 3], b: [f64; 3], c: [f64; 3], d: [f64; 3]| -> Option<[f64; 4]> {
            let sub = |u: [f64; 3], v: [f64; 3]| [u[0] - v[0], u[1] - v[1], u[2] - v[2]];
            let det3 = |u: [f64; 3], v: [f64; 3], w: [f64; 3]| {
                u[0] * (v[1] * w[2] - v[2] * w[1]) - u[1] * (v[0] * w[2] - v[2] * w[0])
                    + u[2] * (v[0] * w[1] - v[1] * w[0])
            };
            let ba = sub(b, a);
            let ca = sub(c, a);
            let da = sub(d, a);
            let vol6 = det3(ba, ca, da);
            if vol6.abs() < 1e-12 {
                return None;
            }
            let pa = sub(p, a);
            let inv6 = 1.0 / vol6;
            let wb = det3(pa, ca, da) * inv6;
            let wc = det3(ba, pa, da) * inv6;
            let wd = det3(ba, ca, pa) * inv6;
            let wa = 1.0 - wb - wc - wd;
            if wa >= -1e-5 && wb >= -1e-5 && wc >= -1e-5 && wd >= -1e-5 {
                Some([wa.max(0.0), wb.max(0.0), wc.max(0.0), wd.max(0.0)])
            } else {
                None
            }
        };

    for f in &inner.faces {
        let i0 = inner.points[f[0]];
        let i1 = inner.points[f[1]];
        let i2 = inner.points[f[2]];
        let o0 = outer.points[f[0]];
        let o1 = outer.points[f[1]];
        let o2 = outer.points[f[2]];
        let corners = [i0, i1, i2, o0, o1, o2];
        let mut min_v = [f64::INFINITY; 3];
        let mut max_v = [f64::NEG_INFINITY; 3];
        for c in corners {
            let vox = mat4_apply(&inv, c);
            for k in 0..3 {
                min_v[k] = min_v[k].min(vox[k]);
                max_v[k] = max_v[k].max(vox[k]);
            }
        }
        let x0 = (min_v[0].floor() as isize).clamp(0, nx as isize - 1) as usize;
        let y0 = (min_v[1].floor() as isize).clamp(0, ny as isize - 1) as usize;
        let z0 = (min_v[2].floor() as isize).clamp(0, nz as isize - 1) as usize;
        let x1 = (max_v[0].ceil() as isize).clamp(0, nx as isize - 1) as usize;
        let y1 = (max_v[1].ceil() as isize).clamp(0, ny as isize - 1) as usize;
        let z1 = (max_v[2].ceil() as isize).clamp(0, nz as isize - 1) as usize;

        let tets = [
            (i0, i1, i2, o0, [f[0], f[1], f[2], f[0]]),
            (i1, i2, o1, o0, [f[1], f[2], f[1], f[0]]),
            (i2, o2, o1, o0, [f[2], f[2], f[1], f[0]]),
        ];

        for z in z0..=z1 {
            for y in y0..=y1 {
                for x in x0..=x1 {
                    let p = mat4_apply(&ref_vol.affine, [x as f64, y as f64, z as f64]);
                    for &(a, b, c, d, vids) in &tets {
                        if let Some(w) = point_in_tet(p, a, b, c, d) {
                            let idx = x + nx * (y + ny * z);
                            let val = w[0] * values[vids[0]] as f64
                                + w[1] * values[vids[1]] as f64
                                + w[2] * values[vids[2]] as f64
                                + w[3] * values[vids[3]] as f64;
                            sum_val[idx] += val;
                            sum_w[idx] += 1.0;
                            break;
                        }
                    }
                }
            }
        }
    }

    let mut out = Volume::zeros(ref_vol.dims, ref_vol.affine);
    for i in 0..n {
        if sum_w[i] > 0.0 {
            out.data[i] = (sum_val[i] / sum_w[i]) as f32;
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn barycentric_fallback_scans_globally_when_closer_triangle_lies_outside_ring_8() {
        // Target point at (0.0, 0.0) in cell (0, 0) with cell = 0.5 mm:
        // - Triangle 0 sits at diagonal corner (4.0, 4.0) inside ring 8 (cell (8, 8), distance ~5.657 mm)
        // - Triangle 1 sits at (4.51, 0.0) strictly outside ring 8 (cell (9, 0), distance 4.51 mm < 5.657 mm)
        let src = SurfaceMesh {
            points: vec![
                [4.0, 4.0, 0.0],
                [4.2, 4.0, 0.0],
                [4.0, 4.2, 0.0],
                [4.51, 0.0, 0.0],
                [4.71, 0.0, 0.0],
                [4.51, 0.2, 0.0],
            ],
            faces: vec![[0, 1, 2], [3, 4, 5]],
            metadata: BTreeMap::new(),
        };
        let tgt = SurfaceMesh {
            points: vec![[0.0, 0.0, 0.0]],
            faces: vec![],
            metadata: BTreeMap::new(),
        };
        let map = build_barycentric_map(&src, &tgt).unwrap();
        assert_eq!(map.fallback_count, 1);
        assert_eq!(
            map.entries[0].0,
            [3, 4, 5],
            "expected closer triangle outside ring 8"
        );
        assert!(
            (map.max_fallback_dist - 4.51).abs() < 1e-6,
            "expected fallback dist 4.51, got {}",
            map.max_fallback_dist
        );
    }
}
