//! Spatial affine and 4x4 homogeneous matrix operations for NIfTI-1 headers.

use crate::Nifti1Header;

/// 3x4 row-major voxel-to-world affine matrix.
pub type Affine = [[f64; 4]; 3];

/// 4x4 row-major homogeneous affine matrix.
pub type Mat4 = [[f64; 4]; 4];

/// 4x4 identity matrix.
pub const MAT4_IDENTITY: Mat4 = [
    [1.0, 0.0, 0.0, 0.0],
    [0.0, 1.0, 0.0, 0.0],
    [0.0, 0.0, 1.0, 0.0],
    [0.0, 0.0, 0.0, 1.0],
];

/// Converts a 3x4 [`Affine`] into a 4x4 homogeneous [`Mat4`].
pub fn mat4_from_affine(a: &Affine) -> Mat4 {
    [a[0], a[1], a[2], [0.0, 0.0, 0.0, 1.0]]
}

/// Extracts the top 3x4 [`Affine`] rows from a 4x4 [`Mat4`].
pub fn affine_from_mat4(m: &Mat4) -> Affine {
    [m[0], m[1], m[2]]
}

/// Multiplies two 4x4 matrices (`a * b`).
pub fn mat4_mul(a: &Mat4, b: &Mat4) -> Mat4 {
    std::array::from_fn(|r| {
        std::array::from_fn(|c| {
            a[r][0] * b[0][c] + a[r][1] * b[1][c] + a[r][2] * b[2][c] + a[r][3] * b[3][c]
        })
    })
}

/// Applies a 4x4 affine transform to a 3D point `[x, y, z]`.
pub fn mat4_apply(m: &Mat4, p: [f64; 3]) -> [f64; 3] {
    [
        m[0][0] * p[0] + m[0][1] * p[1] + m[0][2] * p[2] + m[0][3],
        m[1][0] * p[0] + m[1][1] * p[1] + m[1][2] * p[2] + m[1][3],
        m[2][0] * p[0] + m[2][1] * p[1] + m[2][2] * p[2] + m[2][3],
    ]
}

/// Determinant of the 3x3 linear block of an affine.
pub fn det3(m: &Affine) -> f64 {
    let [[a, b, c, _], [d, e, f, _], [g, h, i, _]] = *m;
    a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g)
}

/// Determinant of the top-left 3x3 block of a 4x4 matrix.
pub fn det3_mat4(m: &Mat4) -> f64 {
    det3(&affine_from_mat4(m))
}

/// Inverts a general 4x4 matrix via Gauss-Jordan elimination with partial pivoting.
/// Returns `None` if any pivot is non-finite or smaller than `1e-12`.
pub fn mat4_invert(m: &Mat4) -> Option<Mat4> {
    let mut a = [[0.0_f64; 8]; 4];
    for r in 0..4 {
        for c in 0..4 {
            a[r][c] = m[r][c];
            a[r][c + 4] = if r == c { 1.0 } else { 0.0 };
        }
    }
    for col in 0..4 {
        let mut pivot_row = col;
        let mut max_val = a[col][col].abs();
        for (r, row) in a.iter().enumerate().skip(col + 1) {
            let v = row[col].abs();
            if v > max_val {
                max_val = v;
                pivot_row = r;
            }
        }
        if !max_val.is_finite() || max_val < 1e-12 {
            return None;
        }
        if pivot_row != col {
            a.swap(pivot_row, col);
        }
        let diag = a[col][col];
        for cell in &mut a[col] {
            *cell /= diag;
        }
        let pivot = a[col];
        for (r, row) in a.iter_mut().enumerate() {
            if r != col {
                let factor = row[col];
                for (cell, &p) in row.iter_mut().zip(&pivot) {
                    *cell -= factor * p;
                }
            }
        }
    }
    Some(std::array::from_fn(|r| {
        std::array::from_fn(|c| a[r][c + 4])
    }))
}

