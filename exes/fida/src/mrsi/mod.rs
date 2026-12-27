//! Multi-voxel MR Spectroscopic Imaging (MRSI / CSI) readers, geometry,
//! optional spatial k-space Hamming filtering, and voxel QC / auto-masking.
//!
//! Single-voxel FID-A readers (`io::niimrs`, `io::rda`) remain unchanged and
//! continue to reject multi-voxel grids; this module handles grids with
//! `nx * ny * nz > 1` while guaranteeing bit-identical single-voxel extraction
//! (conjugation, ppm/time axes, timing units) when a voxel is exported to
//! LCModel `.RAW` or QUEST.

pub mod mask;
pub mod niimrs;
pub mod rda;
pub mod spatial;

use crate::io::common::{fresh_flags, time_axis, Res};
use crate::io::detect::Format;
use crate::io::geometry::Voxel;
use crate::spectra::{Dims, Spectra};
use num_complex::Complex64;
use serde_json::{json, Value};

/// Maximum allowed uncompressed MRSI payload in bytes (512 MB).
pub const MAX_MRSI_BYTES: usize = 512 * 1024 * 1024;

/// Spatial geometry of an MRSI grid (RAS+ mm).
#[derive(Clone, Debug)]
pub struct GridGeometry {
    /// 4x4 row-major affine mapping 0-based grid index `(x, y, z)` to RAS+ mm.
    pub affine: [[f64; 4]; 4],
    pub sform: Option<[[f64; 4]; 4]>,
    pub qform: Option<[[f64; 4]; 4]>,
    pub sform_code: i16,
    pub qform_code: i16,
    /// Voxel edge lengths in mm (column norms of `affine`).
    pub voxel_size_mm: [f64; 3],
    /// Source NIfTI version (`Some(1)`, `Some(2)`, or `None` for RDA).
    pub source_nifti_version: Option<u8>,
    pub source: &'static str,
    /// Optional VOI prescription box (1x1x1 affine, center at 0, spans -0.5..0.5).
    pub voi: Option<Voxel>,
}

impl GridGeometry {
    /// World RAS+ mm coordinate of voxel center `(x, y, z)`.
    pub fn voxel_center_mm(&self, x: usize, y: usize, z: usize) -> [f64; 3] {
        let a = &self.affine;
        let (xf, yf, zf) = (x as f64, y as f64, z as f64);
        [
            a[0][0] * xf + a[0][1] * yf + a[0][2] * zf + a[0][3],
            a[1][0] * xf + a[1][1] * yf + a[1][2] * zf + a[1][3],
            a[2][0] * xf + a[2][1] * yf + a[2][2] * zf + a[2][3],
        ]
    }

    /// 1x1x1 voxel box affine for grid cell `(x, y, z)` (matches `Voxel` convention).
    pub fn voxel_affine(&self, x: usize, y: usize, z: usize) -> [[f64; 4]; 4] {
        let mut out = self.affine;
        let center = self.voxel_center_mm(x, y, z);
        out[0][3] = center[0];
        out[1][3] = center[1];
        out[2][3] = center[2];
        out
    }

    pub fn to_json(&self) -> Value {
        json!({
            "affine": self.affine,
            "sform": self.sform,
            "qform": self.qform,
            "sformCode": self.sform_code,
            "qformCode": self.qform_code,
            "voxelSizeMm": self.voxel_size_mm,
            "sourceNiftiVersion": self.source_nifti_version,
            "space": "RAS",
            "source": self.source,
            "voi": self.voi.as_ref().map(Voxel::to_json),
        })
    }
}

/// Complete multi-voxel MRSI grid in spatial image space.
#[derive(Clone, Debug)]
pub struct MrGrid {
    /// Grid dimensions `[nx, ny, nz]`, with `nx * ny * nz > 1`.
    pub dims: [usize; 3],
    /// Number of complex time points per voxel FID.
    pub n_pts: usize,
    /// Voxel-major complex FIDs, already conjugated to match FID-A's `Spectra`
    /// convention (`fids[((z * ny + y) * nx + x) * n_pts + t]`).
    pub fids: Vec<Complex64>,
    pub geometry: GridGeometry,
    pub dwelltime: f64,
    pub spectralwidth: f64,
    /// Larmor frequency in Hz (`SpectrometerFrequency * 1e6`).
    pub txfrq: f64,
    /// Field strength in Tesla.
    pub bo: f64,
    /// Echo time in milliseconds.
    pub te: f64,
    /// Repetition time in milliseconds.
    pub tr: f64,
    /// Mixing time in milliseconds (STEAM), if present.
    pub tm: Option<f64>,
    pub seq: String,
    pub date: String,
    pub manufacturer: Option<String>,
    pub nucleus: String,
    pub raw_averages: usize,
    /// Center frequency in ppm (`4.65` for NIfTI-MRS, `4.6082` for RDA).
    pub center_ppm: f64,
    pub format_label: &'static str,
    pub hamming_applied: bool,
    pub warnings: Vec<String>,
}

