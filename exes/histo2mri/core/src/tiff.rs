//! Minimal TIFF band reader for the command line: one 8-bit grey channel, stored in strips or
//! tiles, uncompressed or Deflate, with or without the horizontal predictor. This is what
//! cleanslide writes. The browser reads TIFFs in JavaScript (packages/histo2mri) and only
//! hands rows to the WASM core.

use crate::{Result, bail};

#[derive(Debug, Clone)]
pub struct TiffInfo {
    pub width: usize,
    pub height: usize,
    pub samples: usize,
    pub compression: u16,
    pub predictor: u16,
    /// Strip layout: rows per strip. Tile layout: tile height.
    pub block_h: usize,
    /// Tile width, or the image width for strips.
    pub block_w: usize,
    pub tiled: bool,
    pub offsets: Vec<u64>,
    pub counts: Vec<u64>,
}

pub struct Tiff<'a> {
    bytes: &'a [u8],
    pub info: TiffInfo,
}

struct Reader<'a> {
    b: &'a [u8],
    le: bool,
}

impl Reader<'_> {
    fn u16(&self, at: usize) -> Result<u16> {
        let s = self
            .b
            .get(at..at + 2)
            .ok_or_else(|| crate::Error("Truncated TIFF".into()))?;
        Ok(if self.le {
            u16::from_le_bytes([s[0], s[1]])
        } else {
            u16::from_be_bytes([s[0], s[1]])
        })
    }
    fn u32(&self, at: usize) -> Result<u32> {
        let s = self
            .b
            .get(at..at + 4)
            .ok_or_else(|| crate::Error("Truncated TIFF".into()))?;
        let a = [s[0], s[1], s[2], s[3]];
        Ok(if self.le {
            u32::from_le_bytes(a)
        } else {
            u32::from_be_bytes(a)
        })
    }
    fn u64(&self, at: usize) -> Result<u64> {
        let s = self
            .b
            .get(at..at + 8)
            .ok_or_else(|| crate::Error("Truncated TIFF".into()))?;
        let mut a = [0u8; 8];
        a.copy_from_slice(s);
        Ok(if self.le {
            u64::from_le_bytes(a)
        } else {
            u64::from_be_bytes(a)
        })
    }
}

