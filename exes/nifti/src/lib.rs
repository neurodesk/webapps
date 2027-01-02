pub mod accept;
pub mod affine;
#[cfg(any(feature = "gzip", feature = "gzip-zlib-rs"))]
pub mod gzip;
pub mod volume;

/// Converts one unscaled scalar chunk to f64.
pub type ScalarDecoder = fn(&[u8]) -> f64;

/// Size of a NIfTI-1 header plus the four extension bytes.
pub const HEADER_LEN: usize = 352;

/// Byte offset of the NIfTI-1 magic string (`n+1\0` or `ni1\0`).
pub const MAGIC_OFFSET: usize = 344;

/// Raw NIfTI-1 fields, without image acceptance, scaling or geometry policy.
/// Signed dimensions and unmodified f32 values retain malformed header values.
#[derive(Clone, Debug)]
pub struct Nifti1Header {
    pub dim: [i16; 8],
    pub intent_p: [f32; 3],
    pub intent_code: i16,
    pub bitpix: i16,
    pub pixdim: [f32; 8],
    pub vox_offset: f32,
    pub scl_slope: f32,
    pub scl_inter: f32,
    pub qform_code: i16,
    pub sform_code: i16,
    pub quaternion: [f32; 3],
    pub qoffset: [f32; 3],
    pub srow: [[f32; 4]; 3],
    pub xyzt_units: u8,
    datatype: i16,
    little_endian: bool,
}

impl Nifti1Header {
    /// Interprets a bounded header without validating or normalizing its fields.
    /// LE sizeof_hdr equal to 348 selects LE; every other value selects BE.
    /// Callers must retain their own file acceptance checks.
    pub fn decode(bytes: &[u8; 348]) -> Self {
        let le = i32::from_le_bytes(bytes[0..4].try_into().unwrap()) == 348;
        let i16at = |o: usize| {
            let b = [bytes[o], bytes[o + 1]];
            if le {
                i16::from_le_bytes(b)
            } else {
                i16::from_be_bytes(b)
            }
        };
        let f32at = |o: usize| {
            let b: [u8; 4] = bytes[o..o + 4].try_into().unwrap();
            if le {
                f32::from_le_bytes(b)
            } else {
                f32::from_be_bytes(b)
            }
        };
        Self {
            dim: std::array::from_fn(|a| i16at(40 + 2 * a)),
            intent_p: std::array::from_fn(|a| f32at(56 + 4 * a)),
            intent_code: i16at(68),
            bitpix: i16at(72),
            pixdim: std::array::from_fn(|a| f32at(76 + 4 * a)),
            vox_offset: f32at(108),
            scl_slope: f32at(112),
            scl_inter: f32at(116),
            qform_code: i16at(252),
            sform_code: i16at(254),
            quaternion: std::array::from_fn(|a| f32at(256 + 4 * a)),
            qoffset: std::array::from_fn(|a| f32at(268 + 4 * a)),
            srow: std::array::from_fn(|r| std::array::from_fn(|k| f32at(280 + (r * 4 + k) * 4))),
            xyzt_units: bytes[123],
            datatype: i16at(70),
            little_endian: le,
        }
    }

    /// Validates that `bytes` holds at least 348 bytes and has `sizeof_hdr == 348`
    /// in either little- or big-endian byte order, then decodes the raw header.
    pub fn decode_checked(bytes: &[u8]) -> Result<Self, String> {
        if bytes.len() < 348 {
            return Err("header shorter than 348 bytes".to_string());
        }
        let first: [u8; 4] = bytes[0..4].try_into().unwrap();
        if i32::from_le_bytes(first) != 348 && i32::from_be_bytes(first) != 348 {
            return Err("sizeof_hdr is not 348".to_string());
        }
        Ok(Self::decode(bytes[..348].try_into().unwrap()))
    }

    /// Raw NIfTI-1 datatype code (`offset 70`).
    #[inline]
    pub const fn datatype(&self) -> i16 {
        self.datatype
    }