/// Inverts a 4x4 rigid/affine matrix (bottom row `[0, 0, 0, 1]`) via the 3x3 cofactor formula,
/// tolerating determinants down to `1e-18`.
pub fn mat4_invert_affine(m: &Mat4) -> Result<Mat4, String> {
    let a = [
        [m[0][0], m[0][1], m[0][2]],
        [m[1][0], m[1][1], m[1][2]],
        [m[2][0], m[2][1], m[2][2]],
    ];
    let det = a[0][0] * (a[1][1] * a[2][2] - a[1][2] * a[2][1])
        - a[0][1] * (a[1][0] * a[2][2] - a[1][2] * a[2][0])
        + a[0][2] * (a[1][0] * a[2][1] - a[1][1] * a[2][0]);
    if !det.is_finite() || det.abs() < 1e-18 {
        return Err("Singular 4x4 affine matrix".to_string());
    }
    let inv_det = 1.0 / det;
    let mut inv = [[0.0; 4]; 4];
    inv[0][0] = (a[1][1] * a[2][2] - a[1][2] * a[2][1]) * inv_det;
    inv[0][1] = (a[0][2] * a[2][1] - a[0][1] * a[2][2]) * inv_det;
    inv[0][2] = (a[0][1] * a[1][2] - a[0][2] * a[1][1]) * inv_det;
    inv[1][0] = (a[1][2] * a[2][0] - a[1][0] * a[2][2]) * inv_det;
    inv[1][1] = (a[0][0] * a[2][2] - a[0][2] * a[2][0]) * inv_det;
    inv[1][2] = (a[0][2] * a[1][0] - a[0][0] * a[1][2]) * inv_det;
    inv[2][0] = (a[1][0] * a[2][1] - a[1][1] * a[2][0]) * inv_det;
    inv[2][1] = (a[0][1] * a[2][0] - a[0][0] * a[2][1]) * inv_det;
    inv[2][2] = (a[0][0] * a[1][1] - a[0][1] * a[1][0]) * inv_det;
    let t = [m[0][3], m[1][3], m[2][3]];
    for row in inv.iter_mut().take(3) {
        row[3] = -(row[0] * t[0] + row[1] * t[1] + row[2] * t[2]);
    }
    inv[3][3] = 1.0;
    Ok(inv)
}

/// Converts a voxel-to-RAS 4x4 affine to voxel-to-LPS (or vice versa) via `diag(-1, -1, +1, 1)`.
pub fn ras_lps_flip(m: &Mat4) -> Mat4 {
    [m[0].map(|v| -v), m[1].map(|v| -v), m[2], m[3]]
}

/// Invert the spatial 3x3 block, ignoring translation.
/// Reject only determinants with magnitude below 1e-12.
/// Callers retain responsibility for checking nonfinite affine values.
pub fn inverse3(m: &Affine) -> Result<[[f64; 3]; 3], String> {
    let [[a, b, c, _], [d, e, f, _], [g, h, i, _]] = *m;
    let det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
    if det.abs() < 1e-12 {
        return Err("The image affine is singular.".into());
    }
    let adj = [
        [e * i - f * h, c * h - b * i, b * f - c * e],
        [f * g - d * i, a * i - c * g, c * d - a * f],
        [d * h - e * g, b * g - a * h, a * e - b * d],
    ];
    Ok(adj.map(|r| r.map(|v| v / det)))
}

/// Map RAS directions to voxel axes using inverse-column magnitudes.
/// Ties keep the first row. Missing axes replace the last occurrence of
/// the most frequent axis, choosing the first axis when counts tie.
pub fn ras_axes(affine: &[[f64; 4]; 3]) -> Result<[usize; 3], String> {
    let inv = inverse3(affine)?;
    let mut axes = [0usize; 3];
    for c in 0..3 {
        axes[c] = (0..3)
            .reduce(|a, b| {
                if inv[a][c].abs() >= inv[b][c].abs() {
                    a
                } else {
                    b
                }
            })
            .unwrap();
    }
    for i in 0..3 {
        if !axes.contains(&i) {
            let counts: Vec<usize> = (0..3)
                .map(|v| axes.iter().filter(|&&a| a == v).count())
                .collect();
            let most = counts
                .iter()
                .position(|&c| c == *counts.iter().max().unwrap())
                .unwrap();
            let last = axes.iter().rposition(|&a| a == most).unwrap();
            axes[last] = i;
        }
    }
    Ok(axes)
}

/// Builds a 3x4 affine matrix directly from NIfTI-1 `srow_{x,y,z}` fields.
pub fn sform_affine(srow: &[[f32; 4]; 3]) -> Affine {
    std::array::from_fn(|r| std::array::from_fn(|k| srow[r][k] as f64))
}