impl<'a> Tiff<'a> {
    pub fn parse(bytes: &'a [u8]) -> Result<Tiff<'a>> {
        if bytes.len() < 16 {
            bail!("Not a TIFF file");
        }
        let le = match &bytes[0..2] {
            b"II" => true,
            b"MM" => false,
            _ => bail!("Not a TIFF file"),
        };
        let r = Reader { b: bytes, le };
        let magic = r.u16(2)?;
        let big = match magic {
            42 => false,
            43 => true,
            _ => bail!("Not a TIFF file"),
        };
        let ifd = if big {
            r.u64(8)? as usize
        } else {
            r.u32(4)? as usize
        };
        let (count, entry_size, first) = if big {
            (r.u64(ifd)? as usize, 20, ifd + 8)
        } else {
            (r.u16(ifd)? as usize, 12, ifd + 2)
        };
        let mut width = 0;
        let mut height = 0;
        let mut bits = 8u16;
        let mut samples = 1usize;
        let mut compression = 1u16;
        let mut predictor = 1u16;
        let mut rows_per_strip = usize::MAX;
        let mut tile_w = 0usize;
        let mut tile_h = 0usize;
        let mut offsets = Vec::new();
        let mut counts = Vec::new();
        let mut planar = 1u16;
        let mut sample_format = 1u16;
        for e in 0..count {
            let at = first + e * entry_size;
            let tag = r.u16(at)?;
            let typ = r.u16(at + 2)?;
            let n = if big {
                r.u64(at + 4)? as usize
            } else {
                r.u32(at + 4)? as usize
            };
            let size = match typ {
                1 | 2 | 6 | 7 => 1,
                3 | 8 => 2,
                4 | 9 | 11 => 4,
                16 | 17 | 18 | 5 | 10 | 12 => 8,
                _ => 1,
            };
            let inline = if big { 8 } else { 4 };
            let data_at = if n * size <= inline {
                at + if big { 12 } else { 8 }
            } else if big {
                r.u64(at + 12)? as usize
            } else {
                r.u32(at + 8)? as usize
            };
            let read = |k: usize| -> Result<u64> {
                Ok(match typ {
                    1 | 2 | 6 | 7 => bytes[data_at + k] as u64,
                    3 | 8 => r.u16(data_at + 2 * k)? as u64,
                    4 | 9 => r.u32(data_at + 4 * k)? as u64,
                    16..=18 => r.u64(data_at + 8 * k)?,
                    _ => 0,
                })
            };
            let all = |n: usize| -> Result<Vec<u64>> { (0..n).map(read).collect() };
            match tag {
                256 => width = read(0)? as usize,
                257 => height = read(0)? as usize,
                258 => bits = read(0)? as u16,
                259 => compression = read(0)? as u16,
                273 | 324 => offsets = all(n)?,
                277 => samples = read(0)? as usize,
                278 => rows_per_strip = read(0)? as usize,
                279 | 325 => counts = all(n)?,
                284 => planar = read(0)? as u16,
                317 => predictor = read(0)? as u16,
                322 => tile_w = read(0)? as usize,
                323 => tile_h = read(0)? as usize,
                339 => sample_format = read(0)? as u16,
                _ => {}
            }
        }
        if width == 0 || height == 0 {
            bail!("TIFF without an image size");
        }
        if bits != 8 || sample_format != 1 {
            bail!(
                "Only 8-bit unsigned TIFFs are supported (got {bits}-bit, format {sample_format})"
            );
        }
        if samples != 1 && planar != 1 {
            bail!("Planar multi-channel TIFFs are not supported");
        }
        if !matches!(compression, 1 | 8 | 32946) {
            bail!("TIFF compression {compression} is not supported (none or Deflate only)");
        }
        if !matches!(predictor, 1 | 2) {
            bail!("TIFF predictor {predictor} is not supported");
        }
        let tiled = tile_w > 0;
        let (block_w, block_h) = if tiled {
            (tile_w, tile_h)
        } else {
            (width, rows_per_strip.min(height))
        };
        if offsets.is_empty() || offsets.len() != counts.len() {
            bail!("TIFF strip/tile tables are missing");
        }
        Ok(Tiff {
            bytes,
            info: TiffInfo {
                width,
                height,
                samples,
                compression,
                predictor,
                block_h,
                block_w,
                tiled,
                offsets,
                counts,
            },
        })
    }

    fn decode_block(&self, index: usize) -> Result<Vec<u8>> {
        let i = &self.info;
        let off = i.offsets[index] as usize;
        let cnt = i.counts[index] as usize;
        let raw = self
            .bytes
            .get(off..off + cnt)
            .ok_or_else(|| crate::Error("Truncated TIFF block".into()))?;
        decode_block_bytes(
            i.compression,
            i.predictor,
            i.samples,
            i.block_w,
            i.block_h,
            i.tiled,
            raw,
        )
        .map_err(|e| crate::Error(format!("TIFF block {index}: {}", e.0)))
    }

    /// Rows y0..y0+n of channel 0, as n * width bytes.
    pub fn read_rows(&self, y0: usize, n: usize) -> Result<Vec<u8>> {
        self.read_rows_channels(y0, n, false)
    }

    /// Rows y0..y0+n as RGB, n * width * 3 bytes: channels 0-2 of a colour TIFF (an alpha or
    /// extra channel is dropped), the grey value repeated for a one-channel TIFF.
    pub fn read_rows_rgb(&self, y0: usize, n: usize) -> Result<Vec<u8>> {
        self.read_rows_channels(y0, n, true)
    }

    fn read_rows_channels(&self, y0: usize, n: usize, rgb: bool) -> Result<Vec<u8>> {
        let i = &self.info;
        if y0 + n > i.height {
            bail!("Rows {y0}..{} are outside the image", y0 + n);
        }
        let c = if rgb { 3 } else { 1 };
        let mut out = vec![0u8; n * i.width * c];
        let blocks_across = i.width.div_ceil(i.block_w);
        let mut by = y0 / i.block_h;
        while by * i.block_h < y0 + n {
            for bx in 0..blocks_across {
                let index = if i.tiled { by * blocks_across + bx } else { by };
                let block = self.decode_block(index)?;
                let row_bytes = i.block_w * i.samples;
                for r in 0..i.block_h {
                    let y = by * i.block_h + r;
                    if y < y0 || y >= y0 + n || y >= i.height {
                        continue;
                    }
                    let src = match block.get(r * row_bytes..(r + 1) * row_bytes) {
                        Some(s) => s,
                        None => bail!("TIFF block {index} is short"),
                    };
                    let x0 = bx * i.block_w;
                    let w = i.block_w.min(i.width - x0);
                    let at = ((y - y0) * i.width + x0) * c;
                    let dst = &mut out[at..at + w * c];
                    if !rgb {
                        for (k, d) in dst.iter_mut().enumerate() {
                            *d = src[k * i.samples];
                        }
                    } else {
                        for k in 0..w {
                            for ch in 0..3 {
                                dst[3 * k + ch] =
                                    src[k * i.samples + if i.samples >= 3 { ch } else { 0 }];
                            }
                        }
                    }
                }
                if !i.tiled {
                    break;
                }
            }
            by += 1;
        }
        Ok(out)
    }
}

/// Append the RGB of interleaved pixels with `samples` channels to `out`: channels 0-2, or the
/// single grey channel replicated (alpha and further channels are dropped).
pub fn keep_rgb(pixels: &[u8], samples: usize, out: &mut Vec<u8>) {
    if samples >= 3 {
        for p in pixels.chunks_exact(samples) {
            out.extend_from_slice(&p[..3]);
        }
    } else {
        for p in pixels.chunks_exact(samples.max(1)) {
            out.extend_from_slice(&[p[0], p[0], p[0]]);
        }
    }
}

/// Decode one strip or tile (none or Deflate, predictor 1 or 2), all channels interleaved.
pub fn decode_block_bytes(
    compression: u16,
    predictor: u16,
    samples: usize,
    block_w: usize,
    block_h: usize,
    tiled: bool,
    raw: &[u8],
) -> Result<Vec<u8>> {
    let row_bytes = block_w * samples;
    let expected = row_bytes * block_h;
    let mut out = match compression {
        1 => raw.to_vec(),
        8 | 32946 => miniz_oxide::inflate::decompress_to_vec_zlib(raw)
            .map_err(|e| crate::Error(format!("Deflate error: {e:?}")))?,
        c => bail!("TIFF compression {c} is not supported (none or Deflate only)"),
    };
    if out.len() < expected && !tiled {
        // The last strip may be short.
    } else {
        out.truncate(expected);
    }
    if predictor == 2 {
        for row in out.chunks_mut(row_bytes) {
            for k in samples..row.len() {
                row[k] = row[k].wrapping_add(row[k - samples]);
            }
        }
    }
    Ok(out)
}
