// SPDX-License-Identifier: Apache-2.0
//! NIfTI-1/2 single-file images (`.nii`, `.nii.gz`), decoded via `neurodesk-nifti` as f32
//! with parallel single-member gzip encoding for browser `DecompressionStream` compatibility.

use std::io::Write;

use neurodesk_nifti::affine::{mat4_from_affine, qform_from_header, sform_affine};
use neurodesk_nifti::gzip::decompress_owned;
use neurodesk_nifti::volume::ScalarType;
use neurodesk_nifti::{Nifti1Header, nifti2_to_nifti1_header, put16, put32, swap_nifti1_header};
use rayon::prelude::*;

pub type Affine = neurodesk_nifti::affine::Mat4;

/// An image: its header bytes (kept for writing), dimensions, voxel sizes, affine and data
/// (NIfTI order, x fastest, volumes last), scaled by `scl_slope`/`scl_inter`.
#[derive(Clone, Debug)]
pub struct Image {
    pub header: Vec<u8>,
    pub dims: Vec<usize>,
    pub pixdim: [f64; 3],
    pub affine: Affine,
    pub intent_code: i16,
    pub data: Vec<f32>,
}

/// Reads a NIfTI-1/2 image.
pub fn read(path: &str) -> Result<Image, String> {
    decode(
        std::fs::read(path).map_err(|e| format!("{path}: {e}"))?,
        path,
    )
}

/// Reads a NIfTI-1/2 image as one array per 3D volume (`Image::data` is left empty), without
/// holding the whole series twice.
pub fn read_series(path: &str) -> Result<(Image, Vec<Vec<f32>>), String> {
    decode_series(
        std::fs::read(path).map_err(|e| format!("{path}: {e}"))?,
        path,
    )
}

/// A NIfTI-1/2 image from the bytes of a file (gzipped or not) named `path` in messages.
pub fn decode(raw: Vec<u8>, path: &str) -> Result<Image, String> {
    let (mut image, volumes) = decode_series(raw, path)?;
    image.data = volumes.concat();
    Ok(image)
}

/// As `read_series`, from the bytes of a file (gzipped or not) named `path` in messages.
pub fn decode_series(raw: Vec<u8>, path: &str) -> Result<(Image, Vec<Vec<f32>>), String> {
    let bytes = if neurodesk_nifti::is_gzip(&raw) {
        decompress_owned(&raw).map_err(|e| format!("{path}: {e}"))?
    } else {
        raw
    };
    if bytes.len() < 348 {
        return Err(format!("{path} is not a NIfTI file."));
    }
    let first = [bytes[0], bytes[1], bytes[2], bytes[3]];
    let (mut header, big_endian) = match (i32::from_le_bytes(first), i32::from_be_bytes(first)) {
        (348, _) => (bytes[..348].to_vec(), false),
        (_, 348) => (bytes[..348].to_vec(), true),
        (540, _) | (_, 540) if bytes.len() >= 540 => {
            let big = i32::from_le_bytes(first) != 540;
            (nifti2_to_nifti1_header(&bytes[..540], big)?, big)
        }
        _ => return Err(format!("{path} is not a NIfTI-1 or NIfTI-2 file.")),
    };
    if big_endian
        && header.len() == 348
        && i32::from_le_bytes([header[0], header[1], header[2], header[3]]) != 348
    {
        swap_nifti1_header(&mut header);
    }
    let hdr = Nifti1Header::decode(header[..348].try_into().unwrap());
    // At least three dimensions: a missing one has length 1.
    let ndim = hdr.dim[0].clamp(1, 7) as usize;
    let dims: Vec<usize> = (1..=ndim.max(3))
        .map(|i| {
            if i <= ndim {
                hdr.dim[i].max(1) as usize
            } else {
                1
            }
        })
        .collect();
    let datatype = hdr.datatype();
    let pixdim = [1, 2, 3].map(|i| hdr.pixdim[i].abs() as f64);
    let offset = hdr.vox_offset;
    if !(offset.is_finite() && offset >= 0.0) {
        return Err(format!("{path}: the header's data offset is not valid."));
    }
    let offset = offset as usize;
    let mut slope = hdr.scl_slope;
    let inter = hdr.scl_inter;
    if slope == 0.0 || !slope.is_finite() {
        slope = 1.0;
    }
    let too_large = || format!("{path}: the header's dimensions are too large.");
    let n = dims
        .iter()
        .try_fold(1usize, |a, &d| a.checked_mul(d))
        .ok_or_else(too_large)?;
    let scalar = match ScalarType::from_code(datatype) {
        Ok(s) if !matches!(s, ScalarType::I64 | ScalarType::U64) => s,
        _ => {
            return Err(format!(
                "{path}: NIfTI datatype {datatype} is not supported."
            ));
        }
    };
    let size = scalar.bytes();
    let end = n
        .checked_mul(size)
        .and_then(|length| length.checked_add(offset))
        .ok_or_else(too_large)?;
    let body = bytes
        .get(offset..end)
        .ok_or_else(|| format!("{path} is shorter than its header says."))?;
    let per_volume = dims.iter().take(3).product::<usize>().max(1);
    let le = !big_endian;
    let volumes: Vec<Vec<f32>> = body
        .par_chunks(per_volume * size)
        .map(|chunk| {
            chunk
                .chunks_exact(size)
                .map(|raw| scalar.decode_f32(raw, le) * slope + inter)
                .collect()
        })
        .collect();
    Ok((
        Image {
            header,
            dims,
            pixdim,
            affine: affine_of(&hdr),
            intent_code: hdr.intent_code,
            data: Vec::new(),
        },
        volumes,
    ))
}

