//! Minimal TIFF / BigTIFF handling: magic detection for uploads and the image
//! size of the first IFD, which the simulated `histo2mri` tool needs.

use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};
use std::path::Path;

/// Returns `true` when `bytes` start with a TIFF (`II*\0`, `MM\0*`) or
/// BigTIFF (`II+\0`, `MM\0+`) magic.
pub fn has_tiff_magic(bytes: &[u8]) -> bool {
    matches!(
        bytes.get(..4),
        Some(b"II*\0") | Some(b"MM\0*") | Some(b"II+\0") | Some(b"MM\0+")
    )
}

/// `(width, height)` of the first image of a TIFF or BigTIFF file, from its
/// `ImageWidth` (256) and `ImageLength` (257) tags; `None` when unreadable.
pub fn dimensions(path: &Path) -> Option<(u64, u64)> {
    read_dimensions(&mut File::open(path).ok()?).ok().flatten()
}

fn read_dimensions<R: Read + Seek>(reader: &mut R) -> io::Result<Option<(u64, u64)>> {
    let mut head = [0u8; 16];
    reader.read_exact(&mut head[..8])?;
    if !has_tiff_magic(&head) {
        return Ok(None);
    }
    let little = head[0] == b'I';
    let big = head[2] == b'+' || head[3] == b'+';
    let u16_at = |bytes: &[u8]| {
        let pair = [bytes[0], bytes[1]];
        if little {
            u16::from_le_bytes(pair)
        } else {
            u16::from_be_bytes(pair)
        }
    };
    let u32_at = |bytes: &[u8]| {
        let quad = [bytes[0], bytes[1], bytes[2], bytes[3]];
        if little {
            u32::from_le_bytes(quad)
        } else {
            u32::from_be_bytes(quad)
        }
    };
    let u64_at = |bytes: &[u8]| {
        let mut eight = [0u8; 8];
        eight.copy_from_slice(&bytes[..8]);
        if little {
            u64::from_le_bytes(eight)
        } else {
            u64::from_be_bytes(eight)
        }
    };
    let (offset, count, entry_len) = if big {
        reader.read_exact(&mut head[8..16])?;
        let offset = u64_at(&head[8..16]);
        reader.seek(SeekFrom::Start(offset))?;
        let mut count = [0u8; 8];
        reader.read_exact(&mut count)?;
        (offset + 8, u64_at(&count), 20usize)
    } else {
        let offset = u32_at(&head[4..8]) as u64;
        reader.seek(SeekFrom::Start(offset))?;
        let mut count = [0u8; 2];
        reader.read_exact(&mut count)?;
        (offset + 2, u16_at(&count) as u64, 12usize)
    };
    reader.seek(SeekFrom::Start(offset))?;
    let mut width = None;
    let mut height = None;
    let mut entry = [0u8; 20];
    for _ in 0..count.min(4096) {
        reader.read_exact(&mut entry[..entry_len])?;
        let tag = u16_at(&entry[0..2]);
        if tag != 256 && tag != 257 {
            continue;
        }
        let kind = u16_at(&entry[2..4]);
        let value = &entry[if big { 12 } else { 8 }..];
        let number = match kind {
            3 => u16_at(value) as u64,
            4 => u32_at(value) as u64,
            16 => u64_at(value),
            _ => continue,
        };
        if tag == 256 {
            width = Some(number);
        } else {
            height = Some(number);
        }
    }
    Ok(match (width, height) {
        (Some(width), Some(height)) if width > 0 && height > 0 => Some((width, height)),
        _ => None,
    })
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// A classic little-endian TIFF header and one IFD with the image size;
    /// no pixel data.
    pub fn tiny_tiff(width: u32, height: u32) -> Vec<u8> {
        let mut bytes = b"II*\0".to_vec();
        bytes.extend_from_slice(&8u32.to_le_bytes());
        bytes.extend_from_slice(&2u16.to_le_bytes());
        for (tag, kind, value) in [(256u16, 4u16, width), (257, 3, height)] {
            bytes.extend_from_slice(&tag.to_le_bytes());
            bytes.extend_from_slice(&kind.to_le_bytes());
            bytes.extend_from_slice(&1u32.to_le_bytes());
            if kind == 3 {
                bytes.extend_from_slice(&(value as u16).to_le_bytes());
                bytes.extend_from_slice(&[0, 0]);
            } else {
                bytes.extend_from_slice(&value.to_le_bytes());
            }
        }
        bytes.extend_from_slice(&0u32.to_le_bytes());
        bytes
    }

    fn big_tiff(width: u64, height: u64) -> Vec<u8> {
        let mut bytes = b"MM\0+".to_vec();
        bytes.extend_from_slice(&8u16.to_be_bytes());
        bytes.extend_from_slice(&0u16.to_be_bytes());
        bytes.extend_from_slice(&16u64.to_be_bytes());
        bytes.extend_from_slice(&2u64.to_be_bytes());
        for (tag, value) in [(256u16, width), (257, height)] {
            bytes.extend_from_slice(&tag.to_be_bytes());
            bytes.extend_from_slice(&16u16.to_be_bytes());
            bytes.extend_from_slice(&1u64.to_be_bytes());
            bytes.extend_from_slice(&value.to_be_bytes());
        }
        bytes.extend_from_slice(&0u64.to_be_bytes());
        bytes
    }

    #[test]
    fn detects_every_magic_and_refuses_others() {
        for magic in [b"II*\0", b"MM\0*", b"II+\0", b"MM\0+"] {
            assert!(has_tiff_magic(magic));
        }
        assert!(!has_tiff_magic(b"\x89PNG"));
        assert!(!has_tiff_magic(b"II"));
        assert!(!has_tiff_magic(b"MM*\0"));
    }

    #[test]
    fn reads_the_size_of_classic_and_big_tiffs() {
        let mut classic = std::io::Cursor::new(tiny_tiff(640, 480));
        assert_eq!(read_dimensions(&mut classic).unwrap(), Some((640, 480)));
        let mut big = std::io::Cursor::new(big_tiff(70000, 50000));
        assert_eq!(read_dimensions(&mut big).unwrap(), Some((70000, 50000)));
        let mut text = std::io::Cursor::new(b"not a tiff at all".to_vec());
        assert_eq!(read_dimensions(&mut text).unwrap(), None);
    }
}
