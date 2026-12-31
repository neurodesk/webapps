//! WebAssembly bindings for the MP2RAGE T1-mapping core.
//!
//! The browser (NiiVue) parses NIfTI/DICOM in JS and hands the core flat
//! `Float32Array`s in on-disk NIfTI order (first index fastest). We rebuild
//! `ndarray` volumes, run the shared `mp2rage_core::pipeline`, and return flat
//! arrays. The heavy work runs in a Web Worker so the UI stays responsive.
//!
//! Volume layout (all flat arrays): index = i + nx*(j + ny*k); a 4D SA2RAGE
//! image stacks the two volumes with t slowest (t*nx*ny*nz + ...).

use ndarray::Array3;
use wasm_bindgen::prelude::*;

use mp2rage_core::denoise;
use mp2rage_core::dicom;
use mp2rage_core::model::{Mp2rageParams, Sa2rageParams};
use mp2rage_core::pipeline::{run_b1map, run_sa2rage};
use mp2rage_core::Affine;

fn arr3(data: &[f32], nx: usize, ny: usize, nz: usize) -> Array3<f64> {
    Array3::from_shape_fn((nx, ny, nz), |(i, j, k)| data[i + nx * (j + ny * k)] as f64)
}
fn arr3_component(data: &[f32], nx: usize, ny: usize, nz: usize, t: usize) -> Array3<f64> {
    let plane = nx * ny * nz;
    Array3::from_shape_fn((nx, ny, nz), |(i, j, k)| data[t * plane + i + nx * (j + ny * k)] as f64)
}
fn flat_ifast(a: &Array3<f64>) -> Vec<f32> {
    let (nx, ny, nz) = a.dim();
    let mut v = vec![0f32; nx * ny * nz];
    for k in 0..nz {
        for j in 0..ny {
            for i in 0..nx {
                v[i + nx * (j + ny * k)] = a[[i, j, k]] as f32;
            }
        }
    }
    v
}
fn aff(a: &[f32]) -> Affine {
    let mut m = [[0f64; 4]; 4];
    for r in 0..4 {
        for c in 0..4 {
            m[r][c] = a[r * 4 + c] as f64;
        }
    }
    m
}
fn mp_params(p: &[f64]) -> Mp2rageParams {
    Mp2rageParams {
        tr: p[0], tis: (p[1], p[2]), flip: (p[3], p[4]), nz: (p[5], p[6]), flash_tr: p[7], inv_eff: p[8],
        t1_b1_slope: p.get(9).copied().unwrap_or(0.0), b1_scale: p.get(10).copied().unwrap_or(1.0),
    }
}
fn sa_params(p: &[f64]) -> Sa2rageParams {
    Sa2rageParams { tr: p[0], tis: (p[1], p[2]), flip: (p[3], p[4]), nz: (p[5], p[6]), flash_tr: p[7], average_t1: p[8] }
}

/// Result of a correction: flat volumes (i fastest) in the MP2RAGE grid.
#[wasm_bindgen]
pub struct T1Result {
    t1: Vec<f32>,
    b1: Vec<f32>,
    uni_corr: Vec<f32>,
    t1_uncorr: Vec<f32>,
    dims: Vec<u32>,
    sign_voxels: u32,
}

#[wasm_bindgen]
impl T1Result {
    /// B1-corrected T1 (ms).
    #[wasm_bindgen(getter)]
    pub fn t1(&self) -> Vec<f32> {
        self.t1.clone()
    }
    /// Relative B1 map on the MP2RAGE grid.
    #[wasm_bindgen(getter)]
    pub fn b1(&self) -> Vec<f32> {
        self.b1.clone()
    }
    /// B1-corrected UNI (0..4095).
    #[wasm_bindgen(getter)]
    pub fn uni_corr(&self) -> Vec<f32> {
        self.uni_corr.clone()
    }
    /// Uncorrected T1 (ms).
    #[wasm_bindgen(getter)]
    pub fn t1_uncorr(&self) -> Vec<f32> {
        self.t1_uncorr.clone()
    }
    /// Output dims [nx, ny, nz].
    #[wasm_bindgen(getter)]
    pub fn dims(&self) -> Vec<u32> {
        self.dims.clone()
    }
    /// SA2RAGE voxels whose first image got its sign back (see `sign.rs`).
    #[wasm_bindgen(getter)]
    pub fn sign_voxels(&self) -> u32 {
        self.sign_voxels
    }
}

