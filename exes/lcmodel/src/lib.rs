//! A Rust port of LCModel 6.3-1N (S.W. Provencher, Magn. Reson. Med.
//! 30:672-679, 1993), translated subprogram by subprogram from the
//! BSD-3-Clause Fortran 77 source. PORTING.md describes the conventions; the
//! module of each subprogram is listed there.
//!
//! The interface is LCModel's own: a control file (NAMELIST /LCMODL/) on
//! standard input and data, water and basis files by name, producing the
//! .TABLE, .COORD, .PRINT and .CSV files. `run_lcmodel` takes and returns
//! those files as strings, which is how the browser calls it.
#![allow(
    clippy::too_many_arguments,
    clippy::needless_range_loop,
    clippy::collapsible_else_if,
    clippy::collapsible_if,
    clippy::manual_range_contains,
    clippy::excessive_precision,
    clippy::approx_constant,
    non_snake_case
)]

pub mod format;
pub mod fortran;
pub mod io;
pub mod state;

pub mod basis;
pub mod control;
pub mod finout;
pub mod numerics;
pub mod solve;
pub mod startv;
pub mod tworeg;

use fortran::*;
use io::Units;
use state::Common;
use std::collections::BTreeMap;

/// Everything a running LCModel holds: the COMMON blocks, the I/O units and
/// the SAVEd locals of each module's subprograms.
pub struct Lcm {
    pub c: Common,
    pub io: Units,
    /// Text returned by `fdate` (the run date shown in the outputs).
    pub fdate: String,
    pub s_control: control::Saves,
    pub s_basis: basis::Saves,
    pub s_startv: startv::Saves,
    pub s_tworeg: tworeg::Saves,
    pub s_solve: solve::Saves,
    pub s_finout: finout::Saves,
    /// Main-program locals with DATA initialisation.
    nanalyses_done: i32,
    nvoxels_done: i32,
    nvoxels_done_in: i32,
}

/// ERRMES calls raised inside subprograms that do not touch COMMON (PNNLS,
/// BETAIN, FISHNI, ...). They queue the call; the caller replays it with
/// `Lcm::drain` right after the subprogram returns. A queued fatal error
/// (|ILEVEL| >= 4) makes the subprogram return `Err` immediately, as the
/// Fortran would have stopped there.
#[derive(Default, Debug)]
pub struct ErrQueue {
    pub calls: Vec<(i32, i32, &'static str)>,
}

impl ErrQueue {
    pub fn new() -> Self {
        Self::default()
    }
    /// Queue `CALL ERRMES (number, ilevel, chsubp)`. Returns `Err` for fatal
    /// levels so the caller can write `q.errmes(1, 4, "PNNLS")?;`.
    pub fn errmes(&mut self, number: i32, ilevel: i32, chsubp: &'static str) -> R<()> {
        self.calls.push((number, ilevel, chsubp));
        if ilevel.abs() >= 4 || ilevel.abs() < 1 {
            return stop(format!("deferred ERRMES {chsubp} {number}"));
        }
        Ok(())
    }
}

impl Default for Lcm {
    fn default() -> Self {
        Self::new()
    }
}

impl Lcm {
    pub fn new() -> Self {
        Lcm {
            c: Common::new(),
            io: Units::new(),
            fdate: String::new(),
            s_control: Default::default(),
            s_basis: Default::default(),
            s_startv: Default::default(),
            s_tworeg: Default::default(),
            s_solve: Default::default(),
            s_finout: Default::default(),
            nanalyses_done: 0,
            nvoxels_done: 0,
            nvoxels_done_in: 0,
        }
    }

    /// Replay queued ERRMES calls in order (see `ErrQueue`).
    pub fn drain(&mut self, q: ErrQueue) -> R<()> {
        for (number, ilevel, chsubp) in q.calls {
            self.errmes(number, ilevel, chsubp)?;
        }
        Ok(())
    }

    /// Call a queue-using subprogram's result through `drain`: replays the
    /// queued messages first, then propagates the subprogram's own result.
    pub fn after<T>(&mut self, q: ErrQueue, r: R<T>) -> R<T> {
        self.drain(q)?;
        r
    }

