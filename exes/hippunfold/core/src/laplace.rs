use std::collections::{HashMap, HashSet, VecDeque};

/// CSR sparse symmetric positive definite matrix for surface PDE solves (Laplace-Beltrami & heat flow).
#[derive(Clone, Debug)]
pub struct CsrMatrix {
    pub n: usize,
    pub indptr: Vec<usize>,
    pub indices: Vec<usize>,
    pub data: Vec<f64>,
}

impl CsrMatrix {
    pub fn from_triplets(n: usize, triplets: &[(usize, usize, f64)]) -> Self {
        let mut rows: Vec<Vec<(usize, f64)>> = vec![Vec::new(); n];
        for &(r, c, v) in triplets {
            if r < n && c < n {
                rows[r].push((c, v));
            }
        }
        let mut indptr = Vec::with_capacity(n + 1);
        let mut indices = Vec::new();
        let mut data = Vec::new();
        indptr.push(0);
        for row in &mut rows {
            row.sort_unstable_by_key(|&(c, _)| c);
            let mut prev_c: Option<usize> = None;
            for &(c, v) in row.iter() {
                if prev_c == Some(c) {
                    if let Some(last) = data.last_mut() {
                        *last += v;
                    }
                } else {
                    indices.push(c);
                    data.push(v);
                    prev_c = Some(c);
                }
            }
            indptr.push(indices.len());
        }
        Self {
            n,
            indptr,
            indices,
            data,
        }
    }

    pub fn matvec(&self, x: &[f64], y: &mut [f64]) {
        for (r, slot) in y.iter_mut().enumerate().take(self.n) {
            let mut acc = 0.0;
            for idx in self.indptr[r]..self.indptr[r + 1] {
                acc += self.data[idx] * x[self.indices[idx]];
            }
            *slot = acc;
        }
    }

    pub fn diag(&self) -> Vec<f64> {
        let mut d = vec![0.0; self.n];
        for (r, slot) in d.iter_mut().enumerate().take(self.n) {
            for idx in self.indptr[r]..self.indptr[r + 1] {
                if self.indices[idx] == r {
                    *slot = self.data[idx];
                    break;
                }
            }
        }
        d
    }
}

#[derive(Clone, Debug)]
pub struct CgResult {
    pub x: Vec<f64>,
    pub iterations: usize,
    pub converged: bool,
    pub rel_residual: f64,
}

/// Jacobi-preconditioned Conjugate Gradient solver for SPD sparse systems Ax = b.
pub fn solve_cg_spd_status(a: &CsrMatrix, b: &[f64], tol: f64, max_iter: usize) -> CgResult {
    let n = a.n;
    if n == 0 {
        return CgResult {
            x: Vec::new(),
            iterations: 0,
            converged: true,
            rel_residual: 0.0,
        };
    }
    let diag = a.diag();
    let inv_d: Vec<f64> = diag
        .iter()
        .map(|&d| if d.abs() > 1e-18 { 1.0 / d } else { 1.0 })
        .collect();

    let b_norm = b.iter().map(|v| v * v).sum::<f64>().sqrt();
    if b_norm < 1e-18 {
        return CgResult {
            x: vec![0.0; n],
            iterations: 0,
            converged: true,
            rel_residual: 0.0,
        };
    }

    let mut x = vec![0.0; n];
    let mut r = b.to_vec();
    let mut z: Vec<f64> = r.iter().zip(&inv_d).map(|(&ri, &di)| ri * di).collect();
    let mut p = z.clone();
    let mut ap = vec![0.0; n];
    let mut rz_old: f64 = r.iter().zip(&z).map(|(a, b)| a * b).sum();
    let mut iterations = 0usize;
    let mut converged = false;
    let mut rel_residual = 1.0f64;

    for iter in 0..max_iter {
        iterations = iter + 1;
        a.matvec(&p, &mut ap);
        let pap: f64 = p.iter().zip(&ap).map(|(a, b)| a * b).sum();
        if pap <= 1e-30 {
            break;
        }
        let alpha = rz_old / pap;
        let mut r_norm2 = 0.0;
        for i in 0..n {
            x[i] += alpha * p[i];
            r[i] -= alpha * ap[i];
            r_norm2 += r[i] * r[i];
        }
        rel_residual = r_norm2.sqrt() / b_norm;
        if rel_residual <= tol {
            converged = true;
            break;
        }
        let mut rz_new = 0.0;
        for i in 0..n {
            z[i] = r[i] * inv_d[i];
            rz_new += r[i] * z[i];
        }
        if rz_old.abs() <= 1e-30 {
            break;
        }
        let beta = rz_new / rz_old;
        for i in 0..n {
            p[i] = z[i] + beta * p[i];
        }
        rz_old = rz_new;
    }
    CgResult {
        x,
        iterations,
        converged,
        rel_residual,
    }
}