    /// Whether the header was decoded as little-endian.
    #[inline]
    pub const fn is_little_endian(&self) -> bool {
        self.little_endian
    }

    /// NIfTI-1 intensity scaling: returns `(scl_slope, scl_inter)` when `scl_slope` is finite
    /// and non-zero (treating non-finite `scl_inter` as `0.0`), else `(1.0, 0.0)`.
    #[inline]
    pub fn effective_scaling(&self) -> (f64, f64) {
        if self.scl_slope.is_finite() && self.scl_slope != 0.0 {
            let inter = if self.scl_inter.is_finite() {
                self.scl_inter as f64
            } else {
                0.0
            };
            (self.scl_slope as f64, inter)
        } else {
            (1.0, 0.0)
        }
    }

    /// Spatial unit multiplier to convert header coordinates into millimetres (`xyzt_units & 7`).
    #[inline]
    pub const fn spatial_unit_scale(&self) -> f64 {
        match self.xyzt_units & 7 {
            1 => 1000.0, // metres -> mm
            3 => 0.001,  // micrometres -> mm
            _ => 1.0,    // mm or unspecified
        }
    }

    /// Total number of voxels across `dim[1..=dim[0]]` (saturating on overflow).
    pub fn voxel_count(&self) -> u64 {
        let ndim = self.dim[0].clamp(0, 7) as usize;
        let mut count = 1u64;
        for &entry in &self.dim[1..=ndim] {
            count = count.saturating_mul(entry.max(1) as u64);
        }
        count
    }

    /// Selects the scalar conversion once, after caller dimension validation.
    /// Each input chunk must have the returned byte width.
    pub fn scalar_decoder(&self) -> Result<(usize, ScalarDecoder), String> {
        let datatype = self.datatype;
        let le = self.little_endian;
        macro_rules! decoder {
            ($t:ty) => {
                if le {
                    |c: &[u8]| <$t>::from_le_bytes(c.try_into().unwrap()) as f64
                } else {
                    |c: &[u8]| <$t>::from_be_bytes(c.try_into().unwrap()) as f64
                }
            };
        }
        let (width, decode): (usize, ScalarDecoder) = match datatype {
            2 => (1, |c| c[0] as f64),
            256 => (1, |c| c[0] as i8 as f64),
            4 => (2, decoder!(i16)),
            512 => (2, decoder!(u16)),
            8 => (4, decoder!(i32)),
            768 => (4, decoder!(u32)),
            16 => (4, decoder!(f32)),
            64 => (8, decoder!(f64)),
            _ => {
                return Err(format!(
                    "Unsupported NIfTI datatype {datatype}. Use a scalar intensity image."
                ))
            }
        };
        Ok((width, decode))
    }
}

/// Returns `true` when `bytes` begin with the two-byte gzip magic (`0x1f 0x8b`).
#[inline]
pub fn is_gzip(bytes: &[u8]) -> bool {
    bytes.len() >= 2 && bytes[0] == 0x1f && bytes[1] == 0x8b
}

/// Returns `true` when a (decompressed) header carries the NIfTI-1 magic
/// `n+1\0` or `ni1\0` at byte offset 344.
#[inline]
pub fn has_nifti1_magic(header: &[u8]) -> bool {
    if header.len() < MAGIC_OFFSET + 4 {
        return false;
    }
    let magic = &header[MAGIC_OFFSET..MAGIC_OFFSET + 4];
    magic == b"n+1\0" || magic == b"ni1\0"
}

/// Saturating voxel count so size caps still trip on wasm32 (32-bit `usize`).
pub fn product(d: &[usize; 3]) -> usize {
    d[0].saturating_mul(d[1]).saturating_mul(d[2])
}

/// Validates minimum NIfTI-1 file length and magic (`n+1`), then decodes the raw 348-byte header.
pub fn decode_nifti1(buf: &[u8]) -> Result<Nifti1Header, String> {
    if buf.len() < 352 || &buf[344..347] != b"n+1" {
        return Err("Choose a NIfTI image (.nii or .nii.gz).".into());
    }
    Ok(Nifti1Header::decode(buf[..348].try_into().unwrap()))
}