    /// PROGRAM LCMODL.
    pub fn lcmodl(&mut self) -> R<()> {
        let chsubp = "MAIN";
        let _ = chsubp;
        self.c.version_lcm.set("6.3-1N");
        let lversion_lcm = self.c.version_lcm.len_trim() as i32;
        let versio = format!(
            "LCModel (Version {}) Copyright: S.W. Provencher.          Ref.: Magn. Reson. Med. 30:672-679 (1993).",
            self.c.version_lcm.sub(1, lversion_lcm).as_str()
        );
        self.c.versio.set(&versio);
        // Get changes to Control Variables.
        self.mycont()?;
        // Load ZERO_VOXEL array; skip if BASCAL=T.
        if !self.c.bascal {
            self.check_zero_voxels()?;
            if self.c.iaverg >= 1 {
                self.average()?;
            }
        }
        // Restarting a CSI run from LCSI_SAV_1/2 files is not supported: those
        // files are specific to long command-line CSI runs.
        if self.c.lcsi_sav_1 == 12 {
            return self.errmes(1, -4, "MAIN");
        }
        self.nvoxels_done_in = 0;
        self.nanalyses_done = 0;
        self.c.ioffset_current_in = 0;
        // Label 40.
        if self.c.lcsv > 0 && !self.c.filcsv.is_blank() {
            let name = self.c.filcsv.trim();
            self.io.open_new(self.c.lcsv, &name);
        }
        // Label 50: main loop for all analyses of all voxels.
        let c = &self.c;
        let mut center_whole = (c.ndrows + 1) as f32 / 2.0;
        let mut i1 = (c.irowst + c.irowen) / 2;
        let mut i2 = (c.irowst + c.irowen + 1) / 2;
        let irow_center = if (i1 as f32 - center_whole).abs() < (i2 as f32 - center_whole).abs() { i1 } else { i2 };
        center_whole = (c.ndcols + 1) as f32 / 2.0;
        i1 = (c.icolst + c.icolen) / 2;
        i2 = (c.icolst + c.icolen + 1) / 2;
        let icol_center = if (i1 as f32 - center_whole).abs() < (i2 as f32 - center_whole).abs() { i1 } else { i2 };
        self.c.single_voxel = self.c.ndslic.max(self.c.ndrows).max(self.c.ndcols) == 1;
        let c = &self.c;
        let noffset = (c.irowen - irow_center).max(irow_center - c.irowst).max(c.icolen - icol_center).max(icol_center - c.icolst);
        // With only one voxel, force an analysis.
        if noffset <= 0 {
            self.c.zero_voxel[1] = false;
        }
        self.c.voxel1 = true;
        for ioffset in self.c.ioffset_current_in..=noffset {
            if !self.c.voxel1 {
                let lraw = self.c.lraw;
                self.io.rewind(lraw);
                self.c.lraw_at_top = true;
                if !self.c.filh2o.is_blank() {
                    let lh2o = self.c.lh2o;
                    self.io.rewind(lh2o);
                }
            }
            if ioffset > self.c.ioffset_current_in {
                self.nvoxels_done_in = 0;
            }
            let mut ivoxel = 0;
            for idslic in 1..=self.c.ndslic {
                self.c.idslic = idslic;
                for idrow in 1..=self.c.ndrows {
                    self.c.idrow = idrow;
                    for idcol in 1..=self.c.ndcols {
                        self.c.idcol = idcol;
                        ivoxel += 1;
                        let ir = (idrow - irow_center).abs();
                        let ic = (idcol - icol_center).abs();
                        let iok = (ir == ioffset && ic <= ioffset) || (ir <= ioffset && ic == ioffset);
                        let c = &self.c;
                        let mut skip_voxel = !iok
                            || idrow < c.irowst
                            || idrow > c.irowen
                            || idcol < c.icolst
                            || idcol > c.icolen
                            || idslic != c.islice
                            || c.zero_voxel[ivoxel]
                            || ivoxel <= self.nvoxels_done_in;
                        for j in 1..=c.nvoxsk {
                            skip_voxel = skip_voxel || (idrow == c.irowsk[j] && idcol == c.icolsk[j]);
                        }
                        self.c.skip_voxel = skip_voxel;
                        self.restore_settings()?;
                        // Open output files.
                        self.open_output()?;
                        if !self.c.skip_voxel {
                            // Load changes to Control Variables in CHANGE for later output.
                            self.loadch()?;
                            // Initialize global quantities (DELPPM, ...).
                            self.initia()?;
                        }
                        // Get DATAT = raw time-domain data.
                        if !self.c.bascal {
                            self.datain()?;
                        }
                        self.c.voxel1 = false;
                        self.c.lraw_at_top = false;
                        if self.c.skip_voxel {
                            continue;
                        }
                        self.c.initialize_solve = true;
                        // BASIST = time-domain basis vectors.
                        self.mybasi(1)?;
                        // NCOMPO and LCOMPO for combinations of metabolites.
                        self.combis()?;
                        // Preliminary analysis: starting phases and referencing shift.
                        self.startv(1)?;
                        // Repeat the preliminary analysis with fewer metabolites.
                        self.check_chless()?;
                        if self.c.omit_chless {
                            self.mybasi(1)?;
                            self.combis()?;
                            self.startv(2)?;
                        }
                        // Analyses with Regula Falsi searches for ALPHAB and ALPHAS.
                        if self.c.dofull {
                            self.mybasi(2)?;
                            self.combis()?;
                            self.tworeg()?;
                        }
                        // Final output.
                        self.finout()?;
                        if !self.c.single_voxel {
                            self.update_priors()?;
                        }
                    }
                }
            }
        }
        if self.c.lcsv > 0 {
            let lcsv = self.c.lcsv;
            self.io.close(lcsv);
        }
        Ok(())
    }
}

/// Read-only baseline complexity & residual diagnostics computed from LCModel's
/// final solution (after `FINOUT` finishes, never altering any Fortran state or
/// `.TABLE`/`.COORD` output). Enables ProFit-1D / ABfit-style mAIC baseline
/// smoothness selection (`ED = tr[(B^T B + P^T P)^-1 B^T B]`).
#[derive(Debug, Default, Clone)]
pub struct BaselineDiagnostics {
    /// Included spectral data points (excluding `PPMGAP`s).
    pub n_data: usize,
    /// Included spectral span in ppm (`n_data * |ppminc|`).
    pub ppm_span: f64,
    /// Data-only residual sum of squares `sum (yreal - yfit)^2`.
    pub rss: f64,
    /// Number of B-spline background knots (`nbackg`).
    pub n_knots: usize,
    /// Selected baseline smoothing parameter `ALPHAB` (`alpbbs[2]`).
    pub alphab: f64,
    /// Conditional baseline effective dimension `tr[(B_L^T B_L + P_L^T P_L)^-1 B_L^T B_L]`.
    pub baseline_ed: f64,
    /// Conditional baseline effective dimension per ppm (`baseline_ed / ppm_span`).
    pub baseline_ed_per_ppm: f64,
    /// Modified AIC (`ln(rss) + 2 * 17 * baseline_ed / n_data`, Borbath et al. 2021).
    pub maic: f64,
}

/// Solve `A X = B` for small dense `n × n` real matrix `A` (Gaussian elimination
/// with partial pivoting) and return `tr(X)`.
fn solve_trace(a: &[f64], b: &[f64], n: usize) -> Option<f64> {
    if n == 0 {
        return Some(0.0);
    }
    let mut lu = a.to_vec();
    let mut rhs = b.to_vec();
    for k in 0..n {
        let mut piv = k;
        let mut best = lu[k * n + k].abs();
        for i in (k + 1)..n {
            let v = lu[i * n + k].abs();
            if v > best {
                best = v;
                piv = i;
            }
        }
        if !(best > 1e-30 && best.is_finite()) {
            return None;
        }
        if piv != k {
            for j in k..n {
                lu.swap(k * n + j, piv * n + j);
            }
            for j in 0..n {
                rhs.swap(k * n + j, piv * n + j);
            }
        }
        let diag = lu[k * n + k];
        for i in (k + 1)..n {
            let factor = lu[i * n + k] / diag;
            if factor == 0.0 {
                continue;
            }
            for j in (k + 1)..n {
                lu[i * n + j] -= factor * lu[k * n + j];
            }
            for j in 0..n {
                rhs[i * n + j] -= factor * rhs[k * n + j];
            }
        }
    }
    // Back-substitution column by column, accumulating the diagonal entries X[i, i].
    let mut trace = 0.0;
    let mut col = vec![0.0; n];
    for j in 0..n {
        for i in (0..n).rev() {
            let mut s = rhs[i * n + j];
            for k in (i + 1)..n {
                s -= lu[i * n + k] * col[k];
            }
            col[i] = s / lu[i * n + i];
        }
        trace += col[j];
    }
    trace.is_finite().then_some(trace)
}

/// Compute read-only [`BaselineDiagnostics`] from `lcm.c` after `lcmodl()` ends.
fn compute_baseline_diagnostics(c: &Common) -> Option<BaselineDiagnostics> {
    let ny = c.ny.max(0);
    if ny == 0 {
        return None;
    }
    let nbackg = c.nbackg.max(0) as usize;
    let dppm: f64 = c.delppm[1] as f64;
    let dppinc: f64 = c.ppminc as f64;
    let phi0 = c.parbes[(c.lphast, 2)];
    let phi1 = c.parbes[(c.lphast + 1, 2)];
    let mut dcphas = dcmplx(0.0, -phi0 - phi1 * dppm).exp();
    let dcfact = dcmplx(0.0, phi1 * dppinc).exp();

    let mut g = vec![0.0f64; nbackg * nbackg];
    let mut row_b = vec![0.0f64; nbackg];
    let mut n_data = 0usize;
    let mut rss = 0.0f64;
    for jy in 1..=ny {
        if c.lcy_skip[jy] {
            continue;
        }
        n_data += 1;
        let nrow = n_data as i32;
        let res = (c.yreal[nrow] - c.yfitre[(nrow, 0)]) as f64;
        rss += res * res;
        if nbackg > 0 {
            for j in 0..nbackg {
                row_b[j] = (dcphas * c.backgr[(jy, (j + 1) as i32)] as f64).re;
            }
            for i in 0..nbackg {
                let bi = row_b[i];
                for j in i..nbackg {
                    g[i * nbackg + j] += bi * row_b[j];
                }
            }
        }
        dcphas = dcphas * dcfact;
    }
    if n_data == 0 || !(rss > 0.0 && rss.is_finite()) {
        return None;
    }
    for i in 0..nbackg {
        for j in 0..i {
            g[i * nbackg + j] = g[j * nbackg + i];
        }
    }
    let ppm_span = n_data as f64 * dppinc.abs();
    if !(ppm_span > 0.0) {
        return None;
    }

    let alphab = c.alpbbs[2];
    let baseline_ed = if nbackg == 0 {
        0.0
    } else {
        let mut a = g.clone();
        if alphab > 0.0 && c.sdref < c.drange {
            let scale = c.sdref * alphab;
            for r in 1..=nbackg {
                for i in 0..nbackg {
                    let pri = scale * c.regb[(r as i32, (i + 1) as i32)] as f64;
                    if pri == 0.0 {
                        continue;
                    }
                    for j in i..nbackg {
                        let prj = scale * c.regb[(r as i32, (j + 1) as i32)] as f64;
                        a[i * nbackg + j] += pri * prj;
                    }
                }
            }
            for i in 0..nbackg {
                for j in 0..i {
                    a[i * nbackg + j] = a[j * nbackg + i];
                }
            }
        }
        // Tiny diagonal floor only if unregularized B^T B is rank-deficient.
        let tr_g: f64 = (0..nbackg).map(|i| g[i * nbackg + i]).sum();
        let eps = 1e-15 * (tr_g / nbackg as f64).max(1e-30);
        solve_trace(&a, &g, nbackg).or_else(|| {
            for i in 0..nbackg {
                a[i * nbackg + i] += eps;
            }
            solve_trace(&a, &g, nbackg)
        })?
    };

    let baseline_ed_per_ppm = baseline_ed / ppm_span;
    let maic = rss.ln() + (2.0 * 17.0 * baseline_ed) / (n_data as f64);
    Some(BaselineDiagnostics {
        n_data,
        ppm_span,
        rss,
        n_knots: nbackg,
        alphab,
        baseline_ed,
        baseline_ed_per_ppm,
        maic,
    })
}

/// The files a run reads and writes, as text.
#[derive(Debug, Default, Clone)]
pub struct LcmResult {
    /// Output files by the names given in the control file.
    pub outputs: BTreeMap<String, String>,
    /// Text LCModel writes to standard output.
    pub stdout: String,
    /// Set when the run stopped on a fatal error.
    pub error: Option<String>,
    /// Exact unrounded concentration and absolute standard error per metabolite
    /// (from the last analysed voxel; identical to FINOUT's `concen` and `errcon`
    /// before `.TABLE`'s integer `%SD` rounding).
    pub std_errors: BTreeMap<String, f64>,
    pub concentrations: BTreeMap<String, f64>,
    /// Optional read-only baseline complexity & mAIC diagnostics for the last voxel.
    pub baseline_diagnostics: Option<BaselineDiagnostics>,
}

/// Run LCModel on a control file with the named input files available.
/// `fdate` is the run date written into the outputs.
pub fn run_lcmodel(control: &str, files: &[(&str, &[u8])], fdate: &str) -> LcmResult {
    let mut lcm = Lcm::new();
    lcm.fdate = fdate.to_string();
    lcm.io.set_stdin(control);
    for (name, bytes) in files {
        lcm.io.add_file(name, bytes.to_vec());
    }
    let r = lcm.lcmodl();
    lcm.io.finish();
    let error = match r {
        Ok(()) => None,
        Err(e) if e.message == "STOP" => None,
        Err(e) => Some(e.message),
    };
    let mut std_errors = BTreeMap::new();
    let mut concentrations = BTreeMap::new();
    let baseline_diagnostics = if error.is_none() {
        let nconc = lcm.c.nconc.max(0);
        for j in 1..=nconc {
            let name = lcm.c.nacomb[j].trim();
            if name.is_empty() {
                continue;
            }
            let c = lcm.c.concen[j] as f64;
            let se = lcm.s_finout.errcon[j] as f64;
            if c.is_finite() {
                concentrations.insert(name.to_string(), c);
            }
            if se.is_finite() && se >= 0.0 {
                std_errors.insert(name.to_string(), se);
            }
        }
        compute_baseline_diagnostics(&lcm.c)
    } else {
        None
    };
    LcmResult {
        outputs: std::mem::take(&mut lcm.io.outputs),
        stdout: std::mem::take(&mut lcm.io.stdout),
        error,
        std_errors,
        concentrations,
        baseline_diagnostics,
    }
}

#[cfg(test)]
mod baseline_diagnostics_tests {
    use super::*;

