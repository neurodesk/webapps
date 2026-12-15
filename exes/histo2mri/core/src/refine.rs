//! `refine.py`: curved-sheet refinement of the histology section surface inside the MRI slab
//! (Step 1D). `warm_start_residual_ctrl_from_matches` and the base sheet of
//! `refine_curved_sheet`, then `pyramid_refinement`: four B-spline fields (phi, alpha, rf_psi,
//! rf_beta) on 12 x 12, 24 x 24 and 32 x 32 control grids, optimised block by block with Adam and
//! early stopping.
//!
//! Every operator has a hand-written adjoint (`sheetops`, `losses`, `bspline`). The forward and
//! backward passes are float64; the parameters and the optimiser state are float32 with the
//! reference's Adam arithmetic. The refinement is a state machine (`Refinement::step`) so that a
//! host can report progress and cancel between iterations.

use serde::Serialize;

use crate::adam::Adam;
use crate::bspline::{Ctrl, GridBasis, PointBasis, bending_energy, eval_grid_f32, upsample_ctrl};
use crate::losses::{
    Norm01, Rigidity, SimilarityConst, mind_loss, norm01, norm01_backward, out_penalty,
    sheet_penalty, soft_dilated_mask, ssim_loss,
};
use crate::sheetops::{
    BaseSurface, MriVol, SsTape, compose, compose_backward_base, compose_backward_extra,
    scaling_and_squaring, scaling_and_squaring_backward,
};

/// `base_supersample` of `pyramid_refinement`.
pub const BASE_SUPERSAMPLE: usize = 32;
/// Scaling-and-squaring steps of phi and rf_psi.
pub const SS_STEPS: u32 = 6;
/// Early-stopping patience per block.
pub const PATIENCE: usize = 10;

/// One pyramid level (the `levels` dicts of `refine_curved_sheet`).
#[derive(Debug, Clone, Serialize, serde::Deserialize)]
pub struct LevelCfg {
    pub gh: usize,
    pub gw: usize,
    pub n_phi: usize,
    pub lr_phi: f64,
    pub lam_phi: f64,
    pub n_alpha: usize,
    pub lr_alpha: f64,
    pub lam_alpha: f64,
    pub n_rf: usize,
    pub lr_rf: f64,
    pub lam_rf: f64,
    pub lam_sheet: f64,
    pub lam_out: f64,
    pub lam_rigid: f64,
}

/// The three levels of `refine_curved_sheet` (lam_rigid_levels = (1, 1, 1)).
pub fn default_levels() -> Vec<LevelCfg> {
    let l = |gh,
             n_phi,
             lr_phi,
             lam_phi,
             n_alpha,
             lr_alpha,
             lam_alpha,
             n_rf,
             lr_rf,
             lam_rf,
             lam_sheet| LevelCfg {
        gh,
        gw: gh,
        n_phi,
        lr_phi,
        lam_phi,
        n_alpha,
        lr_alpha,
        lam_alpha,
        n_rf,
        lr_rf,
        lam_rf,
        lam_sheet,
        lam_out: 1e-2,
        lam_rigid: 1.0,
    };
    vec![
        l(12, 100, 2e-3, 8e-4, 100, 5e-4, 1e-2, 60, 2e-3, 8e-3, 2e-3),
        l(
            24, 120, 1e-3, 6e-4, 120, 2.5e-4, 7.5e-3, 30, 1e-3, 6e-3, 1.5e-3,
        ),
        l(
            32, 140, 7e-4, 4e-4, 140, 1.75e-4, 5e-3, 40, 7e-4, 4e-3, 1e-3,
        ),
    ]
}

/// Per-pixel weight of the rigidity terms (`_build_rigidity_weight`).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RigidMode {
    Mask,
    Conf,
    Edge,
    None,
}

/// Settings of `pyramid_refinement` (the pipeline's defaults: lam_area 2, lam_shape 0, mask).
#[derive(Debug, Clone, Serialize, serde::Deserialize)]
pub struct RefineSettings {
    pub lam_area: f64,
    pub lam_shape: f64,
    pub w_rigid_mode: RigidMode,
    pub rigid_edge_k: f64,
    /// (w_ssim, w_mind) of the image loss.
    pub similarity: (f64, f64),
    pub levels: Vec<LevelCfg>,
    pub patience: usize,
}

impl RefineSettings {
    pub fn new(similarity: (f64, f64)) -> RefineSettings {
        RefineSettings {
            lam_area: 2.0,
            lam_shape: 0.0,
            w_rigid_mode: RigidMode::Mask,
            rigid_edge_k: 2.0,
            similarity,
            levels: default_levels(),
            patience: PATIENCE,
        }
    }
}

/// Fixed inputs of `pyramid_refinement` (float32 as in the reference).
#[derive(Debug, Clone)]
pub struct RefineInputs {
    pub h: usize,
    pub w: usize,
    pub hist: Vec<f32>,
    pub hist_mask: Vec<f32>,
    pub xyz_base: Vec<[f32; 3]>,
    pub n0_base: Vec<[f32; 3]>,
    pub conf: Vec<f32>,
    /// u of each canvas column and v of each canvas row (`uv_norm_pix`).
    pub u_cols: Vec<f32>,
    pub v_rows: Vec<f32>,
}

/// `uv_norm_pix` of `prepare_coords_from_G_canvas`: x / (W - 1) and y / (H - 1) in float32.
pub fn uv_norm_axes(h: usize, w: usize) -> (Vec<f32>, Vec<f32>) {
    let wd = (w.max(2) - 1) as f32;
    let hd = (h.max(2) - 1) as f32;
    (
        (0..w).map(|x| x as f32 / wd).collect(),
        (0..h).map(|y| y as f32 / hd).collect(),
    )
}

