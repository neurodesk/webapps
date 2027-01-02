//! Gzip framing helpers for NIfTI-1 and companion imaging payloads.
//!
//! Inflates concatenated multi-member gzip streams (`.nii.gz`, bgzip) while stopping cleanly at
//! trailing non-gzip padding or junk bytes after a valid member, and validating member CRC32.

use std::borrow::Cow;
use std::io::{self, BufRead, BufReader, Cursor, Read, Write};
use std::path::Path;

use flate2::bufread::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;

use crate::is_gzip;

/// Decompresses a gzip-encoded buffer, or borrows an uncompressed slice without copying.
/// Inflates all concatenated gzip members and stops cleanly if non-gzip trailing padding or
/// junk follows a completed member. When `max_bytes` is `Some(cap)`, refuses payloads that
/// expand past `cap`.
pub fn decompress<'a>(
    bytes: &'a [u8],
    max_bytes: Option<u64>,
    limit_err: &str,
) -> Result<Cow<'a, [u8]>, String> {
    if !is_gzip(bytes) {
        return Ok(Cow::Borrowed(bytes));
    }
    let mut cursor = Cursor::new(bytes);
    let mut out = Vec::new();
    loop {
        match max_bytes {
            Some(cap) => {
                let remaining = cap.saturating_sub(out.len() as u64).saturating_add(1);
                Read::take(GzDecoder::new(&mut cursor), remaining)
                    .read_to_end(&mut out)
                    .map_err(|e| format!("Cannot decompress NIfTI: {e}"))?;
                if out.len() as u64 > cap {
                    return Err(limit_err.into());
                }
            }
            None => {
                GzDecoder::new(&mut cursor)
                    .read_to_end(&mut out)
                    .map_err(|e| format!("Cannot decompress NIfTI: {e}"))?;
            }
        }
        let rest = &bytes[cursor.position() as usize..];
        if !is_gzip(rest) {
            break;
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
    let mut cursor = Cursor::new(bytes);
    let mut out = vec![0u8; max_bytes];
    let mut total = 0;
    while total < out.len() {
        let n = read_up_to(&mut GzDecoder::new(&mut cursor), &mut out[total..])
            .map_err(|e| format!("Cannot decompress NIfTI: {e}"))?;
        total += n;
        if total >= out.len() {
            break;
        }
        let rest = &bytes[cursor.position() as usize..];
        if !is_gzip(rest) {
            break;
        }
    }
    out.truncate(total);
    Ok(Cow::Owned(out))
}

/// Reads up to `max_bytes` decompressed bytes from the beginning of a file on disk.
/// When `gzipped` is true, inflates member-by-member without reading the whole file and stops
/// cleanly at non-gzip trailing bytes.
pub fn read_prefix(path: &Path, gzipped: bool, max_bytes: usize) -> io::Result<Vec<u8>> {
    let file = std::fs::File::open(path)?;
    let mut buf = vec![0u8; max_bytes];
    if !gzipped {
        let read = read_up_to(&mut file.take(max_bytes as u64), &mut buf)?;
        buf.truncate(read);
        return Ok(buf);
    }
    let mut reader = BufReader::new(file);
    let mut total = 0;
    let mut pending_magic = false;
    while total < buf.len() {
        let n = if pending_magic {
            pending_magic = false;
            let mut chained = Cursor::new([0x1f, 0x8b]).chain(&mut reader);
            read_up_to(&mut GzDecoder::new(&mut chained), &mut buf[total..])?
        } else {
            read_up_to(&mut GzDecoder::new(&mut reader), &mut buf[total..])?
        };
        total += n;
        if total >= buf.len() {
            break;
        }
        let peek = reader.fill_buf()?;
        if peek.is_empty() || peek[0] != 0x1f {
            break;
        }
        if peek.len() >= 2 {
            if peek[1] != 0x8b {
                break;
            }
        } else {
            reader.consume(1);
            let next = reader.fill_buf()?;
            if next.first() != Some(&0x8b) {
                break;
            }
            reader.consume(1);
            pending_magic = true;
        }
    }
    buf.truncate(total);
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
        assert_eq!(
            decompress_prefix(&multi, 55).unwrap().as_ref(),
            &plain[..55]
        );
    }

    #[test]
    fn decompress_ignores_trailing_zero_padding_and_non_gzip_junk() {
        let payload: Vec<u8> = (0..512).map(|i| (i % 251) as u8).collect();
        let gz = compress(&payload).unwrap();

        let mut zero_padded = gz.clone();
        zero_padded.extend_from_slice(&[0u8; 64]);
        assert_eq!(decompress_owned(&zero_padded).unwrap(), payload);
        assert_eq!(
            decompress_prefix(&zero_padded, 1024).unwrap().as_ref(),
            payload.as_slice()
        );

        let mut junk_padded = gz.clone();
        junk_padded.extend_from_slice(b"TRAILING_JUNK_BYTES");
        assert_eq!(decompress_owned(&junk_padded).unwrap(), payload);
        assert_eq!(
            decompress_prefix(&junk_padded, 1024).unwrap().as_ref(),
            payload.as_slice()
        );

        // Corrupt CRC32 trailer inside the gzip member itself must still be rejected.
        let mut bad_crc = gz;
        let crc_idx = bad_crc.len() - 8;
        bad_crc[crc_idx] ^= 0xff;
        assert!(decompress_owned(&bad_crc).is_err());
    }

    #[test]
    fn read_prefix_reads_bounded_plain_gzipped_multi_member_and_padded_headers() {
        let dir = std::env::temp_dir().join(format!("neurodesk-nifti-gz-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let payload: Vec<u8> = (0..1024).map(|i| (i % 251) as u8).collect();
        let plain = dir.join("plain.nii");
        let gz = dir.join("plain.nii.gz");
        let padded = dir.join("padded.nii.gz");
        let multi = dir.join("multi.nii.gz");
        std::fs::write(&plain, &payload).unwrap();
        let compressed = compress(&payload).unwrap();
        std::fs::write(&gz, &compressed).unwrap();
        let mut with_padding = compress(&payload[..128]).unwrap();
        with_padding.extend_from_slice(&[0u8; 32]);
        std::fs::write(&padded, &with_padding).unwrap();
        let mut concatenated = compress(&payload[..200]).unwrap();
        concatenated.extend_from_slice(&compress(&payload[200..400]).unwrap());
        std::fs::write(&multi, &concatenated).unwrap();

        assert_eq!(read_prefix(&plain, false, 352).unwrap(), payload[..352]);
        assert_eq!(read_prefix(&gz, true, 352).unwrap(), payload[..352]);
        assert_eq!(read_prefix(&padded, true, 352).unwrap(), payload[..128]);
        assert_eq!(read_prefix(&multi, true, 352).unwrap(), payload[..352]);

        // Ensure a member boundary 1 byte before BufReader's 8192-byte internal buffer edge
        // does not swallow a subsequent member.
        let mut big = Vec::new();
        let mut expected = Vec::new();
        let chunk_b = b"SECOND_MEMBER_DATA";
        let chunk_c = b"THIRD_MEMBER_DATA";
        // Construct member 1 whose compressed length is exactly 8191 bytes using deterministic
        // pseudo-random (incompressible) bytes trimmed via a small binary search on input length.
        let mut rng: u64 = 0x1234_5678_9abc_def0;
        let incompressible: Vec<u8> = (0..12000)
            .map(|_| {
                rng = rng.wrapping_mul(6364136223846793005).wrapping_add(1);
                (rng >> 33) as u8
            })
            .collect();
        let mut m1_plain = Vec::new();
        let mut m1_gz = Vec::new();
        for len in 8100..8250 {
            let candidate = compress_level(&incompressible[..len], 0).unwrap();
            if candidate.len() == 8191 {
                m1_plain = incompressible[..len].to_vec();
                m1_gz = candidate;
                break;
            }
        }
        assert_eq!(m1_gz.len(), 8191);
        big.extend_from_slice(&m1_gz);
        big.extend_from_slice(&compress(chunk_b).unwrap());
        big.extend_from_slice(&compress(chunk_c).unwrap());
        expected.extend_from_slice(&m1_plain);
        expected.extend_from_slice(chunk_b);
        expected.extend_from_slice(chunk_c);
        let boundary = dir.join("boundary-8191.nii.gz");
        std::fs::write(&boundary, &big).unwrap();
        assert_eq!(
            read_prefix(&boundary, true, expected.len() + 64).unwrap(),
            expected
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
