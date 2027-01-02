use crate::gifti::SurfaceMesh;
use crate::nifti::{mat4_apply, mat4_invert, Volume};
use std::collections::{BTreeMap, BinaryHeap, HashMap, HashSet, VecDeque};

/// Compute unit-length vector (zero if degenerate).
#[inline]
fn unit(v: [f64; 3]) -> [f64; 3] {
    let n = (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt();
    if n > 1e-30 {
        [v[0] / n, v[1] / n, v[2] / n]
    } else {
        [0.0, 0.0, 0.0]
    }
}

#[inline]
fn sub(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

#[inline]
fn add(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}

#[inline]
fn scale(a: [f64; 3], s: f64) -> [f64; 3] {
    [a[0] * s, a[1] * s, a[2] * s]
}

#[inline]
fn dot(a: [f64; 3], b: [f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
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
fn norm(a: [f64; 3]) -> f64 {
    dot(a, a).sqrt()
}

/// Generate the native midthickness isosurface from IO coordinates and nan/src/sink masks,
/// matching `gen_isosurface.py` via Marching Tetrahedra (guaranteed water-tight / manifold isosurfacing
/// without ambiguous Marching Cubes face cases).
pub fn generate_isosurface(
    coords_in: &Volume,
    nan_mask: &Volume,
    src_mask: &Volume,
    sink_mask: &Volume,
    threshold: f64,
) -> Result<SurfaceMesh, String> {
    let [nx, ny, nz] = coords_in.dims;
    let mut coords = coords_in.data.clone();
    for (i, slot) in coords.iter_mut().enumerate() {
        if nan_mask.data[i] > 0.5 {
            *slot = f32::NAN;
        }
        if src_mask.data[i] > 0.5 {
            *slot = -0.1;
        }
        if sink_mask.data[i] > 0.5 {
            *slot = 1.1;
        }
    }

    // Cell-to-point averaging onto (nx+1, ny+1, nz+1) point grid, matching `grid.cells_to_points("values")`.
    let pnx = nx + 1;
    let pny = ny + 1;
    let pnz = nz + 1;
    let mut pvals = vec![0.0f64; pnx * pny * pnz];
    let mut pcnt = vec![0u16; pnx * pny * pnz];
    let mut pnan = vec![false; pnx * pny * pnz];

    for z in 0..nz {
        for y in 0..ny {
            for x in 0..nx {
                let v = coords[x + nx * (y + ny * z)];
                for dz in 0..2 {
                    for dy in 0..2 {
                        for dx in 0..2 {
                            let pi = (x + dx) + pnx * ((y + dy) + pny * (z + dz));
                            if v.is_nan() {
                                pnan[pi] = true;
                            } else {
                                pvals[pi] += v as f64;
                                pcnt[pi] += 1;
                            }
                        }
                    }
                }
            }
        }
    }
    for i in 0..pvals.len() {
        if pnan[i] || pcnt[i] == 0 {
            pvals[i] = f64::NAN;
        } else {
            pvals[i] /= pcnt[i] as f64;
        }
    }

    // Marching Tetrahedra (6-tet Kuhn decomposition of each cube along the (0,0,0)-(1,1,1) diagonal).
    // Shared cube faces are split consistently on every adjacent cube, guaranteeing a watertight manifold!
    const TETS: [[usize; 4]; 6] = [
        [0, 5, 1, 6],
        [0, 1, 2, 6],
        [0, 2, 3, 6],
        [0, 3, 7, 6],
        [0, 7, 4, 6],
        [0, 4, 5, 6],
    ];
    const CORNERS: [[usize; 3]; 8] = [
        [0, 0, 0],
        [1, 0, 0],
        [1, 1, 0],
        [0, 1, 0],
        [0, 0, 1],
        [1, 0, 1],
        [1, 1, 1],
        [0, 1, 1],
    ];

    let mut edge_vert: HashMap<(usize, usize), usize> = HashMap::new();
    let mut points: Vec<[f64; 3]> = Vec::new();
    let mut faces: Vec<[usize; 3]> = Vec::new();

    let mut get_edge_vertex =
        |p0: usize, p1: usize, c0: [f64; 3], c1: [f64; 3], v0: f64, v1: f64| -> usize {
            let key = if p0 < p1 { (p0, p1) } else { (p1, p0) };
            if let Some(&idx) = edge_vert.get(&key) {
                return idx;
            }
            let denom = v1 - v0;
            let t = if denom.abs() > 1e-12 {
                ((threshold - v0) / denom).clamp(0.0, 1.0)
            } else {
                0.5
            };
            let pt = [
                c0[0] + t * (c1[0] - c0[0]),
                c0[1] + t * (c1[1] - c0[1]),
                c0[2] + t * (c1[2] - c0[2]),
            ];
            let idx = points.len();
            points.push(pt);
            edge_vert.insert(key, idx);
            idx
        };

    for z in 0..nz {
        for y in 0..ny {
            for x in 0..nx {
                let mut pid = [0usize; 8];
                let mut val = [0.0f64; 8];
                let mut pos = [[0.0f64; 3]; 8];
                let mut has_nan = false;
                let mut min_v = f64::INFINITY;
                let mut max_v = f64::NEG_INFINITY;
                for k in 0..8 {
                    let px = x + CORNERS[k][0];
                    let py = y + CORNERS[k][1];
                    let pz = z + CORNERS[k][2];
                    let id = px + pnx * (py + pny * pz);
                    let v = pvals[id];
                    if v.is_nan() {
                        has_nan = true;
                        break;
                    }
                    pid[k] = id;
                    val[k] = v;
                    pos[k] = [px as f64, py as f64, pz as f64];
                    if v < min_v {
                        min_v = v;
                    }
                    if v > max_v {
                        max_v = v;
                    }
                }
                if has_nan || max_v < threshold || min_v >= threshold {
                    continue;
                }

                for tet in &TETS {
                    let mut inside = [0usize; 4];
                    let mut outside = [0usize; 4];
                    let mut ni = 0usize;
                    let mut no = 0usize;
                    for &c in tet {
                        if val[c] >= threshold {
                            inside[ni] = c;
                            ni += 1;
                        } else {
                            outside[no] = c;
                            no += 1;
                        }
                    }
                    match (ni, no) {
                        (1, 3) => {
                            let a = inside[0];
                            let (b, c, d) = (outside[0], outside[1], outside[2]);
                            let v0 =
                                get_edge_vertex(pid[a], pid[b], pos[a], pos[b], val[a], val[b]);
                            let v1 =
                                get_edge_vertex(pid[a], pid[c], pos[a], pos[c], val[a], val[c]);
                            let v2 =
                                get_edge_vertex(pid[a], pid[d], pos[a], pos[d], val[a], val[d]);
                            faces.push([v0, v1, v2]);
                        }
                        (3, 1) => {
                            let a = outside[0];
                            let (b, c, d) = (inside[0], inside[1], inside[2]);
                            let v0 =
                                get_edge_vertex(pid[a], pid[b], pos[a], pos[b], val[a], val[b]);
                            let v1 =
                                get_edge_vertex(pid[a], pid[c], pos[a], pos[c], val[a], val[c]);
                            let v2 =
                                get_edge_vertex(pid[a], pid[d], pos[a], pos[d], val[a], val[d]);
                            faces.push([v0, v2, v1]);
                        }
                        (2, 2) => {
                            let (a, b) = (inside[0], inside[1]);
                            let (c, d) = (outside[0], outside[1]);
                            let v0 =
                                get_edge_vertex(pid[a], pid[c], pos[a], pos[c], val[a], val[c]);
                            let v1 =
                                get_edge_vertex(pid[a], pid[d], pos[a], pos[d], val[a], val[d]);
                            let v2 =
                                get_edge_vertex(pid[b], pid[d], pos[b], pos[d], val[b], val[d]);
                            let v3 =
                                get_edge_vertex(pid[b], pid[c], pos[b], pos[c], val[b], val[c]);
                            faces.push([v0, v1, v2]);
                            faces.push([v0, v2, v3]);
                        }
                        _ => {}
                    }
                }
            }
        }
    }

    if points.is_empty() || faces.is_empty() {
        return Err("Isosurface extraction produced an empty mesh".to_string());
    }

    // Remove largest connected component of vertices not inside (0 < coord < 1) (`gen_isosurface.py:52-75`)
    let mut valid = vec![false; points.len()];
    for (i, p) in points.iter().enumerate() {
        let vx = (p[0].floor() as isize).clamp(0, nx as isize - 1) as usize;
        let vy = (p[1].floor() as isize).clamp(0, ny as isize - 1) as usize;
        let vz = (p[2].floor() as isize).clamp(0, nz as isize - 1) as usize;
        let cv = coords[vx + nx * (vy + ny * vz)];
        valid[i] = cv.is_finite() && cv > 0.0 && cv < 1.0;
    }
    let invalid_faces: Vec<[usize; 3]> = faces
        .iter()
        .copied()
        .filter(|f| !valid[f[0]] && !valid[f[1]] && !valid[f[2]])
        .collect();
    if !invalid_faces.is_empty() {
        let largest_bad = keep_largest_component_faces(points.len(), &invalid_faces);
        let mut drop_vert = vec![false; points.len()];
        for f in &largest_bad {
            drop_vert[f[0]] = true;
            drop_vert[f[1]] = true;
            drop_vert[f[2]] = true;
        }
        faces.retain(|f| !drop_vert[f[0]] && !drop_vert[f[1]] && !drop_vert[f[2]]);
    }

    // Keep largest connected component and compact vertices
    faces = keep_largest_component_faces(points.len(), &faces);
    let (mut points, faces) = compact_mesh(&points, &faces);

    // Transform voxel coordinates -> scanner RAS mm via `coords_in.affine`
    // Note: cell centers in pyvista ImageData(dims+1, origin=0) have cell i spanning [i, i+1],
    // while `gen_isosurface.py` directly transforms grid points by `coords_img.affine`.
    for p in &mut points {
        *p = mat4_apply(&coords_in.affine, *p);
    }

    // Repair and orient faces consistently, then orient normals up gradient (inner -> outer)
    let (points, mut faces) = repair_mesh(&points, &faces);
    let coords_vol = Volume {
        dims: coords_in.dims,
        affine: coords_in.affine,
        data: coords,
    };
    orient_faces_up_gradient(&points, &mut faces, &coords_vol)?;

    Ok(SurfaceMesh {
        points,
        faces,
        metadata: BTreeMap::new(),
    })
}

fn keep_largest_component_faces(n_points: usize, faces: &[[usize; 3]]) -> Vec<[usize; 3]> {
    if faces.is_empty() {
        return Vec::new();
    }
    let mut adj: Vec<Vec<usize>> = vec![Vec::new(); n_points];
    for f in faces {
        adj[f[0]].push(f[1]);
        adj[f[1]].push(f[0]);
        adj[f[1]].push(f[2]);
        adj[f[2]].push(f[1]);
        adj[f[2]].push(f[0]);
        adj[f[0]].push(f[2]);
    }
    let mut comp = vec![usize::MAX; n_points];
    let mut n_comp = 0usize;
    let mut q = VecDeque::new();
    for v in 0..n_points {
        if comp[v] != usize::MAX || adj[v].is_empty() {
            continue;
        }
        comp[v] = n_comp;
        q.push_back(v);
        while let Some(u) = q.pop_front() {
            for &nb in &adj[u] {
                if comp[nb] == usize::MAX {
                    comp[nb] = n_comp;
                    q.push_back(nb);
                }
            }
        }
        n_comp += 1;
    }
    let mut counts = vec![0usize; n_comp];
    for f in faces {
        let c = comp[f[0]];
        if c < n_comp {
            counts[c] += 1;
        }
    }
    let best = counts
        .iter()
        .enumerate()
        .max_by_key(|&(_, &cnt)| cnt)
        .map(|(c, _)| c)
        .unwrap_or(0);
    faces
        .iter()
        .copied()
        .filter(|f| comp[f[0]] == best)
        .collect()
}

pub fn compact_mesh(points: &[[f64; 3]], faces: &[[usize; 3]]) -> (Vec<[f64; 3]>, Vec<[usize; 3]>) {
    let mut remap = vec![usize::MAX; points.len()];
    let mut new_pts = Vec::with_capacity(points.len());
    for f in faces {
        for &v in f {
            if remap[v] == usize::MAX {
                remap[v] = new_pts.len();
                new_pts.push(points[v]);
            }
        }
    }
    let new_faces = faces
        .iter()
        .map(|f| [remap[f[0]], remap[f[1]], remap[f[2]]])
        .collect();
    (new_pts, new_faces)
}

fn orient_faces_consistent(faces: &mut [[usize; 3]]) {
    let nf = faces.len();
    if nf == 0 {
        return;
    }
    // Map undirected edge -> list of (face_idx, directed_same_as_sorted)
    let mut edge_faces: HashMap<(usize, usize), Vec<(usize, bool)>> =
        HashMap::with_capacity(nf * 2);
    for (fi, f) in faces.iter().enumerate() {
        for &(a, b) in &[(f[0], f[1]), (f[1], f[2]), (f[2], f[0])] {
            let (key, dir) = if a < b {
                ((a, b), true)
            } else {
                ((b, a), false)
            };
            edge_faces.entry(key).or_default().push((fi, dir));
        }
    }
    let mut adj: Vec<Vec<(usize, bool)>> = vec![Vec::new(); nf];
    for list in edge_faces.values() {
        if list.len() == 2 {
            let (f0, d0) = list[0];
            let (f1, d1) = list[1];
            // Consistent winding means opposite directions along shared edge (d0 != d1)
            let same_parity = d0 != d1;
            adj[f0].push((f1, same_parity));
            adj[f1].push((f0, same_parity));
        }
    }
    let mut sign = vec![0i8; nf];
    let mut q = VecDeque::new();
    for start in 0..nf {
        if sign[start] != 0 {
            continue;
        }
        sign[start] = 1;
        q.push_back(start);
        let mut comp = Vec::new();
        while let Some(u) = q.pop_front() {
            comp.push(u);
            for &(v, same) in &adj[u] {
                if sign[v] == 0 {
                    sign[v] = if same { sign[u] } else { -sign[u] };
                    q.push_back(v);
                }
            }
        }
        let n_pos = comp.iter().filter(|&&f| sign[f] > 0).count();
        let n_neg = comp.len() - n_pos;
        let flip_sign = if n_neg > n_pos { 1i8 } else { -1i8 };
        for f in comp {
            if sign[f] == flip_sign {
                faces[f].swap(0, 2);
            }
        }
    }
}

pub fn orient_faces_up_gradient(
    points: &[[f64; 3]],
    faces: &mut [[usize; 3]],
    volume: &Volume,
) -> Result<bool, String> {
    let sp = volume.spacing();
    let step = (sp[0] + sp[1] + sp[2]) / 3.0;
    let to_vox = mat4_invert(&volume.affine)?;
    let mut normals = vec![[0.0f64; 3]; points.len()];
    for f in faces.iter() {
        let n = cross(
            sub(points[f[1]], points[f[0]]),
            sub(points[f[2]], points[f[0]]),
        );
        for &v in f {
            normals[v] = add(normals[v], n);
        }
    }
    let sample = |p: [f64; 3]| -> f64 {
        let ijk = mat4_apply(&to_vox, p);
        let ix = ijk[0].floor() as isize;
        let iy = ijk[1].floor() as isize;
        let iz = ijk[2].floor() as isize;
        if ix < 0
            || iy < 0
            || iz < 0
            || ix >= volume.dims[0] as isize
            || iy >= volume.dims[1] as isize
            || iz >= volume.dims[2] as isize
        {
            return f64::NAN;
        }
        volume.get(ix as usize, iy as usize, iz as usize) as f64
    };
    let mut pos = 0usize;
    let mut neg = 0usize;
    for (i, &p) in points.iter().enumerate() {
        let n = unit(normals[i]);
        let vp = sample(add(p, scale(n, step)));
        let vm = sample(sub(p, scale(n, step)));
        let d = vp - vm;
        if d.is_finite() {
            if d < 0.0 {
                neg += 1;
            } else if d > 0.0 {
                pos += 1;
            }
        }
    }
    if neg > pos {
        for f in faces.iter_mut() {
            f.swap(0, 2);
        }
        return Ok(true);
    }
    Ok(false)
}

/// Remove bad/duplicate faces, extra faces on non-manifold edges, split bowtie vertices, keep largest
/// component, orient consistently, and prune unreferenced vertices (`lib/surface_repair.py:repair_mesh`).
pub fn repair_mesh(
    points_in: &[[f64; 3]],
    faces_in: &[[usize; 3]],
) -> (Vec<[f64; 3]>, Vec<[usize; 3]>) {
    let mut points = points_in.to_vec();
    let mut faces = faces_in.to_vec();

    for _ in 0..5 {
        let prev_f = faces.len();
        let prev_p = points.len();

        // 1. Remove degenerate & duplicate faces
        let mut seen = HashSet::with_capacity(faces.len());
        faces.retain(|f| {
            if f[0] == f[1] || f[1] == f[2] || f[0] == f[2] {
                return false;
            }
            let mut key = *f;
            key.sort_unstable();
            seen.insert(key)
        });

        // 2. Remove extra faces on non-manifold edges (>2 faces)
        let mut edge_faces: HashMap<(usize, usize), Vec<usize>> =
            HashMap::with_capacity(faces.len() * 2);
        for (fi, f) in faces.iter().enumerate() {
            for &(a, b) in &[(f[0], f[1]), (f[1], f[2]), (f[2], f[0])] {
                let key = if a < b { (a, b) } else { (b, a) };
                edge_faces.entry(key).or_default().push(fi);
            }
        }
        let mut drop = HashSet::new();
        for list in edge_faces.values() {
            if list.len() > 2 {
                let mut sorted = list.clone();
                sorted.sort_by(|&i, &j| {
                    let ai = 0.5
                        * norm(cross(
                            sub(points[faces[i][1]], points[faces[i][0]]),
                            sub(points[faces[i][2]], points[faces[i][0]]),
                        ));
                    let aj = 0.5
                        * norm(cross(
                            sub(points[faces[j][1]], points[faces[j][0]]),
                            sub(points[faces[j][2]], points[faces[j][0]]),
                        ));
                    aj.partial_cmp(&ai).unwrap_or(std::cmp::Ordering::Equal)
                });
                for &d in &sorted[2..] {
                    drop.insert(d);
                }
            }
        }
        if !drop.is_empty() {
            let mut keep = Vec::with_capacity(faces.len() - drop.len());
            for (fi, f) in faces.into_iter().enumerate() {
                if !drop.contains(&fi) {
                    keep.push(f);
                }
            }
            faces = keep;
        }

        // 3. Split non-manifold (bowtie) vertices
        let (p2, f2) = split_nonmanifold_vertices(&points, &faces);
        points = p2;
        faces = f2;

        // 4. Keep largest connected component
        faces = keep_largest_component_faces(points.len(), &faces);

        // 5. Orient faces consistently
        orient_faces_consistent(&mut faces);

        // 6. Compact
        let (p3, f3) = compact_mesh(&points, &faces);
        points = p3;
        faces = f3;

        if faces.len() == prev_f && points.len() == prev_p {
            break;
        }
    }
    (points, faces)
}

fn split_nonmanifold_vertices(
    points: &[[f64; 3]],
    faces: &[[usize; 3]],
) -> (Vec<[f64; 3]>, Vec<[usize; 3]>) {
    // Group incident faces around each vertex by shared edges.
    let mut v_faces: Vec<Vec<usize>> = vec![Vec::new(); points.len()];
    for (fi, f) in faces.iter().enumerate() {
        for &v in f {
            v_faces[v].push(fi);
        }
    }
    let mut new_points = points.to_vec();
    let mut new_faces = faces.to_vec();

    for (v, inc) in v_faces.iter().enumerate() {
        if inc.len() <= 1 {
            continue;
        }
        // Faces in `inc` are adjacent around `v` if they share another vertex besides `v`
        let mut visited = vec![false; inc.len()];
        let mut fans: Vec<Vec<usize>> = Vec::new();
        for i in 0..inc.len() {
            if visited[i] {
                continue;
            }
            let mut fan = Vec::new();
            let mut q = VecDeque::new();
            visited[i] = true;
            q.push_back(i);
            while let Some(cur) = q.pop_front() {
                let fcur = faces[inc[cur]];
                fan.push(inc[cur]);
                for j in 0..inc.len() {
                    if visited[j] {
                        continue;
                    }
                    let fj = faces[inc[j]];
                    let shared = fcur.iter().filter(|&&u| u != v && fj.contains(&u)).count();
                    if shared >= 1 {
                        visited[j] = true;
                        q.push_back(j);
                    }
                }
            }
            fans.push(fan);
        }
        if fans.len() > 1 {
            for fan in &fans[1..] {
                let copy_v = new_points.len();
                new_points.push(points[v]);
                for &fi in fan {
                    for slot in &mut new_faces[fi] {
                        if *slot == v {
                            *slot = copy_v;
                        }
                    }
                }
            }
        }
    }
    (new_points, new_faces)
}

/// Fill interior boundary loops (all loops except longest outer perimeter) up to `max_radius` mm
/// using a centroid fan (`lib/surface_repair.py:fill_holes`).
pub fn fill_holes(
    points_in: &[[f64; 3]],
    faces_in: &[[usize; 3]],
    max_radius: f64,
) -> (Vec<[f64; 3]>, Vec<[usize; 3]>) {
    let mut edge_dir: HashMap<(usize, usize), Vec<(usize, usize)>> =
        HashMap::with_capacity(faces_in.len() * 2);
    for f in faces_in {
        for &(a, b) in &[(f[0], f[1]), (f[1], f[2]), (f[2], f[0])] {
            let key = if a < b { (a, b) } else { (b, a) };
            edge_dir.entry(key).or_default().push((a, b));
        }
    }
    let bdir: Vec<(usize, usize)> = edge_dir
        .values()
        .filter(|v| v.len() == 1)
        .map(|v| v[0])
        .collect();
    if bdir.is_empty() {
        return (points_in.to_vec(), faces_in.to_vec());
    }

    // Connected components of boundary edges
    let mut adj: HashMap<usize, Vec<usize>> = HashMap::new();
    for (ei, &(a, b)) in bdir.iter().enumerate() {
        adj.entry(a).or_default().push(ei);
        adj.entry(b).or_default().push(ei);
    }
    let mut visited_e = vec![false; bdir.len()];
    let mut loops: Vec<Vec<(usize, usize)>> = Vec::new();
    for start_e in 0..bdir.len() {
        if visited_e[start_e] {
            continue;
        }
        let mut comp = Vec::new();
        let mut q = VecDeque::new();
        visited_e[start_e] = true;
        q.push_back(start_e);
        while let Some(ei) = q.pop_front() {
            let (a, b) = bdir[ei];
            comp.push((a, b));
            for &v in &[a, b] {
                if let Some(nbs) = adj.get(&v) {
                    for &nei in nbs {
                        if !visited_e[nei] {
                            visited_e[nei] = true;
                            q.push_back(nei);
                        }
                    }
                }
            }
        }
        loops.push(comp);
    }

    let outer = loops
        .iter()
        .enumerate()
        .max_by(|(_, a), (_, b)| {
            let pa: f64 = a
                .iter()
                .map(|&(u, v)| norm(sub(points_in[u], points_in[v])))
                .sum();
            let pb: f64 = b
                .iter()
                .map(|&(u, v)| norm(sub(points_in[u], points_in[v])))
                .sum();
            pa.partial_cmp(&pb).unwrap_or(std::cmp::Ordering::Equal)
        })
        .map(|(i, _)| i)
        .unwrap_or(0);

    let mut points = points_in.to_vec();
    let mut faces = faces_in.to_vec();
    for (k, loop_edges) in loops.into_iter().enumerate() {
        if k == outer {
            continue;
        }
        let mut lverts: HashSet<usize> = HashSet::new();
        for &(a, b) in &loop_edges {
            lverts.insert(a);
            lverts.insert(b);
        }
        let mut centroid = [0.0f64; 3];
        for &v in &lverts {
            centroid = add(centroid, points[v]);
        }
        centroid = scale(centroid, 1.0 / lverts.len() as f64);
        let radius = lverts
            .iter()
            .map(|&v| norm(sub(points[v], centroid)))
            .fold(0.0f64, f64::max);
        if radius > max_radius {
            continue;
        }
        let c = points.len();
        points.push(centroid);
        for (a, b) in loop_edges {
            faces.push([b, a, c]);
        }
    }
    (points, faces)
}

/// Garland-Heckbert quadric error metric (QEM) edge-collapse decimation preserving boundary
/// topology and face orientation (`target_reduction = 0.75` keeps 25% of triangles).
pub fn decimate_mesh(
    points_in: &[[f64; 3]],
    faces_in: &[[usize; 3]],
    target_reduction: f64,
) -> (Vec<[f64; 3]>, Vec<[usize; 3]>) {
    let n_pts = points_in.len();
    let n_faces = faces_in.len();
    let target_faces =
        ((n_faces as f64) * (1.0 - target_reduction.clamp(0.0, 0.95))).round() as usize;
    if n_faces <= target_faces || target_faces < 4 {
        return (points_in.to_vec(), faces_in.to_vec());
    }

    // Symmetric 4x4 quadric stored as 10 upper-triangular entries:
    // [a00, a01, a02, a03, a11, a12, a13, a22, a23, a33]
    let mut q_mat = vec![[0.0f64; 10]; n_pts];
    let add_plane = |q: &mut [f64; 10], p: [f64; 4]| {
        q[0] += p[0] * p[0];
        q[1] += p[0] * p[1];
        q[2] += p[0] * p[2];
        q[3] += p[0] * p[3];
        q[4] += p[1] * p[1];
        q[5] += p[1] * p[2];
        q[6] += p[1] * p[3];
        q[7] += p[2] * p[2];
        q[8] += p[2] * p[3];
        q[9] += p[3] * p[3];
    };
    let eval_q = |q: &[f64; 10], v: [f64; 3]| -> f64 {
        let (x, y, z) = (v[0], v[1], v[2]);
        q[0] * x * x
            + 2.0 * q[1] * x * y
            + 2.0 * q[2] * x * z
            + 2.0 * q[3] * x
            + q[4] * y * y
            + 2.0 * q[5] * y * z
            + 2.0 * q[6] * y
            + q[7] * z * z
            + 2.0 * q[8] * z
            + q[9]
    };

    let mut edge_cnt: HashMap<(usize, usize), usize> = HashMap::with_capacity(n_faces * 2);
    for f in faces_in {
        let n = unit(cross(
            sub(points_in[f[1]], points_in[f[0]]),
            sub(points_in[f[2]], points_in[f[0]]),
        ));
        let d = -dot(n, points_in[f[0]]);
        let plane = [n[0], n[1], n[2], d];
        for &v in f {
            add_plane(&mut q_mat[v], plane);
        }
        for &(a, b) in &[(f[0], f[1]), (f[1], f[2]), (f[2], f[0])] {
            let key = if a < b { (a, b) } else { (b, a) };
            *edge_cnt.entry(key).or_insert(0) += 1;
        }
    }

    let mut is_boundary = vec![false; n_pts];
    for (&(a, b), &cnt) in &edge_cnt {
        if cnt == 1 {
            is_boundary[a] = true;
            is_boundary[b] = true;
        }
    }

    let mut points = points_in.to_vec();
    let mut faces = faces_in.to_vec();
    let mut face_alive = vec![true; n_faces];
    let mut v_faces: Vec<Vec<usize>> = vec![Vec::new(); n_pts];
    for (fi, f) in faces.iter().enumerate() {
        for &v in f {
            v_faces[v].push(fi);
        }
    }
    let mut v_version = vec![0u32; n_pts];
    let mut v_alive = vec![true; n_pts];

    #[derive(Clone, Copy)]
    struct EdgeCand {
        cost: f64,
        a: usize,
        b: usize,
        va: u32,
        vb: u32,
        pos: [f64; 3],
    }
    impl PartialEq for EdgeCand {
        fn eq(&self, other: &Self) -> bool {
            self.cost == other.cost
        }
    }
    impl Eq for EdgeCand {}
    impl PartialOrd for EdgeCand {
        fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
            Some(self.cmp(other))
        }
    }
    impl Ord for EdgeCand {
        fn cmp(&self, other: &Self) -> std::cmp::Ordering {
            // Min-heap by cost
            other
                .cost
                .partial_cmp(&self.cost)
                .unwrap_or(std::cmp::Ordering::Equal)
        }
    }

    let make_cand = |a: usize,
                     b: usize,
                     pts: &[[f64; 3]],
                     qm: &[[f64; 10]],
                     bnd: &[bool],
                     ver: &[u32]|
     -> Option<EdgeCand> {
        // Don't collapse boundary into interior (or collapse two non-adjacent boundary edges)
        if bnd[a] && bnd[b] {
            // Allow boundary-to-boundary collapse at midpoint with moderate weight so boundary smooths cleanly
        }
        let mut q = [0.0f64; 10];
        for k in 0..10 {
            q[k] = qm[a][k] + qm[b][k];
        }
        let pos = if bnd[a] && !bnd[b] {
            pts[a]
        } else if bnd[b] && !bnd[a] {
            pts[b]
        } else {
            let mid = scale(add(pts[a], pts[b]), 0.5);
            let ca = eval_q(&q, pts[a]);
            let cb = eval_q(&q, pts[b]);
            let cm = eval_q(&q, mid);
            if cm <= ca && cm <= cb {
                mid
            } else if ca <= cb {
                pts[a]
            } else {
                pts[b]
            }
        };
        let mut cost = eval_q(&q, pos).max(0.0);
        if bnd[a] || bnd[b] {
            // Penalize boundary collapses slightly to keep the outer silhouette crisp
            let elen = norm(sub(pts[a], pts[b]));
            cost += 0.25 * elen * elen;
        }
        Some(EdgeCand {
            cost,
            a,
            b,
            va: ver[a],
            vb: ver[b],
            pos,
        })
    };

    let mut heap = BinaryHeap::with_capacity(edge_cnt.len());
    for &(a, b) in edge_cnt.keys() {
        if let Some(c) = make_cand(a, b, &points, &q_mat, &is_boundary, &v_version) {
            heap.push(c);
        }
    }

    let mut alive_faces = n_faces;
    while alive_faces > target_faces {
        let Some(cand) = heap.pop() else {
            break;
        };
        let (a, b) = (cand.a, cand.b);
        if !v_alive[a] || !v_alive[b] || v_version[a] != cand.va || v_version[b] != cand.vb {
            continue;
        }
        // Check link condition: shared neighbors of a and b must equal the number of faces sharing edge (a,b)
        let mut nbs_a = HashSet::new();
        let mut shared_faces = 0usize;
        for &fi in &v_faces[a] {
            if !face_alive[fi] {
                continue;
            }
            let f = faces[fi];
            if f.contains(&b) {
                shared_faces += 1;
            }
            for &u in &f {
                if u != a {
                    nbs_a.insert(u);
                }
            }
        }
        if shared_faces == 0 || shared_faces > 2 {
            continue;
        }
        if is_boundary[a] && is_boundary[b] && shared_faces != 1 {
            // Edge between two boundary vertices is a chord, not a boundary edge — don't collapse it
            continue;
        }
        let mut common_nbs = 0usize;
        for &fi in &v_faces[b] {
            if !face_alive[fi] {
                continue;
            }
            for &u in &faces[fi] {
                if u != b && u != a && nbs_a.contains(&u) {
                    common_nbs += 1;
                }
            }
        }
        // Each common neighbor appears twice in b's faces (or once if boundary); compute exact set size
        let mut nbs_b = HashSet::new();
        for &fi in &v_faces[b] {
            if !face_alive[fi] {
                continue;
            }
            for &u in &faces[fi] {
                if u != b && u != a {
                    nbs_b.insert(u);
                }
            }
        }
        let exact_common = nbs_b.iter().filter(|u| nbs_a.contains(u)).count();
        let _ = common_nbs;
        if exact_common != shared_faces {
            continue;
        }

        // Check no face flips when moving a & b to cand.pos
        let mut flips = false;
        for &fi in v_faces[a].iter().chain(&v_faces[b]) {
            if !face_alive[fi] {
                continue;
            }
            let f = faces[fi];
            if f.contains(&a) && f.contains(&b) {
                continue;
            }
            let old_n = cross(
                sub(points[f[1]], points[f[0]]),
                sub(points[f[2]], points[f[0]]),
            );
            let p0 = if f[0] == a || f[0] == b {
                cand.pos
            } else {
                points[f[0]]
            };
            let p1 = if f[1] == a || f[1] == b {
                cand.pos
            } else {
                points[f[1]]
            };
            let p2 = if f[2] == a || f[2] == b {
                cand.pos
            } else {
                points[f[2]]
            };
            let new_n = cross(sub(p1, p0), sub(p2, p0));
            if dot(old_n, new_n) <= 0.0 {
                flips = true;
                break;
            }
        }
        if flips {
            continue;
        }

        // Collapse b into a
        points[a] = cand.pos;
        let qb = q_mat[b];
        for (qa, &qbk) in q_mat[a].iter_mut().zip(&qb) {
            *qa += qbk;
        }
        is_boundary[a] = is_boundary[a] || is_boundary[b];
        v_alive[b] = false;
        v_version[a] = v_version[a].wrapping_add(1);

        let b_faces = std::mem::take(&mut v_faces[b]);
        for fi in b_faces {
            if !face_alive[fi] {
                continue;
            }
            if faces[fi].contains(&a) {
                face_alive[fi] = false;
                alive_faces -= 1;
            } else {
                for slot in &mut faces[fi] {
                    if *slot == b {
                        *slot = a;
                    }
                }
                v_faces[a].push(fi);
            }
        }
        v_faces[a].retain(|&fi| face_alive[fi]);

        // Re-enqueue incident edges of a
        let mut new_nbs = HashSet::new();
        for &fi in &v_faces[a] {
            for &u in &faces[fi] {
                if u != a && v_alive[u] {
                    new_nbs.insert(u);
                }
            }
        }
        for u in new_nbs {
            if let Some(c) = make_cand(a, u, &points, &q_mat, &is_boundary, &v_version) {
                heap.push(c);
            }
        }
    }

    let kept_faces: Vec<[usize; 3]> = faces
        .into_iter()
        .enumerate()
        .filter(|&(i, _)| face_alive[i])
        .map(|(_, f)| f)
        .collect();
    compact_mesh(&points, &kept_faces)
}

fn tri_min_angle_deg(a: [f64; 3], b: [f64; 3], c: [f64; 3]) -> f64 {
    let ang = |p: [f64; 3], q: [f64; 3], r: [f64; 3]| -> f64 {
        let u = unit(sub(q, p));
        let v = unit(sub(r, p));
        dot(u, v).clamp(-1.0, 1.0).acos().to_degrees()
    };
    ang(a, b, c).min(ang(b, c, a)).min(ang(c, a, b))
}

/// Closest point on triangle (a, b, c) to query point p (Ericson, Real-Time Collision Detection).
pub fn closest_point_on_triangle(p: [f64; 3], a: [f64; 3], b: [f64; 3], c: [f64; 3]) -> [f64; 3] {
    let ab = sub(b, a);
    let ac = sub(c, a);
    let ap = sub(p, a);
    let d1 = dot(ab, ap);
    let d2 = dot(ac, ap);
    if d1 <= 0.0 && d2 <= 0.0 {
        return a;
    }
    let bp = sub(p, b);
    let d3 = dot(ab, bp);
    let d4 = dot(ac, bp);
    if d3 >= 0.0 && d4 <= d3 {
        return b;
    }
    let vc = d1 * d4 - d3 * d2;
    if vc <= 0.0 && d1 >= 0.0 && d3 <= 0.0 {
        let v = d1 / (d1 - d3);
        return add(a, scale(ab, v));
    }
    let cp = sub(p, c);
    let d5 = dot(ab, cp);
    let d6 = dot(ac, cp);
    if d6 >= 0.0 && d5 <= d6 {
        return c;
    }
    let vb = d5 * d2 - d1 * d6;
    if vb <= 0.0 && d2 >= 0.0 && d6 <= 0.0 {
        let w = d2 / (d2 - d6);
        return add(a, scale(ac, w));
    }
    let va = d3 * d6 - d5 * d4;
    if va <= 0.0 && (d4 - d3) >= 0.0 && (d5 - d6) >= 0.0 {
        let w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
        return add(b, scale(sub(c, b), w));
    }
    let denom = va + vb + vc;
    if denom.abs() < 1e-30 {
        return a;
    }
    let v = vb / denom;
    let w = vc / denom;
    add(add(a, scale(ab, v)), scale(ac, w))
}

type EdgeIncidence = HashMap<(usize, usize), Vec<(usize, usize, usize, usize)>>;

/// Flip interior edges that raise minimum triangle angle (and remove boundary chords),
/// matching `lib/surface_quality.py:flip_edges`.
fn flip_edges(points: &[[f64; 3]], faces: &mut [[usize; 3]], max_flip_dist: f64) {
    let n_pts = points.len();
    for _pass in 0..20 {
        let mut edge_inc: EdgeIncidence = HashMap::with_capacity(faces.len() * 2);
        for (fi, f) in faces.iter().enumerate() {
            for k in 0..3 {
                let a = f[k];
                let b = f[(k + 1) % 3];
                let opp = f[(k + 2) % 3];
                let key = if a < b { (a, b) } else { (b, a) };
                edge_inc.entry(key).or_default().push((fi, a, b, opp));
            }
        }
        let mut boundary = vec![false; n_pts];
        let mut degree = vec![0usize; n_pts];
        for (&(u, v), inc) in &edge_inc {
            degree[u] += 1;
            degree[v] += 1;
            if inc.len() == 1 {
                boundary[u] = true;
                boundary[v] = true;
            }
        }
        let mut existing: HashSet<(usize, usize)> = edge_inc.keys().copied().collect();
        let mut candidates: Vec<(f64, usize, usize, usize, usize, usize, usize)> = Vec::new();

        for inc in edge_inc.values() {
            if inc.len() != 2 {
                continue;
            }
            let (f1, a, b, c) = inc[0];
            let (f2, a2, b2, d) = inc[1];
            if a2 != b || b2 != a {
                continue; // inconsistent winding
            }
            if boundary[c] && boundary[d] {
                continue; // would create boundary chord
            }
            let min_deg_a = if boundary[a] { 2 } else { 3 };
            let min_deg_b = if boundary[b] { 2 } else { 3 };
            if degree[a] <= min_deg_a || degree[b] <= min_deg_b {
                continue;
            }
            let (pa, pb, pc, pd) = (points[a], points[b], points[c], points[d]);
            let before = tri_min_angle_deg(pa, pb, pc).min(tri_min_angle_deg(pb, pa, pd));
            let after = tri_min_angle_deg(pa, pd, pc).min(tri_min_angle_deg(pb, pc, pd));
            let is_chord = boundary[a] && boundary[b];
            let gain = after - before;
            if is_chord {
                if after < 10.0 {
                    continue;
                }
            } else if gain < 1.0 {
                continue;
            }
            let n_old = add(
                cross(sub(pb, pa), sub(pc, pa)),
                cross(sub(pa, pb), sub(pd, pb)),
            );
            let n1 = unit(cross(sub(pd, pa), sub(pc, pa)));
            let n2 = unit(cross(sub(pc, pb), sub(pd, pb)));
            if dot(n1, n_old) <= 0.0 || dot(n2, n_old) <= 0.0 {
                continue;
            }
            let cr = cross(sub(pb, pa), sub(pd, pc));
            let dist = dot(cr, sub(pc, pa)).abs() / (norm(cr) + 1e-30);
            if dist > max_flip_dist {
                continue;
            }
            let prio = if is_chord { f64::INFINITY } else { gain };
            candidates.push((prio, f1, f2, a, b, c, d));
        }
        if candidates.is_empty() {
            break;
        }
        candidates.sort_by(|x, y| y.0.partial_cmp(&x.0).unwrap_or(std::cmp::Ordering::Equal));
        let mut touched = vec![false; faces.len()];
        let mut flipped = 0usize;
        for (_, f1, f2, a, b, c, d) in candidates {
            if touched[f1] || touched[f2] {
                continue;
            }
            let new_key = if c < d { (c, d) } else { (d, c) };
            if existing.contains(&new_key) {
                continue;
            }
            faces[f1] = [a, d, c];
            faces[f2] = [b, c, d];
            touched[f1] = true;
            touched[f2] = true;
            existing.insert(new_key);
            flipped += 1;
        }
        if flipped == 0 {
            break;
        }
    }
}

/// Split remaining boundary chords at their midpoint (`lib/surface_quality.py:split_boundary_chords`).
fn split_boundary_chords(points: &mut Vec<[f64; 3]>, faces: &mut Vec<[usize; 3]>) {
    for _pass in 0..10 {
        let mut edge_inc: EdgeIncidence = HashMap::with_capacity(faces.len() * 2);
        for (fi, f) in faces.iter().enumerate() {
            for k in 0..3 {
                let a = f[k];
                let b = f[(k + 1) % 3];
                let opp = f[(k + 2) % 3];
                let key = if a < b { (a, b) } else { (b, a) };
                edge_inc.entry(key).or_default().push((fi, a, b, opp));
            }
        }
        let mut boundary = vec![false; points.len()];
        for (&(u, v), inc) in &edge_inc {
            if inc.len() == 1 {
                boundary[u] = true;
                boundary[v] = true;
            }
        }
        let mut touched = vec![false; faces.len()];
        let mut splits = 0usize;
        let mut extra = Vec::new();
        for (&(u, v), inc) in &edge_inc {
            if inc.len() != 2 || !boundary[u] || !boundary[v] {
                continue;
            }
            let (f1, a, b, c) = inc[0];
            let (f2, _, _, d) = inc[1];
            if touched[f1] || touched[f2] {
                continue;
            }
            let m = points.len();
            points.push(scale(add(points[a], points[b]), 0.5));
            faces[f1] = [a, m, c];
            faces[f2] = [b, m, d];
            extra.push([m, b, c]);
            extra.push([m, a, d]);
            touched[f1] = true;
            touched[f2] = true;
            splits += 1;
        }
        faces.extend(extra);
        if splits == 0 {
            break;
        }
    }
}

/// Repair holes, decimate (0.75), repair, and improve triangle quality (`repair_native_mesh.py` + `improve_native_mesh_quality.py`).
pub fn repair_decimate_and_improve(
    mesh: &SurfaceMesh,
    voxel_size_mm: f64,
    hole_fill_radius_vox: f64,
    decimate_reduction: f64,
    improve: bool,
) -> SurfaceMesh {
    let (pts, faces) = repair_mesh(&mesh.points, &mesh.faces);
    let (pts, faces) = fill_holes(&pts, &faces, hole_fill_radius_vox * voxel_size_mm);
    let (pts, faces) = repair_mesh(&pts, &faces);
    let (pts, faces) = decimate_mesh(&pts, &faces, decimate_reduction);
    let (mut pts, mut faces) = repair_mesh(&pts, &faces);

    if improve && !faces.is_empty() {
        let mut elens: Vec<f64> = faces
            .iter()
            .flat_map(|f| {
                [
                    norm(sub(pts[f[1]], pts[f[0]])),
                    norm(sub(pts[f[2]], pts[f[1]])),
                    norm(sub(pts[f[0]], pts[f[2]])),
                ]
            })
            .collect();
        elens.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let median_edge = elens[elens.len() / 2];
        let max_flip_dist = 0.1 * median_edge;

        flip_edges(&pts, &mut faces, max_flip_dist);
        split_boundary_chords(&mut pts, &mut faces);

        // Reference triangles for tangential relaxation projection (using uniform 3D spatial hash)
        let ref_pts = pts.clone();
        let ref_faces = faces.clone();
        let cell_size = (median_edge * 2.0).max(0.2);
        let mut grid: HashMap<(i32, i32, i32), Vec<usize>> = HashMap::new();
        for (fi, f) in ref_faces.iter().enumerate() {
            let c = scale(
                add(add(ref_pts[f[0]], ref_pts[f[1]]), ref_pts[f[2]]),
                1.0 / 3.0,
            );
            let key = (
                (c[0] / cell_size).floor() as i32,
                (c[1] / cell_size).floor() as i32,
                (c[2] / cell_size).floor() as i32,
            );
            grid.entry(key).or_default().push(fi);
        }

        let project = |p: [f64; 3]| -> [f64; 3] {
            let cx = (p[0] / cell_size).floor() as i32;
            let cy = (p[1] / cell_size).floor() as i32;
            let cz = (p[2] / cell_size).floor() as i32;
            let mut best_q = p;
            let mut best_d2 = f64::INFINITY;
            for dz in -1..=1 {
                for dy in -1..=1 {
                    for dx in -1..=1 {
                        if let Some(bucket) = grid.get(&(cx + dx, cy + dy, cz + dz)) {
                            for &fi in bucket {
                                let f = ref_faces[fi];
                                let q = closest_point_on_triangle(
                                    p,
                                    ref_pts[f[0]],
                                    ref_pts[f[1]],
                                    ref_pts[f[2]],
                                );
                                let d = sub(q, p);
                                let d2 = dot(d, d);
                                if d2 < best_d2 {
                                    best_d2 = d2;
                                    best_q = q;
                                }
                            }
                        }
                    }
                }
            }
            best_q
        };

        for _round in 0..3 {
            flip_edges(&pts, &mut faces, max_flip_dist);
            // Tangential relaxation (3 iterations, step 0.5)
            let bverts = crate::laplace::find_boundary_vertices(&faces);
            let mut is_bnd = vec![false; pts.len()];
            for v in bverts {
                is_bnd[v] = true;
            }
            for _it in 0..3 {
                let mut fn_old = Vec::with_capacity(faces.len());
                let mut f_min_ang = Vec::with_capacity(faces.len());
                let mut weight_sum = vec![0.0f64; pts.len()];
                let mut target = vec![[0.0f64; 3]; pts.len()];
                let mut vnorm = vec![[0.0f64; 3]; pts.len()];
                for f in &faces {
                    let n = cross(sub(pts[f[1]], pts[f[0]]), sub(pts[f[2]], pts[f[0]]));
                    let area = 0.5 * norm(n);
                    let cen = scale(add(add(pts[f[0]], pts[f[1]]), pts[f[2]]), 1.0 / 3.0);
                    fn_old.push(n);
                    f_min_ang.push(tri_min_angle_deg(pts[f[0]], pts[f[1]], pts[f[2]]).min(5.0));
                    for &v in f {
                        weight_sum[v] += area;
                        target[v] = add(target[v], scale(cen, area));
                        vnorm[v] = add(vnorm[v], n);
                    }
                }
                let mut new_pts = pts.clone();
                for v in 0..pts.len() {
                    if is_bnd[v] || weight_sum[v] <= 1e-30 {
                        continue;
                    }
                    let tgt = scale(target[v], 1.0 / weight_sum[v]);
                    let vn = unit(vnorm[v]);
                    let mut mv = sub(tgt, pts[v]);
                    mv = sub(mv, scale(vn, dot(mv, vn)));
                    new_pts[v] = project(add(pts[v], scale(mv, 0.5)));
                }
                // Roll back vertices of any flipped or worsened sliver faces
                loop {
                    let mut reverted = false;
                    for (fi, f) in faces.iter().enumerate() {
                        let moved = f.iter().any(|&v| new_pts[v] != pts[v]);
                        if !moved {
                            continue;
                        }
                        let nn = cross(
                            sub(new_pts[f[1]], new_pts[f[0]]),
                            sub(new_pts[f[2]], new_pts[f[0]]),
                        );
                        let min_a = tri_min_angle_deg(new_pts[f[0]], new_pts[f[1]], new_pts[f[2]]);
                        if dot(nn, fn_old[fi]) <= 0.0 || min_a < f_min_ang[fi] {
                            for &v in f {
                                new_pts[v] = pts[v];
                            }
                            reverted = true;
                        }
                    }
                    if !reverted {
                        break;
                    }
                }
                pts = new_pts;
            }
        }
        flip_edges(&pts, &mut faces, max_flip_dist);
    } else {
        split_boundary_chords(&mut pts, &mut faces);
    }

    SurfaceMesh {
        points: pts,
        faces,
        metadata: mesh.metadata.clone(),
    }
}