/// Everything derived once from the inputs.
pub struct RefineCtx {
    pub h: usize,
    pub w: usize,
    pub settings: RefineSettings,
    pub inputs: RefineInputs,
    /// MRI slab size minus one, (X-1, Y-1, Z-1).
    pub dims: [f64; 3],
    pub gid: Vec<[f64; 2]>,
    pub gate: Vec<f64>,
    pub mask_soft: Vec<f32>,
    mask_soft64: Vec<f64>,
    pub w_rigid: Vec<f32>,
    pub sim: SimilarityConst,
    pub rigid: Rigidity,
    pub base: BaseSurface,
}

impl RefineCtx {
    pub fn new(
        inputs: RefineInputs,
        settings: RefineSettings,
        mri_dims_xyz: [usize; 3],
    ) -> RefineCtx {
        let (h, w) = (inputs.h, inputs.w);
        let n = h * w;
        let mut gid = Vec::with_capacity(n);
        for y in 0..h {
            for x in 0..w {
                let gx = 2.0f32 * inputs.u_cols[x] - 1.0;
                let gy = 2.0f32 * inputs.v_rows[y] - 1.0;
                gid.push([gx as f64, gy as f64]);
            }
        }
        let gate: Vec<f64> = inputs
            .conf
            .iter()
            .map(|&c| (1.0f32 - c).clamp(0.0, 1.0) as f64)
            .collect();
        let hm: Vec<f32> = inputs
            .hist_mask
            .iter()
            .map(|&v| if v > 0.5 { 1.0 } else { 0.0 })
            .collect();
        let mask_soft = soft_dilated_mask(&hm, h, w, 8, 11);
        let mask_soft64: Vec<f64> = mask_soft.iter().map(|&v| v as f64).collect();
        let w_rigid = rigidity_weight(
            settings.w_rigid_mode,
            &mask_soft,
            &inputs.conf,
            &inputs.hist,
            h,
            w,
            settings.rigid_edge_k,
        );
        let dims = [
            (mri_dims_xyz[0] as f32 - 1.0) as f64,
            (mri_dims_xyz[1] as f32 - 1.0) as f64,
            (mri_dims_xyz[2] as f32 - 1.0) as f64,
        ];
        let base64: Vec<[f64; 3]> = inputs
            .xyz_base
            .iter()
            .map(|p| p.map(|v| v as f64))
            .collect();
        let rigid = Rigidity::new(
            &base64,
            dims,
            w_rigid.iter().map(|&v| v as f64).collect(),
            h,
            w,
        );
        let hist64: Vec<f64> = inputs.hist.iter().map(|&v| v as f64).collect();
        let sim = SimilarityConst::new(&hist64, &mask_soft64, h, w);
        let base = BaseSurface::new(&inputs.xyz_base, &inputs.n0_base, h, w, BASE_SUPERSAMPLE);
        RefineCtx {
            h,
            w,
            settings,
            inputs,
            dims,
            gid,
            gate,
            mask_soft,
            mask_soft64,
            w_rigid,
            sim,
            rigid,
            base,
        }
    }

    pub fn basis(&self, gh: usize, gw: usize) -> GridBasis {
        GridBasis::new(gh, gw, &self.inputs.u_cols, &self.inputs.v_rows)
    }
}

/// `_build_rigidity_weight` (float32).
pub fn rigidity_weight(
    mode: RigidMode,
    mask_soft: &[f32],
    conf: &[f32],
    hist: &[f32],
    h: usize,
    w: usize,
    edge_k: f64,
) -> Vec<f32> {
    match mode {
        RigidMode::None => vec![1.0; mask_soft.len()],
        RigidMode::Mask => mask_soft.to_vec(),
        RigidMode::Conf => mask_soft
            .iter()
            .zip(conf)
            .map(|(m, c)| (m * c).clamp(0.0, 1.0))
            .collect(),
        RigidMode::Edge => {
            let mut g = vec![0f32; h * w];
            for y in 0..h {
                for x in 0..w {
                    let gx = if x > 0 && x + 1 < w {
                        (hist[y * w + x + 1] - hist[y * w + x - 1]) * 0.5
                    } else {
                        0.0
                    };
                    let gy = if y > 0 && y + 1 < h {
                        (hist[(y + 1) * w + x] - hist[(y - 1) * w + x]) * 0.5
                    } else {
                        0.0
                    };
                    g[y * w + x] = (gx * gx + gy * gy).sqrt();
                }
            }
            let gm = g.iter().cloned().fold(f32::NEG_INFINITY, f32::max) + 1e-8;
            mask_soft
                .iter()
                .zip(&g)
                .map(|(m, v)| m * (1.0 + edge_k as f32 * (v / gm)))
                .collect()
        }
    }
}

/// The four refinement fields.
#[derive(Debug, Clone)]
pub struct Fields {
    pub phi: Ctrl,
    pub alpha: Ctrl,
    pub rf_psi: Ctrl,
    pub rf_beta: Ctrl,
}

impl Fields {
    pub fn zeros(gh: usize, gw: usize) -> Fields {
        Fields {
            phi: Ctrl::zeros(gh, gw, 2),
            alpha: Ctrl::zeros(gh, gw, 1),
            rf_psi: Ctrl::zeros(gh, gw, 2),
            rf_beta: Ctrl::zeros(gh, gw, 1),
        }
    }
    pub fn upsampled(&self, gh: usize, gw: usize) -> Fields {
        Fields {
            phi: upsample_ctrl(&self.phi, gh, gw),
            alpha: upsample_ctrl(&self.alpha, gh, gw),
            rf_psi: upsample_ctrl(&self.rf_psi, gh, gw),
            rf_beta: upsample_ctrl(&self.rf_beta, gh, gw),
        }
    }
    pub fn get(&self, name: &str) -> &Ctrl {
        match name {
            "phi" => &self.phi,
            "alpha" => &self.alpha,
            "rf_psi" => &self.rf_psi,
            _ => &self.rf_beta,
        }
    }
    pub fn get_mut(&mut self, name: &str) -> &mut Ctrl {
        match name {
            "phi" => &mut self.phi,
            "alpha" => &mut self.alpha,
            "rf_psi" => &mut self.rf_psi,
            _ => &mut self.rf_beta,
        }
    }
}