    #[test]
    fn solve_trace_matches_closed_form_penalized_smoother() {
        // B = I_3, D = second-difference [1, -2, 1], lambda = 4.0.
        // Eigenvalues of D^T D are 0, 0, 6; so ED(lambda) = 1 + 1 + 1/(1 + 6*4) = 2 + 1/25 = 2.04.
        let g = vec![1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0];
        let d = [1.0_f64, -2.0, 1.0];
        let lambda = 4.0;
        let mut a = g.clone();
        for i in 0..3 {
            for j in 0..3 {
                a[i * 3 + j] += lambda * d[i] * d[j];
            }
        }
        let ed = solve_trace(&a, &g, 3).expect("finite trace");
        assert!((ed - 2.04).abs() < 1e-13, "expected 2.04, got {ed}");
    }

    #[test]
    fn baseline_diagnostics_reports_ed_and_maic_on_test_case() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/data/test_lcm");
        let base_ctrl = std::fs::read_to_string(dir.join("control.file")).expect("control.file");
        let raw = std::fs::read(dir.join("data.raw")).expect("data.raw");
        let basis = std::fs::read(dir.join("3t.basis")).expect("3t.basis");
        let run = |extra: &str| {
            let ctrl = base_ctrl.replace("$END", &format!("{extra}\n $END"));
            run_lcmodel(&ctrl, &[("data.raw", &raw), ("3t.basis", &basis)], "1 Jan 2025")
        };
        let flex = run(" dkntmn=0.15");
        let stiff = run(" dkntmn=1.5");
        assert!(flex.error.is_none());
        assert!(stiff.error.is_none());
        let df = flex.baseline_diagnostics.expect("flex diagnostics");
        let ds = stiff.baseline_diagnostics.expect("stiff diagnostics");
        assert!(df.n_data > 100 && df.ppm_span > 3.0);
        assert!(df.rss > 0.0 && ds.rss > 0.0);
        assert!(df.baseline_ed > 0.0 && df.baseline_ed <= df.n_knots as f64 + 1e-6);
        assert!(ds.baseline_ed > 0.0 && ds.baseline_ed < df.baseline_ed, "stiffer dkntmn should lower ED: stiff={} flex={}", ds.baseline_ed, df.baseline_ed);
        let expected_maic = df.rss.ln() + (2.0 * 17.0 * df.baseline_ed) / (df.n_data as f64);
        assert!((df.maic - expected_maic).abs() < 1e-13);
    }