/// Builds a 3x4 affine matrix from quaternion `(a, b, c, d)`, spatial `pixdim[1..=3]`, `qfac`, and `qoffset`.
pub fn qform_affine(
    a: f64,
    b: f64,
    c: f64,
    d: f64,
    pixdim: &[f64; 3],
    qfac: f64,
    qoffset: [f64; 3],
) -> Affine {
    let rot = [
        [
            a * a + b * b - c * c - d * d,
            2.0 * b * c - 2.0 * a * d,
            2.0 * b * d + 2.0 * a * c,
        ],
        [
            2.0 * b * c + 2.0 * a * d,
            a * a + c * c - b * b - d * d,
            2.0 * c * d - 2.0 * a * b,
        ],
        [
            2.0 * b * d - 2.0 * a * c,
            2.0 * c * d + 2.0 * a * b,
            a * a + d * d - c * c - b * b,
        ],
    ];
    std::array::from_fn(|r| {
        [
            rot[r][0] * pixdim[0],
            rot[r][1] * pixdim[1],
            rot[r][2] * pixdim[2] * qfac,
            qoffset[r],
        ]
    })
}

/// Builds a 3x4 qform affine from a decoded [`Nifti1Header`], clamping `a^2` at 0.0
/// (matching nibabel/hippunfold/shoreline).
pub fn qform_from_header(hdr: &Nifti1Header) -> Affine {
    let [b, c, d] = hdr.quaternion.map(|v| v as f64);
    let a = (1.0 - (b * b + c * c + d * d)).max(0.0).sqrt();
    let qfac = if hdr.pixdim[0] < 0.0 { -1.0 } else { 1.0 };
    let pixdim = [
        hdr.pixdim[1] as f64,
        hdr.pixdim[2] as f64,
        hdr.pixdim[3] as f64,
    ];
    let qoffset = hdr.qoffset.map(|v| v as f64);
    qform_affine(a, b, c, d, &pixdim, qfac, qoffset)
}

/// Builds the 3x3 qform rotation/reflection matrix (with `qfac` applied to column 2)
/// following `nifti_quatern_to_mat44` (normalising `(b, c, d)` with `a = 0` when
/// `1 - (b^2 + c^2 + d^2) < 1e-7`).
pub fn qform_rotation_clamped(hdr: &Nifti1Header) -> [[f64; 3]; 3] {
    let [mut b, mut c, mut d] = hdr.quaternion.map(|v| v as f64);
    let mut a = 1.0 - (b * b + c * c + d * d);
    if a < 1e-7 {
        let norm = (b * b + c * c + d * d).sqrt();
        if norm > 0.0 {
            b /= norm;
            c /= norm;
            d /= norm;
        }
        a = 0.0;
    } else {
        a = a.sqrt();
    }
    let qfac = if hdr.pixdim[0] < 0.0 { -1.0 } else { 1.0 };
    [
        [
            a * a + b * b - c * c - d * d,
            2.0 * (b * c - a * d),
            2.0 * (b * d + a * c) * qfac,
        ],
        [
            2.0 * (b * c + a * d),
            a * a + c * c - b * b - d * d,
            2.0 * (c * d - a * b) * qfac,
        ],
        [
            2.0 * (b * d - a * c),
            2.0 * (c * d + a * b),
            (a * a + d * d - c * c - b * b) * qfac,
        ],
    ]
}

/// Builds a 3x4 qform affine from a decoded [`Nifti1Header`] following `nifti_quatern_to_mat44`
/// (normalising `(b, c, d)` with `a = 0` when `1 - (b^2 + c^2 + d^2) < 1e-7`, and using
/// `abs(pixdim[1..=3])` with optional zero-fallback).
pub fn qform_from_header_clamped(
    hdr: &Nifti1Header,
    abs_pixdim: bool,
    zero_to_one: bool,
) -> Affine {
    let rot = qform_rotation_clamped(hdr);
    let pix = |v: f32| {
        let v = if abs_pixdim {
            (v as f64).abs()
        } else {
            v as f64
        };
        if zero_to_one && v <= 0.0 {
            1.0
        } else {
            v
        }
    };
    let pixdim = [pix(hdr.pixdim[1]), pix(hdr.pixdim[2]), pix(hdr.pixdim[3])];
    let qoffset = hdr.qoffset.map(|v| v as f64);
    std::array::from_fn(|r| {
        [
            rot[r][0] * pixdim[0],
            rot[r][1] * pixdim[1],
            rot[r][2] * pixdim[2],
            qoffset[r],
        ]
    })
}