#[inline]
pub fn put16(b: &mut [u8], o: usize, x: i16) {
    b[o..o + 2].copy_from_slice(&x.to_le_bytes());
}

#[inline]
pub fn put_i32(b: &mut [u8], o: usize, x: i32) {
    b[o..o + 4].copy_from_slice(&x.to_le_bytes());
}

#[inline]
pub fn put32(b: &mut [u8], o: usize, x: f32) {
    b[o..o + 4].copy_from_slice(&x.to_le_bytes());
}

/// Allocates a 352-byte NIfTI-1 header plus `payload_len` zeroed bytes and populates common fields
/// (`sizeof_hdr`, `dim`, `datatype`, `bitpix`, `pixdim[0..4]`, `vox_offset`, `scl_slope`,
/// `descrip`, `srow`, `magic`). Returns the buffer and computed `pixdim`.
pub fn init_nifti1_header(
    dims: &[usize; 3],
    datatype: i16,
    bitpix: i16,
    descrip: &[u8],
    affine: &affine::Affine,
    payload_len: usize,
) -> (Vec<u8>, [f64; 3]) {
    let mut b = vec![0u8; 352 + payload_len];
    b[0..4].copy_from_slice(&348i32.to_le_bytes());
    put16(&mut b, 40, 3);
    for (a, &d) in dims.iter().enumerate() {
        put16(&mut b, 42 + a * 2, d as i16);
    }
    for a in 3..7 {
        put16(&mut b, 42 + a * 2, 1);
    }
    put16(&mut b, 70, datatype);
    put16(&mut b, 72, bitpix);
    let pixdim = affine::column_spacing(affine);
    put32(&mut b, 76, 1.0);
    for (a, &p) in pixdim.iter().enumerate() {
        put32(&mut b, 80 + a * 4, p as f32);
    }
    put32(&mut b, 108, 352.0);
    put32(&mut b, 112, 1.0);
    b[148..148 + descrip.len()].copy_from_slice(descrip);
    for (r, row) in affine.iter().enumerate() {
        for (c, &v) in row.iter().enumerate() {
            put32(&mut b, 280 + 16 * r + 4 * c, v as f32);
        }
    }
    b[344..348].copy_from_slice(b"n+1\0");
    (b, pixdim)
}

/// Byte-swaps a 348-byte NIfTI-1 header field by field between big-endian and little-endian.
pub fn swap_nifti1_header(h: &mut [u8]) {
    let four = [0usize, 32, 56, 60, 64]
        .into_iter()
        .chain((76..108).step_by(4))
        .chain([108, 112, 116, 124, 128, 132, 136, 140, 144])
        .chain((256..328).step_by(4));
    for o in four {
        h[o..o + 4].reverse();
    }
    let two = [36usize]
        .into_iter()
        .chain((40..56).step_by(2))
        .chain([68, 70, 72, 74, 120, 252, 254]);
    for o in two {
        h[o..o + 2].reverse();
    }
}

