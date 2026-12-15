//! Minimal reader for NumPy `.npz` archives (stored or deflated members, zip64 sizes) and
//! `.npy` arrays, used to read parity fixtures.

use std::collections::BTreeMap;

use crate::{Result, bail};

/// Element data of an array, converted to a common Rust type per family.
#[derive(Debug, Clone)]
pub enum NpyData {
    F64(Vec<f64>),
    F32(Vec<f32>),
    /// float16 kept as raw bits.
    F16(Vec<u16>),
    I64(Vec<i64>),
    U8(Vec<u8>),
    Bool(Vec<bool>),
    /// Fixed-width unicode (`<U{n}`), one string per element (trailing NULs removed).
    Str(Vec<String>),
}

#[derive(Debug, Clone)]
pub struct NpyArray {
    pub shape: Vec<usize>,
    pub descr: String,
    pub data: NpyData,
}

impl NpyArray {
    pub fn len(&self) -> usize {
        self.shape.iter().product()
    }
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
    /// All values as f64 (float16 decoded).
    pub fn to_f64(&self) -> Vec<f64> {
        match &self.data {
            NpyData::F64(v) => v.clone(),
            NpyData::F32(v) => v.iter().map(|&x| x as f64).collect(),
            NpyData::F16(v) => v
                .iter()
                .map(|&x| crate::f16::f16_bits_to_f32(x) as f64)
                .collect(),
            NpyData::I64(v) => v.iter().map(|&x| x as f64).collect(),
            NpyData::U8(v) => v.iter().map(|&x| x as f64).collect(),
            NpyData::Bool(v) => v.iter().map(|&x| x as u8 as f64).collect(),
            NpyData::Str(_) => vec![f64::NAN; self.len()],
        }
    }
    /// The strings of a unicode array (empty for other dtypes).
    pub fn to_strings(&self) -> Vec<String> {
        match &self.data {
            NpyData::Str(v) => v.clone(),
            _ => vec![],
        }
    }
    pub fn to_f32(&self) -> Vec<f32> {
        match &self.data {
            NpyData::F32(v) => v.clone(),
            _ => self.to_f64().iter().map(|&x| x as f32).collect(),
        }
    }
    pub fn to_i64(&self) -> Vec<i64> {
        match &self.data {
            NpyData::I64(v) => v.clone(),
            NpyData::U8(v) => v.iter().map(|&x| x as i64).collect(),
            NpyData::Bool(v) => v.iter().map(|&x| x as i64).collect(),
            _ => self.to_f64().iter().map(|&x| x as i64).collect(),
        }
    }
    pub fn to_bool(&self) -> Vec<bool> {
        match &self.data {
            NpyData::Bool(v) => v.clone(),
            NpyData::U8(v) => v.iter().map(|&x| x != 0).collect(),
            _ => self.to_f64().iter().map(|&x| x != 0.0).collect(),
        }
    }
}

fn u16le(b: &[u8], o: usize) -> u16 {
    u16::from_le_bytes([b[o], b[o + 1]])
}
fn u32le(b: &[u8], o: usize) -> u32 {
    u32::from_le_bytes(b[o..o + 4].try_into().unwrap())
}
fn u64le(b: &[u8], o: usize) -> u64 {
    u64::from_le_bytes(b[o..o + 8].try_into().unwrap())
}

