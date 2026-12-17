// SPDX-License-Identifier: Apache-2.0
//! `estimate` on NIfTI files held in memory: acquisition parameters in, output files out. The
//! command line and the WebAssembly module both run this.

use std::io::Write;

use dwi_pe_field::{INTENT_TOPUP_CUBIC_SPLINE, fsl_flips_x};

use crate::nifti::{self, Image};
use crate::{Encoding, Input, Options, Rigid, estimate};

/// The x axis of the phase encoding vectors in an acquisition parameter file.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Axes {
    /// The file's voxel axes, as BIDS `PhaseEncodingDirection`.
    #[default]
    File,
    /// FSL's, which count x from the other end when the affine has a positive determinant.
    Fsl,
}

/// The output files' bytes; images are gzipped when asked for.
pub struct Files {
    /// The field in Hz on the input grid.
    pub field: Vec<u8>,
    /// Its coefficients, as `dwi_pe_field::TopupCoefficients` reads them.
    pub fieldcoef: Vec<u8>,
    /// The undistorted volumes.
    pub corrected: Vec<u8>,
    pub corrected_mean: Vec<u8>,
    /// One line "tx ty tz rx ry rz" per volume: mm and radians about the centre of the grid,
    /// along the file's voxel axes.
    pub movpar: String,
}

/// A BIDS `PhaseEncodingDirection` ("i", "j-", ...) as a vector along the file's voxel axes.
pub fn direction(text: &str) -> Result<[f64; 3], String> {
    let (axis, sign) = match text.strip_suffix('-') {
        Some(axis) => (axis, -1.0),
        None => (text, 1.0),
    };
    let a = ["i", "j", "k"]
        .iter()
        .position(|name| *name == axis)
        .ok_or_else(|| {
            format!("The phase encoding direction '{text}' is not i, j or k with an optional '-'.")
        })?;
    let mut p = [0.0; 3];
    p[a] = sign;
    Ok(p)
}

/// One volume per line: "px py pz readout_time", or "j- readout_time" with a BIDS direction.
pub fn parse_acqparams(text: &str) -> Result<Vec<Encoding>, String> {
    text.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(|line| {
            let number = |v: &str| {
                v.parse::<f64>().map_err(|_| {
                    format!("'{v}' in the acquisition parameters '{line}' is not a number.")
                })
            };
            let fields: Vec<&str> = line.split_whitespace().collect();
            match fields[..] {
                [p, t] => Ok(Encoding {
                    direction: direction(p)?,
                    readout_time: number(t)?,
                }),
                [x, y, z, t] => Ok(Encoding {
                    direction: [number(x)?, number(y)?, number(z)?],
                    readout_time: number(t)?,
                }),
                _ => Err(format!(
                    "The acquisition parameters '{line}' are neither 'px py pz readout_time' nor 'j- readout_time'."
                )),
            }
        })
        .collect()
}

/// Reads and joins images on one grid, each with one or more volumes.
fn join(images: Vec<(String, Vec<u8>)>) -> Result<(Image, Vec<Vec<f32>>), String> {
    let mut joined: Option<(Image, Vec<Vec<f32>>)> = None;
    for (name, bytes) in images {
        let (image, volumes) = nifti::decode_series(bytes, &name)?;
        match &mut joined {
            None => joined = Some((image, volumes)),
            Some((first, all)) => {
                let same_affine = first
                    .affine
                    .iter()
                    .flatten()
                    .zip(image.affine.iter().flatten())
                    .all(|(a, b)| (a - b).abs() < 1e-3);
                if image.dims[..3] != first.dims[..3] || !same_affine {
                    return Err(format!("{name} is not on the grid of the first image."));
                }
                all.extend(volumes);
            }
        }
    }
    joined.ok_or_else(|| "No image was given.".into())
}