impl MrGrid {
    pub fn total_voxels(&self) -> usize {
        self.dims[0] * self.dims[1] * self.dims[2]
    }

    /// Linear voxel index matching NIfTI Fortran order: `x + nx * (y + ny * z)`.
    pub fn voxel_index(&self, x: usize, y: usize, z: usize) -> usize {
        x + self.dims[0] * (y + self.dims[1] * z)
    }

    pub fn voxel_coords(&self, idx: usize) -> (usize, usize, usize) {
        let nx = self.dims[0];
        let ny = self.dims[1];
        let x = idx % nx;
        let y = (idx / nx) % ny;
        let z = idx / (nx * ny);
        (x, y, z)
    }

    pub fn voxel_fid(&self, x: usize, y: usize, z: usize) -> &[Complex64] {
        let base = self.voxel_index(x, y, z) * self.n_pts;
        &self.fids[base..base + self.n_pts]
    }

    pub fn voxel_fid_mut(&mut self, x: usize, y: usize, z: usize) -> &mut [Complex64] {
        let base = self.voxel_index(x, y, z) * self.n_pts;
        &mut self.fids[base..base + self.n_pts]
    }

    /// Frequency ppm axis shared by all voxels in this grid.
    /// Matches `fftshift(ifft(fid))` where 0 Hz (DC) lands at index `n_pts / 2`
    /// for both even and odd point counts.
    pub fn ppm_axis(&self) -> Vec<f64> {
        let n = self.n_pts;
        let nf = n.max(1) as f64;
        let mid = (n / 2) as f64;
        let f0_mhz = if self.txfrq > 0.0 {
            self.txfrq / 1e6
        } else {
            self.bo * 42.577
        };
        let sw_ppm = if f0_mhz > 0.0 {
            self.spectralwidth / f0_mhz
        } else {
            10.0
        };
        (0..n)
            .map(|k| self.center_ppm - ((k as f64) - mid) * (sw_ppm / nf))
            .collect()
    }

    /// Extract a single voxel `(x, y, z)` as a standard FID-A `Spectra` struct.
    pub fn extract_voxel(&self, x: usize, y: usize, z: usize) -> Res<Spectra> {
        if x >= self.dims[0] || y >= self.dims[1] || z >= self.dims[2] {
            return Err(format!(
                "Voxel ({x}, {y}, {z}) is out of bounds for grid {}x{}x{}.",
                self.dims[0], self.dims[1], self.dims[2]
            ));
        }
        let mut flags = fresh_flags();
        flags.averaged = true;
        flags.addedrcvrs = true;
        Ok(Spectra {
            fids: self.voxel_fid(x, y, z).to_vec(),
            sz: vec![self.n_pts, 1],
            dims: Dims { t: 1, ..Dims::default() },
            ppm: self.ppm_axis(),
            t: time_axis(self.dwelltime, self.n_pts),
            spectralwidth: self.spectralwidth,
            dwelltime: self.dwelltime,
            txfrq: self.txfrq,
            te: self.te,
            tm: self.tm,
            tr: self.tr,
            bo: self.bo,
            seq: self.seq.clone(),
            date: self.date.clone(),
            averages: 1,
            raw_averages: self.raw_averages,
            subspecs: 1,
            raw_subspecs: 1,
            points_to_leftshift: 0.0,
            flags,
            nucleus: self.nucleus.clone(),
        })
    }
}

/// Fast header sniff: returns true when `bytes` is a multi-voxel MRSI dataset
/// (`nx * ny * nz > 1`) for the given format.
pub fn is_mrsi(format: Format, bytes: &[u8]) -> bool {
    match format {
        Format::NiftiMrs => niimrs::is_mrsi(bytes),
        Format::SiemensRda => rda::is_mrsi(bytes),
        _ => false,
    }
}

/// Load a multi-voxel MRSI dataset for a supported format.
pub fn load_mrsi(format: Format, bytes: &[u8]) -> Res<MrGrid> {
    match format {
        Format::NiftiMrs => niimrs::load_mrsi(bytes),
        Format::SiemensRda => rda::load_mrsi(bytes),
        other => Err(format!("MRSI loading is not supported for {}.", other.label())),
    }
}