/// Extracts `(qfac, [quatern_b, quatern_c, quatern_d])` for an affine whose normalised columns
/// are orthonormal within `1e-4`; returns `None` when the affine has shear (matching nibabel).
pub fn quaternion_from_affine(affine: &Affine, pixdim: &[f64; 3]) -> Option<(f64, [f64; 3])> {
    let mut r = [[0f64; 3]; 3];
    for c in 0..3 {
        if pixdim[c] == 0.0 || !pixdim[c].is_finite() {
            return None;
        }
        for row in 0..3 {
            r[row][c] = affine[row][c] / pixdim[c];
        }
    }
    for i in 0..3 {
        for j in 0..3 {
            let dot: f64 = (0..3).map(|k| r[k][i] * r[k][j]).sum();
            if (dot - if i == j { 1.0 } else { 0.0 }).abs() > 1e-4 {
                return None;
            }
        }
    }
    Some(rotation_to_quaternion(r))
}

/// Extracts `(qfac, spacing, [quatern_b, quatern_c, quatern_d])` from any 3x3 linear matrix
/// (always succeeds, defaulting zero-norm column spacings to `1.0`).
pub fn quaternion_from_mat3(m: &[[f64; 3]; 3]) -> (f64, [f64; 3], [f64; 3]) {
    let spacing: [f64; 3] = std::array::from_fn(|c| {
        let s = (m[0][c] * m[0][c] + m[1][c] * m[1][c] + m[2][c] * m[2][c]).sqrt();
        if s == 0.0 {
            1.0
        } else {
            s
        }
    });
    let r = [
        [
            m[0][0] / spacing[0],
            m[0][1] / spacing[1],
            m[0][2] / spacing[2],
        ],
        [
            m[1][0] / spacing[0],
            m[1][1] / spacing[1],
            m[1][2] / spacing[2],
        ],
        [
            m[2][0] / spacing[0],
            m[2][1] / spacing[1],
            m[2][2] / spacing[2],
        ],
    ];
    let (qfac, quat) = rotation_to_quaternion(r);
    (qfac, spacing, quat)
}

/// `nifti_mat44_to_quatern` on a 3x3 rotation/reflection matrix `r`, returning `(qfac, [b, c, d])`
/// with canonical `a >= 0`.
pub fn rotation_to_quaternion(mut r: [[f64; 3]; 3]) -> (f64, [f64; 3]) {
    let det = r[0][0] * (r[1][1] * r[2][2] - r[1][2] * r[2][1])
        - r[0][1] * (r[1][0] * r[2][2] - r[1][2] * r[2][0])
        + r[0][2] * (r[1][0] * r[2][1] - r[1][1] * r[2][0]);
    let qfac = if det < 0.0 { -1.0 } else { 1.0 };
    if qfac < 0.0 {
        for row in r.iter_mut() {
            row[2] = -row[2];
        }
    }
    let mut a = (1.0 + r[0][0] + r[1][1] + r[2][2]).max(0.0).sqrt() / 2.0;
    let (b, c, d) = if a > 0.5 {
        (
            (r[2][1] - r[1][2]) / (4.0 * a),
            (r[0][2] - r[2][0]) / (4.0 * a),
            (r[1][0] - r[0][1]) / (4.0 * a),
        )
    } else {
        // nifti1 reference: pick the largest diagonal term.
        let xd = 1.0 + r[0][0] - (r[1][1] + r[2][2]);
        let yd = 1.0 + r[1][1] - (r[0][0] + r[2][2]);
        let zd = 1.0 + r[2][2] - (r[0][0] + r[1][1]);
        if xd > 1.0 {
            let b = 0.5 * xd.sqrt();
            a = (r[2][1] - r[1][2]) / (4.0 * b);
            (
                b,
                0.25 * (r[0][1] + r[1][0]) / b,
                0.25 * (r[0][2] + r[2][0]) / b,
            )
        } else if yd > 1.0 {
            let c = 0.5 * yd.sqrt();
            a = (r[0][2] - r[2][0]) / (4.0 * c);
            (
                0.25 * (r[0][1] + r[1][0]) / c,
                c,
                0.25 * (r[1][2] + r[2][1]) / c,
            )
        } else {
            let d = 0.5 * zd.max(0.0).sqrt();
            if d == 0.0 {
                (0.0, 0.0, 0.0)
            } else {
                a = (r[1][0] - r[0][1]) / (4.0 * d);
                (
                    0.25 * (r[0][2] + r[2][0]) / d,
                    0.25 * (r[1][2] + r[2][1]) / d,
                    d,
                )
            }
        }
    };
    let sign = if a < 0.0 { -1.0 } else { 1.0 };
    (qfac, [b * sign, c * sign, d * sign])
}

