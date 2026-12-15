// Rust port of FSL topup. Translated from topup/topup_matrices.cpp (MovePar2Matrix) and
// miscmaths/miscmaths.cc (construct_rotmat_euler, make_rot) of FSL 6.0.7.20, by Jesper Andersson,
// Mark Jenkinson and the FMRIB Image Analysis Group. Copyright (C) 1999-2012 University of Oxford.
// Distributed under the FSL licence, solely for non-commercial use; see LICENCE.FSL.

pub type M4 = [[f64; 4]; 4];

pub fn ident() -> M4 {
    std::array::from_fn(|r| std::array::from_fn(|c| if r == c { 1.0 } else { 0.0 }))
}

pub fn mul(a: &M4, b: &M4) -> M4 {
    std::array::from_fn(|r| std::array::from_fn(|c| (0..4).map(|k| a[r][k] * b[k][c]).sum()))
}

pub fn diag(d: [f64; 3]) -> M4 {
    let mut m = ident();
    for a in 0..3 {
        m[a][a] = d[a];
    }
    m
}

/// Inverse of a 4x4 matrix (Gauss-Jordan with partial pivoting).
pub fn inv(a: &M4) -> M4 {
    let flat: Vec<f64> = a.iter().flatten().copied().collect();
    let i = crate::field::invert(&flat, 4);
    std::array::from_fn(|r| std::array::from_fn(|c| i[r * 4 + c]))
}

pub fn apply(m: &M4, x: [f64; 4]) -> [f64; 4] {
    std::array::from_fn(|r| (0..4).map(|k| m[r][k] * x[k]).sum())
}

fn norm(v: [f64; 3]) -> f64 {
    (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt()
}

/// `make_rot`: rotation by |angl| about angl, through `centre`. theta is a float in FSL.
fn make_rot(angl: [f64; 3], centre: [f64; 3]) -> M4 {
    let mut rot = ident();
    let theta = norm(angl) as f32;
    if theta < 1e-8 {
        return rot;
    }
    let t = theta as f64;
    let x1 = [angl[0] / t, angl[1] / t, angl[2] / t];
    let mut x2 = [-x1[1], x1[0], 0.0];
    if norm(x2) <= 0.0 {
        x2 = [1.0, 0.0, 0.0];
    }
    let n2 = norm(x2);
    let x2 = [x2[0] / n2, x2[1] / n2, x2[2] / n2];
    let x3 = [x1[1] * x2[2] - x1[2] * x2[1], x1[2] * x2[0] - x1[0] * x2[2], x1[0] * x2[1] - x1[1] * x2[0]];
    let n3 = norm(x3);
    let x3 = [x3[0] / n3, x3[1] / n3, x3[2] / n3];
    // basischange: columns x2, x3, x1.
    let b = [[x2[0], x3[0], x1[0]], [x2[1], x3[1], x1[1]], [x2[2], x3[2], x1[2]]];
    let (c, s) = (theta.cos() as f64, theta.sin() as f64);
    let core = [[c, s, 0.0], [-s, c, 0.0], [0.0, 0.0, 1.0]];
    let bc: [[f64; 3]; 3] = std::array::from_fn(|r| std::array::from_fn(|q| (0..3).map(|k| b[r][k] * core[k][q]).sum()));
    let r3: [[f64; 3]; 3] = std::array::from_fn(|r| std::array::from_fn(|q| (0..3).map(|k| bc[r][k] * b[q][k]).sum()));
    for r in 0..3 {
        for q in 0..3 {
            rot[r][q] = r3[r][q];
        }
    }
    for r in 0..3 {
        let id: [f64; 3] = std::array::from_fn(|q| if r == q { 1.0 } else { 0.0 });
        rot[r][3] = (0..3).map(|q| (id[q] - r3[r][q]) * centre[q]).sum();
    }
    rot
}

/// `MovePar2Matrix`: movement parameters (tx, ty, tz, rx, ry, rz) to a 4x4 mm-space matrix,
/// rotating about the centre of `dims` voxels of size `vxs`.
pub fn movpar_to_matrix(mp: &[f64; 6], dims: [usize; 3], vxs: [f32; 3]) -> M4 {
    let centre: [f64; 3] = std::array::from_fn(|a| ((dims[a] - 1) as f32 * vxs[a]) as f64 / 2.0);
    let mut aff = ident();
    for a in 0..3 {
        let mut angl = [0.0; 3];
        angl[a] = mp[3 + a];
        aff = mul(&aff, &make_rot(angl, centre));
    }
    aff[0][3] += mp[0];
    aff[1][3] += mp[1];
    aff[2][3] += mp[2];
    aff
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rotation_is_orthonormal_and_inverts() {
        let m = movpar_to_matrix(&[0.5, -0.2, 0.1, 0.01, -0.02, 0.03], [58, 58, 41], [4.0, 4.0, 4.0]);
        let mi = inv(&m);
        let p = mul(&m, &mi);
        for r in 0..4 {
            for c in 0..4 {
                assert!((p[r][c] - if r == c { 1.0 } else { 0.0 }).abs() < 1e-12);
            }
        }
        // The centre of rotation is fixed under a pure rotation.
        let m = movpar_to_matrix(&[0.0, 0.0, 0.0, 0.02, 0.0, 0.0], [11, 11, 11], [2.0, 2.0, 2.0]);
        let c = apply(&m, [10.0, 10.0, 10.0, 1.0]);
        assert!((c[0] - 10.0).abs() < 1e-9 && (c[1] - 10.0).abs() < 1e-9 && (c[2] - 10.0).abs() < 1e-9);
    }
}