/// The three blocks run at every level.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum BlockKind {
    Phi,
    Alpha,
    ResidualFree,
}

impl BlockKind {
    pub const ALL: [BlockKind; 3] = [BlockKind::Phi, BlockKind::Alpha, BlockKind::ResidualFree];
    pub fn name(self) -> &'static str {
        match self {
            BlockKind::Phi => "Phi",
            BlockKind::Alpha => "Alpha",
            BlockKind::ResidualFree => "ResidualFree",
        }
    }
    pub fn trainable(self) -> &'static [&'static str] {
        match self {
            BlockKind::Phi => &["phi"],
            BlockKind::Alpha => &["alpha"],
            BlockKind::ResidualFree => &["rf_psi", "rf_beta"],
        }
    }
    pub fn n_iter(self, c: &LevelCfg) -> usize {
        match self {
            BlockKind::Phi => c.n_phi,
            BlockKind::Alpha => c.n_alpha,
            BlockKind::ResidualFree => c.n_rf,
        }
    }
    pub fn lr(self, c: &LevelCfg) -> f64 {
        match self {
            BlockKind::Phi => c.lr_phi,
            BlockKind::Alpha => c.lr_alpha,
            BlockKind::ResidualFree => c.lr_rf,
        }
    }
}

/// The frozen part of a block (computed without gradient at the block's start).
pub struct BlockFixed {
    pub kind: BlockKind,
    a: Vec<f64>,
    rb: Vec<f64>,
    dpsi: Vec<[f64; 2]>,
    xyz_s: Vec<[f64; 3]>,
    nh: Vec<[f64; 3]>,
    grid_phi: Vec<[f64; 2]>,
}

fn to2(v: Vec<f64>) -> Vec<[f64; 2]> {
    v.chunks_exact(2).map(|c| [c[0], c[1]]).collect()
}

fn flat2(v: &[[f64; 2]]) -> Vec<f64> {
    v.iter().flat_map(|p| [p[0], p[1]]).collect()
}

fn normalize(n: [f64; 3]) -> [f64; 3] {
    let r = (n[0] * n[0] + n[1] * n[1] + n[2] * n[2]).sqrt() + 1e-8;
    [n[0] / r, n[1] / r, n[2] / r]
}

/// Gradient of n from the gradient of n / (|n| + 1e-8).
fn normalize_backward(n: [f64; 3], g: [f64; 3]) -> [f64; 3] {
    let r = (n[0] * n[0] + n[1] * n[1] + n[2] * n[2]).sqrt();
    let re = r + 1e-8;
    let ng = n[0] * g[0] + n[1] * g[1] + n[2] * g[2];
    let k = if r > 0.0 { ng / (r * re * re) } else { 0.0 };
    [
        g[0] / re - n[0] * k,
        g[1] / re - n[1] * k,
        g[2] / re - n[2] * k,
    ]
}

impl RefineCtx {
    fn ss(&self, v: &[[f64; 2]], tape: bool) -> (Vec<[f64; 2]>, Option<SsTape>) {
        scaling_and_squaring(v, &self.gid, self.h, self.w, SS_STEPS, tape)
    }

    fn gated(&self, v: &[f64], c: usize) -> Vec<f64> {
        v.iter()
            .enumerate()
            .map(|(i, x)| x * self.gate[i / c])
            .collect()
    }

    /// Base surface and unit normal at the grid points (no gradient).
    fn resample(&self, grid: &[[f64; 2]]) -> (Vec<[f64; 3]>, Vec<[f64; 3]>) {
        grid.iter()
            .map(|g| {
                let l = self.base.lookup(g[0], g[1]);
                (l.xyz, normalize(l.n))
            })
            .unzip()
    }

    /// The frozen inputs of a block, from the current fields.
    pub fn block_fixed(&self, basis: &GridBasis, f: &Fields, kind: BlockKind) -> BlockFixed {
        let mut b = BlockFixed {
            kind,
            a: vec![],
            rb: vec![],
            dpsi: vec![],
            xyz_s: vec![],
            nh: vec![],
            grid_phi: vec![],
        };
        let alpha = || basis.eval(&f.alpha.to_f64(), 1);
        let rb = || self.gated(&basis.eval(&f.rf_beta.to_f64(), 1), 1);
        let dpsi = || {
            self.ss(
                &to2(self.gated(&basis.eval(&f.rf_psi.to_f64(), 2), 2)),
                false,
            )
            .0
        };
        let grid_phi = || {
            let (d, _) = self.ss(&to2(basis.eval(&f.phi.to_f64(), 2)), false);
            self.gid
                .iter()
                .zip(&d)
                .map(|(g, d)| [g[0] + d[0], g[1] + d[1]])
                .collect::<Vec<_>>()
        };
        match kind {
            BlockKind::Phi => {
                b.a = alpha();
                b.dpsi = dpsi();
                b.rb = rb();
            }
            BlockKind::Alpha => {
                let (g2, _) = compose(&grid_phi(), &dpsi(), self.h, self.w);
                let (xyz_s, nh) = self.resample(&g2);
                b.xyz_s = xyz_s;
                b.nh = nh;
                b.rb = rb();
            }
            BlockKind::ResidualFree => {
                b.grid_phi = grid_phi();
                b.a = alpha();
            }
        }
        b
    }

    /// The refined sheet of the current fields (the end of `pyramid_refinement`), float64.
    pub fn sheet(&self, basis: &GridBasis, f: &Fields) -> Vec<[f64; 3]> {
        let fx = self.block_fixed(basis, f, BlockKind::ResidualFree);
        let dpsi = self
            .ss(
                &to2(self.gated(&basis.eval(&f.rf_psi.to_f64(), 2), 2)),
                false,
            )
            .0;
        let (g2, _) = compose(&fx.grid_phi, &dpsi, self.h, self.w);
        let (xyz_s, nh) = self.resample(&g2);
        let rb = self.gated(&basis.eval(&f.rf_beta.to_f64(), 1), 1);
        (0..self.h * self.w)
            .map(|i| {
                let mut p = [0.0; 3];
                for c in 0..3 {
                    p[c] = (xyz_s[i][c] + fx.a[i] * nh[i][c]) + rb[i] * nh[i][c];
                }
                p
            })
            .collect()
    }
}