pub fn solve_cg_spd(a: &CsrMatrix, b: &[f64], tol: f64, max_iter: usize) -> Vec<f64> {
    solve_cg_spd_status(a, b, tol, max_iter).x
}

/// Cotangent Laplacian stiffness matrix with optional negative edge weight clamping (`laplace_beltrami.py` & `gyrification.py`).
pub fn cotangent_laplacian(
    points: &[[f64; 3]],
    faces: &[[usize; 3]],
    clamp_negative: bool,
) -> CsrMatrix {
    let n = points.len();
    let mut edge_weights: HashMap<(usize, usize), f64> = HashMap::with_capacity(faces.len() * 3);
    for f in faces {
        for k in 0..3 {
            let i = f[(k + 1) % 3];
            let j = f[(k + 2) % 3];
            let o = f[k];
            let u = [
                points[i][0] - points[o][0],
                points[i][1] - points[o][1],
                points[i][2] - points[o][2],
            ];
            let w = [
                points[j][0] - points[o][0],
                points[j][1] - points[o][1],
                points[j][2] - points[o][2],
            ];
            let cx = u[1] * w[2] - u[2] * w[1];
            let cy = u[2] * w[0] - u[0] * w[2];
            let cz = u[0] * w[1] - u[1] * w[0];
            let cross = (cx * cx + cy * cy + cz * cz).sqrt();
            if cross > 1e-12 {
                let cot = (u[0] * w[0] + u[1] * w[1] + u[2] * w[2]) / cross;
                let key = if i < j { (i, j) } else { (j, i) };
                *edge_weights.entry(key).or_insert(0.0) += 0.5 * cot;
            }
        }
    }

    let mut diag = vec![0.0f64; n];
    let mut triplets = Vec::with_capacity(edge_weights.len() * 2 + n);
    for ((i, j), mut w) in edge_weights {
        if clamp_negative && w < 0.0 {
            w = 0.0;
        }
        if w != 0.0 {
            triplets.push((i, j, -w));
            triplets.push((j, i, -w));
            diag[i] += w;
            diag[j] += w;
        }
    }
    for (i, &d) in diag.iter().enumerate() {
        triplets.push((i, i, d.max(1e-12)));
    }
    CsrMatrix::from_triplets(n, &triplets)
}

/// Find all boundary vertices (vertices incident to an edge shared by exactly 1 face).
pub fn find_boundary_vertices(faces: &[[usize; 3]]) -> Vec<usize> {
    let mut edge_count: HashMap<(usize, usize), usize> = HashMap::with_capacity(faces.len() * 2);
    for f in faces {
        for &(a, b) in &[(f[0], f[1]), (f[1], f[2]), (f[2], f[0])] {
            let key = if a < b { (a, b) } else { (b, a) };
            *edge_count.entry(key).or_insert(0) += 1;
        }
    }
    let mut set = HashSet::new();
    for ((a, b), cnt) in edge_count {
        if cnt == 1 {
            set.insert(a);
            set.insert(b);
        }
    }
    let mut out: Vec<usize> = set.into_iter().collect();
    out.sort_unstable();
    out
}

