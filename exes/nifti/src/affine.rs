pub type Affine = [[f64; 4]; 3];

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