/// Loss terms of one evaluation (the it-0 terms of the fixtures).
#[derive(Debug, Clone, Default, Serialize)]
pub struct Terms {
    pub loss: f64,
    pub img: f64,
    pub ssim: Option<f64>,
    pub mind: Option<f64>,
    pub bend: Vec<f64>,
    pub sheet: f64,
    #[serde(rename = "L_area")]
    pub l_area: f64,
    #[serde(rename = "L_shape")]
    pub l_shape: f64,
    #[serde(rename = "L_out")]
    pub l_out: Option<f64>,
}

/// Output of `eval_block`.
pub struct BlockEval {
    pub terms: Terms,
    /// Gradient of each trainable control grid (in `BlockKind::trainable` order).
    pub grads: Vec<Vec<f64>>,
    pub xyz: Vec<[f64; 3]>,
    /// MRI sampled on the sheet (masked), before normalisation.
    pub mri2d: Vec<f64>,
}

struct ImageTerm {
    img: f64,
    ssim: Option<f64>,
    mind: Option<f64>,
    g_xyz: Option<Vec<[f64; 3]>>,
    mri2d: Vec<f64>,
}

impl RefineCtx {
    /// `sample_mri_on_sheet` + `combined_masked_ssim_mind_loss`. The term with zero weight is
    /// only evaluated when `all_terms` is set (it does not change the loss).
    fn image_term(&self, mri: &MriVol, xyz: &[[f64; 3]], grad: bool, all_terms: bool) -> ImageTerm {
        let n = xyz.len();
        let mut m2d = vec![0.0; n];
        let mut dval = vec![[0.0; 3]; n];
        let mut mbin = vec![false; n];
        for i in 0..n {
            let inside = mri.mask_nearest(xyz[i]);
            mbin[i] = inside;
            if inside {
                let (v, d) = mri.trilinear(xyz[i]);
                m2d[i] = v;
                dval[i] = d;
            }
        }
        let (wn, st): (Vec<f64>, Norm01) = norm01(&m2d);
        let (ws, wm) = self.settings.similarity;
        let (mut img, mut ssim, mut mind) = (0.0, None, None);
        let mut g_wn = if grad { vec![0.0; n] } else { vec![] };
        if ws != 0.0 || all_terms {
            let (l, g) = ssim_loss(&self.sim, &wn, grad && ws != 0.0);
            img += ws * l;
            ssim = Some(l);
            if let Some(g) = g {
                g_wn.iter_mut().zip(&g).for_each(|(a, b)| *a += ws * b);
            }
        }
        if wm != 0.0 || all_terms {
            let (l, g) = mind_loss(&self.sim, &wn, grad && wm != 0.0);
            img += wm * l;
            mind = Some(l);
            if let Some(g) = g {
                g_wn.iter_mut().zip(&g).for_each(|(a, b)| *a += wm * b);
            }
        }
        let g_xyz = grad.then(|| {
            let g = norm01_backward(&m2d, &st, &g_wn);
            (0..n)
                .map(|i| {
                    if mbin[i] {
                        [g[i] * dval[i][0], g[i] * dval[i][1], g[i] * dval[i][2]]
                    } else {
                        [0.0; 3]
                    }
                })
                .collect()
        });
        ImageTerm {
            img,
            ssim,
            mind,
            g_xyz,
            mri2d: m2d,
        }
    }