/// Extract the largest outer boundary loop oriented along face winding (`lib/surface.py:get_boundary_loop`).
pub fn get_boundary_loop(
    faces: &[[usize; 3]],
    boundary_set: &HashSet<usize>,
) -> Result<Vec<usize>, String> {
    let mut edge_count: HashMap<(usize, usize), usize> = HashMap::with_capacity(faces.len() * 2);
    let mut directed: HashSet<(usize, usize)> = HashSet::with_capacity(faces.len() * 3);
    for f in faces {
        for &(a, b) in &[(f[0], f[1]), (f[1], f[2]), (f[2], f[0])] {
            directed.insert((a, b));
            let key = if a < b { (a, b) } else { (b, a) };
            *edge_count.entry(key).or_insert(0) += 1;
        }
    }
    let mut adj: HashMap<usize, Vec<usize>> = HashMap::new();
    for ((a, b), cnt) in edge_count {
        if cnt == 1 && boundary_set.contains(&a) && boundary_set.contains(&b) {
            adj.entry(a).or_default().push(b);
            adj.entry(b).or_default().push(a);
        }
    }
    if adj.is_empty() {
        return Err("No boundary edges found among boundary vertices".to_string());
    }
    // Extract connected components of boundary edges and trace cycles, keeping the longest.
    let mut visited: HashSet<usize> = HashSet::new();
    let mut best_loop: Vec<usize> = Vec::new();
    let mut nodes: Vec<usize> = adj.keys().copied().collect();
    nodes.sort_unstable();

    for start in nodes {
        if visited.contains(&start) {
            continue;
        }
        // BFS component
        let mut comp = Vec::new();
        let mut q = VecDeque::new();
        visited.insert(start);
        q.push_back(start);
        while let Some(u) = q.pop_front() {
            comp.push(u);
            if let Some(nbs) = adj.get(&u) {
                for &v in nbs {
                    if visited.insert(v) {
                        q.push_back(v);
                    }
                }
            }
        }
        // Trace simple cycle (manifold boundary has degree 2 everywhere; handle branch gracefully)
        let mut cycle = Vec::with_capacity(comp.len());
        let mut cur = comp[0];
        let mut prev = usize::MAX;
        let mut in_cycle = HashSet::new();
        loop {
            cycle.push(cur);
            in_cycle.insert(cur);
            let nbs = &adj[&cur];
            // Prefer following face winding first
            let next = nbs
                .iter()
                .copied()
                .find(|&v| v != prev && !in_cycle.contains(&v) && directed.contains(&(cur, v)))
                .or_else(|| {
                    nbs.iter()
                        .copied()
                        .find(|&v| v != prev && !in_cycle.contains(&v))
                });
            match next {
                Some(v) => {
                    prev = cur;
                    cur = v;
                }
                None => break,
            }
        }
        if cycle.len() > best_loop.len() {
            best_loop = cycle;
        }
    }

    if best_loop.len() >= 2 && !directed.contains(&(best_loop[0], best_loop[1])) {
        best_loop.reverse();
    }
    Ok(best_loop)
}

fn fit_cyclic_arcs(costs: &[[f64; 4]], order: [usize; 4], nmin: usize) -> (f64, Vec<usize>) {
    let m = costs.len();
    let mut best_cost = f64::INFINITY;
    let mut best_labels = vec![0usize; m];

    for start in 0..m {
        // Prefix sums for each of the 4 ordered arcs
        let mut prefix = vec![vec![0.0f64; m + 1]; 4];
        for (j, &lbl) in order.iter().enumerate() {
            for i in 0..m {
                prefix[j][i + 1] = prefix[j][i] + costs[(start + i) % m][lbl];
            }
        }

        let mut dp = vec![vec![f64::INFINITY; m + 1]; 4];
        let mut argmin = vec![vec![0usize; m + 1]; 4];
        for b in nmin..=m {
            dp[0][b] = prefix[0][b];
        }
        for j in 1..4 {
            let mut run_min = f64::INFINITY;
            let mut run_idx = 0usize;
            for b in nmin..=m {
                let cand_idx = b - nmin;
                let val = dp[j - 1][cand_idx] - prefix[j][cand_idx];
                if val < run_min {
                    run_min = val;
                    run_idx = cand_idx;
                }
                dp[j][b] = prefix[j][b] + run_min;
                argmin[j][b] = run_idx;
            }
        }
        if dp[3][m] < best_cost {
            best_cost = dp[3][m];
            let mut cuts = [0usize; 5];
            cuts[4] = m;
            for j in (1..4).rev() {
                cuts[j] = argmin[j][cuts[j + 1]];
            }
            for j in 0..4 {
                for i in cuts[j]..cuts[j + 1] {
                    best_labels[(start + i) % m] = order[j];
                }
            }
        }
    }
    (best_cost, best_labels)
}

#[derive(Clone, Debug)]
pub struct BoundaryTerminals {
    pub loop_vertices: Vec<usize>,
    pub loop_labels: Vec<usize>,
    /// Per-vertex AP src/sink labels (0=bg, 1=src, 2=sink)
    pub ap_srcsink: Vec<i32>,
    /// Per-vertex PD src/sink labels (0=bg, 1=src, 2=sink)
    pub pd_srcsink: Vec<i32>,
}

