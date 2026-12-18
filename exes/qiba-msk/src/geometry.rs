//! Standalone LPS/RAS 3D & 4D volume geometry and NIfTI-1 I/O for `neurodesk-qiba-msk`.

use std::path::{Path, PathBuf};

use ndarray::{Array3, Array4, Ix3, Ix4};
use nifti::writer::WriterOptions;
use nifti::{InMemNiftiObject, IntoNdArray, NiftiHeader, NiftiObject, ReaderOptions};

use crate::{QibaError, Result};

/// In-plane slice geometry in physical LPS coordinates (mm).
#[derive(Debug, Clone, PartialEq)]
pub struct PlaneGeometry {
    /// Number of rows (axis 1).
    pub rows: usize,
    /// Number of columns (axis 0).
    pub columns: usize,
    /// Unit row direction cosine (increasing column index, LPS).
    pub row_direction: [f64; 3],
    /// Unit column direction cosine (increasing row index, LPS).
    pub column_direction: [f64; 3],
    /// Spacing along rows (axis 1, mm).
    pub row_spacing_mm: f64,
    /// Spacing along columns (axis 0, mm).
    pub column_spacing_mm: f64,
}

impl PlaneGeometry {
    /// Right-handed slice normal (`row_direction x column_direction`).
    #[must_use]
    pub fn slice_normal(&self) -> [f64; 3] {
        cross(self.row_direction, self.column_direction)
    }
}

/// Validated 3D physical LPS geometry of an ordered volume stack.
#[derive(Debug, Clone, PartialEq)]
pub struct StackGeometry {
    /// Shared in-plane rows, columns, direction cosines, and pixel spacing.
    pub plane: PlaneGeometry,
    /// Logical FrameOfReferenceUID (`"shared"` by default for NIfTI inputs unless supplied in timings JSON).
    pub frame_of_reference_uid: String,
    /// Ordered slice origins (LPS, mm).
    pub slice_positions_lps: Vec<[f64; 3]>,
    /// Center-to-center inter-slice step (mm).
    pub slice_spacing_mm: f64,
    /// Optional declared slice thickness (mm).
    pub slice_thickness_mm: Option<f64>,
    lps_affine: [[f64; 4]; 4],
    inv_lps_affine: [[f64; 4]; 4],
}

impl StackGeometry {
    /// Build a [`StackGeometry`] directly from volume shape `(nx, ny, nz)` and a 4x4 voxel-to-RAS
    /// affine (mm), converting RAS -> LPS via `diag(-1, -1, +1)`.
    ///
    /// # Errors
    /// Returns [`QibaError::InvalidAlignment`] if any dimension is zero or the affine is singular.
    pub fn from_ras_affine(
        shape: (usize, usize, usize),
        ras_affine: [[f64; 4]; 4],
        frame_of_reference_uid: String,
    ) -> Result<Self> {
        let lps_affine = [
            ras_affine[0].map(|v| -v),
            ras_affine[1].map(|v| -v),
            ras_affine[2],
            [0.0, 0.0, 0.0, 1.0],
        ];
        Self::from_lps_affine(shape, lps_affine, frame_of_reference_uid)
    }

