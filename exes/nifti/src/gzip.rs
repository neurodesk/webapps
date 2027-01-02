//! Gzip framing helpers for NIfTI-1 and companion imaging payloads.
//! Uses `MultiGzDecoder` everywhere so concatenated gzip members always inflate completely.

use std::borrow::Cow;
use std::io::{self, Read, Write};
use std::path::Path;

use flate2::read::MultiGzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;

use crate::is_gzip;

/// Decompresses a gzip-encoded buffer, or borrows an uncompressed slice without copying.
/// When `max_bytes` is `Some(cap)`, refuses payloads that expand past `cap`.
pub fn decompress<'a>(
    bytes: &'a [u8],
    max_bytes: Option<u64>,
    limit_err: &str,
) -> Result<Cow<'a, [u8]>, String> {
    if !is_gzip(bytes) {
        return Ok(Cow::Borrowed(bytes));
    }
    let mut out = Vec::new();
    match max_bytes {
        Some(cap) => {
            Read::take(MultiGzDecoder::new(bytes), cap.saturating_add(1))
                .read_to_end(&mut out)
                .map_err(|e| format!("Cannot decompress NIfTI: {e}"))?;
            if out.len() as u64 > cap {
                return Err(limit_err.into());
            }
        }
        None => {
            MultiGzDecoder::new(bytes)
                .read_to_end(&mut out)
                .map_err(|e| format!("Cannot decompress NIfTI: {e}"))?;
        }
    }
    Ok(Cow::Owned(out))
}

/// Decompresses a gzip-encoded buffer into an owned `Vec<u8>`, or clones plain bytes.
pub fn decompress_owned(bytes: &[u8]) -> Result<Vec<u8>, String> {
    Ok(decompress(bytes, None, "")?.into_owned())
}

/// Gzip-compresses `bytes` with default compression level.
pub fn compress(bytes: &[u8]) -> Result<Vec<u8>, String> {
    compress_level(bytes, Compression::default().level())
}

/// Gzip-compresses `bytes` with an explicit compression level (`0..=9`).
pub fn compress_level(bytes: &[u8], level: u32) -> Result<Vec<u8>, String> {
    let mut enc = GzEncoder::new(Vec::new(), Compression::new(level));
    enc.write_all(bytes)
        .and_then(|_| enc.finish())
        .map_err(|e| format!("gzip write: {e}"))
}

/// Decompresses at most `max_bytes` from the start of a gzip byte slice (or borrows a prefix
/// of an uncompressed slice) without inflating the full payload.
pub fn decompress_prefix(bytes: &[u8], max_bytes: usize) -> Result<Cow<'_, [u8]>, String> {
    if !is_gzip(bytes) {
        return Ok(Cow::Borrowed(&bytes[..bytes.len().min(max_bytes)]));
    }
    let mut out = vec![0u8; max_bytes];
    let read = read_up_to(&mut MultiGzDecoder::new(bytes), &mut out)
        .map_err(|e| format!("Cannot decompress NIfTI: {e}"))?;
    out.truncate(read);
    Ok(Cow::Owned(out))
}

/// Reads up to `max_bytes` decompressed bytes from the beginning of a file on disk.
/// When `gzipped` is true, inflates on the fly with `MultiGzDecoder` without reading the whole file.
pub fn read_prefix(path: &Path, gzipped: bool, max_bytes: usize) -> io::Result<Vec<u8>> {
    let file = std::fs::File::open(path)?;
    let mut buf = vec![0u8; max_bytes];
    let read = if gzipped {
        read_up_to(&mut MultiGzDecoder::new(file), &mut buf)?
    } else {
        read_up_to(&mut file.take(max_bytes as u64), &mut buf)?
    };
    buf.truncate(read);
    Ok(buf)
}

fn read_up_to<R: Read>(reader: &mut R, buffer: &mut [u8]) -> io::Result<usize> {
    let mut total = 0;
    while total < buffer.len() {
        let n = reader.read(&mut buffer[total..])?;
        if n == 0 {
            break;
        }
        total += n;
    }
    Ok(total)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decompress_handles_plain_single_member_concatenated_members_and_cap() {
        let part_a = vec![11u8; 40];
        let part_b = vec![22u8; 30];
        let plain = [part_a.as_slice(), part_b.as_slice()].concat();
        assert_eq!(
            decompress(&plain, Some(5), "too big").unwrap().as_ref(),
            plain.as_slice()
        );

        let gz = compress(&plain).unwrap();
        assert_eq!(
            decompress(&gz, None, "too big").unwrap().as_ref(),
            plain.as_slice()
        );
        assert_eq!(
            decompress(&gz, Some(70), "too big").unwrap().as_ref(),
            plain.as_slice()
        );
        assert_eq!(decompress(&gz, Some(69), "too big").unwrap_err(), "too big");

        // Concatenated gzip members must inflate completely.
        let mut multi = compress_level(&part_a, 1).unwrap();
        multi.extend_from_slice(&compress_level(&part_b, 6).unwrap());
        assert_eq!(decompress_owned(&multi).unwrap(), plain);
    }

    #[test]
    fn read_prefix_reads_bounded_plain_and_gzipped_headers() {
        let dir = std::env::temp_dir().join(format!("neurodesk-nifti-gz-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let payload: Vec<u8> = (0..1024).map(|i| (i % 251) as u8).collect();
        let plain = dir.join("plain.nii");
        let gz = dir.join("plain.nii.gz");
        std::fs::write(&plain, &payload).unwrap();
        std::fs::write(&gz, compress(&payload).unwrap()).unwrap();
        assert_eq!(read_prefix(&plain, false, 352).unwrap(), payload[..352]);
        assert_eq!(read_prefix(&gz, true, 352).unwrap(), payload[..352]);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