/// Assign AP/PD src/sink terminal arcs around the outer boundary loop (`postproc_boundary_vertices.py`).
/// `sdt_ap_src`, `sdt_ap_sink`, `sdt_pd_src`, `sdt_pd_sink` are per-vertex signed distances in mm.
#[allow(clippy::too_many_arguments)]
pub fn assign_boundary_terminals(
    n_vertices: usize,
    faces: &[[usize; 3]],
    sdt_ap_src: &[f32],
    sdt_ap_sink: &[f32],
    sdt_pd_src: &[f32],
    sdt_pd_sink: &[f32],
    min_terminal_vertices: usize,
    ap_length_penalty: f64,
) -> Result<BoundaryTerminals, String> {
    let bverts = find_boundary_vertices(faces);
    let bset: HashSet<usize> = bverts.iter().copied().collect();
    let loop_vertices = get_boundary_loop(faces, &bset)?;
    let m = loop_vertices.len();
    if m < 4 * min_terminal_vertices {
        return Err(format!(
            "Boundary loop has {m} vertices, too few for 4 terminals of at least {min_terminal_vertices}"
        ));
    }

    let mut costs = Vec::with_capacity(m);
    for &v in &loop_vertices {
        costs.push([
            sdt_ap_src[v] as f64 + ap_length_penalty,
            sdt_ap_sink[v] as f64 + ap_length_penalty,
            sdt_pd_src[v] as f64,
            sdt_pd_sink[v] as f64,
        ]);
    }

    let orders = [[0, 2, 1, 3], [0, 3, 1, 2]];
    let (c0, l0) = fit_cyclic_arcs(&costs, orders[0], min_terminal_vertices);
    let (c1, l1) = fit_cyclic_arcs(&costs, orders[1], min_terminal_vertices);
    let loop_labels = if c0 <= c1 { l0 } else { l1 };

    let mut ap_srcsink = vec![0i32; n_vertices];
    let mut pd_srcsink = vec![0i32; n_vertices];
    for (&v, &lbl) in loop_vertices.iter().zip(&loop_labels) {
        match lbl {
            0 => ap_srcsink[v] = 1,
            1 => ap_srcsink[v] = 2,
            2 => pd_srcsink[v] = 1,
            3 => pd_srcsink[v] = 2,
            _ => {}
        }
    }

    Ok(BoundaryTerminals {
        loop_vertices,
        loop_labels,
        ap_srcsink,
        pd_srcsink,
    })
}

/// Pool Adjacent Violators Algorithm (PAVA) for least-squares non-decreasing isotonic regression.
fn isotonic_increasing(y: &[f64]) -> Vec<f64> {
    let mut values: Vec<f64> = Vec::with_capacity(y.len());
    let mut weights: Vec<usize> = Vec::with_capacity(y.len());
    for &yi in y {
        values.push(yi);
        weights.push(1);
        while values.len() > 1 && values[values.len() - 2] > values[values.len() - 1] {
            let n = values.len();
            let w = weights[n - 2] + weights[n - 1];
            let v = (values[n - 2] * weights[n - 2] as f64 + values[n - 1] * weights[n - 1] as f64)
                / w as f64;
            values[n - 2] = v;
            weights[n - 2] = w;
            values.pop();
            weights.pop();
        }
    }
    let mut out = Vec::with_capacity(y.len());
    for (v, w) in values.into_iter().zip(weights) {
        for _ in 0..w {
            out.push(v);
        }
    }
    out
}