    /// Build a [`StackGeometry`] directly from volume shape `(nx, ny, nz)` and a 4x4 voxel-to-LPS
    /// affine (mm).
    ///
    /// # Errors
    /// Returns [`QibaError::InvalidAlignment`] if any dimension is zero or the affine is singular.
    pub fn from_lps_affine(
        shape: (usize, usize, usize),
        lps_affine: [[f64; 4]; 4],
        frame_of_reference_uid: String,
    ) -> Result<Self> {
        let (nx, ny, nz) = shape;
        if nx == 0 || ny == 0 || nz == 0 {
            return Err(QibaError::InvalidAlignment {
                reason: format!("volume shape has zero dimension: {shape:?}"),
            });
        }
        let col_vec = [lps_affine[0][0], lps_affine[1][0], lps_affine[2][0]];
        let row_vec = [lps_affine[0][1], lps_affine[1][1], lps_affine[2][1]];
        let slc_vec = [lps_affine[0][2], lps_affine[1][2], lps_affine[2][2]];
        let col_spacing = norm(col_vec);
        let row_spacing = norm(row_vec);
        let slc_spacing = norm(slc_vec);
        if !col_spacing.is_finite()
            || !row_spacing.is_finite()
            || !slc_spacing.is_finite()
            || col_spacing <= 1e-9
            || row_spacing <= 1e-9
            || slc_spacing <= 1e-9
        {
            return Err(QibaError::InvalidAlignment {
                reason: "volume affine has non-positive or non-finite voxel spacing".to_string(),
            });
        }
        let inv_lps_affine = invert_4x4(lps_affine).ok_or_else(|| QibaError::InvalidAlignment {
            reason: "volume voxel-to-LPS affine is singular".to_string(),
        })?;
        let origin = [lps_affine[0][3], lps_affine[1][3], lps_affine[2][3]];
        let mut slice_positions_lps = Vec::with_capacity(nz);
        for k in 0..nz {
            let kf = k as f64;
            slice_positions_lps.push([
                origin[0] + kf * slc_vec[0],
                origin[1] + kf * slc_vec[1],
                origin[2] + kf * slc_vec[2],
            ]);
        }
        let plane = PlaneGeometry {
            rows: ny,
            columns: nx,
            row_direction: [
                col_vec[0] / col_spacing,
                col_vec[1] / col_spacing,
                col_vec[2] / col_spacing,
            ],
            column_direction: [
                row_vec[0] / row_spacing,
                row_vec[1] / row_spacing,
                row_vec[2] / row_spacing,
            ],
            row_spacing_mm: row_spacing,
            column_spacing_mm: col_spacing,
        };
        Ok(Self {
            plane,
            frame_of_reference_uid,
            slice_positions_lps,
            slice_spacing_mm: slc_spacing,
            slice_thickness_mm: Some(slc_spacing),
            lps_affine,
            inv_lps_affine,
        })
    }

    /// Volume dimensions `(columns, rows, slices)`.
    #[must_use]
    pub fn shape(&self) -> (usize, usize, usize) {
        (
            self.plane.columns,
            self.plane.rows,
            self.slice_positions_lps.len(),
        )
    }

    /// Physical voxel center (LPS, mm) at continuous voxel index `(col, row, slice)`.
    #[must_use]
    pub fn continuous_voxel_to_lps(&self, col: f64, row: f64, slice: f64) -> [f64; 3] {
        [
            self.lps_affine[0][0] * col
                + self.lps_affine[0][1] * row
                + self.lps_affine[0][2] * slice
                + self.lps_affine[0][3],
            self.lps_affine[1][0] * col
                + self.lps_affine[1][1] * row
                + self.lps_affine[1][2] * slice
                + self.lps_affine[1][3],
            self.lps_affine[2][0] * col
                + self.lps_affine[2][1] * row
                + self.lps_affine[2][2] * slice
                + self.lps_affine[2][3],
        ]
    }

    /// Convert a physical LPS coordinate (mm) into continuous voxel indices `(col, row, slice)`.
    #[must_use]
    pub fn lps_to_continuous_voxel(&self, lps: [f64; 3]) -> [f64; 3] {
        let p = [lps[0], lps[1], lps[2], 1.0];
        std::array::from_fn(|row| {
            (0..4)
                .map(|col| self.inv_lps_affine[row][col] * p[col])
                .sum()
        })
    }

    /// 4x4 voxel-to-LPS affine in millimeters.
    #[must_use]
    pub fn lps_affine(&self) -> [[f64; 4]; 4] {
        self.lps_affine
    }

    /// 4x4 LPS-to-voxel inverse affine in millimeters.
    #[must_use]
    pub fn inv_lps_affine(&self) -> [[f64; 4]; 4] {
        self.inv_lps_affine
    }

