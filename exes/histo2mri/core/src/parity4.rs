//! Parity gates of Step 1D (refinement, Stage 4) and of the export (Stage 5) against the
//! histo2mri v0.1.1 container fixtures. Like `parity`, this module only compares; the fixtures
//! live outside the repository.

use serde_json::Value;

use crate::adam::Adam;
use crate::bspline::Ctrl;
use crate::npz::NpyArray;
use crate::parity::{Npz, Report, arr, max_abs_diff};
use crate::pipeline::Profile;
use crate::plane::GlobalPlane;
use crate::refine::{
    BlockKind, BlockRecord, Fields, RefineCtx, RefineInputs, RefineSettings, Refinement,
    SheetOutputs, sheet_outputs,
};
use crate::sheet::sheet_folding_pct;
use crate::sheetops::MriVol;
use crate::stats::percentile_linear_f64;
use crate::{Result, bail};

fn need<'a>(npz: &'a Npz, key: &str) -> Result<&'a NpyArray> {
    match arr(npz, key) {
        Some(a) => Ok(a),
        None => bail!("fixture key {key} is missing"),
    }
}

/// The refinement inputs recorded in the fixture (`call{c}.base.*`).
pub fn fixture_inputs(npz: &Npz, call: usize) -> Result<RefineInputs> {
    let k = |n: &str| format!("call{call}.base.{n}");
    let hist = need(npz, &k("hist_t"))?;
    let (h, w) = (hist.shape[2], hist.shape[3]);
    let v3 = |a: &NpyArray| -> Vec<[f32; 3]> {
        a.to_f32()
            .chunks_exact(3)
            .map(|c| [c[0], c[1], c[2]])
            .collect()
    };
    let uv = need(npz, &k("uv_norm_pix"))?.to_f32();
    Ok(RefineInputs {
        h,
        w,
        hist: hist.to_f32(),
        hist_mask: need(npz, &k("hist_mask_t"))?.to_f32(),
        xyz_base: v3(need(npz, &k("xyz_norm_base"))?),
        n0_base: v3(need(npz, &k("n0_base"))?),
        conf: need(npz, &k("conf"))?.to_f32(),
        u_cols: (0..w).map(|x| uv[2 * x]).collect(),
        v_rows: (0..h).map(|y| uv[2 * (y * w) + 1]).collect(),
    })
}

fn ctrl_of(npz: &Npz, key: &str) -> Result<Ctrl> {
    let a = need(npz, key)?;
    Ok(Ctrl::from_vec(
        a.shape[0],
        a.shape[1],
        a.shape[2],
        a.to_f32(),
    ))
}

fn block_key(level: usize, kind: BlockKind) -> String {
    format!("call0.L{level}_{}", kind.name())
}

/// Central-difference step on the control values. The loss is piecewise smooth (bilinear taps
/// on the 32x base surface, trilinear MRI taps), so the step must be small enough that a
/// perturbation rarely crosses a tap boundary; float64 losses carry ~1e-16 absolute noise.
pub const FD_STEP: f64 = 1e-8;

/// Gate 4(1): an it-0 loss term passes when it is within this relative error of the fixture...
pub const IT0_TERM_REL: f64 = 1e-4;
/// ...or within this absolute error (near-zero terms such as L_area at an identity start).
pub const IT0_TERM_ABS: f64 = 1e-6;

/// Torch's Adam eps (the step-0 formula below).
const ADAM_EPS: f64 = 1e-8;

fn rel_err(a: f64, b: f64) -> f64 {
    if a == b {
        0.0
    } else {
        (a - b).abs() / b.abs().max(f64::MIN_POSITIVE)
    }
}

/// Checks of the derived refinement inputs (soft mask, rigidity weight, identity grid) and of
/// the MRI tensor's SHA-256.
pub fn check_stage4_inputs(
    rep: &mut Report,
    ctx: &RefineCtx,
    mri: &MriVol,
    npz: &Npz,
    json: &Value,
) {
    const S: u8 = 4;
    let inp = &json["calls"][0]["inputs"];
    if let Some(want) = inp["mri_t_sha256"].as_str() {
        let got = crate::sha256::sha256_f32(mri.img);
        rep.push(
            S,
            "4 inputs: MRI tensor SHA-256",
            if got == want {
                "identical".into()
            } else {
                format!("{got} (fixture {want})")
            },
            "exact",
            got == want,
        );
    }
    if let Some(want) = inp["mri_mask_t_sha256"].as_str() {
        let m: Vec<f32> = mri.mask.iter().map(|&v| v as f32).collect();
        let got = crate::sha256::sha256_f32(&m);
        rep.push(
            S,
            "4 inputs: MRI mask tensor SHA-256",
            if got == want {
                "identical".into()
            } else {
                format!("{got} (fixture {want})")
            },
            "exact",
            got == want,
        );
    }
    for (name, got) in [("mask_soft", &ctx.mask_soft), ("w_rigid", &ctx.w_rigid)] {
        if let Some(a) = arr(npz, &format!("call0.base.{name}")) {
            let g: Vec<f64> = got.iter().map(|&v| v as f64).collect();
            rep.max_abs(S, &format!("4 inputs: {name}"), &g, &a.to_f64(), 0.0);
        }
    }
    if let Some(a) = arr(npz, "call0.base.grid_id_2d") {
        let g: Vec<f64> = ctx.gid.iter().flatten().cloned().collect();
        rep.max_abs(S, "4 inputs: grid_id_2d", &g, &a.to_f64(), 0.0);
    }
}

