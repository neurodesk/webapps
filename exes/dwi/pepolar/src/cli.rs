// SPDX-License-Identifier: Apache-2.0
//! The `pepolar` command line.

use crate::series::{self, Axes, direction, parse_acqparams};
use crate::{Encoding, Options, parse_schedule};

pub const USAGE: &str = "usage: pepolar --image FILE [--image FILE ...] --out BASE
               (--acqparams FILE [--fsl-acqparams] | --pe DIR,... --readout SECONDS,...)
               [--schedule default|synb0|STEPS] [--knot-mm 4] [--lambda L] [--no-motion]
               [--threads N]

Estimates the susceptibility field of two or more b0 volumes with different phase encoding
and the head's movement between them. All volumes are on one grid.

  --image FILE       3D or 4D NIfTI (.nii or .nii.gz); several are joined in order
  --acqparams FILE   one line per volume, 'px py pz readout_time' or 'j- readout_time', along
                     the file's voxel axes
  --fsl-acqparams    the vectors in --acqparams are along FSL's axes (x reversed for an affine
                     with a positive determinant)
  --pe, --readout    the same as comma-separated lists: j-,j and 0.035,0.035; a readout
                     time of 0 is an undistorted image, such as a synthetic b0
  --schedule S       the resolutions: 'default', 'synb0' (Synb0-DisCo's topup steps, the
                     movement estimated at the first five), or steps
                     knots:fwhm:sampling:lambda:motion,... (mm, mm, mm or Nv voxels,
                     relative weight, 1 or 0)
  --knot-mm MM       knot spacing of the field's B-spline (default 4)
  --lambda L         weight of the field's bending energy (default 100)
  --no-motion        the volumes are aligned already; estimate the field only
  --threads N        default: every processor

Writes BASE_field.nii.gz (Hz), BASE_fieldcoef.nii.gz (intent-2016 B-spline coefficients read by dwi-pe-field and shoreline),
BASE_corrected.nii.gz, BASE_corrected_mean.nii.gz and BASE_movpar.txt.";

/// A parsed command line.
#[derive(Debug)]
pub struct Arguments {
    pub images: Vec<String>,
    pub out: String,
    pub encodings: Vec<Encoding>,
    pub axes: Axes,
    pub options: Options,
    pub threads: Option<usize>,
}

fn number<T: std::str::FromStr>(flag: &str, text: &str) -> Result<T, String> {
    text.parse()
        .map_err(|_| format!("{flag} '{text}' is not a valid number."))
}

/// Parses `argv` (without the program name), reading the --acqparams file.
pub fn parse(argv: &[String]) -> Result<Arguments, String> {
    let mut images = Vec::new();
    let (mut out, mut acqparams, mut pe, mut readout) = (None, None, None, None);
    let mut axes = Axes::File;
    let mut options = Options::default();
    let mut knot_mm = None;
    let mut threads = None;
    let mut rest = argv.iter();
    while let Some(flag) = rest.next() {
        let mut value = || {
            rest.next()
                .cloned()
                .ok_or_else(|| format!("{flag} needs a value.\n{USAGE}"))
        };
        match flag.as_str() {
            "--image" => images.push(value()?),
            "--out" => out = Some(value()?),
            "--acqparams" => acqparams = Some(value()?),
            "--fsl-acqparams" => axes = Axes::Fsl,
            "--pe" => pe = Some(value()?),
            "--readout" => readout = Some(value()?),
            "--schedule" => options.schedule = parse_schedule(&value()?)?,
            "--knot-mm" => knot_mm = Some(number(flag, &value()?)?),
            "--lambda" => options.set_lambda(number(flag, &value()?)?)?,
            "--no-motion" => options.motion = false,
            "--threads" => {
                threads = Some(number::<usize>(flag, &value()?)?).filter(|n| *n > 0);
            }
            _ => return Err(format!("Unknown option {flag}.\n{USAGE}")),
        }
    }
    if let Some(mm) = knot_mm {
        options.set_knot_spacing(mm)?;
    }
    if images.is_empty() {
        return Err(format!("--image is required.\n{USAGE}"));
    }
    let encodings = match (acqparams, pe, readout) {
        (Some(path), None, None) => {
            let text = std::fs::read_to_string(&path).map_err(|e| format!("{path}: {e}"))?;
            parse_acqparams(&text)?
        }
        (None, Some(pe), Some(readout)) => {
            if axes == Axes::Fsl {
                return Err("--fsl-acqparams belongs to --acqparams.".into());
            }
            let directions: Vec<&str> = pe.split(',').collect();
            let times: Vec<&str> = readout.split(',').collect();
            if directions.len() != times.len() {
                return Err("--pe and --readout need one value per volume each.".into());
            }
            directions
                .into_iter()
                .zip(times)
                .map(|(p, t)| {
                    Ok(Encoding {
                        direction: direction(p.trim())?,
                        readout_time: number("--readout", t.trim())?,
                    })
                })
                .collect::<Result<_, String>>()?
        }
        _ => {
            return Err(format!(
                "Give either --acqparams or both --pe and --readout.\n{USAGE}"
            ));
        }
    };
    Ok(Arguments {
        images,
        out: out.ok_or_else(|| format!("--out is required.\n{USAGE}"))?,
        encodings,
        axes,
        options,
        threads,
    })
}