/// Parse one `.npy` file.
pub fn parse_npy(bytes: &[u8]) -> Result<NpyArray> {
    if bytes.len() < 10 || &bytes[..6] != b"\x93NUMPY" {
        bail!("Not a .npy file.");
    }
    let major = bytes[6];
    let (hlen, hstart) = if major == 1 {
        (u16le(bytes, 8) as usize, 10)
    } else {
        (u32le(bytes, 8) as usize, 12)
    };
    let header = std::str::from_utf8(&bytes[hstart..hstart + hlen])
        .map_err(|_| crate::Error("Bad .npy header.".into()))?;
    let field = |name: &str| -> Option<&str> {
        let key = format!("'{name}':");
        let i = header.find(&key)? + key.len();
        Some(header[i..].trim_start())
    };
    let descr = field("descr")
        .and_then(|s| s.strip_prefix('\''))
        .and_then(|s| s.split('\'').next())
        .unwrap_or("")
        .to_string();
    let fortran = field("fortran_order").is_some_and(|s| s.starts_with("True"));
    let shape_s = field("shape").ok_or_else(|| crate::Error("No shape in .npy header.".into()))?;
    let close = shape_s.find(')').unwrap_or(0);
    let shape: Vec<usize> = shape_s[1..close]
        .split(',')
        .map(|t| t.trim())
        .filter(|t| !t.is_empty())
        .map(|t| t.parse().unwrap_or(0))
        .collect();
    let n: usize = shape.iter().product();
    let body = &bytes[hstart + hlen..];
    let need = |size: usize| -> Result<()> {
        if body.len() < n * size {
            bail!("Truncated .npy body.");
        }
        Ok(())
    };
    let data = match descr.as_str() {
        "<f8" => {
            need(8)?;
            NpyData::F64((0..n).map(|i| f64::from_bits(u64le(body, 8 * i))).collect())
        }
        "<f4" => {
            need(4)?;
            NpyData::F32((0..n).map(|i| f32::from_bits(u32le(body, 4 * i))).collect())
        }
        "<f2" => {
            need(2)?;
            NpyData::F16((0..n).map(|i| u16le(body, 2 * i)).collect())
        }
        "<i8" => {
            need(8)?;
            NpyData::I64((0..n).map(|i| u64le(body, 8 * i) as i64).collect())
        }
        "<u8" => {
            need(8)?;
            NpyData::I64((0..n).map(|i| u64le(body, 8 * i) as i64).collect())
        }
        "<i4" => {
            need(4)?;
            NpyData::I64((0..n).map(|i| u32le(body, 4 * i) as i32 as i64).collect())
        }
        "<u4" => {
            need(4)?;
            NpyData::I64((0..n).map(|i| u32le(body, 4 * i) as i64).collect())
        }
        "<i2" => {
            need(2)?;
            NpyData::I64((0..n).map(|i| u16le(body, 2 * i) as i16 as i64).collect())
        }
        "|u1" => {
            need(1)?;
            NpyData::U8(body[..n].to_vec())
        }
        "|i1" => {
            need(1)?;
            NpyData::I64(body[..n].iter().map(|&b| b as i8 as i64).collect())
        }
        "|b1" => {
            need(1)?;
            NpyData::Bool(body[..n].iter().map(|&b| b != 0).collect())
        }
        d if d.starts_with("<U") => {
            let width: usize = d[2..].parse().unwrap_or(0);
            need(4 * width)?;
            NpyData::Str(
                (0..n)
                    .map(|i| {
                        (0..width)
                            .map(|k| u32le(body, 4 * (i * width + k)))
                            .take_while(|&c| c != 0)
                            .filter_map(char::from_u32)
                            .collect()
                    })
                    .collect(),
            )
        }
        other => bail!("Unsupported .npy dtype {other}."),
    };
    let data = if fortran && shape.len() > 1 {
        to_c_order(data, &shape)
    } else {
        data
    };
    Ok(NpyArray { shape, descr, data })
}

/// Permutation from Fortran (column-major) to C (row-major) element order.
fn c_order_index(shape: &[usize]) -> Vec<usize> {
    let n: usize = shape.iter().product();
    let mut fstride = vec![1usize; shape.len()];
    for k in 1..shape.len() {
        fstride[k] = fstride[k - 1] * shape[k - 1];
    }
    let mut idx = vec![0usize; shape.len()];
    let mut out = Vec::with_capacity(n);
    for _ in 0..n {
        out.push(idx.iter().zip(&fstride).map(|(i, s)| i * s).sum());
        for k in (0..shape.len()).rev() {
            idx[k] += 1;
            if idx[k] < shape[k] {
                break;
            }
            idx[k] = 0;
        }
    }
    out
}