/// Options of the it-0 checks.
#[derive(Debug, Clone, Copy)]
pub struct It0Options {
    /// Gradient components per control grid checked against float64 finite differences
    /// (0: no finite-difference check).
    pub fd_per_grid: usize,
}

/// Gates 4(1) (forward terms at iteration 0) and 4(2) (gradients, finite differences, Adam
/// step 0) for every block of the fixture, each block started from the fixture's own controls.
pub fn check_stage4_it0(
    rep: &mut Report,
    ctx: &RefineCtx,
    mri: &MriVol,
    npz: &Npz,
    json: &Value,
    opt: It0Options,
) -> Result<()> {
    const S: u8 = 4;
    let blocks = json["calls"][0]["blocks"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let mut worst_term = (0.0f64, String::new());
    for b in &blocks {
        let level = b["level"].as_u64().unwrap_or(0) as usize;
        let kind = match b["kind"].as_str().unwrap_or("") {
            "Phi" => BlockKind::Phi,
            "Alpha" => BlockKind::Alpha,
            _ => BlockKind::ResidualFree,
        };
        let key = block_key(level, kind);
        let cfg = ctx.settings.levels[level].clone();
        let basis = ctx.basis(cfg.gh, cfg.gw);
        let f = Fields {
            phi: ctrl_of(npz, &format!("{key}.start_ctrl.phi"))?,
            alpha: ctrl_of(npz, &format!("{key}.start_ctrl.alpha"))?,
            rf_psi: ctrl_of(npz, &format!("{key}.start_ctrl.rf_psi"))?,
            rf_beta: ctrl_of(npz, &format!("{key}.start_ctrl.rf_beta"))?,
        };
        let fx = ctx.block_fixed(&basis, &f, kind);
        let params: Vec<Vec<f64>> = kind.trainable().iter().map(|n| f.get(n).to_f64()).collect();
        let ev = ctx.eval_block(mri, &cfg, &basis, &fx, &params, true, true);
        let name = format!("L{level} {}", kind.name());
        if let Some(a) = arr(npz, &format!("{key}.it0_xyz_norm")) {
            let w = a.to_f64();
            let got: Vec<f64> = ev.xyz.iter().flatten().cloned().collect();
            if let Ok(d) = std::env::var("HMM_DEBUG_DUMP_DIR") {
                let b: Vec<u8> = got.iter().flat_map(|v| v.to_le_bytes()).collect();
                let _ = std::fs::write(format!("{d}/it0_xyz_L{level}_{}.f64", kind.name()), b);
                let b: Vec<u8> = ev.mri2d.iter().flat_map(|v| v.to_le_bytes()).collect();
                let _ = std::fs::write(format!("{d}/it0_mri2d_L{level}_{}.f64", kind.name()), b);
            }
            let fx3: Vec<[f64; 3]> = w.chunks_exact(3).map(|c| [c[0], c[1], c[2]]).collect();
            let (la, _, _) =
                ctx.rigid
                    .terms(&fx3, ctx.settings.lam_area, ctx.settings.lam_shape, false);
            rep.push(
                S,
                format!("4(1) {name}: it-0 sheet vs the fixture's (info; L_area of the fixture's sheet in float64 {la:.6e})"),
                format!("max abs {:.3e}", max_abs_diff(&got, &w)),
                "info",
                true,
            );
        }
        // ---- 4(1) forward terms
        let t = &b["it0_terms"];
        let mut pairs: Vec<(String, f64, f64)> = vec![
            (
                "loss".into(),
                ev.terms.loss,
                t["loss_total"].as_f64().unwrap_or(f64::NAN),
            ),
            (
                "img".into(),
                ev.terms.img,
                t["img"].as_f64().unwrap_or(f64::NAN),
            ),
            (
                "sheet".into(),
                ev.terms.sheet,
                t["sheet"].as_f64().unwrap_or(f64::NAN),
            ),
            (
                "L_area".into(),
                ev.terms.l_area,
                t["L_area"].as_f64().unwrap_or(f64::NAN),
            ),
        ];
        if let (Some(g), Some(w)) = (ev.terms.ssim, t["ssim"].as_f64()) {
            pairs.push(("ssim".into(), g, w));
        }
        if let (Some(g), Some(w)) = (ev.terms.mind, t["mind"].as_f64()) {
            pairs.push(("mind".into(), g, w));
        }
        if let (Some(g), Some(w)) = (ev.terms.l_out, t["L_out"].as_f64()) {
            pairs.push(("L_out".into(), g, w));
        }
        for (k, w) in t["bend"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .iter()
            .enumerate()
        {
            pairs.push((
                format!("bend[{k}]"),
                ev.terms.bend[k],
                w.as_f64().unwrap_or(f64::NAN),
            ));
        }
        // A term passes on either budget: near-zero terms (L_area ~1e-8 at an identity start)
        // carry float32 rounding far above 1e-4 relative but far below 1e-6 absolute.
        let mut worst = (0.0f64, String::new());
        let mut n_fail = 0usize;
        let mut abs_only = vec![];
        for (n, g, w) in &pairs {
            let r = rel_err(*g, *w);
            let ok_rel = r <= IT0_TERM_REL;
            let ok = ok_rel || (g - w).abs() <= IT0_TERM_ABS;
            if !ok {
                n_fail += 1;
            } else if !ok_rel {
                abs_only.push(format!("{n} abs {:.1e}", (g - w).abs()));
            }
            if r > worst.0 || worst.1.is_empty() {
                worst = (r, n.clone());
            }
        }
        let detail = pairs
            .iter()
            .map(|(n, g, w)| format!("{n} {g:.6e}/{w:.6e}"))
            .collect::<Vec<_>>()
            .join(", ");
        let abs_note = if abs_only.is_empty() {
            String::new()
        } else {
            format!("; passed on abs: {}", abs_only.join(", "))
        };
        rep.push(
            S,
            format!(
                "4(1) {name}: it-0 terms (worst rel {}{abs_note}; {detail})",
                worst.1
            ),
            format!("worst rel {:.3e}, {n_fail} term(s) outside both", worst.0),
            "each term abs <= 1e-6 or rel <= 1e-4",
            n_fail == 0,
        );
        if worst.0 > worst_term.0 {
            worst_term = (worst.0, format!("{name} {}", worst.1));
        }
        if let Ok(d) = std::env::var("HMM_DEBUG_DUMP_DIR") {
            for (gi, pname) in kind.trainable().iter().enumerate() {
                let b: Vec<u8> = ev.grads[gi].iter().flat_map(|v| v.to_le_bytes()).collect();
                let _ = std::fs::write(
                    format!("{d}/it0_grad_L{level}_{}_{pname}.f64", kind.name()),
                    b,
                );
            }
            let _ = std::fs::write(
                format!("{d}/it0_terms_L{level}_{}.json", kind.name()),
                serde_json::to_vec(&ev.terms).unwrap_or_default(),
            );
        }
        // ---- 4(2) gradients vs the fixture
        let lr = kind.lr(&cfg);
        for (gi, pname) in kind.trainable().iter().enumerate() {
            let gf = need(npz, &format!("{key}.it0_grad.{pname}"))?.to_f64();
            let g = &ev.grads[gi];
            let gmax = gf.iter().fold(0.0f64, |m, v| m.max(v.abs()));
            let num: f64 = g
                .iter()
                .zip(&gf)
                .map(|(a, b)| (a - b) * (a - b))
                .sum::<f64>()
                .sqrt();
            let den: f64 = gf
                .iter()
                .map(|b| b * b)
                .sum::<f64>()
                .sqrt()
                .max(f64::MIN_POSITIVE);
            let rl2 = num / den;
            let mabs = max_abs_diff(g, &gf);
            if mabs > 1e-2 * gmax {
                let i = (0..g.len())
                    .max_by(|&a, &b| {
                        (g[a] - gf[a])
                            .abs()
                            .partial_cmp(&(g[b] - gf[b]).abs())
                            .unwrap()
                    })
                    .unwrap();
                let mut pp = params.clone();
                pp[gi][i] += FD_STEP;
                let mut pm = params.clone();
                pm[gi][i] -= FD_STEP;
                let lp = ctx
                    .eval_block(mri, &cfg, &basis, &fx, &pp, false, false)
                    .terms
                    .loss;
                let lm = ctx
                    .eval_block(mri, &cfg, &basis, &fx, &pm, false, false)
                    .terms
                    .loss;
                rep.push(
                    S,
                    format!(
                        "4(2) {name}: largest grad {pname} difference #{i}: engine {:.4e}, cpu12 {:.4e}, float64 FD {:.4e} (info)",
                        g[i],
                        gf[i],
                        (lp - lm) / (2.0 * FD_STEP)
                    ),
                    "-",
                    "info",
                    true,
                );
            }
            // Diagnostic only: across a voxel-plane crossing (the sheets differ by ~1e-6
            // normalised) a trilinear tap switches cell and the float32 cpu12 gradient differs
            // from the engine's by more than rounding while both are correct derivatives of
            // their own loss. The hard correctness gate is float64 finite differences below.
            let within = rl2 <= 1e-2 && mabs <= 1e-2 * gmax;
            rep.push(
                S,
                format!("4(2) {name}: grad {pname} vs cpu12 (diagnostic, rel L2 <= 1e-2 and max abs <= 1e-2 max|g|: {}; max abs / max|g| = {:.3e}, max|g| {gmax:.3e}) (info)", if within { "within" } else { "outside" }, mabs / gmax.max(f64::MIN_POSITIVE)),
                format!("rel L2 {rl2:.3e}"),
                "info",
                true,
            );
            // ---- finite differences (float64, on the parameters themselves)
            if opt.fd_per_grid > 0 {
                let gm = g.iter().fold(0.0f64, |m, v| m.max(v.abs()));
                // At an identity start (phi = 0 at L0) the canvas-border pixels sit exactly on
                // the clamp boundary of the base-surface lookup, where ATen's gradient is
                // one-sided (zero); central differences average both sides there. The gate then
                // uses the control points whose support does not reach the canvas border.
                let identity = kind == BlockKind::Phi && f.phi.v.iter().all(|&v| v == 0.0);
                let c = f.get(pname).c;
                let (gh, gw) = (cfg.gh, cfg.gw);
                let interior = |i: usize| {
                    let (r, q) = (i / c / gw, (i / c) % gw);
                    (4..gh.saturating_sub(4)).contains(&r) && (4..gw.saturating_sub(4)).contains(&q)
                };
                let fd_worst = |sel: &dyn Fn(usize) -> bool| -> (f64, usize, usize) {
                    let mut idx: Vec<usize> = (0..g.len())
                        .filter(|&i| g[i].abs() >= 1e-3 * gm && sel(i))
                        .collect();
                    idx.sort_by(|&a, &b| g[b].abs().partial_cmp(&g[a].abs()).unwrap());
                    let n_elig = idx.len();
                    let step = (idx.len() / opt.fd_per_grid).max(1);
                    let pick: Vec<usize> = idx
                        .iter()
                        .step_by(step)
                        .take(opt.fd_per_grid)
                        .cloned()
                        .collect();
                    let mut worst_fd = 0.0f64;
                    for &i in &pick {
                        let mut pp = params.clone();
                        pp[gi][i] += FD_STEP;
                        let mut pm = params.clone();
                        pm[gi][i] -= FD_STEP;
                        let lp = ctx
                            .eval_block(mri, &cfg, &basis, &fx, &pp, false, false)
                            .terms
                            .loss;
                        let lm = ctx
                            .eval_block(mri, &cfg, &basis, &fx, &pm, false, false)
                            .terms
                            .loss;
                        worst_fd = worst_fd.max(rel_err(g[i], (lp - lm) / (2.0 * FD_STEP)));
                    }
                    (worst_fd, pick.len(), n_elig)
                };
                let (w_all, n_all, e_all) = fd_worst(&|_| true);
                if identity {
                    rep.push(
                        S,
                        format!("4(2) {name}: grad {pname} vs float64 central differences, all control points ({n_all} of {e_all}; identity start, border kinks) (info)"),
                        format!("{w_all:.3e}"),
                        "info",
                        true,
                    );
                    let (w_in, n_in, e_in) = fd_worst(&interior);
                    rep.push(
                        S,
                        format!("4(2) {name}: grad {pname} vs float64 central differences, control points away from the canvas border ({n_in} of {e_in} components with |g| >= 1e-3 max)"),
                        format!("{w_in:.3e}"),
                        "rel <= 1e-3",
                        w_in <= 1e-3,
                    );
                } else {
                    rep.push(
                        S,
                        format!("4(2) {name}: grad {pname} vs float64 central differences ({n_all} of {e_all} components with |g| >= 1e-3 max)"),
                        format!("{w_all:.3e}"),
                        "rel <= 1e-3",
                        w_all <= 1e-3,
                    );
                }
            } else {
                // The finite-difference check is the hard gradient gate; skipping it fails.
                rep.push(
                    S,
                    format!("4(2) {name}: grad {pname} vs float64 central differences"),
                    "not run (fd_per_grid = 0)",
                    "rel <= 1e-3",
                    false,
                );
            }
            // ---- Adam step 0
            let start = f.get(pname).v.clone();
            let after = need(npz, &format!("{key}.it0_after_step.{pname}"))?.to_f32();
            // (a) the optimiser alone: the fixture's gradient through this Adam.
            let gf32: Vec<f32> = gf.iter().map(|&v| v as f32).collect();
            let mut p = start.clone();
            Adam::new(lr, p.len()).step(&mut p, &gf32);
            let n_bit = p
                .iter()
                .zip(&after)
                .filter(|(a, b)| a.to_bits() != b.to_bits())
                .count();
            let max_ulp = p
                .iter()
                .zip(&after)
                .map(|(a, b)| (a.to_bits() as i64 - b.to_bits() as i64).unsigned_abs())
                .max()
                .unwrap_or(0);
            rep.push(
                S,
                format!("4(2) {name}: Adam step 0 of {pname} from the fixture gradient (info: the reference's MKL sqrt is not correctly rounded)"),
                format!("{n_bit} of {} values differ, max {max_ulp} ulp", p.len()),
                "info",
                true,
            );
            // (b) this engine's gradient through this Adam vs the exact step-0 formula in
            // float64: m^ = g, v^ = g^2, so p1 = p0 - lr * g / (|g| + eps) (g the float32
            // gradient the optimiser sees). Budget: float32 rounding of the parameter.
            let g32: Vec<f32> = g.iter().map(|&v| v as f32).collect();
            let mut q = start.clone();
            Adam::new(lr, q.len()).step(&mut q, &g32);
            let (mut f_worst, mut f_ratio) = (0.0f64, 0.0f64);
            for i in 0..q.len() {
                let gi = g32[i] as f64;
                let want = start[i] as f64 - lr * gi / (gi.abs() + ADAM_EPS);
                let d = (q[i] as f64 - want).abs();
                let budget =
                    1e-6 * lr + 4.0 * f32::EPSILON as f64 * want.abs().max(start[i].abs() as f64);
                f_worst = f_worst.max(d);
                f_ratio = f_ratio.max(d / budget);
            }
            rep.push(
                S,
                format!("4(2) {name}: Adam step 0 of {pname}: engine optimiser vs exact formula p0 - lr g/(|g|+eps) from this gradient ({} comps, lr {lr:.3e})", q.len()),
                format!("max |diff| = {:.3e} lr ({:.2} of budget)", f_worst / lr, f_ratio),
                "|diff| <= 1e-6 lr + 4 eps32 |p|",
                f_ratio <= 1.0,
            );
            // (c) diagnostic: this engine's step vs the cpu12 step.
            let (mut sign_bad, mut worst, mut worst_ulp, mut n) = (0usize, 0.0f64, 0u32, 0usize);
            let mut flips = vec![];
            for i in 0..q.len() {
                if gf[i].abs() < 1e-3 * gmax {
                    continue;
                }
                n += 1;
                let (d_ref, d_got) = (
                    after[i] as f64 - start[i] as f64,
                    q[i] as f64 - start[i] as f64,
                );
                if d_ref.signum() != d_got.signum() {
                    sign_bad += 1;
                    let mut pp = params.clone();
                    pp[gi][i] += FD_STEP;
                    let mut pm = params.clone();
                    pm[gi][i] -= FD_STEP;
                    let lp = ctx
                        .eval_block(mri, &cfg, &basis, &fx, &pp, false, false)
                        .terms
                        .loss;
                    let lm = ctx
                        .eval_block(mri, &cfg, &basis, &fx, &pm, false, false)
                        .terms
                        .loss;
                    flips.push(format!(
                        "#{i}: engine {:.3e}, cpu12 {:.3e}, float64 FD {:.3e} (max|g| {gmax:.3e})",
                        g[i],
                        gf[i],
                        (lp - lm) / (2.0 * FD_STEP)
                    ));
                }
                worst = worst.max((q[i] as f64 - after[i] as f64).abs());
                worst_ulp = worst_ulp
                    .max((q[i].to_bits() as i64 - after[i].to_bits() as i64).unsigned_abs() as u32);
            }
            rep.push(
                S,
                format!("4(2) {name}: Adam step 0 of {pname} vs the cpu12 step (diagnostic, cross-device; {n} comps with |g| >= 1e-3 max; {sign_bad} sign flips; max {worst_ulp} ulp) (info)"),
                format!("max |diff| = {:.3e} lr", worst / lr),
                "info",
                true,
            );
            for fl in flips {
                rep.push(
                    S,
                    format!("4(2) {name}: sign flip of {pname} {fl} (info)"),
                    "-",
                    "info",
                    true,
                );
            }
        }
    }
    rep.push(
        S,
        "4(1) worst it-0 term over all blocks (info)",
        format!("{:.3e} ({})", worst_term.0, worst_term.1),
        "info",
        true,
    );
    Ok(())
}

/// The full fixture-fed schedule: refinement from the fixture's base sheet with this slab.
pub struct FixtureRun {
    pub out: SheetOutputs,
    pub records: Vec<BlockRecord>,
    pub seconds: f64,
}

pub fn run_fixture_schedule(ctx: RefineCtx, mri: &MriVol) -> FixtureRun {
    let t0 = crate::refine::now_s();
    let mut r = Refinement::new(ctx);
    while !r.is_done() {
        r.step(mri, 100);
    }
    let out = sheet_outputs(mri, r.final_sheet());
    FixtureRun {
        out,
        records: r.records,
        seconds: crate::refine::now_s() - t0,
    }
}

/// A final sheet with the masks it is judged on.
pub struct SheetResult<'a> {
    pub xyz: &'a [[f32; 3]],
    pub valid_surf: &'a [bool],
    pub mri_on: &'a [f32],
    pub fold: f64,
}

/// Gate 4(3): the final sheet against the reference.
pub fn check_final_sheet(
    rep: &mut Report,
    stage: u8,
    label: &str,
    got: &SheetResult,
    want: &SheetResult,
    dims_xyz: [usize; 3],
) {
    let d = dims_xyz.map(|v| v as f64 - 1.0);
    let both: Vec<usize> = (0..got.xyz.len())
        .filter(|&i| got.valid_surf[i] && want.valid_surf[i])
        .collect();
    let dist: Vec<f64> = both
        .iter()
        .map(|&i| {
            let (a, b) = (got.xyz[i], want.xyz[i]);
            let mut s = 0.0;
            for c in 0..3 {
                let e = (a[c] as f64 - b[c] as f64) * d[c];
                s += e * e;
            }
            s.sqrt()
        })
        .collect();
    let q = |v: &[f64], p: f64| {
        if v.is_empty() {
            f64::NAN
        } else {
            percentile_linear_f64(v, p)
        }
    };
    let (med, p95, p99) = (q(&dist, 50.0), q(&dist, 95.0), q(&dist, 99.0));
    let mx = dist.iter().cloned().fold(0.0f64, f64::max);
    rep.push(
        stage,
        format!(
            "{label}: sheet distance (vox) median / p95 / p99 / max over {} px",
            both.len()
        ),
        format!("{med:.3} / {p95:.3} / {p99:.3} / {mx:.3}"),
        "<= 1.6 / 7.4 / 10.2 / 13.5",
        med <= 1.6 && p95 <= 7.4 && p99 <= 10.2 && mx <= 13.5,
    );
    let xor = (0..got.xyz.len())
        .filter(|&i| got.valid_surf[i] != want.valid_surf[i])
        .count();
    let union = (0..got.xyz.len())
        .filter(|&i| got.valid_surf[i] || want.valid_surf[i])
        .count();
    let fr = 100.0 * xor as f64 / union.max(1) as f64;
    rep.push(
        stage,
        format!("{label}: valid_surf XOR ({xor} of {union} px)"),
        format!("{fr:.3}%"),
        "<= 0.5% of union",
        fr <= 0.5,
    );
    let fd = (got.fold - want.fold).abs();
    rep.push(
        stage,
        format!("{label}: folding % ({:.3} vs {:.3})", got.fold, want.fold),
        format!("{fd:.3}"),
        "abs diff <= 0.05",
        fd <= 0.05,
    );
    let md: Vec<f64> = both
        .iter()
        .map(|&i| (got.mri_on[i] as f64 - want.mri_on[i] as f64).abs())
        .collect();
    let (m50, m95) = (q(&md, 50.0), q(&md, 95.0));
    rep.push(
        stage,
        format!("{label}: mri_on_surface abs diff median / p95"),
        format!("{m50:.4} / {m95:.4}"),
        "<= 0.015 / 0.14",
        m50 <= 0.015 && m95 <= 0.14,
    );
}

/// The reference final sheet of the fixtures (stage-5 export arrays and the stage-4 fold).
pub struct ReferenceSheet {
    pub xyz: Vec<[f32; 3]>,
    pub valid_surf: Vec<bool>,
    pub mri_on: Vec<f32>,
    pub fold: f64,
}

pub fn reference_sheet(npz5: &Npz, json4: &Value) -> Result<ReferenceSheet> {
    Ok(ReferenceSheet {
        xyz: need(npz5, "xyz_norm_final")?
            .to_f32()
            .chunks_exact(3)
            .map(|c| [c[0], c[1], c[2]])
            .collect(),
        valid_surf: need(npz5, "valid_surf")?.to_bool(),
        mri_on: need(npz5, "mri_on_surface")?.to_f32(),
        fold: json4["fold_values_in_call_order"]
            .as_array()
            .and_then(|v| v.last())
            .and_then(|v| v.as_f64())
            .unwrap_or(f64::NAN),
    })
}

impl ReferenceSheet {
    pub fn as_result(&self) -> SheetResult<'_> {
        SheetResult {
            xyz: &self.xyz,
            valid_surf: &self.valid_surf,
            mri_on: &self.mri_on,
            fold: self.fold,
        }
    }
}