/// Translates a 540-byte NIfTI-2 header into an equivalent 348-byte little-endian NIfTI-1 header.
/// Dimensions must fit NIfTI-1's signed 16-bit fields.
pub fn nifti2_to_nifti1_header(h2: &[u8], big_endian: bool) -> Result<Vec<u8>, String> {
    if h2.len() < 540 {
        return Err("NIfTI-2 header shorter than 540 bytes".into());
    }
    let take = |o: usize, n: usize| -> Vec<u8> {
        let mut b = h2[o..o + n].to_vec();
        if big_endian {
            b.reverse();
        }
        b
    };
    let i16_ = |o: usize| i16::from_le_bytes(take(o, 2).try_into().unwrap());
    let i32_ = |o: usize| i32::from_le_bytes(take(o, 4).try_into().unwrap());
    let i64_ = |o: usize| i64::from_le_bytes(take(o, 8).try_into().unwrap());
    let f64_ = |o: usize| f64::from_le_bytes(take(o, 8).try_into().unwrap());
    let mut h = vec![0u8; 348];
    put_i32(&mut h, 0, 348);
    for i in 0..8 {
        let d = i64_(16 + 8 * i);
        let d =
            i16::try_from(d).map_err(|_| format!("NIfTI-2 dimension {d} does not fit NIfTI-1."))?;
        put16(&mut h, 40 + 2 * i, d);
    }
    for (i, o) in [80usize, 88, 96].into_iter().enumerate() {
        put32(&mut h, 56 + 4 * i, f64_(o) as f32);
    }
    put16(&mut h, 68, i32_(504) as i16);
    put16(&mut h, 70, i16_(12));
    put16(&mut h, 72, i16_(14));
    for i in 0..8 {
        put32(&mut h, 76 + 4 * i, f64_(104 + 8 * i) as f32);
    }
    put32(&mut h, 108, i64_(168) as f32);
    put32(&mut h, 112, f64_(176) as f32);
    put32(&mut h, 116, f64_(184) as f32);
    h[123] = i32_(500) as u8;
    put16(&mut h, 252, i32_(344) as i16);
    put16(&mut h, 254, i32_(348) as i16);
    for i in 0..6 {
        put32(&mut h, 256 + 4 * i, f64_(352 + 8 * i) as f32);
    }
    for i in 0..12 {
        put32(&mut h, 280 + 4 * i, f64_(400 + 8 * i) as f32);
    }
    h[344..348].copy_from_slice(b"n+1\0");
    Ok(h)
}