    #[test]
    #[ignore]
    fn dump_for_profit1d_octave_check() {
        let out_dir = std::path::PathBuf::from(std::env::var("PROFIT_CHECK_DIR").expect("PROFIT_CHECK_DIR"));
        std::fs::create_dir_all(&out_dir).unwrap();
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/data/test_lcm");
        let base_ctrl = std::fs::read_to_string(dir.join("control.file")).expect("control.file");
        let raw = std::fs::read(dir.join("data.raw")).expect("data.raw");
        let basis = std::fs::read(dir.join("3t.basis")).expect("3t.basis");
        let mut lcm = Lcm::new();
        lcm.fdate = "1 Jan 2025".to_string();
        lcm.io.set_stdin(&base_ctrl);
        lcm.io.add_file("data.raw", raw);
        lcm.io.add_file("3t.basis", basis);
        let _ = lcm.lcmodl();
        let diag = compute_baseline_diagnostics(&lcm.c).expect("diag");
        let c = &lcm.c;
        let ny = c.ny.max(0);
        let nbackg = c.nbackg.max(0) as usize;
        let dppm: f64 = c.delppm[1] as f64;
        let dppinc: f64 = c.ppminc as f64;
        let phi0 = c.parbes[(c.lphast, 2)];
        let phi1 = c.parbes[(c.lphast + 1, 2)];
        let mut dcphas = dcmplx(0.0, -phi0 - phi1 * dppm).exp();
        let dcfact = dcmplx(0.0, phi1 * dppinc).exp();
        let mut b_rows = Vec::new();
        let mut res_vec = Vec::new();
        let mut n_data = 0usize;
        for jy in 1..=ny {
            if c.lcy_skip[jy] { continue; }
            n_data += 1;
            let nrow = n_data as i32;
            res_vec.push((c.yreal[nrow] - c.yfitre[(nrow, 0)]) as f64);
            for j in 0..nbackg {
                b_rows.push((dcphas * c.backgr[(jy, (j + 1) as i32)] as f64).re);
            }
            dcphas = dcphas * dcfact;
        }
        let mut regb_flat = Vec::with_capacity(nbackg * nbackg);
        for r in 1..=nbackg {
            for j in 1..=nbackg {
                regb_flat.push(c.regb[(r as i32, j as i32)] as f64);
            }
        }
        let write_f64 = |p: std::path::PathBuf, v: &[f64]| {
            let mut bytes = Vec::with_capacity(v.len() * 8);
            for &x in v { bytes.extend_from_slice(&x.to_le_bytes()); }
            std::fs::write(p, bytes).unwrap();
        };
        write_f64(out_dir.join("B.bin"), &b_rows);
        write_f64(out_dir.join("P.bin"), &regb_flat);
        write_f64(out_dir.join("res.bin"), &res_vec);
        let meta = format!(
            "{{\"n_data\":{},\"n_knots\":{},\"lambda\":{:.17e},\"rust_ed\":{:.17e},\"rust_maic\":{:.17e},\"rust_rss\":{:.17e}}}",
            n_data,
            nbackg,
            (c.sdref * c.alpbbs[2]).powi(2),
            diag.baseline_ed,
            diag.maic,
            diag.rss,
        );
        std::fs::write(out_dir.join("meta.json"), meta).unwrap();
    }
}