    /// Loss and gradient of one block at the given trainable control grids (float64, in
    /// `kind.trainable()` order). This is one iteration of `_run_block` before the Adam step.
    pub fn eval_block(
        &self,
        mri: &MriVol,
        cfg: &LevelCfg,
        basis: &GridBasis,
        fx: &BlockFixed,
        params: &[Vec<f64>],
        grad: bool,
        all_terms: bool,
    ) -> BlockEval {
        let (h, w) = (self.h, self.w);
        let n = h * w;
        let (gh, gw) = (basis.gh, basis.gw);
        let s = &self.settings;
        let mut grads: Vec<Vec<f64>> = vec![];
        let mut terms = Terms::default();
        // ---- forward: the sheet
        let mut ss_tape = None;
        let mut bils = vec![];
        let mut looks = vec![];
        let mut xyz_s: Vec<[f64; 3]> = Vec::new();
        let mut nh: Vec<[f64; 3]> = Vec::new();
        let mut a_eff: Vec<f64> = vec![];
        let mut rbg: Vec<f64> = vec![];
        match fx.kind {
            BlockKind::Phi => {
                let v = to2(basis.eval(&params[0], 2));
                let (disp, tape) = self.ss(&v, grad);
                ss_tape = tape;
                let g1: Vec<[f64; 2]> = self
                    .gid
                    .iter()
                    .zip(&disp)
                    .map(|(g, d)| [g[0] + d[0], g[1] + d[1]])
                    .collect();
                let (g2, b) = compose(&g1, &fx.dpsi, h, w);
                bils = b;
                looks = g2.iter().map(|g| self.base.lookup(g[0], g[1])).collect();
                a_eff = fx.a.clone();
                rbg = fx.rb.clone();
            }
            BlockKind::Alpha => {
                a_eff = basis.eval(&params[0], 1);
                rbg = fx.rb.clone();
                xyz_s = fx.xyz_s.clone();
                nh = fx.nh.clone();
            }
            BlockKind::ResidualFree => {
                let u = to2(self.gated(&basis.eval(&params[0], 2), 2));
                let (dpsi, tape) = self.ss(&u, grad);
                ss_tape = tape;
                let (g2, b) = compose(&fx.grid_phi, &dpsi, h, w);
                bils = b;
                looks = g2.iter().map(|g| self.base.lookup(g[0], g[1])).collect();
                a_eff = fx.a.clone();
                rbg = self.gated(&basis.eval(&params[1], 1), 1);
            }
        }
        if !looks.is_empty() {
            xyz_s = looks.iter().map(|l| l.xyz).collect();
            nh = looks.iter().map(|l| normalize(l.n)).collect();
        }
        let xyz: Vec<[f64; 3]> = (0..n)
            .map(|i| {
                let mut p = [0.0; 3];
                for c in 0..3 {
                    p[c] = (xyz_s[i][c] + a_eff[i] * nh[i][c]) + rbg[i] * nh[i][c];
                }
                p
            })
            .collect();
        // ---- loss terms
        let it = self.image_term(mri, &xyz, grad, all_terms);
        terms.img = it.img;
        terms.ssim = it.ssim;
        terms.mind = it.mind;
        let (sheet, g_sheet) = sheet_penalty(&xyz, grad);
        terms.sheet = sheet;
        let rigid_on = s.lam_area > 0.0 || s.lam_shape > 0.0;
        let (l_area, l_shape, g_rigid) = if rigid_on {
            self.rigid.terms(&xyz, s.lam_area, s.lam_shape, grad)
        } else {
            (0.0, 0.0, None)
        };
        terms.l_area = l_area;
        terms.l_shape = l_shape;
        let l_rigid = cfg.lam_rigid * (s.lam_area * l_area + s.lam_shape * l_shape);
        let bend_of = |p: &[f64], c| bending_energy(p, gh, gw, c);
        let mut loss_extra = cfg.lam_sheet * sheet + l_rigid;
        let mut g_out = None;
        let mut bends = vec![];
        match fx.kind {
            BlockKind::Phi => {
                let b = bend_of(&params[0], 2);
                loss_extra += cfg.lam_phi * b.0;
                bends.push((b, cfg.lam_phi));
            }
            BlockKind::Alpha => {
                let b = bend_of(&params[0], 1);
                let (lo, go) = out_penalty(&a_eff, &self.mask_soft64, grad);
                terms.l_out = Some(lo);
                g_out = go;
                loss_extra += cfg.lam_alpha * b.0 + cfg.lam_out * lo;
                bends.push((b, cfg.lam_alpha));
            }
            BlockKind::ResidualFree => {
                let b0 = bend_of(&params[0], 2);
                let b1 = bend_of(&params[1], 1);
                let (lo, go) = out_penalty(&rbg, &self.mask_soft64, grad);
                terms.l_out = Some(lo);
                g_out = go;
                loss_extra += cfg.lam_rf * (b0.0 + b1.0) + cfg.lam_out * lo;
                bends.push((b0, cfg.lam_rf));
                bends.push((b1, cfg.lam_rf));
            }
        }
        terms.bend = bends.iter().map(|b| b.0.0).collect();
        terms.loss = terms.img + loss_extra;
        if !grad {
            return BlockEval {
                terms,
                grads,
                xyz,
                mri2d: it.mri2d,
            };
        }
        // ---- backward
        let gi = it.g_xyz.unwrap();
        let gs = g_sheet.unwrap();
        let gr = g_rigid;
        let g_xyz: Vec<[f64; 3]> = (0..n)
            .map(|i| {
                let mut g = [0.0; 3];
                for c in 0..3 {
                    g[c] = gi[i][c] + cfg.lam_sheet * gs[i][c];
                    if let Some(gr) = &gr {
                        g[c] += cfg.lam_rigid * gr[i][c];
                    }
                }
                g
            })
            .collect();
        let dot = |a: &[f64; 3], b: &[f64; 3]| a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
        // Gradient of the 2D sampling grid through the base lookup (Phi and ResidualFree).
        let grid_grad = || -> Vec<[f64; 2]> {
            (0..n)
                .map(|i| {
                    let k = a_eff[i] + rbg[i];
                    let gnh = [k * g_xyz[i][0], k * g_xyz[i][1], k * g_xyz[i][2]];
                    let gn = normalize_backward(looks[i].n, gnh);
                    let l = &looks[i];
                    [
                        dot(&g_xyz[i], &l.dxyz[0]) + dot(&gn, &l.dn[0]),
                        dot(&g_xyz[i], &l.dxyz[1]) + dot(&gn, &l.dn[1]),
                    ]
                })
                .collect()
        };
        match fx.kind {
            BlockKind::Phi => {
                let gg2 = grid_grad();
                let gg1 = compose_backward_base(&bils, &fx.dpsi, &gg2);
                let gv = scaling_and_squaring_backward(ss_tape.as_ref().unwrap(), &gg1);
                let mut gc = basis.adjoint(&flat2(&gv), 2);
                let ((_, gb), lam) = &bends[0];
                gc.iter_mut().zip(gb).for_each(|(a, b)| *a += lam * b);
                grads.push(gc);
            }
            BlockKind::Alpha => {
                let go = g_out.unwrap();
                let ga: Vec<f64> = (0..n)
                    .map(|i| dot(&g_xyz[i], &nh[i]) + cfg.lam_out * go[i])
                    .collect();
                let mut gc = basis.adjoint(&ga, 1);
                let ((_, gb), lam) = &bends[0];
                gc.iter_mut().zip(gb).for_each(|(a, b)| *a += lam * b);
                grads.push(gc);
            }
            BlockKind::ResidualFree => {
                let gg2 = grid_grad();
                let gd = compose_backward_extra(&bils, &gg2, n);
                let gu = scaling_and_squaring_backward(ss_tape.as_ref().unwrap(), &gd);
                let gv: Vec<f64> = self.gated(&flat2(&gu), 2);
                let mut gc = basis.adjoint(&gv, 2);
                let ((_, gb), lam) = &bends[0];
                gc.iter_mut().zip(gb).for_each(|(a, b)| *a += lam * b);
                grads.push(gc);
                let go = g_out.unwrap();
                let grb: Vec<f64> = (0..n)
                    .map(|i| (dot(&g_xyz[i], &nh[i]) + cfg.lam_out * go[i]) * self.gate[i])
                    .collect();
                let mut gc = basis.adjoint(&grb, 1);
                let ((_, gb), lam) = &bends[1];
                gc.iter_mut().zip(gb).for_each(|(a, b)| *a += lam * b);
                grads.push(gc);
            }
        }
        BlockEval {
            terms,
            grads,
            xyz,
            mri2d: it.mri2d,
        }
    }
}

