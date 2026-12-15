// Rust port of FSL topup. Translated from topup/topupfns.cpp (topup_clp) of FSL 6.0.7.20, by Jesper
// Andersson, FMRIB Image Analysis Group. Copyright (C) 2009 University of Oxford.
// Distributed under the FSL licence, solely for non-commercial use; see LICENCE.FSL.

use crate::nonlin::Method;

/// FSL's b02b0.cnf, the configuration recommended for b=0 pairs.
pub const B02B0: &str = include_str!("../../configs/b02b0.cnf");

/// Settings for one resolution level.
#[derive(Clone, Debug, PartialEq)]
pub struct Level {
    pub warpres: f64,
    pub subsamp: usize,
    pub fwhm: f64,
    pub miter: usize,
    pub lambda: f64,
    pub estmov: bool,
    pub method: Method,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Config {
    pub levels: Vec<Level>,
    pub ssqlambda: bool,
    pub scale: bool,
    pub regrid: bool,
}

/// Raw option values before levels are expanded.
#[derive(Clone, Debug, Default)]
pub struct Options {
    pub warpres: Option<Vec<f64>>,
    pub subsamp: Option<Vec<usize>>,
    pub fwhm: Option<Vec<f64>>,
    pub miter: Option<Vec<usize>>,
    pub lambda: Option<Vec<f64>>,
    pub estmov: Option<Vec<usize>>,
    pub minmet: Option<Vec<usize>>,
    pub ssqlambda: Option<usize>,
    pub scale: Option<usize>,
    pub regrid: Option<usize>,
}

fn list<T: std::str::FromStr>(name: &str, v: &str) -> Result<Vec<T>, String> {
    v.split(',')
        .map(|s| s.trim().parse::<T>().map_err(|_| format!("--{name}: cannot read '{s}'")))
        .collect()
}

fn one<T: std::str::FromStr>(name: &str, v: &str) -> Result<T, String> {
    v.trim().parse::<T>().map_err(|_| format!("--{name}: cannot read '{v}'"))
}

impl Options {
    /// Applies one `--name=value` option. Unknown names are an error.
    pub fn set(&mut self, name: &str, v: &str) -> Result<(), String> {
        match name {
            "warpres" => self.warpres = Some(list(name, v)?),
            "subsamp" => self.subsamp = Some(list(name, v)?),
            "fwhm" => self.fwhm = Some(list(name, v)?),
            "miter" => self.miter = Some(list(name, v)?),
            "lambda" => self.lambda = Some(list(name, v)?),
            "estmov" => self.estmov = Some(list(name, v)?),
            "minmet" => self.minmet = Some(list(name, v)?),
            "ssqlambda" => self.ssqlambda = Some(one(name, v)?),
            "scale" => self.scale = Some(one(name, v)?),
            "regrid" => self.regrid = Some(one(name, v)?),
            "splineorder" if v.trim() == "3" => {}
            "numprec" if v.trim() == "double" => {}
            "interp" if v.trim() == "spline" => {}
            "regmod" if v.trim() == "bending_energy" => {}
            "splineorder" | "numprec" | "interp" | "regmod" => {
                return Err(format!(
                    "--{name}={} is not supported: this port implements splineorder=3, numprec=double, interp=spline and regmod=bending_energy.",
                    v.trim()
                ));
            }
            _ => return Err(format!("Unknown topup option --{name}.")),
        }
        Ok(())
    }

    /// Reads a topup config file (lines of `--name=value`; `#` starts a comment).
    pub fn parse_config(&mut self, text: &str) -> Result<(), String> {
        for line in text.lines() {
            let line = line.split('#').next().unwrap().trim();
            if line.is_empty() {
                continue;
            }
            let body = line.trim_start_matches('-');
            let (name, value) = body.split_once('=').ok_or_else(|| format!("Config line '{line}' has no '='."))?;
            self.set(name.trim(), value)?;
        }
        Ok(())
    }

    /// Expands per-level options as topup_clp does.
    pub fn build(&self) -> Result<Config, String> {
        let warpres = self.warpres.clone().unwrap_or(vec![10.0]);
        let subsamp = self.subsamp.clone().unwrap_or(vec![1]);
        let fwhm = self.fwhm.clone().unwrap_or(vec![8.0]);
        let miter = self.miter.clone().unwrap_or(vec![5]);
        let lambda = self.lambda.clone().ok_or("--lambda must be given (in the config or on the command line).")?;
        let estmov = self.estmov.clone().unwrap_or(vec![1]);
        let minmet = self.minmet.clone().unwrap_or(vec![0]);
        let nlev = [warpres.len(), subsamp.len(), fwhm.len(), miter.len(), lambda.len(), estmov.len(), minmet.len()]
            .into_iter()
            .max()
            .unwrap();
        fn expand<T: Clone>(name: &str, v: Vec<T>, n: usize) -> Result<Vec<T>, String> {
            if v.len() == n {
                Ok(v)
            } else if v.len() == 1 {
                Ok(vec![v[0].clone(); n])
            } else {
                Err(format!("Mismatch between --{name} and other parameters."))
            }
        }
        let warpres = expand("warpres", warpres, nlev)?;
        let subsamp = expand("subsamp", subsamp, nlev)?;
        let fwhm = expand("fwhm", fwhm, nlev)?;
        let miter = expand("miter", miter, nlev)?;
        let lambda = expand("lambda", lambda, nlev)?;
        let estmov = expand("estmov", estmov, nlev)?;
        let minmet = expand("minmet", minmet, nlev)?;
        let mut levels = Vec::with_capacity(nlev);
        for l in 0..nlev {
            if subsamp[l] < 1 {
                return Err("Subsampling levels must be at least 1.".into());
            }
            let method = match minmet[l] {
                0 => Method::Lm,
                1 => Method::Scg,
                _ => return Err("Unrecognised minimisation method code (--minmet must be 0 or 1).".into()),
            };
            levels.push(Level {
                warpres: warpres[l],
                subsamp: subsamp[l],
                fwhm: fwhm[l],
                miter: miter[l],
                lambda: lambda[l],
                estmov: estmov[l] != 0,
                method,
            });
        }
        Ok(Config {
            levels,
            ssqlambda: self.ssqlambda.unwrap_or(1) != 0,
            scale: self.scale.unwrap_or(0) != 0,
            regrid: self.regrid.unwrap_or(1) != 0,
        })
    }
}

/// The configuration from a config text (e.g. [`B02B0`]).
pub fn from_text(text: &str) -> Result<Config, String> {
    let mut o = Options::default();
    o.parse_config(text)?;
    o.build()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_b02b0() {
        let c = from_text(B02B0).unwrap();
        assert_eq!(c.levels.len(), 9);
        assert_eq!(c.levels[0].warpres, 20.0);
        assert_eq!(c.levels[5].subsamp, 1);
        assert_eq!(c.levels[5].method, Method::Scg);
        assert!(c.levels[4].estmov && !c.levels[5].estmov);
        assert_eq!(c.levels[8].lambda, 1e-11);
        assert!(c.scale && c.ssqlambda && c.regrid);
    }
}