fn affine_of(hdr: &Nifti1Header) -> Affine {
    if hdr.sform_code > 0 {
        return mat4_from_affine(&sform_affine(&hdr.srow));
    }
    if hdr.qform_code > 0 {
        return mat4_from_affine(&qform_from_header(hdr));
    }
    [
        [hdr.pixdim[1] as f64, 0.0, 0.0, 0.0],
        [0.0, hdr.pixdim[2] as f64, 0.0, 0.0],
        [0.0, 0.0, hdr.pixdim[3] as f64, 0.0],
        [0.0, 0.0, 0.0, 1.0],
    ]
}

/// Writes float32 data with the header of `like` and dimensions `dims` (gzipped when the
/// name ends in `.gz`, in parallel segments inside one gzip member).
pub fn write(path: &str, like: &Image, dims: &[usize], data: &[f32]) -> Result<(), String> {
    write_series(path, like, dims, &[data])
}

/// Writes one array per 3D volume, gzipped (one gzip member, compressed in parallel)
/// when the name ends in `.gz`.
pub fn write_series(
    path: &str,
    like: &Image,
    dims: &[usize],
    volumes: &[&[f32]],
) -> Result<(), String> {
    let file = std::fs::File::create(path).map_err(|e| format!("{path}: {e}"))?;
    let mut out = std::io::BufWriter::new(file);
    encode_series_into(&mut out, path, like, dims, volumes)?;
    out.flush().map_err(|e| format!("{path}: {e}"))
}

/// The bytes of the file that `write_series` writes to `path`.
pub fn encode_series(
    path: &str,
    like: &Image,
    dims: &[usize],
    volumes: &[&[f32]],
) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    encode_series_into(&mut out, path, like, dims, volumes)?;
    Ok(out)
}

fn encode_series_into(
    out: &mut impl Write,
    path: &str,
    like: &Image,
    dims: &[usize],
    volumes: &[&[f32]],
) -> Result<(), String> {
    let mut head = like.header.clone();
    put16(&mut head, 40, dims.len() as i16);
    for i in 0..7 {
        let d = dims.get(i).copied().unwrap_or(1) as i16;
        put16(&mut head, 42 + 2 * i, d);
    }
    put16(&mut head, 68, 0);
    put16(&mut head, 70, 16);
    put16(&mut head, 72, 32);
    put32(&mut head, 108, 352.0);
    put32(&mut head, 112, 1.0);
    put32(&mut head, 116, 0.0);
    head.extend_from_slice(&[0, 0, 0, 0]);
    let bytes = |v: &[f32]| -> Vec<u8> { v.iter().flat_map(|x| x.to_le_bytes()).collect() };
    let fail = |e: std::io::Error| format!("{path}: {e}");
    if path.ends_with(".gz") {
        // One gzip member, as browsers' DecompressionStream reads only the first: raw deflate
        // segments compressed in parallel (each ends with a sync flush on a byte boundary and
        // refers to no earlier one), the last finished, and one CRC over all the bytes.
        out.write_all(&[0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff])
            .map_err(fail)?;
        let mut crc = flate2::Crc::new();
        crc.update(&head);
        out.write_all(&deflate_segment(&head, volumes.is_empty()))
            .map_err(fail)?;
        // Compress a batch of volumes at a time, so that memory holds one batch.
        let batch_size = rayon::current_num_threads().max(1) * 2;
        for (b, batch) in volumes.chunks(batch_size).enumerate() {
            let last_batch = (b + 1) * batch_size >= volumes.len();
            let raw: Vec<Vec<u8>> = batch.par_iter().map(|v| bytes(v)).collect();
            let members: Vec<Vec<u8>> = raw
                .par_iter()
                .enumerate()
                .map(|(i, r)| deflate_segment(r, last_batch && i + 1 == raw.len()))
                .collect();
            for (r, m) in raw.iter().zip(members) {
                crc.update(r);
                out.write_all(&m).map_err(fail)?;
            }
        }
        out.write_all(&crc.sum().to_le_bytes()).map_err(fail)?;
        out.write_all(&crc.amount().to_le_bytes()).map_err(fail)?;
    } else {
        out.write_all(&head).map_err(fail)?;
        for v in volumes {
            out.write_all(&bytes(v)).map_err(fail)?;
        }
    }
    Ok(())
}