// ---------------------------------------------------------------- the schedule

/// One block as it ran.
#[derive(Debug, Clone, Serialize)]
pub struct BlockRecord {
    pub level: usize,
    pub kind: BlockKind,
    pub gh: usize,
    pub lr: f64,
    pub n_iter_max: usize,
    pub n_iter_run: usize,
    pub it0: Terms,
    pub last_loss: f32,
    pub best_loss: f32,
    /// Total loss per iteration (float32, as `loss.item()`).
    pub history: Vec<f32>,
    pub seconds: f64,
}

/// Progress of a refinement, for the host.
#[derive(Debug, Clone, Serialize)]
pub struct Progress {
    pub done: bool,
    pub level: usize,
    pub block: &'static str,
    pub it: usize,
    pub n_iter: usize,
    pub loss: Option<f32>,
    pub iterations_done: usize,
    pub iterations_max: usize,
}

/// `pyramid_refinement` as a resumable state machine.
pub struct Refinement {
    pub ctx: RefineCtx,
    pub fields: Fields,
    level: usize,
    block: usize,
    it: usize,
    basis: Option<GridBasis>,
    fixed: Option<BlockFixed>,
    adam: Option<Adam>,
    best: f32,
    no_improve: usize,
    history: Vec<f32>,
    it0: Option<Terms>,
    block_seconds: f64,
    pub records: Vec<BlockRecord>,
    iterations_done: usize,
    done: bool,
    last_loss: Option<f32>,
}

/// Wall-clock seconds (0 on wasm32, where the host times the steps).
pub fn now_s() -> f64 {
    #[cfg(not(target_arch = "wasm32"))]
    {
        use std::time::{SystemTime, UNIX_EPOCH};
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs_f64())
            .unwrap_or(0.0)
    }
    #[cfg(target_arch = "wasm32")]
    {
        0.0
    }
}

impl Refinement {
    pub fn new(ctx: RefineCtx) -> Refinement {
        let l0 = &ctx.settings.levels[0];
        let fields = Fields::zeros(l0.gh, l0.gw);
        Refinement {
            ctx,
            fields,
            level: 0,
            block: 0,
            it: 0,
            basis: None,
            fixed: None,
            adam: None,
            best: f32::INFINITY,
            no_improve: 0,
            history: vec![],
            it0: None,
            block_seconds: 0.0,
            records: vec![],
            iterations_done: 0,
            done: false,
            last_loss: None,
        }
    }

    pub fn is_done(&self) -> bool {
        self.done
    }

    pub fn iterations_max(&self) -> usize {
        self.ctx
            .settings
            .levels
            .iter()
            .map(|c| c.n_phi + c.n_alpha + c.n_rf)
            .sum()
    }

    pub fn progress(&self) -> Progress {
        let levels = &self.ctx.settings.levels;
        let lv = self.level.min(levels.len() - 1);
        let kind = BlockKind::ALL[self.block.min(2)];
        Progress {
            done: self.done,
            level: lv,
            block: kind.name(),
            it: self.it,
            n_iter: kind.n_iter(&levels[lv]),
            loss: self.last_loss,
            iterations_done: self.iterations_done,
            iterations_max: self.iterations_max(),
        }
    }

    fn trainable_params(&self, kind: BlockKind) -> Vec<f32> {
        kind.trainable()
            .iter()
            .flat_map(|n| self.fields.get(n).v.iter().cloned())
            .collect()
    }

    fn set_trainable(&mut self, kind: BlockKind, p: &[f32]) {
        let mut off = 0;
        for name in kind.trainable() {
            let c = self.fields.get_mut(name);
            let n = c.v.len();
            c.v.copy_from_slice(&p[off..off + n]);
            off += n;
        }
    }

    /// Run up to `max_iters` iterations.
    pub fn step(&mut self, mri: &MriVol, max_iters: usize) -> Progress {
        let mut budget = max_iters;
        while !self.done && budget > 0 {
            let cfg = self.ctx.settings.levels[self.level].clone();
            if self.basis.is_none() {
                if self.level > 0 {
                    self.fields = self.fields.upsampled(cfg.gh, cfg.gw);
                }
                self.basis = Some(self.ctx.basis(cfg.gh, cfg.gw));
            }
            let kind = BlockKind::ALL[self.block];
            if self.fixed.is_none() {
                let basis = self.basis.as_ref().unwrap();
                self.fixed = Some(self.ctx.block_fixed(basis, &self.fields, kind));
                let np = self.trainable_params(kind).len();
                self.adam = Some(Adam::new(kind.lr(&cfg), np));
                self.best = f32::INFINITY;
                self.no_improve = 0;
                self.it = 0;
                self.history.clear();
                self.it0 = None;
                self.block_seconds = 0.0;
            }
            let t0 = now_s();
            let basis = self.basis.as_ref().unwrap();
            let params: Vec<Vec<f64>> = kind
                .trainable()
                .iter()
                .map(|n| self.fields.get(n).to_f64())
                .collect();
            let ev = self.ctx.eval_block(
                mri,
                &cfg,
                basis,
                self.fixed.as_ref().unwrap(),
                &params,
                true,
                false,
            );
            let loss = ev.terms.loss as f32;
            if self.it == 0 {
                self.it0 = Some(ev.terms.clone());
            }
            let g: Vec<f32> = ev.grads.iter().flatten().map(|&v| v as f32).collect();
            let mut p = self.trainable_params(kind);
            self.adam.as_mut().unwrap().step(&mut p, &g);
            self.set_trainable(kind, &p);
            self.history.push(loss);
            self.last_loss = Some(loss);
            if loss < self.best {
                self.best = loss;
                self.no_improve = 0;
            } else {
                self.no_improve += 1;
            }
            self.it += 1;
            self.iterations_done += 1;
            budget -= 1;
            self.block_seconds += now_s() - t0;
            let n_iter = kind.n_iter(&cfg);
            if self.it >= n_iter || self.no_improve >= self.ctx.settings.patience {
                self.records.push(BlockRecord {
                    level: self.level,
                    kind,
                    gh: cfg.gh,
                    lr: kind.lr(&cfg),
                    n_iter_max: n_iter,
                    n_iter_run: self.it,
                    it0: self.it0.take().unwrap_or_default(),
                    last_loss: loss,
                    best_loss: self.best,
                    history: std::mem::take(&mut self.history),
                    seconds: self.block_seconds,
                });
                self.fixed = None;
                self.adam = None;
                self.block += 1;
                if self.block == 3 {
                    self.block = 0;
                    self.level += 1;
                    self.basis = None;
                    if self.level == self.ctx.settings.levels.len() {
                        self.done = true;
                        self.level -= 1;
                    }
                }
            }
        }
        self.progress()
    }

