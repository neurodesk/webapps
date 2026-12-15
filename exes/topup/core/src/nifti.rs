// Rust port of FSL topup. Minimal NIfTI-1 reading and writing (new code; the header layout follows
// the public NIfTI-1 standard, and the output headers follow what FSL topup writes).
// Distributed under the FSL licence, solely for non-commercial use; see LICENCE.FSL.

/// A NIfTI-1 image read as float, x fastest, one `Vec` per volume.
#[derive(Clone, Debug)]
pub struct Image {
    pub dims: [usize; 3],
    pub pixdim: [f32; 3],
    pub vols: Vec<Vec<f32>>,
    /// The input header converted to little endian, used as the template for outputs.
    pub header: [u8; 348],
}

/// FSL intent codes for topup outputs.
pub const INTENT_TOPUP_CUBIC_SPLINE_COEFFICIENTS: i16 = 2016;
pub const INTENT_TOPUP_FIELD: i16 = 2018;

fn rd16(b: &[u8], o: usize, le: bool) -> i16 {
    let a = [b[o], b[o + 1]];
    if le { i16::from_le_bytes(a) } else { i16::from_be_bytes(a) }
}

fn rd32f(b: &[u8], o: usize, le: bool) -> f32 {
    let a: [u8; 4] = b[o..o + 4].try_into().unwrap();
    if le { f32::from_le_bytes(a) } else { f32::from_be_bytes(a) }
}

/// Decompresses gzip input (if it is gzip), else borrows it.
pub fn maybe_gunzip(bytes: &[u8]) -> Result<std::borrow::Cow<'_, [u8]>, String> {
    if bytes.len() >= 2 && bytes[0] == 0x1f && bytes[1] == 0x8b {
        #[cfg(feature = "gzip")]
        {
            use std::io::Read;
            let mut out = Vec::new();
            flate2::read::MultiGzDecoder::new(bytes)
                .read_to_end(&mut out)
                .map_err(|e| format!("Cannot decompress NIfTI: {e}"))?;
            return Ok(std::borrow::Cow::Owned(out));
        }
        #[cfg(not(feature = "gzip"))]
        return Err("gzip support is not compiled in".into());
    }
    Ok(std::borrow::Cow::Borrowed(bytes))
}

pub fn gzip(bytes: &[u8]) -> Result<Vec<u8>, String> {
    #[cfg(feature = "gzip")]
    {
        use std::io::Write;
        let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        enc.write_all(bytes).and_then(|_| enc.finish()).map_err(|e| e.to_string())
    }
    #[cfg(not(feature = "gzip"))]
    {
        let _ = bytes;
        Err("gzip support is not compiled in".into())
    }
}

/// Reads a 3D or 4D single-file NIfTI-1 (`.nii` or `.nii.gz`).
pub fn read(bytes: &[u8]) -> Result<Image, String> {
    let b = maybe_gunzip(bytes)?;
    if b.len() < 352 {
        return Err("File too short to be NIfTI-1.".into());
    }
    let le = i32::from_le_bytes(b[0..4].try_into().unwrap()) == 348;
    if !le && i32::from_be_bytes(b[0..4].try_into().unwrap()) != 348 {
        return Err("Not a NIfTI-1 file (sizeof_hdr is not 348).".into());
    }
    if &b[344..347] != b"n+1" {
        return Err("Only single-file NIfTI-1 (magic n+1) is supported.".into());
    }
    let dim: Vec<i16> = (0..8).map(|i| rd16(&b, 40 + 2 * i, le)).collect();
    let nd = dim[0];
    if !(3..=4).contains(&nd) && !(nd > 4 && dim[5..=nd as usize].iter().all(|&d| d <= 1)) {
        return Err(format!("Expected a 3D or 4D image, got {nd} dimensions."));
    }
    let dims = [dim[1] as usize, dim[2] as usize, dim[3] as usize];
    let nt = if nd >= 4 { dim[4].max(1) as usize } else { 1 };
    if dims.iter().any(|&d| d == 0) {
        return Err("Image has a zero dimension.".into());
    }
    let datatype = rd16(&b, 70, le);
    let pixdim = [rd32f(&b, 80, le), rd32f(&b, 84, le), rd32f(&b, 88, le)];
    let vox_offset = rd32f(&b, 108, le) as usize;
    let slope = rd32f(&b, 112, le);
    let inter = rd32f(&b, 116, le);
    let (slope, inter) = if slope != 0.0 && slope.is_finite() { (slope, if inter.is_finite() { inter } else { 0.0 }) } else { (1.0, 0.0) };
    let width = match datatype {
        2 | 256 => 1,
        4 | 512 => 2,
        8 | 768 | 16 => 4,
        64 => 8,
        _ => return Err(format!("Unsupported NIfTI datatype {datatype}.")),
    };
    let nvox = dims[0] * dims[1] * dims[2];
    let need = vox_offset + nvox * nt * width;
    if b.len() < need {
        return Err("NIfTI data is shorter than its header says.".into());
    }
    let dec = |c: &[u8]| -> f64 {
        macro_rules! g {
            ($t:ty) => {{
                let a = c.try_into().unwrap();
                (if le { <$t>::from_le_bytes(a) } else { <$t>::from_be_bytes(a) }) as f64
            }};
        }
        match datatype {
            2 => c[0] as f64,
            256 => c[0] as i8 as f64,
            4 => g!(i16),
            512 => g!(u16),
            8 => g!(i32),
            768 => g!(u32),
            16 => g!(f32),
            _ => g!(f64),
        }
    };
    let data = &b[vox_offset..need];
    let vols = (0..nt)
        .map(|t| {
            data[t * nvox * width..(t + 1) * nvox * width]
                .chunks_exact(width)
                .map(|c| (dec(c) as f32) * slope + inter)
                .collect()
        })
        .collect();
    // Little-endian copy of the header fields we reuse.
    let mut h = [0u8; 348];
    h.copy_from_slice(&b[..348]);
    if !le {
        swap_header(&mut h);
    }
    Ok(Image { dims, pixdim, vols, header: h })
}