    /// 4x4 voxel-to-RAS affine in millimeters (`diag(-1, -1, +1) * lps_affine`).
    #[must_use]
    pub fn voxel_to_ras_affine_mm(&self) -> [[f64; 4]; 4] {
        [
            self.lps_affine[0].map(|v| -v),
            self.lps_affine[1].map(|v| -v),
            self.lps_affine[2],
            [0.0, 0.0, 0.0, 1.0],
        ]
    }

    /// Voxel volume in cubic millimeters.
    #[must_use]
    pub fn voxel_volume_mm3(&self) -> f64 {
        self.plane.column_spacing_mm * self.plane.row_spacing_mm * self.slice_spacing_mm
    }
}

/// Decoded 3D volume paired with its physical LPS geometry.
#[derive(Debug, Clone)]
pub struct SingleVolume {
    /// Validated physical LPS stack geometry.
    pub geometry: StackGeometry,
    /// Decoded signal volume with shape `(columns, rows, slices)`.
    pub data: Array3<f32>,
    /// Optional provenance paths.
    pub reference_slice_paths: Vec<PathBuf>,
    /// Optional per-slice frame indices.
    pub reference_frame_indices: Vec<usize>,
    /// Number of combined source echoes (1 or 2).
    pub echo_count: usize,
}

/// Decoded 4D multi-contrast volume paired with its 3D spatial geometry.
#[derive(Debug, Clone)]
pub struct MultiContrastVolume {
    /// Validated 3D spatial LPS geometry.
    pub geometry: StackGeometry,
    /// Decoded 4D signal volume with shape `(nx, ny, nz, nt)`.
    pub data: Array4<f32>,
}

/// Load a 3D NIfTI-1 volume (`.nii` or `.nii.gz`) into a [`SingleVolume`].
///
/// # Errors
/// Returns [`QibaError`] if reading or affine extraction fails.
pub fn load_nifti_3d(path: &Path, frame_of_reference_uid: String) -> Result<SingleVolume> {
    let obj: InMemNiftiObject =
        ReaderOptions::new()
            .read_file(path)
            .map_err(|err| QibaError::InvalidAlignment {
                reason: format!("reading 3D NIfTI '{}': {err}", path.display()),
            })?;
    let affine = extract_ras_affine(obj.header())?;
    let dyn_arr =
        obj.into_volume()
            .into_ndarray::<f32>()
            .map_err(|err| QibaError::DimensionMismatch {
                reason: format!("decoding 3D NIfTI '{}': {err}", path.display()),
            })?;
    let data: Array3<f32> =
        dyn_arr
            .into_dimensionality::<Ix3>()
            .map_err(|err| QibaError::DimensionMismatch {
                reason: format!("expected 3D NIfTI '{}': {err}", path.display()),
            })?;
    let geometry = StackGeometry::from_ras_affine(data.dim(), affine, frame_of_reference_uid)?;
    Ok(SingleVolume {
        geometry,
        data,
        reference_slice_paths: Vec::new(),
        reference_frame_indices: Vec::new(),
        echo_count: 1,
    })
}

/// Load a 4D NIfTI-1 volume (`.nii` or `.nii.gz`) into a [`MultiContrastVolume`].
///
/// # Errors
/// Returns [`QibaError`] if reading or affine extraction fails.
pub fn load_nifti_4d(path: &Path, frame_of_reference_uid: String) -> Result<MultiContrastVolume> {
    let obj: InMemNiftiObject =
        ReaderOptions::new()
            .read_file(path)
            .map_err(|err| QibaError::InvalidAlignment {
                reason: format!("reading 4D NIfTI '{}': {err}", path.display()),
            })?;
    let affine = extract_ras_affine(obj.header())?;
    let dyn_arr =
        obj.into_volume()
            .into_ndarray::<f32>()
            .map_err(|err| QibaError::DimensionMismatch {
                reason: format!("decoding 4D NIfTI '{}': {err}", path.display()),
            })?;
    let data: Array4<f32> =
        dyn_arr
            .into_dimensionality::<Ix4>()
            .map_err(|err| QibaError::DimensionMismatch {
                reason: format!("expected 4D NIfTI '{}': {err}", path.display()),
            })?;
    let (nx, ny, nz, _) = data.dim();
    let geometry = StackGeometry::from_ras_affine((nx, ny, nz), affine, frame_of_reference_uid)?;
    Ok(MultiContrastVolume { geometry, data })
}