/// Estimates the field of `images` (names for messages, and NIfTI files gzipped or not) and
/// encodes every output.
pub fn run(
    images: Vec<(String, Vec<u8>)>,
    mut encodings: Vec<Encoding>,
    axes: Axes,
    options: &Options,
    gzip: bool,
    log: &mut dyn FnMut(&str),
) -> Result<Files, String> {
    let (image, volumes) = join(images)?;
    let dims: [usize; 3] = image.dims[..3].try_into().unwrap();
    let flip_x = fsl_flips_x(&image.affine);
    if axes == Axes::Fsl && flip_x {
        for e in &mut encodings {
            e.direction[0] = -e.direction[0];
        }
    }
    let result = estimate(
        Input {
            volumes,
            dims,
            voxel_size: image.pixdim,
            flip_x,
            encodings,
        },
        options,
        log,
    )?;
    let name = if gzip { "output.nii.gz" } else { "output.nii" };
    let volume = |data: &[f32]| nifti::encode_series(name, &image, &dims, &[data]);
    let corrected: Vec<&[f32]> = result.corrected.iter().map(Vec::as_slice).collect();
    let [nx, ny, nz] = dims;
    Ok(Files {
        field: volume(&result.field)?,
        fieldcoef: encode_coefficients(
            &result.coefficients,
            result.coefficient_dims,
            result.knot_spacing,
            image.pixdim,
            gzip,
        )?,
        corrected: nifti::encode_series(name, &image, &[nx, ny, nz, corrected.len()], &corrected)?,
        corrected_mean: volume(&result.corrected_mean)?,
        movpar: movpar(&result.motion),
    })
}

fn movpar(motion: &[Rigid]) -> String {
    motion
        .iter()
        .map(|m| {
            let values: Vec<String> = m
                .translation
                .iter()
                .chain(&m.rotation)
                .map(|v| format!("{:.9}", v + 0.0))
                .collect();
            values.join("  ") + "\n"
        })
        .collect()
}

/// The coefficient file: `pixdim` is the knot spacing in voxels and `intent_p1`-`3` the voxel
/// size in mm, as the `dwi_pe_field` documentation describes it.
fn encode_coefficients(
    data: &[f32],
    dims: [usize; 3],
    knot_spacing: [usize; 3],
    voxel_size: [f64; 3],
    gzip: bool,
) -> Result<Vec<u8>, String> {
    let mut bytes = vec![0u8; 352];
    let mut put = |at: usize, value: &[u8]| bytes[at..at + value.len()].copy_from_slice(value);
    put(0, &348i32.to_le_bytes());
    put(40, &3i16.to_le_bytes());
    for i in 0..7 {
        let d = dims.get(i).map_or(1, |d| *d as i16);
        put(42 + 2 * i, &d.to_le_bytes());
    }
    for a in 0..3 {
        put(56 + 4 * a, &(voxel_size[a] as f32).to_le_bytes());
        put(80 + 4 * a, &(knot_spacing[a] as f32).to_le_bytes());
    }
    put(68, &(INTENT_TOPUP_CUBIC_SPLINE as i16).to_le_bytes());
    put(70, &16i16.to_le_bytes());
    put(72, &32i16.to_le_bytes());
    put(76, &1f32.to_le_bytes());
    put(108, &352f32.to_le_bytes());
    put(112, &1f32.to_le_bytes());
    put(344, b"n+1\0");
    bytes.extend(data.iter().flat_map(|v| v.to_le_bytes()));
    if !gzip {
        return Ok(bytes);
    }
    let mut out = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::new(4));
    out.write_all(&bytes)
        .and_then(|()| out.finish())
        .map_err(|e| format!("The field's coefficients: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn acquisition_parameters_take_vectors_and_bids_directions() {
        let parsed = parse_acqparams("0 -1 0 0.05\n\n j 0.04 \nk- 0.1\n").unwrap();
        let expected = [
            ([0.0, -1.0, 0.0], 0.05),
            ([0.0, 1.0, 0.0], 0.04),
            ([0.0, 0.0, -1.0], 0.1),
        ];
        assert_eq!(parsed.len(), 3);
        for (p, (direction, readout_time)) in parsed.iter().zip(expected) {
            assert_eq!((p.direction, p.readout_time), (direction, readout_time));
        }
        for bad in [
            "0 1 0",
            "y 0.05",
            "j+ 0.05",
            "0 one 0 0.05",
            "j -- 0.05 1 2",
        ] {
            assert!(parse_acqparams(bad).is_err(), "{bad}");
        }
    }
}