    /// The refined sheet (`xyz_norm_final`), float32.
    pub fn final_sheet(&self) -> Vec<[f32; 3]> {
        let cfg = &self.ctx.settings.levels[self.level];
        let basis = self.ctx.basis(cfg.gh, cfg.gw);
        self.ctx
            .sheet(&basis, &self.fields)
            .iter()
            .map(|p| p.map(|v| v as f32))
            .collect()
    }
}

/// The outputs of `refine_curved_sheet` after the refinement.
pub struct SheetOutputs {
    pub xyz_norm_final: Vec<[f32; 3]>,
    pub mri_on_final_sheet: Vec<f32>,
    pub valid_mri: Vec<bool>,
}

/// `mri_on_final_sheet` (Catmull-Rom, border) and `valid_mri` of a final sheet.
pub fn sheet_outputs(mri: &MriVol, xyz: Vec<[f32; 3]>) -> SheetOutputs {
    let d = [
        (mri.nx - 1) as f32,
        (mri.ny - 1) as f32,
        (mri.nz - 1) as f32,
    ];
    let mri_on = xyz
        .iter()
        .map(|p| {
            let pv = [
                (p[0] * d[0]) as f64,
                (p[1] * d[1]) as f64,
                (p[2] * d[2]) as f64,
            ];
            mri.catmull_rom(pv).0 as f32
        })
        .collect();
    let valid = xyz
        .iter()
        .map(|p| p.iter().all(|v| v.is_finite() && (0.0..=1.0).contains(v)))
        .collect();
    SheetOutputs {
        xyz_norm_final: xyz,
        mri_on_final_sheet: mri_on,
        valid_mri: valid,
    }
}

// ---------------------------------------------------------------- warm start and base sheet

/// One match of the warm start: histology (x, y) on the canvas and MRI (x, y, z) in voxels.
#[derive(Debug, Clone, Copy)]
pub struct WarmMatch {
    pub hist_xy: [f32; 2],
    pub xyz: [f32; 3],
}

/// `warm_start_residual_ctrl_from_matches`: fit the 12 x 12 residual B-spline so that the TPS
/// surface passes through the matches. `pred` is the TPS surface (voxel xyz, float32) at each
/// match's plane (u, v); `uv_norm` the canvas position of each match normalised by (W-1, H-1).
pub fn warm_start_fit(
    pred: &[[f32; 3]],
    matches: &[WarmMatch],
    uv_norm: &[[f32; 2]],
    dims_xyz: [usize; 3],
    n_iter: usize,
    lr: f64,
    lam_bend: f64,
) -> Ctrl {
    let (gh, gw) = (12, 12);
    let den = dims_xyz.map(|d| (d.max(2) - 1) as f32);
    let target: Vec<f64> = matches
        .iter()
        .zip(pred)
        .flat_map(|(m, p)| {
            [
                ((m.xyz[0] - p[0]) / den[0]) as f64,
                ((m.xyz[1] - p[1]) / den[1]) as f64,
                ((m.xyz[2] - p[2]) / den[2]) as f64,
            ]
        })
        .collect();
    let pb = PointBasis::new(gh, gw, uv_norm);
    let mut ctrl = Ctrl::zeros(gh, gw, 3);
    let mut adam = Adam::new(lr, ctrl.len());
    let n = target.len().max(1) as f64;
    for _ in 0..n_iter {
        let c64 = ctrl.to_f64();
        let pred_d = pb.eval(&c64, 3);
        let gd: Vec<f64> = pred_d
            .iter()
            .zip(&target)
            .map(|(a, b)| {
                let d = a - b;
                if d.abs() < 1.0 { d / n } else { d.signum() / n }
            })
            .collect();
        let mut g = pb.adjoint(&gd, 3);
        let (_, gb) = bending_energy(&c64, gh, gw, 3);
        g.iter_mut().zip(&gb).for_each(|(a, b)| *a += lam_bend * b);
        let g32: Vec<f32> = g.iter().map(|&v| v as f32).collect();
        adam.step(&mut ctrl.v, &g32);
    }
    ctrl
}