/// valid_surf and folding of a final sheet given the histology masks on the canvas.
pub fn judge_sheet(
    out: &SheetOutputs,
    valid_hist: &[bool],
    hist_mask: &[bool],
    h: usize,
    w: usize,
    dims_xyz: [usize; 3],
    g: &GlobalPlane,
) -> (Vec<bool>, f64) {
    let v: Vec<bool> = (0..out.valid_mri.len())
        .map(|i| out.valid_mri[i] && valid_hist[i] && hist_mask[i])
        .collect();
    let f = sheet_folding_pct(&out.xyz_norm_final, &v, h, w, dims_xyz, g);
    (v, f)
}

/// Gate 4(3) fixture-fed: the complete schedule from the fixture's base sheet.
pub fn check_stage4_fixture_schedule(
    rep: &mut Report,
    run: &FixtureRun,
    npz3: &Npz,
    npz5: &Npz,
    json4: &Value,
    g: &GlobalPlane,
    dims_xyz: [usize; 3],
) -> Result<()> {
    const S: u8 = 4;
    let reference = reference_sheet(npz5, json4)?;
    let valid_hist = need(npz3, "hist_surface.valid_hist")?.to_bool();
    let hist_mask = need(npz3, "hist_mask_surface")?.to_bool();
    let shape = &need(npz5, "valid_surf")?.shape;
    let (h, w) = (shape[0], shape[1]);
    let (valid, fold) = judge_sheet(&run.out, &valid_hist, &hist_mask, h, w, dims_xyz, g);
    check_final_sheet(
        rep,
        S,
        "4(3) fixture-fed schedule",
        &SheetResult {
            xyz: &run.out.xyz_norm_final,
            valid_surf: &valid,
            mri_on: &run.out.mri_on_final_sheet,
            fold,
        },
        &reference.as_result(),
        dims_xyz,
    );
    // Information: iterations run per block and the loss at the end of each block.
    let blocks = json4["calls"][0]["blocks"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let iters: Vec<String> = run
        .records
        .iter()
        .zip(&blocks)
        .map(|(r, b)| format!("{}/{}", r.n_iter_run, b["n_iter_run"].as_u64().unwrap_or(0)))
        .collect();
    rep.push(
        S,
        "4(3) fixture-fed: iterations run per block, engine/cpu12 (info)",
        iters.join(" "),
        "info",
        true,
    );
    let losses: Vec<String> = run
        .records
        .iter()
        .zip(&blocks)
        .map(|(r, b)| {
            format!(
                "{:.4}/{:.4}",
                r.last_loss,
                b["last_loss"].as_f64().unwrap_or(f64::NAN)
            )
        })
        .collect();
    rep.push(
        S,
        "4(3) fixture-fed: last loss per block, engine/cpu12 (info)",
        losses.join(" "),
        "info",
        true,
    );
    rep.push(
        S,
        "4(3) fixture-fed: refinement wall time (info)",
        format!("{:.2} s", run.seconds),
        "info",
        true,
    );
    Ok(())
}

/// End-to-end Step 1D (this engine's 1A-1C output): base sheet against the fixture (info) and
/// gate 4(3) on the final sheet.
pub fn check_stage4_e2e(
    rep: &mut Report,
    s1: &crate::pipeline::Stage1,
    s3: &crate::pipeline::Stage3,
    s4: &crate::pipeline::Stage4,
    npz4: &Npz,
    npz5: &Npz,
    json4: &Value,
) -> Result<()> {
    const S: u8 = 4;
    let dims = crate::pipeline::Stage3::dims_xyz(s1);
    let r = s4.result();
    let n_calls = json4["n_refine_calls"].as_u64().unwrap_or(1) as usize;
    rep.exact(
        S,
        "4 e2e: refine_curved_sheet calls (fold fix)",
        s4.calls.len(),
        n_calls,
    );
    if let Some(a) = arr(npz4, "call0.warm_start_residual_ctrl") {
        let got: Vec<f64> = s4.calls[0].base.warm_ctrl.to_f64();
        let m = max_abs_diff(&got, &a.to_f64());
        rep.push(
            S,
            "4 e2e: warm-start residual control points (info)",
            format!("max abs {m:.3e}"),
            "info",
            true,
        );
    }
    for (name, got) in [
        ("call0.xyz_norm_tps", &s4.calls[0].base.xyz_norm_tps),
        ("call0.xyz_norm_base", &s4.calls[0].base.inputs.xyz_base),
        ("call0.n0", &s4.calls[0].base.inputs.n0_base),
    ] {
        if let Some(a) = arr(npz4, name) {
            let g: Vec<f64> = got.iter().flatten().map(|&v| v as f64).collect();
            let w = a.to_f64();
            let m = max_abs_diff(&g, &w);
            let big = g
                .chunks(3)
                .zip(w.chunks(3))
                .filter(|(x, y)| max_abs_diff(x, y) > 1e-2)
                .count();
            rep.push(
                S,
                format!("4 e2e: {name} (info)"),
                format!("max abs {m:.3e}; {big} px differ by > 1e-2"),
                "info",
                true,
            );
        }
    }
    if let Some(a) = arr(npz4, "call0.conf") {
        let g: Vec<f64> = s4.calls[0]
            .base
            .inputs
            .conf
            .iter()
            .map(|&v| v as f64)
            .collect();
        rep.max_abs(S, "4 e2e: support confidence conf", &g, &a.to_f64(), 1e-6);
    }
    let reference = reference_sheet(npz5, json4)?;
    let valid = s4.valid_surf(s3);
    check_final_sheet(
        rep,
        S,
        "4(3) end-to-end",
        &SheetResult {
            xyz: &r.out.xyz_norm_final,
            valid_surf: &valid,
            mri_on: &r.out.mri_on_final_sheet,
            fold: r.fold,
        },
        &reference.as_result(),
        dims,
    );
    let iters: Vec<String> = r.records.iter().map(|b| b.n_iter_run.to_string()).collect();
    rep.push(
        S,
        "4 e2e: iterations run per block (info)",
        iters.join(" "),
        "info",
        true,
    );
    Ok(())
}

/// Stage 5: the exported archive against the fixture's.
pub fn check_stage5(rep: &mut Report, got: &Npz, want: &Npz, dims_xyz: [usize; 3]) {
    const S: u8 = 5;
    let gk: Vec<&String> = got.keys().collect();
    let wk: Vec<&String> = want.keys().collect();
    rep.exact(S, "5 key set", gk.clone(), wk.clone());
    let mut bad = vec![];
    for k in &wk {
        if let (Some(a), Some(b)) = (got.get(*k), want.get(*k)) {
            let strings = a.descr.starts_with("<U") && b.descr.starts_with("<U");
            if a.shape != b.shape || (!strings && a.descr != b.descr) {
                bad.push(format!(
                    "{k}: {} {:?} vs {} {:?}",
                    a.descr, a.shape, b.descr, b.shape
                ));
            }
        }
    }
    rep.push(
        S,
        "5 dtypes and shapes (strings: unicode, any width)",
        if bad.is_empty() {
            "identical".into()
        } else {
            bad.join("; ")
        },
        "exact",
        bad.is_empty(),
    );
    let version = got.get("version").map(|a| a.to_i64()).unwrap_or_default();
    rep.exact(S, "5 version", version, vec![5]);
    let bitwise = [
        "A_common_to_hr",
        "A_hr_to_tif",
        "crop_origin_xy",
        "source_shape_hw",
        "ox_h",
        "oy_h",
        "G_e1",
        "G_e2",
        "mri_spacing",
        "mri_size",
        "mri_origin",
        "mri_direction",
        "mri_permute",
        "mri_view_flip",
    ];
    for k in bitwise {
        let (Some(a), Some(b)) = (got.get(k), want.get(k)) else {
            rep.push(
                S,
                format!("5 {k}"),
                "missing",
                "exact (float64 bitwise)",
                false,
            );
            continue;
        };
        let (x, y) = (a.to_f64(), b.to_f64());
        let same = x.len() == y.len() && x.iter().zip(&y).all(|(p, q)| p.to_bits() == q.to_bits());
        let m = if x.len() == y.len() {
            max_abs_diff(&x, &y)
        } else {
            f64::INFINITY
        };
        rep.push(
            S,
            format!("5 {k}"),
            if same {
                "bitwise identical".into()
            } else {
                format!("differs (max abs {m:.3e}): {x:?} vs {y:?}")
            },
            "exact (float64 bitwise)",
            same,
        );
    }
    for k in [
        "mri_orientation",
        "mri_canonical",
        "subject_id",
        "sample",
        "stain",
        "section_id",
        "profile",
    ] {
        let a = got.get(k).map(|a| a.to_strings()).unwrap_or_default();
        let b = want.get(k).map(|a| a.to_strings()).unwrap_or_default();
        rep.exact(S, &format!("5 {k}"), a, b);
    }
    if let (Some(a), Some(b)) = (got.get("xy_hist_map"), want.get("xy_hist_map")) {
        rep.max_abs(
            S,
            "5 xy_hist_map (canvas px)",
            &a.to_f64(),
            &b.to_f64(),
            1e-3,
        );
    }
    if let (Some(a), Some(b)) = (got.get("histo_on_surface"), want.get("histo_on_surface")) {
        rep.max_abs(
            S,
            "5 histo_on_surface (grey)",
            &a.to_f64(),
            &b.to_f64(),
            0.01,
        );
    }
    // xyz_norm_final, valid_surf, mri_on_surface: as gate 4(3) (folding from the sheets).
    type Sheet = (Vec<[f32; 3]>, Vec<bool>, Vec<f32>);
    let sheet = |z: &Npz| -> Option<Sheet> {
        Some((
            z.get("xyz_norm_final")?
                .to_f32()
                .chunks_exact(3)
                .map(|c| [c[0], c[1], c[2]])
                .collect(),
            z.get("valid_surf")?.to_bool(),
            z.get("mri_on_surface")?.to_f32(),
        ))
    };
    if let (Some(a), Some(b)) = (sheet(got), sheet(want)) {
        let fold = |s: &Sheet, z: &Npz| -> f64 {
            let sh = &z["valid_surf"].shape;
            let e1 = z["G_e1"].to_f64();
            let e2 = z["G_e2"].to_f64();
            crate::sheet::sheet_folding_pct_e(
                &s.0,
                &s.1,
                sh[0],
                sh[1],
                dims_xyz,
                [e1[0] as f32, e1[1] as f32, e1[2] as f32],
                [e2[0] as f32, e2[1] as f32, e2[2] as f32],
            )
        };
        let (fa, fb) = (fold(&a, got), fold(&b, want));
        check_final_sheet(
            rep,
            S,
            "5 xyz_norm_final / valid_surf / mri_on_surface",
            &SheetResult {
                xyz: &a.0,
                valid_surf: &a.1,
                mri_on: &a.2,
                fold: fa,
            },
            &SheetResult {
                xyz: &b.0,
                valid_surf: &b.1,
                mri_on: &b.2,
                fold: fb,
            },
            dims_xyz,
        );
    }
    rep.push(
        S,
        "5 mri_source, histo_source (not compared: machine paths)",
        "-",
        "info",
        true,
    );
}

/// The fixture-fed refinement context (fixture base sheet, this engine's slab).
pub fn fixture_ctx(npz4: &Npz, dims_xyz: [usize; 3], profile: Profile) -> Result<RefineCtx> {
    let inputs = fixture_inputs(npz4, 0)?;
    Ok(RefineCtx::new(
        inputs,
        RefineSettings::new(profile.similarity()),
        dims_xyz,
    ))
}