/// B1-corrected T1 from MP2RAGE UNI + INV2 + SA2RAGE (2-volume) source.
///
/// Pass an empty `inv2` slice to derive a mask from |UNI - median(UNI)|.
/// `dims`/`sa_dims` are `[nx,ny,nz]`; affines are row-major 4x4 (len 16);
/// `mp` = [TR,TI1,TI2,FA1,FA2,NZ1,NZ2,TRFLASH,invEff] and, if wanted, the slope of T1
/// on B1 to take out (ms per 0.1 of B1) and the B1 factor (see `Mp2rageParams`);
/// `sa` params = [TR,TI1,TI2,FA1,FA2,NZ1,NZ2,TRFLASH,avgT1].
#[wasm_bindgen]
pub fn t1map_sa2rage(
    uni: &[f32],
    inv2: &[f32],
    sa: &[f32],
    dims: &[u32],
    uni_aff: &[f32],
    sa_dims: &[u32],
    sa_aff: &[f32],
    mp: &[f64],
    sa_p: &[f64],
    fallback_uncorrected: bool,
) -> Result<T1Result, JsError> {
    if !(9..=11).contains(&mp.len()) {
        return Err(JsError::new("Supply all nine MP2RAGE acquisition parameters."));
    }
    if sa_p.len() != 9 {
        return Err(JsError::new("Supply all nine SA2RAGE acquisition parameters."));
    }
    let (nx, ny, nz) = (dims[0] as usize, dims[1] as usize, dims[2] as usize);
    let (sx, sy, sz) = (sa_dims[0] as usize, sa_dims[1] as usize, sa_dims[2] as usize);
    let inv2 = (!inv2.is_empty()).then(|| arr3(inv2, nx, ny, nz));
    let out = run_sa2rage(
        &arr3(uni, nx, ny, nz),
        inv2.as_ref(),
        &arr3_component(sa, sx, sy, sz, 0),
        &arr3_component(sa, sx, sy, sz, 1),
        &aff(uni_aff),
        &aff(sa_aff),
        &mp_params(mp),
        &sa_params(sa_p),
        fallback_uncorrected,
        false, // the sign of the first SA2RAGE image is put back
    ).map_err(|message| JsError::new(&message))?;
    Ok(T1Result {
        t1: flat_ifast(&out.t1_corr),
        b1: flat_ifast(&out.b1),
        uni_corr: flat_ifast(&out.uni_corr),
        t1_uncorr: flat_ifast(&out.t1_uncorr),
        dims: vec![nx as u32, ny as u32, nz as u32],
        sign_voxels: out.sign_voxels as u32,
    })
}

/// B1-corrected T1 from MP2RAGE UNI + INV2 + a generic B1 map.
/// Pass an empty `inv2` slice to derive a mask from |UNI - median(UNI)|.
/// `kind`: 0 = tfl (flip x10), 1 = percent, 2 = relative.
/// `extend_fov`: smoothly extrapolate a too-small B1 FOV to cover the brain.
#[wasm_bindgen]
pub fn t1map_b1(
    uni: &[f32],
    inv2: &[f32],
    b1_map: &[f32],
    dims: &[u32],
    uni_aff: &[f32],
    b1_dims: &[u32],
    b1_aff: &[f32],
    kind: u32,
    ref_angle: f64,
    mp: &[f64],
    extend_fov: bool,
    fallback_uncorrected: bool,
) -> Result<T1Result, JsError> {
    if !(9..=11).contains(&mp.len()) {
        return Err(JsError::new("Supply all nine MP2RAGE acquisition parameters."));
    }
    let (nx, ny, nz) = (dims[0] as usize, dims[1] as usize, dims[2] as usize);
    let (bx, by, bz) = (b1_dims[0] as usize, b1_dims[1] as usize, b1_dims[2] as usize);
    let kind_s = match kind {
        1 => "percent",
        2 => "relative",
        _ => "tfl",
    };
    let inv2 = (!inv2.is_empty()).then(|| arr3(inv2, nx, ny, nz));
    let out = run_b1map(
        &arr3(uni, nx, ny, nz),
        inv2.as_ref(),
        &arr3(b1_map, bx, by, bz),
        &aff(uni_aff),
        &aff(b1_aff),
        kind_s,
        ref_angle,
        &mp_params(mp),
        extend_fov,
        fallback_uncorrected,
    ).map_err(|message| JsError::new(&message))?;
    Ok(T1Result {
        t1: flat_ifast(&out.t1_corr),
        b1: flat_ifast(&out.b1),
        uni_corr: flat_ifast(&out.uni_corr),
        t1_uncorr: flat_ifast(&out.t1_uncorr),
        dims: vec![nx as u32, ny as u32, nz as u32],
        sign_voxels: out.sign_voxels as u32,
    })
}