fn monotone_free_arcs(
    loop_verts: &[usize],
    values: &[f64],
    src_mask: &[bool],
    sink_mask: &[bool],
) -> Vec<f64> {
    let eps = 1e-9;
    let m = loop_verts.len();
    let mut loop_vals: Vec<f64> = loop_verts.iter().map(|&v| values[v]).collect();
    let fixed: Vec<bool> = loop_verts
        .iter()
        .map(|&v| src_mask[v] || sink_mask[v])
        .collect();
    if fixed.iter().all(|&f| f) || fixed.iter().all(|&f| !f) {
        return loop_vals;
    }

    let start = (0..m)
        .find(|&i| fixed[i] && !fixed[(i + 1) % m])
        .map(|i| (i + 1) % m)
        .unwrap_or(0);

    let mut arcs: Vec<Vec<usize>> = Vec::new();
    let mut cur: Vec<usize> = Vec::new();
    for step in 0..m {
        let i = (start + step) % m;
        if fixed[i] {
            if !cur.is_empty() {
                arcs.push(std::mem::take(&mut cur));
            }
        } else {
            cur.push(i);
        }
    }
    if !cur.is_empty() {
        arcs.push(cur);
    }

    for arc in arcs {
        let before = loop_verts[(arc[0] + m - 1) % m];
        let after = loop_verts[(arc[arc.len() - 1] + 1) % m];
        let sign = if src_mask[before] && sink_mask[after] {
            1.0
        } else if sink_mask[before] && src_mask[after] {
            -1.0
        } else {
            continue;
        };
        let y: Vec<f64> = arc.iter().map(|&i| sign * loop_vals[i]).collect();
        let mut fit: Vec<f64> = isotonic_increasing(&y)
            .into_iter()
            .map(|v| sign * v)
            .collect();
        // Break ties in pooled blocks strictly monotonically
        let mut a = 0;
        while a < fit.len() {
            let mut b = a + 1;
            while b < fit.len() && fit[b] == fit[a] {
                b += 1;
            }
            if b - a > 1 {
                let len = (b - a) as f64;
                for (offset, val) in fit[a..b].iter_mut().enumerate() {
                    *val += sign * eps * (offset as f64 - (len - 1.0) * 0.5);
                }
            }
            a = b;
        }
        for (&idx, &val) in arc.iter().zip(&fit) {
            loop_vals[idx] = val.clamp(eps, 1.0 - eps);
        }
    }
    loop_vals
}

fn solve_dirichlet(lap: &CsrMatrix, boundary: &HashMap<usize, f64>) -> Result<Vec<f64>, String> {
    let n = lap.n;
    let mut free_map = vec![usize::MAX; n];
    let mut free_indices = Vec::new();
    for (i, slot) in free_map.iter_mut().enumerate().take(n) {
        if !boundary.contains_key(&i) {
            *slot = free_indices.len();
            free_indices.push(i);
        }
    }
    let nf = free_indices.len();
    let mut sol = vec![0.0; n];
    for (&i, &v) in boundary {
        sol[i] = v;
    }
    if nf == 0 {
        return Ok(sol);
    }

    let diag = lap.diag();
    let mean_diag = diag.iter().sum::<f64>() / (n.max(1) as f64);
    let eps = 1e-8 * mean_diag;

    let mut triplets = Vec::with_capacity(lap.data.len());
    let mut rhs = vec![0.0f64; nf];
    for (fi, &r) in free_indices.iter().enumerate() {
        for idx in lap.indptr[r]..lap.indptr[r + 1] {
            let c = lap.indices[idx];
            let v = lap.data[idx];
            if let Some(&bval) = boundary.get(&c) {
                rhs[fi] -= v * bval;
            } else {
                let fc = free_map[c];
                triplets.push((fi, fc, if fi == fc { v + eps } else { v }));
            }
        }
    }
    let free_lap = CsrMatrix::from_triplets(nf, &triplets);
    let cg = solve_cg_spd_status(&free_lap, &rhs, 1e-12, (nf * 4).max(5000));
    if !cg.converged && cg.rel_residual > 1e-4 {
        return Err(format!(
            "Laplace-Beltrami CG solver failed to converge after {} iterations (relative residual {:.3e})",
            cg.iterations, cg.rel_residual
        ));
    }
    for (fi, &r) in free_indices.iter().enumerate() {
        let v = cg.x[fi];
        if !v.is_finite() {
            return Err("Laplace-Beltrami CG solver produced non-finite coordinate".to_string());
        }
        sol[r] = v;
    }
    Ok(sol)
}