/// Verifies every affine entry is finite and the 3x3 spatial block is invertible.
pub fn validate_affine(affine: &Affine) -> Result<(), String> {
    if affine.iter().flatten().any(|v| !v.is_finite()) {
        return Err("Invalid NIfTI affine.".into());
    }
    inverse3(affine)?;
    Ok(())
}

/// Euclidean voxel spacing along each of the three spatial columns of `affine`.
pub fn column_spacing(affine: &Affine) -> [f64; 3] {
    std::array::from_fn(|a| {
        (0..3)
            .fold(0.0, |s, r| s + affine[r][a] * affine[r][a])
            .sqrt()
    })
}

/// Euclidean voxel spacing along each of the first three columns of a 4x4 matrix.
pub fn column_spacing_mat4(m: &Mat4) -> [f64; 3] {
    column_spacing(&affine_from_mat4(m))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mat4_mul_and_invert_roundtrip() {
        let m: Mat4 = [
            [0.0, -2.0, 0.0, 10.0],
            [1.5, 0.0, 0.0, -5.0],
            [0.0, 0.0, 3.0, 7.5],
            [0.0, 0.0, 0.0, 1.0],
        ];
        let inv = mat4_invert(&m).unwrap();
        let inv_aff = mat4_invert_affine(&m).unwrap();
        let prod = mat4_mul(&m, &inv);
        for r in 0..4 {
            for c in 0..4 {
                let want = if r == c { 1.0 } else { 0.0 };
                assert!((prod[r][c] - want).abs() < 1e-12);
                assert!((inv[r][c] - inv_aff[r][c]).abs() < 1e-12);
            }
        }
        let p = [3.0, -2.0, 4.0];
        let q = mat4_apply(&m, p);
        let back = mat4_apply(&inv, q);
        for i in 0..3 {
            assert!((back[i] - p[i]).abs() < 1e-12);
        }
    }

    #[test]
    fn quaternion_roundtrips_reflections_and_large_rotations() {
        for qfac_sign in [1.0, -1.0] {
            for axis in 0..3 {
                let angle = 220.0f64.to_radians();
                let mut aff = [[0.0; 4]; 3];
                aff[axis][axis] = 1.0;
                let (first, second) = ((axis + 1) % 3, (axis + 2) % 3);
                aff[first][first] = angle.cos();
                aff[first][second] = -angle.sin();
                aff[second][first] = angle.sin();
                aff[second][second] = angle.cos();
                let spacing = [1.5, 2.0, 2.5];
                for (r, row) in aff.iter_mut().enumerate() {
                    for (c, cell) in row.iter_mut().take(3).enumerate() {
                        *cell *= spacing[c] * if c == 2 { qfac_sign } else { 1.0 };
                    }
                    row[3] = (r as f64 + 1.0) * 10.0;
                }
                let (qfac, q) = quaternion_from_affine(&aff, &spacing).unwrap();
                assert_eq!(qfac, qfac_sign);
                let a = (1.0 - (q[0] * q[0] + q[1] * q[1] + q[2] * q[2]))
                    .max(0.0)
                    .sqrt();
                let rebuilt = qform_affine(
                    a,
                    q[0],
                    q[1],
                    q[2],
                    &spacing,
                    qfac,
                    [aff[0][3], aff[1][3], aff[2][3]],
                );
                for r in 0..3 {
                    for c in 0..4 {
                        assert!(
                            (rebuilt[r][c] - aff[r][c]).abs() < 1e-12,
                            "axis={axis} qfac={qfac_sign} [{r}][{c}]: {} vs {}",
                            rebuilt[r][c],
                            aff[r][c]
                        );
                    }
                }
            }
        }
        // Sheared affine is rejected by quaternion_from_affine.
        let sheared = [
            [1.0, 0.5, 0.0, 0.0],
            [0.0, 1.0, 0.0, 0.0],
            [0.0, 0.0, 1.0, 0.0],
        ];
        assert!(quaternion_from_affine(&sheared, &column_spacing(&sheared)).is_none());
    }
}