/// A DICOM series parsed into a volume + geometry + detected role + params.
#[wasm_bindgen]
pub struct DicomVolume {
    data: Vec<f32>,   // i-fastest, length nx*ny*nz*nt
    dims: Vec<u32>,   // [nx, ny, nz, nt]
    affine: Vec<f32>, // row-major 4x4 (RAS)
    role: String,
    params: Vec<f64>,     // MP2RAGE [TR,TI1,TI2,FA1,FA2,NZ1,NZ2] or empty
    image_type: String,   // DICOM (0008,0008) tokens joined by '\'
    series_desc: String,  // SeriesDescription / ProtocolName-ish label
    flip_angle: f64,      // degrees, 0 if the header does not give it
    ref_voltage: f64,     // volts, 0 if the header does not give it
    skipped: String,      // why DICOM files were left out, empty if none were
}

#[wasm_bindgen]
impl DicomVolume {
    #[wasm_bindgen(getter)]
    pub fn data(&self) -> Vec<f32> { self.data.clone() }
    #[wasm_bindgen(getter)]
    pub fn dims(&self) -> Vec<u32> { self.dims.clone() }
    #[wasm_bindgen(getter)]
    pub fn affine(&self) -> Vec<f32> { self.affine.clone() }
    #[wasm_bindgen(getter)]
    pub fn role(&self) -> String { self.role.clone() }
    #[wasm_bindgen(getter)]
    pub fn params(&self) -> Vec<f64> { self.params.clone() }
    /// DICOM ImageType (0008,0008) tokens joined by '\' (e.g. "ORIGINAL\PRIMARY\M\ND").
    #[wasm_bindgen(getter)]
    pub fn image_type(&self) -> String { self.image_type.clone() }
    /// SeriesDescription (for duplicate/similar-series detection).
    #[wasm_bindgen(getter)]
    pub fn series_desc(&self) -> String { self.series_desc.clone() }
    #[wasm_bindgen(getter)]
    pub fn flip_angle(&self) -> f64 { self.flip_angle }
    #[wasm_bindgen(getter)]
    pub fn ref_voltage(&self) -> f64 { self.ref_voltage }
    /// "N DICOM file(s) left out: reason", or empty.
    #[wasm_bindgen(getter)]
    pub fn skipped(&self) -> String { self.skipped.clone() }
}

/// Parse one DICOM series given all its files concatenated, with `offsets`
/// delimiting each file (length = nfiles + 1, byte offsets into `concat`).
#[wasm_bindgen]
pub fn parse_dicom_series(concat: &[u8], offsets: &[u32]) -> Result<DicomVolume, JsValue> {
    let mut files = Vec::new();
    let mut bad = Vec::new();
    for w in offsets.windows(2) {
        let (s, e) = (w[0] as usize, w[1] as usize);
        if e <= concat.len() && s < e {
            match dicom::parse(&concat[s..e]) {
                Ok(df) => files.push(df),
                // files that are not DICOM at all need no message
                Err(why) => if concat[s..e].get(128..132) == Some(b"DICM") { bad.push(why) },
            }
        }
    }
    let skipped = bad.first().map(|why| format!("{} DICOM file(s) left out: {why}", bad.len())).unwrap_or_default();
    if files.is_empty() {
        return Err(JsValue::from_str(&format!("no readable (uncompressed) DICOM files in this folder. {skipped}")));
    }
    let params = dicom::mp2rage_params(&files[0]).unwrap_or_default();
    let s = dicom::assemble(files).map_err(|e| JsValue::from_str(&e))?;
    let mut affine = Vec::with_capacity(16);
    for r in 0..4 {
        for c in 0..4 {
            affine.push(s.affine[r][c] as f32);
        }
    }
    let image_type = s.rep.image_type.join("\\");
    let series_desc = s.rep.series_desc.clone();
    let flip_angle = s.rep.flip_angle;
    let ref_voltage = dicom::reference_voltage(&s.rep);
    Ok(DicomVolume {
        data: s.data,
        dims: vec![s.nx as u32, s.ny as u32, s.nz as u32, s.nt as u32],
        affine,
        role: s.role,
        params,
        image_type,
        series_desc,
        flip_angle,
        ref_voltage,
        skipped,
    })
}

