// Shared gzip framing and re-exported NIfTI-1 helpers for SynthSeg and SynthSR.
// Pure header/affine helpers live in `neurodesk-nifti` so callers like `exes/syncro` that
// include `exes/synthsr/src/nifti.rs` by path inherit them without an extra crate edge.
pub use neurodesk_nifti::affine::{
    column_spacing, qform_affine, sform_affine, validate_affine, Affine,
};
pub use neurodesk_nifti::{
    decode_nifti1 as decode_header, init_nifti1_header as init_header, product, put16, put32,
};
use std::borrow::Cow;
use std::io::{Read, Write};

/// Decompresses a gzip-encoded NIfTI buffer, or borrows an uncompressed slice without copying.
/// When `max_bytes` is `Some(cap)`, refuses payloads that expand past `cap` before parsing headers.
pub fn decompress<'a>(
    bytes: &'a [u8],
    max_bytes: Option<u64>,
    limit_err: &str,
) -> Result<Cow<'a, [u8]>, String> {
    if !bytes.starts_with(&[0x1f, 0x8b]) {
        return Ok(Cow::Borrowed(bytes));
    }
    let mut out = Vec::new();
    match max_bytes {
        Some(cap) => {
            Read::take(flate2::read::MultiGzDecoder::new(bytes), cap + 1)
                .read_to_end(&mut out)
                .map_err(|e| format!("Cannot decompress NIfTI: {e}"))?;
            if out.len() as u64 > cap {
                return Err(limit_err.into());
            }
        }
        None => {
            flate2::read::MultiGzDecoder::new(bytes)
                .read_to_end(&mut out)
                .map_err(|e| format!("Cannot decompress NIfTI: {e}"))?;
        }
    }
    Ok(Cow::Owned(out))
}

/// Gzip-compresses a byte buffer with default compression.
pub fn gzip(image: &[u8]) -> Result<Vec<u8>, String> {
    let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    enc.write_all(image)
        .and_then(|_| enc.finish())
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decompress_respects_cap_and_roundtrips_gzip() {
        let raw = vec![42u8; 64];
        assert_eq!(
            decompress(&raw, Some(10), "too big").unwrap().as_ref(),
            &raw
        );
        let gz = gzip(&raw).unwrap();
        assert_eq!(decompress(&gz, None, "too big").unwrap().as_ref(), &raw);
        assert_eq!(decompress(&gz, Some(64), "too big").unwrap().as_ref(), &raw);
        assert_eq!(
            decompress(&gz, Some(63), "too big").err().unwrap(),
            "too big"
        );
    }

    #[test]
    fn column_spacing_and_qform_identity() {
        let aff = qform_affine(1.0, 0.0, 0.0, 0.0, &[1.5, 2.0, 2.5], -1.0, [1.0, 2.0, 3.0]);
        assert_eq!(
            aff,
            [
                [1.5, 0.0, 0.0, 1.0],
                [0.0, 2.0, 0.0, 2.0],
                [0.0, 0.0, -2.5, 3.0]
            ]
        );
        assert_eq!(column_spacing(&aff), [1.5, 2.0, 2.5]);
        assert!(validate_affine(&aff).is_ok());
    }
}