/// Write a 3D `u16` label volume as NIfTI-1 preserving the RAS affine of `geometry`.
///
/// # Errors
/// Returns [`QibaError::InvalidAlignment`] on I/O failure.
pub fn write_nifti_u16(path: &Path, data: &Array3<u16>, geometry: &StackGeometry) -> Result<()> {
    let header = build_header_from_geometry(geometry, data.dim());
    WriterOptions::new(path)
        .reference_header(&header)
        .write_nifti(data)
        .map_err(|err| QibaError::InvalidAlignment {
            reason: format!("writing u16 NIfTI '{}': {err}", path.display()),
        })
}

/// Write a 3D `f32` quantitative map as NIfTI-1 preserving the RAS affine of `geometry`.
///
/// # Errors
/// Returns [`QibaError::InvalidAlignment`] on I/O failure.
pub fn write_nifti_f32(path: &Path, data: &Array3<f32>, geometry: &StackGeometry) -> Result<()> {
    let header = build_header_from_geometry(geometry, data.dim());
    WriterOptions::new(path)
        .reference_header(&header)
        .write_nifti(data)
        .map_err(|err| QibaError::InvalidAlignment {
            reason: format!("writing f32 NIfTI '{}': {err}", path.display()),
        })
}

fn build_header_from_geometry(
    geometry: &StackGeometry,
    dims: (usize, usize, usize),
) -> NiftiHeader {
    let ras = geometry.voxel_to_ras_affine_mm();
    NiftiHeader {
        dim: [3, dims.0 as u16, dims.1 as u16, dims.2 as u16, 1, 1, 1, 1],
        pixdim: [
            1.0,
            geometry.plane.column_spacing_mm as f32,
            geometry.plane.row_spacing_mm as f32,
            geometry.slice_spacing_mm as f32,
            0.0,
            0.0,
            0.0,
            0.0,
        ],
        sform_code: 1,
        qform_code: 0,
        srow_x: ras[0].map(|v| v as f32),
        srow_y: ras[1].map(|v| v as f32),
        srow_z: ras[2].map(|v| v as f32),
        ..NiftiHeader::default()
    }
}

fn extract_ras_affine(hdr: &NiftiHeader) -> Result<[[f64; 4]; 4]> {
    if hdr.sform_code > 0 {
        return Ok([
            hdr.srow_x.map(f64::from),
            hdr.srow_y.map(f64::from),
            hdr.srow_z.map(f64::from),
            [0.0, 0.0, 0.0, 1.0],
        ]);
    }
    let m = hdr.affine();
    Ok([
        [m[(0, 0)], m[(0, 1)], m[(0, 2)], m[(0, 3)]],
        [m[(1, 0)], m[(1, 1)], m[(1, 2)], m[(1, 3)]],
        [m[(2, 0)], m[(2, 1)], m[(2, 2)], m[(2, 3)]],
        [0.0, 0.0, 0.0, 1.0],
    ])
}

fn cross(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

fn norm(v: [f64; 3]) -> f64 {
    (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt()
}

/// Invert a 4x4 matrix via Gauss-Jordan elimination with partial pivoting.
#[must_use]
pub fn invert_4x4(m: [[f64; 4]; 4]) -> Option<[[f64; 4]; 4]> {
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
        for r in 0..4 {
            if r != col {
                let factor = a[r][col];
                for c in 0..8 {
                    a[r][c] -= factor * a[col][c];
                }
            }
        }
    }
    let mut inv = [[0.0_f64; 4]; 4];
    for r in 0..4 {
        for c in 0..4 {
            inv[r][c] = a[r][c + 4];
        }
    }
    Some(inv)
}
