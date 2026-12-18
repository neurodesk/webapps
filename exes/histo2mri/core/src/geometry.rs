//! ITK image geometry (size, spacing, origin, direction) and 4x4 index affines.

use serde::Serialize;

/// Geometry of a 3D image in SimpleITK (x, y, z) order. `direction` is row-major 3x3.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Geometry {
    pub size: [usize; 3],
    pub spacing: [f64; 3],
    pub origin: [f64; 3],
    pub direction: [f64; 9],
}

impl Geometry {
    /// `Image::TransformIndexToPhysicalPoint` (ITK precomputes direction * diag(spacing)).
    pub fn index_to_physical(&self, index: [f64; 3]) -> [f64; 3] {
        let mut p = [0.0; 3];
        for (i, pi) in p.iter_mut().enumerate() {
            let mut sum = self.origin[i];
            for (j, &idx) in index.iter().enumerate() {
                let m = self.direction[3 * i + j] * self.spacing[j];
                sum += m * idx;
            }
            *pi = sum;
        }
        p
    }

    /// `sitk.Flip(img, axes, flipAboutOrigin=False)` applied to the geometry.
    pub fn flipped(&self, axes: [bool; 3]) -> Geometry {
        let mut index = [0.0; 3];
        for a in 0..3 {
            if axes[a] {
                index[a] = (self.size[a] as f64) - 1.0;
            }
        }
        let origin = self.index_to_physical(index);
        let mut direction = self.direction;
        for a in 0..3 {
            if axes[a] {
                for r in 0..3 {
                    direction[3 * r + a] = -direction[3 * r + a];
                }
            }
        }
        Geometry {
            size: self.size,
            spacing: self.spacing,
            origin,
            direction,
        }
    }

    /// `sitk.PermuteAxes(img, order)`: output axis i is input axis order[i].
    pub fn permuted(&self, order: [usize; 3]) -> Geometry {
        let mut direction = [0.0; 9];
        for (i, &o) in order.iter().enumerate() {
            for r in 0..3 {
                direction[3 * r + i] = self.direction[3 * r + o];
            }
        }
        Geometry {
            size: [
                self.size[order[0]],
                self.size[order[1]],
                self.size[order[2]],
            ],
            spacing: [
                self.spacing[order[0]],
                self.spacing[order[1]],
                self.spacing[order[2]],
            ],
            origin: self.origin,
            direction,
        }
    }

    /// Anatomical letter each index axis points to (`io.axis_directions`).
    pub fn axis_codes(&self) -> [char; 3] {
        let mut codes = ['?'; 3];
        for (axis, code) in codes.iter_mut().enumerate() {
            let col = [
                self.direction[axis],
                self.direction[3 + axis],
                self.direction[6 + axis],
            ];
            let mut dominant = 0;
            for k in 1..3 {
                if col[k].abs() > col[dominant].abs() {
                    dominant = k;
                }
            }
            *code = if col[dominant] > 0.0 {
                ['L', 'P', 'S'][dominant]
            } else {
                ['R', 'A', 'I'][dominant]
            };
        }
        codes
    }
}

pub type Mat4 = [[f64; 4]; 4];

pub fn mat4_identity() -> Mat4 {
    let mut m = [[0.0; 4]; 4];
    for (i, row) in m.iter_mut().enumerate() {
        row[i] = 1.0;
    }
    m
}

/// a @ b (plain row-by-column sums in index order).
pub fn mat4_mul(a: &Mat4, b: &Mat4) -> Mat4 {
    let mut m = [[0.0; 4]; 4];
    for i in 0..4 {
        for j in 0..4 {
            let mut s = 0.0;
            for k in 0..4 {
                s += a[i][k] * b[k][j];
            }
            m[i][j] = s;
        }
    }
    m
}

pub fn mat4_to_vec(m: &Mat4) -> Vec<f64> {
    m.iter().flat_map(|r| r.iter().copied()).collect()
}