/// Raw deflate of `data` at level 4, ended with a sync flush, or finished when `last`.
fn deflate_segment(data: &[u8], last: bool) -> Vec<u8> {
    let mut c = flate2::Compress::new(flate2::Compression::new(4), false);
    let mut out = Vec::with_capacity(data.len() / 2 + 64);
    let flush = if last {
        flate2::FlushCompress::Finish
    } else {
        flate2::FlushCompress::Sync
    };
    loop {
        let consumed = c.total_in() as usize;
        if out.capacity() - out.len() < 64 {
            out.reserve(data.len() / 4 + 64);
        }
        let status = c.compress_vec(&data[consumed..], &mut out, flush).unwrap();
        let done = c.total_in() as usize == data.len();
        match status {
            flate2::Status::StreamEnd => break,
            _ if done && !last && out.capacity() > out.len() => break,
            _ => {}
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    #[test]
    fn reads_big_endian_files() {
        let dir = std::env::temp_dir().join(format!("dwi-common-nifti-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut header = vec![0u8; 348];
        header[0..4].copy_from_slice(&348i32.to_le_bytes());
        for (i, p) in [1.0f32, 2.0, 2.0, 2.5].iter().enumerate() {
            header[76 + 4 * i..80 + 4 * i].copy_from_slice(&p.to_le_bytes());
        }
        header[344..348].copy_from_slice(b"n+1\0");
        let like = Image {
            header,
            dims: vec![2, 3, 2],
            pixdim: [2.0, 2.0, 2.5],
            affine: [[0.0; 4]; 4],
            intent_code: 0,
            data: Vec::new(),
        };
        let values: Vec<f32> = (0..12).map(|v| v as f32 * 1.5 - 3.0).collect();
        let little = dir.join("little.nii");
        write(little.to_str().unwrap(), &like, &[2, 3, 2], &values).unwrap();
        // The same file in big endian: header fields and voxels swapped.
        let mut bytes = std::fs::read(&little).unwrap();
        let mut h = bytes[..348].to_vec();
        swap_nifti1_header(&mut h);
        bytes[..348].copy_from_slice(&h);
        for v in bytes[352..].chunks_exact_mut(4) {
            v.reverse();
        }
        let big = dir.join("big.nii");
        std::fs::write(&big, &bytes).unwrap();
        let image = read(big.to_str().unwrap()).unwrap();
        assert_eq!(image.dims, vec![2, 3, 2]);
        assert_eq!(image.pixdim, [2.0, 2.0, 2.5]);
        assert_eq!(image.data, values);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn gzipped_series_are_one_member() {
        let dir = std::env::temp_dir().join(format!("dwi-common-gzip-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut header = vec![0u8; 348];
        header[0..4].copy_from_slice(&348i32.to_le_bytes());
        header[344..348].copy_from_slice(b"n+1\0");
        let like = Image {
            header,
            dims: vec![5, 4, 3],
            pixdim: [1.0; 3],
            affine: [[0.0; 4]; 4],
            intent_code: 0,
            data: Vec::new(),
        };
        let volumes: Vec<Vec<f32>> = (0..37)
            .map(|v| (0..60).map(|i| (v * 60 + i) as f32 * 0.25).collect())
            .collect();
        let refs: Vec<&[f32]> = volumes.iter().map(|v| v.as_slice()).collect();
        let plain = dir.join("plain.nii");
        let packed = dir.join("packed.nii.gz");
        write_series(plain.to_str().unwrap(), &like, &[5, 4, 3, 37], &refs).unwrap();
        write_series(packed.to_str().unwrap(), &like, &[5, 4, 3, 37], &refs).unwrap();
        let mut first_member = Vec::new();
        flate2::read::GzDecoder::new(&std::fs::read(&packed).unwrap()[..])
            .read_to_end(&mut first_member)
            .unwrap();
        assert_eq!(first_member, std::fs::read(&plain).unwrap());
        let (_, read) = read_series(packed.to_str().unwrap()).unwrap();
        assert_eq!(read, volumes);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn reads_nifti2_files() {
        let dir = std::env::temp_dir().join(format!("dwi-common-nifti2-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut h = vec![0u8; 544];
        h[0..4].copy_from_slice(&540i32.to_le_bytes());
        h[4..12].copy_from_slice(b"n+2\0\r\n\x1a\n");
        h[12..14].copy_from_slice(&16i16.to_le_bytes());
        h[14..16].copy_from_slice(&32i16.to_le_bytes());
        for (i, d) in [4i64, 3, 2, 2, 2, 1, 1, 1].iter().enumerate() {
            h[16 + 8 * i..24 + 8 * i].copy_from_slice(&d.to_le_bytes());
        }
        for (i, p) in [1.0f64, 2.0, 2.0, 2.5, 1.0, 0.0, 0.0, 0.0]
            .iter()
            .enumerate()
        {
            h[104 + 8 * i..112 + 8 * i].copy_from_slice(&p.to_le_bytes());
        }
        h[168..176].copy_from_slice(&544i64.to_le_bytes());
        h[176..184].copy_from_slice(&1.0f64.to_le_bytes());
        h[348..352].copy_from_slice(&1i32.to_le_bytes());
        let srow = [
            [-2.0f64, 0.0, 0.0, 10.0],
            [0.0, 2.0, 0.0, -5.0],
            [0.0, 0.0, 2.5, 3.0],
        ];
        for (r, row) in srow.iter().enumerate() {
            for (c, v) in row.iter().enumerate() {
                let o = 400 + 32 * r + 8 * c;
                h[o..o + 8].copy_from_slice(&v.to_le_bytes());
            }
        }
        let values: Vec<f32> = (0..24).map(|v| v as f32 * 0.5).collect();
        for v in &values {
            h.extend_from_slice(&v.to_le_bytes());
        }
        let path = dir.join("two.nii");
        std::fs::write(&path, &h).unwrap();
        let (image, volumes) = read_series(path.to_str().unwrap()).unwrap();
        assert_eq!(image.dims, vec![3, 2, 2, 2]);
        assert_eq!(image.pixdim, [2.0, 2.0, 2.5]);
        assert_eq!(image.affine[0], [-2.0, 0.0, 0.0, 10.0]);
        assert_eq!(volumes.concat(), values);
        let out = dir.join("one.nii");
        write(out.to_str().unwrap(), &image, &[3, 2, 2, 2], &values).unwrap();
        assert_eq!(read(out.to_str().unwrap()).unwrap().data, values);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    fn header_with(dims: &[i16]) -> Vec<u8> {
        let mut h = vec![0u8; 352];
        h[0..4].copy_from_slice(&348i32.to_le_bytes());
        for (i, d) in dims.iter().enumerate() {
            h[40 + 2 * i..42 + 2 * i].copy_from_slice(&d.to_le_bytes());
        }
        h[70..72].copy_from_slice(&16i16.to_le_bytes());
        h[108..112].copy_from_slice(&352f32.to_le_bytes());
        h[344..348].copy_from_slice(b"n+1\0");
        h
    }

    #[test]
    fn images_with_fewer_than_three_dimensions_have_three() {
        let mut bytes = header_with(&[2, 3, 2]);
        for v in 0..6 {
            bytes.extend_from_slice(&(v as f32).to_le_bytes());
        }
        let image = decode(bytes, "plane.nii").unwrap();
        assert_eq!(image.dims, vec![3, 2, 1]);
        assert_eq!(image.data.len(), 6);
    }

    #[test]
    fn dimensions_too_large_for_memory_are_refused() {
        let bytes = header_with(&[7, 32767, 32767, 32767, 32767, 32767, 32767, 32767]);
        let error = decode(bytes, "huge.nii").unwrap_err();
        assert!(error.contains("too large"), "{error}");
        let mut bytes = header_with(&[3, 2, 2, 2]);
        bytes[108..112].copy_from_slice(&f32::NAN.to_le_bytes());
        let error = decode(bytes, "offset.nii").unwrap_err();
        assert!(error.contains("offset"), "{error}");
    }
}