fn to_c_order(data: NpyData, shape: &[usize]) -> NpyData {
    let ix = c_order_index(shape);
    fn pick<T: Copy>(v: Vec<T>, ix: &[usize]) -> Vec<T> {
        ix.iter().map(|&i| v[i]).collect()
    }
    match data {
        NpyData::F64(v) => NpyData::F64(pick(v, &ix)),
        NpyData::F32(v) => NpyData::F32(pick(v, &ix)),
        NpyData::F16(v) => NpyData::F16(pick(v, &ix)),
        NpyData::I64(v) => NpyData::I64(pick(v, &ix)),
        NpyData::U8(v) => NpyData::U8(pick(v, &ix)),
        NpyData::Bool(v) => NpyData::Bool(pick(v, &ix)),
        NpyData::Str(v) => NpyData::Str(ix.iter().map(|&i| v[i].clone()).collect()),
    }
}

/// Parse an `.npz` archive into its arrays, keyed by member name without `.npy`.
pub fn parse_npz(bytes: &[u8]) -> Result<BTreeMap<String, NpyArray>> {
    // Find the end of central directory record.
    let n = bytes.len();
    if n < 22 {
        bail!("Not a zip archive.");
    }
    let mut eocd = None;
    let lo = n.saturating_sub(22 + 65535);
    for i in (lo..=n - 22).rev() {
        if u32le(bytes, i) == 0x0605_4b50 {
            eocd = Some(i);
            break;
        }
    }
    let eocd = eocd.ok_or_else(|| crate::Error("No zip central directory.".into()))?;
    let mut count = u16le(bytes, eocd + 10) as u64;
    let mut cd_off = u32le(bytes, eocd + 16) as u64;
    if (count == 0xFFFF || cd_off == 0xFFFF_FFFF)
        && eocd >= 20
        && u32le(bytes, eocd - 20) == 0x0706_4b50
    {
        let z64 = u64le(bytes, eocd - 20 + 8) as usize;
        if u32le(bytes, z64) == 0x0606_4b50 {
            count = u64le(bytes, z64 + 32);
            cd_off = u64le(bytes, z64 + 48);
        }
    }
    let mut out = BTreeMap::new();
    let mut p = cd_off as usize;
    for _ in 0..count {
        if u32le(bytes, p) != 0x0201_4b50 {
            bail!("Corrupt zip central directory.");
        }
        let method = u16le(bytes, p + 10);
        let mut csize = u32le(bytes, p + 20) as u64;
        let mut usize_ = u32le(bytes, p + 24) as u64;
        let name_len = u16le(bytes, p + 28) as usize;
        let extra_len = u16le(bytes, p + 30) as usize;
        let comment_len = u16le(bytes, p + 32) as usize;
        let mut local = u32le(bytes, p + 42) as u64;
        let name = String::from_utf8_lossy(&bytes[p + 46..p + 46 + name_len]).to_string();
        // zip64 extra field: the fields that are 0xFFFFFFFF in the record, in order.
        let mut e = p + 46 + name_len;
        let e_end = e + extra_len;
        while e + 4 <= e_end {
            let id = u16le(bytes, e);
            let sz = u16le(bytes, e + 2) as usize;
            if id == 1 {
                let mut q = e + 4;
                if usize_ == 0xFFFF_FFFF {
                    usize_ = u64le(bytes, q);
                    q += 8;
                }
                if csize == 0xFFFF_FFFF {
                    csize = u64le(bytes, q);
                    q += 8;
                }
                if local == 0xFFFF_FFFF {
                    local = u64le(bytes, q);
                }
            }
            e += 4 + sz;
        }
        p = e_end + comment_len;
        let l = local as usize;
        if u32le(bytes, l) != 0x0403_4b50 {
            bail!("Corrupt zip local header for {name}.");
        }
        let lname = u16le(bytes, l + 26) as usize;
        let lextra = u16le(bytes, l + 28) as usize;
        let start = l + 30 + lname + lextra;
        let raw = &bytes[start..start + csize as usize];
        let member = match method {
            0 => raw.to_vec(),
            8 => miniz_oxide::inflate::decompress_to_vec(raw)
                .map_err(|e| crate::Error(format!("Inflate failed for {name}: {e:?}")))?,
            m => bail!("Unsupported zip compression {m} for {name}."),
        };
        if member.len() as u64 != usize_ {
            bail!("Size mismatch for {name}.");
        }
        let key = name.strip_suffix(".npy").unwrap_or(&name).to_string();
        out.insert(key, parse_npy(&member)?);
    }
    Ok(out)
}