/// Runs a parsed command line; `log` gets each progress line.
pub fn run(arguments: Arguments, log: &mut dyn FnMut(&str)) -> Result<(), String> {
    let images = arguments
        .images
        .into_iter()
        .map(|path| {
            let bytes = std::fs::read(&path).map_err(|e| format!("{path}: {e}"))?;
            Ok((path, bytes))
        })
        .collect::<Result<_, String>>()?;
    let files = series::run(
        images,
        arguments.encodings,
        arguments.axes,
        &arguments.options,
        true,
        log,
    )?;
    let outputs = [
        (format!("{}_field.nii.gz", arguments.out), files.field),
        (
            format!("{}_fieldcoef.nii.gz", arguments.out),
            files.fieldcoef,
        ),
        (
            format!("{}_corrected.nii.gz", arguments.out),
            files.corrected,
        ),
        (
            format!("{}_corrected_mean.nii.gz", arguments.out),
            files.corrected_mean,
        ),
        (
            format!("{}_movpar.txt", arguments.out),
            files.movpar.into_bytes(),
        ),
    ];
    #[cfg(not(target_arch = "wasm32"))]
    {
        let paths: Vec<std::path::PathBuf> = outputs
            .iter()
            .map(|(p, _)| std::path::PathBuf::from(p))
            .collect();
        let refs: Vec<(&std::path::Path, Vec<u8>)> = paths
            .iter()
            .zip(outputs.into_iter().map(|(_, bytes)| bytes))
            .map(|(p, bytes)| (p.as_path(), bytes))
            .collect();
        neurodesk_native_publish::publish(&refs, true)?;
    }
    #[cfg(target_arch = "wasm32")]
    {
        for (path, bytes) in outputs {
            std::fs::write(&path, bytes).map_err(|e| format!("{path}: {e}"))?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knot_mm_applies_regardless_of_schedule_flag_order() {
        let base = [
            "--image",
            "b0.nii.gz",
            "--pe",
            "j-,j-",
            "--readout",
            "0.06,0",
            "--out",
            "out",
        ];
        let schedule_first: Vec<String> = base
            .iter()
            .chain(&["--schedule", "synb0", "--knot-mm", "6"])
            .map(|s| (*s).to_string())
            .collect();
        let knot_first: Vec<String> = base
            .iter()
            .chain(&["--knot-mm", "6", "--schedule", "synb0"])
            .map(|s| (*s).to_string())
            .collect();
        let a = parse(&schedule_first).unwrap();
        let b = parse(&knot_first).unwrap();
        assert_eq!(a.options.schedule, b.options.schedule);
        assert_eq!(a.options.schedule.last().unwrap().knots, 6.0);
    }
}