/// Byte-swaps every numeric field of a big-endian header in place.
fn swap_header(h: &mut [u8; 348]) {
    let sw = |h: &mut [u8; 348], o: usize, n: usize| h[o..o + n].reverse();
    sw(h, 0, 4);
    sw(h, 32, 4);
    sw(h, 36, 2);
    for i in 0..8 {
        sw(h, 40 + 2 * i, 2);
    }
    for o in [56, 60, 64] {
        sw(h, o, 4);
    }
    for o in [68, 70, 72, 74] {
        sw(h, o, 2);
    }
    for i in 0..8 {
        sw(h, 76 + 4 * i, 4);
    }
    for o in [108, 112, 116] {
        sw(h, o, 4);
    }
    sw(h, 120, 2);
    for o in [124, 128, 132, 136, 140, 144] {
        sw(h, o, 4);
    }
    sw(h, 252, 2);
    sw(h, 254, 2);
    for i in 0..18 {
        sw(h, 256 + 4 * i, 4);
    }
}

fn put16(b: &mut [u8], o: usize, v: i16) {
    b[o..o + 2].copy_from_slice(&v.to_le_bytes());
}

fn put32(b: &mut [u8], o: usize, v: f32) {
    b[o..o + 4].copy_from_slice(&v.to_le_bytes());
}

const DESCRIP: &[u8] = b"topup-rs (Rust port of FSL topup)";

/// Builds a float32 NIfTI from `template` (copying geometry) with new data and dimensions.
pub fn write_like(template: &[u8; 348], dims: [usize; 3], nt: usize, data: &[f32], intent: (i16, [f32; 3])) -> Vec<u8> {
    let mut b = vec![0u8; 352 + data.len() * 4];
    b[..348].copy_from_slice(template);
    b[0..4].copy_from_slice(&348i32.to_le_bytes());
    put16(&mut b, 40, if nt > 1 { 4 } else { 3 });
    for a in 0..3 {
        put16(&mut b, 42 + 2 * a, dims[a] as i16);
    }
    put16(&mut b, 48, nt as i16);
    for a in 5..8 {
        put16(&mut b, 40 + 2 * a, 1);
    }
    put32(&mut b, 56, intent.1[0]);
    put32(&mut b, 60, intent.1[1]);
    put32(&mut b, 64, intent.1[2]);
    put16(&mut b, 68, intent.0);
    put16(&mut b, 70, 16);
    put16(&mut b, 72, 32);
    put32(&mut b, 108, 352.0);
    put32(&mut b, 112, 1.0);
    put32(&mut b, 116, 0.0);
    put32(&mut b, 124, 0.0);
    put32(&mut b, 128, 0.0);
    b[148..228].fill(0);
    b[148..148 + DESCRIP.len()].copy_from_slice(DESCRIP);
    b[344..348].copy_from_slice(b"n+1\0");
    for (n, v) in data.iter().enumerate() {
        b[352 + 4 * n..356 + 4 * n].copy_from_slice(&v.to_le_bytes());
    }
    b
}

/// The topup `_fieldcoef` file: coefficients with pixdim = knot spacing, intent parameters = the
/// field's voxel size and a qform translation equal to the field's matrix size.
pub fn write_fieldcoef(csz: [usize; 3], ksp: [usize; 3], vxs: [f64; 3], fsz: [usize; 3], coef: &[f64]) -> Vec<u8> {
    let mut h = [0u8; 348];
    put32(&mut h, 76, 1.0); // qfac
    for a in 0..3 {
        put32(&mut h, 80 + 4 * a, ksp[a] as f32);
    }
    for o in [92, 96, 100, 104] {
        put32(&mut h, o, 1.0); // pixdim[4..7], as FSL writes them
    }
    for (row, o) in [280usize, 296, 312].into_iter().enumerate() {
        put32(&mut h, o + 4 * row, 1.0); // identity srow (sform_code stays 0), as FSL writes it
    }
    h[123] = 10; // mm, s
    put16(&mut h, 252, 1); // qform: scanner
    put16(&mut h, 254, 0);
    for a in 0..3 {
        put32(&mut h, 268 + 4 * a, fsz[a] as f32);
    }
    let data: Vec<f32> = coef.iter().map(|&c| c as f32).collect();
    let vf = [vxs[0] as f32, vxs[1] as f32, vxs[2] as f32];
    write_like(&h, csz, 1, &data, (INTENT_TOPUP_CUBIC_SPLINE_COEFFICIENTS, vf))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_float_image() {
        let mut h = [0u8; 348];
        put32(&mut h, 80, 2.0);
        put32(&mut h, 84, 2.0);
        put32(&mut h, 88, 3.0);
        let data: Vec<f32> = (0..2 * 3 * 4 * 2).map(|v| v as f32 * 0.5).collect();
        let bytes = write_like(&h, [2, 3, 4], 2, &data, (0, [0.0; 3]));
        let img = read(&bytes).unwrap();
        assert_eq!(img.dims, [2, 3, 4]);
        assert_eq!(img.vols.len(), 2);
        assert_eq!(img.pixdim, [2.0, 2.0, 3.0]);
        assert_eq!(img.vols[1][0], 12.0);
    }
}