/// Full HippUnfold v2.4.1 Laplace-Beltrami coordinate solve (`laplace_beltrami.py`):
/// cotangent Laplacian (clamped >= 0), Dirichlet solve, monotone boundary re-solve, rank uniformisation.
pub fn solve_laplace_beltrami(
    points: &[[f64; 3]],
    faces: &[[usize; 3]],
    src_sink_mask: &[i32],
    clamp_negative: bool,
    monotone_boundary: bool,
) -> Result<Vec<f32>, String> {
    let n = points.len();
    if n == 0 || faces.is_empty() {
        return Err("Cannot solve Laplace-Beltrami on an empty surface mesh".to_string());
    }
    let lap = cotangent_laplacian(points, faces, clamp_negative);
    let mut bc: HashMap<usize, f64> = HashMap::new();
    let mut src_mask = vec![false; n];
    let mut sink_mask = vec![false; n];
    let mut src_count = 0usize;
    let mut sink_count = 0usize;
    for (i, &lbl) in src_sink_mask.iter().enumerate() {
        if lbl == 1 {
            bc.insert(i, 0.0);
            src_mask[i] = true;
            src_count += 1;
        } else if lbl == 2 {
            bc.insert(i, 1.0);
            sink_mask[i] = true;
            sink_count += 1;
        }
    }
    if src_count == 0 || sink_count == 0 {
        return Err(format!(
            "Laplace-Beltrami missing boundary terminals (src={src_count}, sink={sink_count})"
        ));
    }
    let mut coords = solve_dirichlet(&lap, &bc)?;

    if monotone_boundary {
        let bset: HashSet<usize> = (0..n).collect();
        if let Ok(loop_verts) = get_boundary_loop(faces, &bset) {
            let loop_vals = monotone_free_arcs(&loop_verts, &coords, &src_mask, &sink_mask);
            let mut bc2 = HashMap::with_capacity(loop_verts.len() + bc.len());
            for (&v, &val) in loop_verts.iter().zip(&loop_vals) {
                bc2.insert(v, val);
            }
            for (&v, &val) in &bc {
                bc2.insert(v, val);
            }
            coords = solve_dirichlet(&lap, &bc2)?;
        }
    }

    // Rank uniformisation on non-(src|sink) vertices (`laplace_beltrami.py:166-174`)
    let mut domain: Vec<usize> = (0..n).filter(|&i| !src_mask[i] && !sink_mask[i]).collect();
    domain.sort_by(|&a, &b| {
        coords[a]
            .partial_cmp(&coords[b])
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let m = domain.len();
    for (rank, &v) in domain.iter().enumerate() {
        coords[v] = (rank + 1) as f64 / (m + 1) as f64;
    }
    Ok(coords.into_iter().map(|v| v as f32).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn laplace_beltrami_on_flat_grid_is_linear_in_y() {
        // 11 x 11 rectangular grid on [0,1] x [0,1]
        let nx = 11;
        let ny = 11;
        let mut pts = Vec::new();
        let mut faces = Vec::new();
        for j in 0..ny {
            for i in 0..nx {
                pts.push([i as f64 / 10.0, j as f64 / 10.0, 0.0]);
            }
        }
        for j in 0..ny - 1 {
            for i in 0..nx - 1 {
                let a = j * nx + i;
                let b = a + 1;
                let c = a + nx;
                let d = c + 1;
                faces.push([a, b, d]);
                faces.push([a, d, c]);
            }
        }
        let mut mask = vec![0i32; pts.len()];
        for i in 0..nx {
            mask[i] = 1; // y=0 -> src (0)
            mask[(ny - 1) * nx + i] = 2; // y=1 -> sink (1)
        }
        let coords = solve_laplace_beltrami(&pts, &faces, &mask, true, true).unwrap();
        for j in 1..ny - 1 {
            // 9 interior rows (j = 1..=9) are rank-uniformised across (0, 1),
            // so row j's mean rank is (j - 0.5) / (ny - 2).
            let expected = (j as f32 - 0.5) / (ny - 2) as f32;
            let row_mean: f32 = (0..nx).map(|i| coords[j * nx + i]).sum::<f32>() / nx as f32;
            assert!(
                (row_mean - expected).abs() < 0.02,
                "row {j}: mean={row_mean}, expected ~{expected}"
            );
            if j > 1 {
                let prev_max = (0..nx)
                    .map(|i| coords[(j - 1) * nx + i])
                    .fold(f32::NEG_INFINITY, f32::max);
                let cur_min = (0..nx)
                    .map(|i| coords[j * nx + i])
                    .fold(f32::INFINITY, f32::min);
                assert!(
                    cur_min >= prev_max - 1e-6,
                    "non-monotone between rows {} and {j}",
                    j - 1
                );
            }
        }
    }
}