/// Base sheet `xyz_norm_tps + residual(uv_norm_pix)` and its unit normal (float32, as
/// `refine_curved_sheet` computes them without gradient).
pub fn base_sheet(
    xyz_tps: &[[f32; 3]],
    warm: &Ctrl,
    u_cols: &[f32],
    v_rows: &[f32],
) -> (Vec<[f32; 3]>, Vec<[f32; 3]>) {
    let (h, w) = (v_rows.len(), u_cols.len());
    let delta = eval_grid_f32(warm, u_cols, v_rows);
    let base: Vec<[f32; 3]> = xyz_tps
        .iter()
        .enumerate()
        .map(|(i, p)| {
            [
                p[0] + delta[3 * i],
                p[1] + delta[3 * i + 1],
                p[2] + delta[3 * i + 2],
            ]
        })
        .collect();
    let s: Vec<[f32; 3]> = base.iter().map(|p| p.map(|v| v.clamp(0.0, 1.0))).collect();
    let mut n0 = vec![[0f32; 3]; h * w];
    for y in 0..h {
        for x in 0..w {
            let i = y * w + x;
            let (a, b, f) = if x == 0 {
                (i, i + 1, 1.0f32)
            } else if x == w - 1 {
                (i - 1, i, 1.0)
            } else {
                (i - 1, i + 1, 0.5)
            };
            let (c, d, g) = if y == 0 {
                (i, i + w, 1.0f32)
            } else if y == h - 1 {
                (i - w, i, 1.0)
            } else {
                (i - w, i + w, 0.5)
            };
            let su = [0, 1, 2].map(|k| (s[b][k] - s[a][k]) * f);
            let sv = [0, 1, 2].map(|k| (s[d][k] - s[c][k]) * g);
            let cr = [
                su[1] * sv[2] - su[2] * sv[1],
                su[2] * sv[0] - su[0] * sv[2],
                su[0] * sv[1] - su[1] * sv[0],
            ];
            let nn = (cr[0] * cr[0] + cr[1] * cr[1] + cr[2] * cr[2]).sqrt() + 1e-8;
            n0[i] = [cr[0] / nn, cr[1] / nn, cr[2] / nn];
        }
    }
    (base, n0)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A synthetic refinement problem: a tilted sheet through a smooth volume.
    fn problem(sim: (f64, f64)) -> (RefineCtx, Vec<f32>, Vec<u8>, [usize; 3]) {
        let (nz, ny, nx) = (24, 28, 30);
        let mut img = vec![0f32; nz * ny * nx];
        for z in 0..nz {
            for y in 0..ny {
                for x in 0..nx {
                    let (fx, fy, fz) = (x as f32, y as f32, z as f32);
                    img[(z * ny + y) * nx + x] = 0.5
                        + 0.3 * (0.35 * fx).sin() * (0.27 * fy).cos()
                        + 0.1 * (0.2 * fz + 0.1 * fx).sin();
                }
            }
        }
        let mask = vec![1u8; img.len()];
        let (h, w) = (21, 25);
        let (u_cols, v_rows) = uv_norm_axes(h, w);
        let xyz_base: Vec<[f32; 3]> = (0..h * w)
            .map(|i| {
                let (y, x) = ((i / w) as f32, (i % w) as f32);
                [
                    0.15 + 0.7 * x / (w - 1) as f32,
                    0.1 + 0.75 * y / (h - 1) as f32,
                    0.5 + 0.02 * (0.3 * x).sin(),
                ]
            })
            .collect();
        let (_, n0) = base_sheet(&xyz_base, &Ctrl::zeros(12, 12, 3), &u_cols, &v_rows);
        let hist: Vec<f32> = (0..h * w)
            .map(|i| {
                let (y, x) = ((i / w) as f32, (i % w) as f32);
                0.5 + 0.4 * (0.5 * x + 0.1).sin() * (0.33 * y).cos()
            })
            .collect();
        let conf: Vec<f32> = (0..h * w).map(|i| ((i % 7) as f32) / 7.0).collect();
        let inputs = RefineInputs {
            h,
            w,
            hist,
            hist_mask: vec![1.0; h * w],
            xyz_base,
            n0_base: n0,
            conf,
            u_cols,
            v_rows,
        };
        let mut st = RefineSettings::new(sim);
        st.lam_shape = 0.3;
        let ctx = RefineCtx::new(inputs, st, [nx, ny, nz]);
        (ctx, img, mask, [nx, ny, nz])
    }

    fn fd_check(sim: (f64, f64)) {
        let (ctx, img, mask, d) = problem(sim);
        let mri = MriVol {
            nz: d[2],
            ny: d[1],
            nx: d[0],
            img: &img,
            mask: &mask,
        };
        let cfg = ctx.settings.levels[0].clone();
        let basis = ctx.basis(cfg.gh, cfg.gw);
        // Non-trivial fields.
        let mut f = Fields::zeros(cfg.gh, cfg.gw);
        for (i, v) in f.phi.v.iter_mut().enumerate() {
            *v = 0.02 * ((i as f32) * 0.37).sin();
        }
        for (i, v) in f.alpha.v.iter_mut().enumerate() {
            *v = 0.01 * ((i as f32) * 0.21).cos();
        }
        for (i, v) in f.rf_psi.v.iter_mut().enumerate() {
            *v = 0.015 * ((i as f32) * 0.53).cos();
        }
        for (i, v) in f.rf_beta.v.iter_mut().enumerate() {
            *v = 0.01 * ((i as f32) * 0.71).sin();
        }
        for kind in BlockKind::ALL {
            let fx = ctx.block_fixed(&basis, &f, kind);
            let params: Vec<Vec<f64>> =
                kind.trainable().iter().map(|n| f.get(n).to_f64()).collect();
            let ev = ctx.eval_block(&mri, &cfg, &basis, &fx, &params, true, false);
            let loss = |p: &[Vec<f64>]| {
                ctx.eval_block(&mri, &cfg, &basis, &fx, p, false, false)
                    .terms
                    .loss
            };
            for (k, g) in ev.grads.iter().enumerate() {
                let gmax = g.iter().fold(0.0f64, |m, v| m.max(v.abs()));
                let mut worst: f64 = 0.0;
                for i in (0..g.len()).step_by(5) {
                    if g[i].abs() < 1e-2 * gmax {
                        continue;
                    }
                    let e = 1e-6;
                    let mut pp = params.clone();
                    pp[k][i] += e;
                    let mut pm = params.clone();
                    pm[k][i] -= e;
                    let fd = (loss(&pp) - loss(&pm)) / (2.0 * e);
                    worst = worst.max((fd - g[i]).abs() / g[i].abs());
                }
                assert!(worst < 2e-3, "{:?} grid {k}: worst rel {worst}", kind);
            }
        }
    }

    #[test]
    fn block_gradients_match_fd_ssim() {
        fd_check((1.0, 0.0));
    }

    #[test]
    fn block_gradients_match_fd_mind() {
        fd_check((0.0, 1.0));
    }
}