/// Converts a NIfTI-2 image buffer (`n+2\0`) to NIfTI-1 (`n+1\0`) preserving f64 quaternion
/// resolution (baking a selected qform into sform so f32 narrowing never yields `|q| > 1`)
/// and f64 intensity scaling (decoding scaled voxels into float64). Non-NIfTI-2 buffers pass
/// through unchanged.
pub fn nifti2_to_nifti1_bytes(raw: Vec<u8>) -> Result<Vec<u8>, String> {
    if raw.len() < 540 || &raw[4..8] != b"n+2\0" {
        return Ok(raw);
    }
    let le = i32::from_le_bytes(raw[0..4].try_into().unwrap()) == 540;
    let order = |mut b: Vec<u8>| {
        if !le {
            b.reverse();
        }
        b
    };
    let int = |o: usize, n: usize| {
        let b = order(raw[o..o + n].to_vec());
        let mut w = [if b[n - 1] & 0x80 != 0 { 0xff } else { 0 }; 8];
        w[..n].copy_from_slice(&b);
        i64::from_le_bytes(w)
    };
    let real64 = |o: usize| f64::from_bits(int(o, 8) as u64);
    let real = |o: usize| real64(o) as f32;
    let mut h = vec![0u8; 352];
    let put =
        |h: &mut Vec<u8>, o: usize, b: &[u8]| h[o..o + b.len()].copy_from_slice(&order(b.to_vec()));
    put(&mut h, 0, &348i32.to_le_bytes());
    put(&mut h, 70, &(int(12, 2) as i16).to_le_bytes());
    put(&mut h, 72, &(int(14, 2) as i16).to_le_bytes());
    for a in 0..8 {
        let d = i16::try_from(int(16 + 8 * a, 8)).map_err(|_| "Unsupported image dimensions.")?;
        put(&mut h, 40 + 2 * a, &d.to_le_bytes());
        put(&mut h, 76 + 4 * a, &real(104 + 8 * a).to_le_bytes());
    }
    put(&mut h, 108, &352f32.to_le_bytes());
    put(&mut h, 112, &real(176).to_le_bytes());
    put(&mut h, 116, &real(184).to_le_bytes());
    put(&mut h, 252, &(int(344, 4) as i16).to_le_bytes());
    put(&mut h, 254, &(int(348, 4) as i16).to_le_bytes());
    for k in 0..18 {
        put(&mut h, 256 + 4 * k, &real(352 + 8 * k).to_le_bytes());
    }
    // Bake a selected f64 qform into sform so f32 narrowing never pushes |q|^2 > 1.
    let (qcode, scode) = (int(344, 4), int(348, 4));
    if qcode > 0 && scode < qcode {
        let [mut b, mut c, mut d] = [0, 1, 2].map(|k| real64(352 + 8 * k));
        let norm = b * b + c * c + d * d;
        let a = if 1.0 - norm < 1e-7 {
            let s = norm.sqrt();
            (b, c, d) = (b / s, c / s, d / s);
            0.0
        } else {
            (1.0 - norm).sqrt()
        };
        let qfac = if real64(104) < 0.0 { -1.0 } else { 1.0 };
        let pixdim = [0, 1, 2].map(|k| {
            let s = real64(112 + 8 * k);
            if s > 0.0 {
                s
            } else {
                1.0
            }
        });
        let qoffset = [0, 1, 2].map(|k| real64(376 + 8 * k));
        let aff = affine::qform_affine(a, b, c, d, &pixdim, qfac, qoffset);
        for (r, row) in aff.iter().enumerate() {
            for (k, &v) in row.iter().enumerate() {
                put(&mut h, 280 + 16 * r + 4 * k, &(v as f32).to_le_bytes());
            }
        }
        put(&mut h, 254, &(qcode as i16).to_le_bytes());
    }
    h[123] = raw[500 + if le { 0 } else { 3 }];
    h[344..348].copy_from_slice(b"n+1\0");
    let offset = usize::try_from(int(168, 8)).map_err(|_| "The NIfTI voxel data is truncated.")?;
    let voxels = raw
        .get(offset..)
        .ok_or("The NIfTI voxel data is truncated.")?;
    let (slope, inter) = (real64(176), real64(184));
    if slope == 0.0 || (slope == 1.0 && inter == 0.0) {
        h.extend_from_slice(voxels);
        return Ok(h);
    }
    let (width, decode) = Nifti1Header::decode(h[..348].try_into().unwrap()).scalar_decoder()?;
    put(&mut h, 70, &64i16.to_le_bytes());
    put(&mut h, 72, &64i16.to_le_bytes());
    put(&mut h, 112, &1f32.to_le_bytes());
    put(&mut h, 116, &0f32.to_le_bytes());
    h.reserve(voxels.len() / width * 8);
    let value = |c| decode(c) * slope + inter;
    if le {
        voxels
            .chunks_exact(width)
            .for_each(|c| h.extend_from_slice(&value(c).to_le_bytes()));
    } else {
        voxels
            .chunks_exact(width)
            .for_each(|c| h.extend_from_slice(&value(c).to_be_bytes()));
    }
    Ok(h)
}

#[cfg(test)]
mod tests {
    use super::Nifti1Header;

    fn put16(bytes: &mut [u8; 348], offset: usize, value: i16, le: bool) {
        let raw = if le {
            value.to_le_bytes()
        } else {
            value.to_be_bytes()
        };
        bytes[offset..offset + 2].copy_from_slice(&raw);
    }

    fn put32(bytes: &mut [u8; 348], offset: usize, bits: u32, le: bool) {
        let raw = if le {
            bits.to_le_bytes()
        } else {
            bits.to_be_bytes()
        };
        bytes[offset..offset + 4].copy_from_slice(&raw);
    }

    fn bytes(le: bool, datatype: i16) -> [u8; 348] {
        let mut bytes = [0; 348];
        put32(&mut bytes, 0, 348, le);
        put16(&mut bytes, 70, datatype, le);
        bytes
    }