/// A derived DICOM series: all files concatenated, delimited by `offsets`.
#[wasm_bindgen]
pub struct DicomOut {
    data: Vec<u8>,
    offsets: Vec<u32>,
}
#[wasm_bindgen]
impl DicomOut {
    #[wasm_bindgen(getter)]
    pub fn data(&self) -> Vec<u8> { self.data.clone() }
    #[wasm_bindgen(getter)]
    pub fn offsets(&self) -> Vec<u32> { self.offsets.clone() }
}

/// Write a derived T1 (ms) DICOM series from the source DICOM bytes (`concat` +
/// `offsets`, as passed to `parse_dicom_series`) and the computed T1 volume
/// (i-fastest, on the source grid). `salt` makes the generated UIDs unique.
/// When `deidentify` is true, the derived output keeps only a whitelist of
/// technical/geometry/rendering/UID tags (everything else, including all source
/// PHI and private groups, is dropped by omission) and the study/frame-of-
/// reference UIDs are re-mapped to break linkage back to the source.
#[wasm_bindgen]
pub fn write_dicom_t1(concat: &[u8], offsets: &[u32], t1: &[f32], dims: &[u32], salt: &str, deidentify: bool) -> Result<DicomOut, JsValue> {
    let sources: Vec<&[u8]> = offsets.windows(2).filter_map(|w| {
        let (s, e) = (w[0] as usize, w[1] as usize);
        if e <= concat.len() && s < e { Some(&concat[s..e]) } else { None }
    }).collect();
    let (nx, ny, nz) = (dims[0] as usize, dims[1] as usize, dims[2] as usize);
    let files = dicom::write_derived_series(&sources, t1, nx, ny, nz, salt, deidentify).map_err(|e| JsValue::from_str(&e))?;
    let mut data = Vec::new();
    let mut offs = vec![0u32];
    for f in &files {
        data.extend_from_slice(f);
        offs.push(data.len() as u32);
    }
    Ok(DicomOut { data, offsets: offs })
}

/// Denoise a UNI (O'Brien robust combination) -> UNI-DEN. Flat i-fastest arrays;
/// `mf` is the noise regularization multiplier. Returns the denoised UNI (0..4095).
#[wasm_bindgen]
pub fn denoise_uni(uni: &[f32], inv1: &[f32], inv2: &[f32], dims: &[u32], mf: f64) -> Vec<f32> {
    let (nx, ny, nz) = (dims[0] as usize, dims[1] as usize, dims[2] as usize);
    let out = denoise::robust_combination(&arr3(uni, nx, ny, nz), &arr3(inv1, nx, ny, nz), &arr3(inv2, nx, ny, nz), mf);
    flat_ifast(&out)
}

/// Library version string (for the UI footer / provenance).
#[wasm_bindgen]
pub fn version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[cfg(test)]
mod tests {
    #[test]
    fn says_how_many_dicom_files_were_left_out() {
        let us = |elem: u8, value: u8| [0x28, 0, elem, 0, b'U', b'S', 2, 0, value, 0];
        let header = [&[0; 128][..], b"DICM", &us(0x10, 1), &us(0x11, 1)].concat();
        let image = [&header[..], &[0xE0, 0x7F, 0x10, 0, b'O', b'W', 0, 0, 2, 0, 0, 0, 7, 0]].concat();
        let skipped = |extra: &[u8]| {
            let ends = [0, image.len() as u32, (image.len() + extra.len()) as u32];
            super::parse_dicom_series(&[&image, extra].concat(), &ends).ok().unwrap().skipped()
        };
        assert!(skipped(&header).starts_with("1 DICOM file(s) left out: no pixel data"));
        assert_eq!(skipped(b"stray"), "");
    }
}
