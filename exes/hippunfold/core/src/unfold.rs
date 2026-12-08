use crate::gifti::SurfaceMesh;
use std::collections::HashSet;

/// Rewrite native midthickness vertices to flat unfolded coordinates (`rewrite_vertices_to_flat.py`).
/// For hipp: extent = [20, 40, 2.5], origin = [200, 0, 0], z_level = 1.25 (midthickness) / 0 (inner) / 2.5 (outer).
/// For dentate: extent = [5, 40, 2.5], origin = [200, 0, 0].
pub fn rewrite_vertices_to_flat(
    mesh: &SurfaceMesh,
    coords_ap: &[f32],
    coords_pd: &[f32],
    is_left: bool,
    is_dentate: bool,
    z_level: f64,
) -> SurfaceMesh {
    let extent_x = if is_dentate { 5.0 } else { 20.0 };
    let extent_y = 40.0;
    let origin_x = 200.0;
    let origin_y = 0.0;
    let pd_flip = if is_left { -1.0 } else { 1.0 };

    let mut points = Vec::with_capacity(mesh.points.len());
    for i in 0..mesh.points.len() {
        let ap = coords_ap[i] as f64;
        let pd = coords_pd[i] as f64;
        let x = pd_flip * (pd * extent_x - origin_x);
        let y = ap * (-extent_y) - origin_y;
        points.push([x, y, z_level]);
    }
    SurfaceMesh {
        points,
        faces: mesh.faces.clone(),
        metadata: mesh.metadata.clone(),
    }
}

/// Set uniform Z coordinate for unfolded inner (0.0) or outer (2.5) surface (`set_surface_z_level.py`).
pub fn set_surface_z_level(mesh: &SurfaceMesh, z_level: f64) -> SurfaceMesh {
    let mut out = mesh.clone();
    for p in &mut out.points {
        p[2] = z_level;
    }
    out
}

/// Flip triangle normals (`wb_command -surface-flip-normals`).
pub fn flip_normals(mesh: &SurfaceMesh) -> SurfaceMesh {
    let mut out = mesh.clone();
    for f in &mut out.faces {
        f.swap(0, 2);
    }
    out
}

/// Uniform-weight Laplacian surface smoothing (`wb_command -surface-smoothing strength iterations`).
pub fn surface_smoothing(mesh: &SurfaceMesh, strength: f64, iterations: usize) -> SurfaceMesh {
    let n = mesh.points.len();
    let mut adj: Vec<Vec<usize>> = vec![Vec::new(); n];
    for f in &mesh.faces {
        for &(a, b) in &[(f[0], f[1]), (f[1], f[2]), (f[2], f[0])] {
            adj[a].push(b);
            adj[b].push(a);
        }
    }
    for list in &mut adj {
        list.sort_unstable();
        list.dedup();
    }
    let mut pts = mesh.points.clone();
    let mut next = vec![[0.0; 3]; n];
    let s = strength.clamp(0.0, 1.0);
    for _ in 0..iterations {
        for i in 0..n {
            if adj[i].is_empty() {
                next[i] = pts[i];
                continue;
            }
            let mut avg = [0.0f64; 3];
            for &nb in &adj[i] {
                avg[0] += pts[nb][0];
                avg[1] += pts[nb][1];
                avg[2] += pts[nb][2];
            }
            let inv = 1.0 / adj[i].len() as f64;
            next[i] = [
                pts[i][0] * (1.0 - s) + avg[0] * inv * s,
                pts[i][1] * (1.0 - s) + avg[1] * inv * s,
                pts[i][2] * (1.0 - s) + avg[2] * inv * s,
            ];
        }
        std::mem::swap(&mut pts, &mut next);
    }
    SurfaceMesh {
        points: pts,
        faces: mesh.faces.clone(),
        metadata: mesh.metadata.clone(),
    }
}

/// Spring-model relaxation of unfolded 2D mesh toward native edge lengths (`space_unfold_vertices.py`).
pub fn space_unfold_vertices(
    unfolded: &SurfaceMesh,
    native: &SurfaceMesh,
    step_size: f64,
    max_iterations: usize,
) -> SurfaceMesh {
    let n = unfolded.points.len();
    let mut edge_set: HashSet<(usize, usize)> = HashSet::with_capacity(unfolded.faces.len() * 2);
    for f in &unfolded.faces {
        for &(a, b) in &[(f[0], f[1]), (f[1], f[2]), (f[2], f[0])] {
            edge_set.insert(if a < b { (a, b) } else { (b, a) });
        }
    }
    let edges: Vec<(usize, usize, f64)> = edge_set
        .into_iter()
        .map(|(a, b)| {
            let dx = native.points[b][0] - native.points[a][0];
            let dy = native.points[b][1] - native.points[a][1];
            let dz = native.points[b][2] - native.points[a][2];
            (a, b, (dx * dx + dy * dy + dz * dz).sqrt())
        })
        .collect();

    let mut pts = unfolded.points.clone();
    let mut disp = vec![[0.0f64; 3]; n];
    for iter in 0..max_iterations {
        disp.fill([0.0, 0.0, 0.0]);
        for &(a, b, target_len) in &edges {
            let dx = pts[b][0] - pts[a][0];
            let dy = pts[b][1] - pts[a][1];
            let dz = pts[b][2] - pts[a][2];
            let len = (dx * dx + dy * dy + dz * dz).sqrt();
            if len > 1e-6 {
                let f = step_size * (target_len - len) / len;
                let fx = f * dx;
                let fy = f * dy;
                let fz = f * dz;
                disp[a][0] -= fx;
                disp[a][1] -= fy;
                disp[a][2] -= fz;
                disp[b][0] += fx;
                disp[b][1] += fy;
                disp[b][2] += fz;
            }
        }
        let mut abs_sum = 0.0;
        for i in 0..n {
            pts[i][0] += disp[i][0];
            pts[i][1] += disp[i][1];
            pts[i][2] += disp[i][2];
            if iter % 100 == 0 {
                abs_sum += disp[i][0].abs() + disp[i][1].abs() + disp[i][2].abs();
            }
        }
        if iter % 100 == 0 && abs_sum / ((3 * n.max(1)) as f64) < 1e-6 {
            break;
        }
    }
    SurfaceMesh {
        points: pts,
        faces: unfolded.faces.clone(),
        metadata: unfolded.metadata.clone(),
    }
}