    #[test]
    fn all_raw_header_fields_preserve_bits_in_both_orders() {
        for le in [true, false] {
            let mut bytes = bytes(le, -17);
            let dims = [i16::MIN, -1, 0, 1, 2, 127, 256, i16::MAX];
            for (i, value) in dims.iter().enumerate() {
                put16(&mut bytes, 40 + 2 * i, *value, le);
            }
            let bits = [
                0,
                0x8000_0000,
                0x7f80_0000,
                0xff80_0000,
                0x7fc0_1234,
                0xffc0_5678,
                0xc020_0000,
                1,
            ];
            let offsets: Vec<usize> = (0..8)
                .map(|i| 76 + 4 * i)
                .chain([108, 112, 116])
                .chain((0..6).map(|i| 256 + 4 * i))
                .chain((0..12).map(|i| 280 + 4 * i))
                .collect();
            for (i, offset) in offsets.iter().enumerate() {
                put32(&mut bytes, *offset, bits[i % bits.len()], le);
            }
            put16(&mut bytes, 252, i16::MIN, le);
            put16(&mut bytes, 254, i16::MAX, le);
            bytes[123] = 0xff;
            let header = Nifti1Header::decode(&bytes);
            assert_eq!(header.dim, dims);
            assert_eq!(header.qform_code, i16::MIN);
            assert_eq!(header.sform_code, i16::MAX);
            assert_eq!(header.xyzt_units, 0xff);
            let actual: Vec<u32> = header
                .pixdim
                .iter()
                .copied()
                .chain([header.vox_offset, header.scl_slope, header.scl_inter])
                .chain(header.quaternion)
                .chain(header.qoffset)
                .chain(header.srow.into_iter().flatten())
                .map(f32::to_bits)
                .collect();
            let expected: Vec<u32> = (0..offsets.len()).map(|i| bits[i % bits.len()]).collect();
            assert_eq!(actual, expected);
            assert_eq!(
                header.scalar_decoder().err().unwrap(),
                "Unsupported NIfTI datatype -17. Use a scalar intensity image."
            );
        }
    }

    #[test]
    fn malformed_header_size_still_selects_big_endian() {
        let mut bytes = bytes(false, 4);
        put32(&mut bytes, 0, 12345, false);
        put16(&mut bytes, 42, -256, false);
        let header = Nifti1Header::decode(&bytes);
        assert_eq!(header.dim[1], -256);
        let (width, decode) = header.scalar_decoder().unwrap();
        assert_eq!(width, 2);
        assert_eq!(decode(&(-513i16).to_be_bytes()), -513.0);
    }

    #[test]
    fn all_scalar_types_decode_extrema_and_float_bits_in_both_orders() {
        for le in [true, false] {
            macro_rules! check {
                ($code:expr, $t:ty, $values:expr) => {{
                    let header = Nifti1Header::decode(&bytes(le, $code));
                    let (width, decode) = header.scalar_decoder().unwrap();
                    assert_eq!(width, std::mem::size_of::<$t>());
                    for value in $values {
                        let raw = if le {
                            value.to_le_bytes()
                        } else {
                            value.to_be_bytes()
                        };
                        assert_eq!(decode(&raw).to_bits(), (value as f64).to_bits());
                    }
                }};
            }
            check!(2, u8, [0u8, 1, u8::MAX]);
            check!(256, i8, [i8::MIN, -1, 0, i8::MAX]);
            check!(4, i16, [i16::MIN, -1, 0, i16::MAX]);
            check!(512, u16, [0u16, 1, u16::MAX]);
            check!(8, i32, [i32::MIN, -1, 0, i32::MAX]);
            check!(768, u32, [0u32, 1, u32::MAX]);
            check!(
                16,
                f32,
                [
                    0.0f32,
                    -0.0,
                    f32::MIN,
                    f32::MAX,
                    f32::INFINITY,
                    f32::NEG_INFINITY,
                    f32::from_bits(0x7fc0_1234)
                ]
            );
            check!(
                64,
                f64,
                [
                    0.0f64,
                    -0.0,
                    1.0000000000000002,
                    f64::MIN,
                    f64::MAX,
                    f64::INFINITY,
                    f64::NEG_INFINITY,
                    f64::from_bits(0x7ff8_0000_0000_1234)
                ]
            );
        }
    }
}
