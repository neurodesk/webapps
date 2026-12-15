//! Parity gates against the container fixtures of histo2mri v0.1.1 (Stages 1-3).
//!
//! The fixtures are produced outside this repository (`HISTO2MRI_PARITY_FIXTURES_DIR`); this
//! module only compares. Every gate reports the measured value, the limit and pass/fail.

use std::collections::BTreeMap;

use serde::Serialize;
use serde_json::Value;

use crate::npz::NpyArray;

pub type Npz = BTreeMap<String, NpyArray>;

#[derive(Debug, Clone, Serialize)]
pub struct Gate {
    pub stage: u8,
    pub name: String,
    pub measured: String,
    pub limit: String,
    pub pass: bool,
}

#[derive(Debug, Default, Clone, Serialize)]
pub struct Report {
    pub gates: Vec<Gate>,
}

impl Report {
    pub fn push(
        &mut self,
        stage: u8,
        name: impl Into<String>,
        measured: impl Into<String>,
        limit: impl Into<String>,
        pass: bool,
    ) {
        self.gates.push(Gate {
            stage,
            name: name.into(),
            measured: measured.into(),
            limit: limit.into(),
            pass,
        });
    }

    pub fn exact<T: PartialEq + std::fmt::Debug>(
        &mut self,
        stage: u8,
        name: &str,
        got: T,
        want: T,
    ) {
        let pass = got == want;
        let measured = if pass {
            format!("{got:?}")
        } else {
            format!("{got:?} (fixture {want:?})")
        };
        self.push(stage, name, measured, "exact", pass);
    }

    /// max |a - b| <= limit (and same length).
    pub fn max_abs(&mut self, stage: u8, name: &str, got: &[f64], want: &[f64], limit: f64) -> f64 {
        if got.len() != want.len() {
            self.push(
                stage,
                name,
                format!("length {} vs {}", got.len(), want.len()),
                format!("max abs <= {limit:e}"),
                false,
            );
            return f64::INFINITY;
        }
        let m = max_abs_diff(got, want);
        self.push(
            stage,
            name,
            format!("{m:.3e}"),
            format!("max abs <= {limit:e}"),
            m <= limit,
        );
        m
    }

    /// max |a - b| / max |b| <= limit.
    pub fn rel(&mut self, stage: u8, name: &str, got: &[f64], want: &[f64], limit: f64) -> f64 {
        if got.len() != want.len() {
            self.push(
                stage,
                name,
                format!("length {} vs {}", got.len(), want.len()),
                format!("rel <= {limit:e}"),
                false,
            );
            return f64::INFINITY;
        }
        let scale = want
            .iter()
            .fold(0.0f64, |a, &b| a.max(b.abs()))
            .max(f64::MIN_POSITIVE);
        let m = max_abs_diff(got, want) / scale;
        self.push(
            stage,
            name,
            format!("{m:.3e}"),
            format!("rel <= {limit:e}"),
            m <= limit,
        );
        m
    }

    pub fn all_pass(&self) -> bool {
        self.gates.iter().all(|g| g.pass)
    }
}

pub fn max_abs_diff(a: &[f64], b: &[f64]) -> f64 {
    a.iter().zip(b).fold(0.0f64, |m, (x, y)| {
        let d = if x == y { 0.0 } else { (x - y).abs() };
        if d.is_nan() { f64::INFINITY } else { m.max(d) }
    })
}

pub fn mean_abs_diff(a: &[f64], b: &[f64]) -> f64 {
    if a.is_empty() {
        return 0.0;
    }
    a.iter().zip(b).map(|(x, y)| (x - y).abs()).sum::<f64>() / a.len() as f64
}

pub fn arr<'a>(npz: &'a Npz, key: &str) -> Option<&'a NpyArray> {
    npz.get(key)
}

fn mat_vec(m: &crate::geometry::Mat4) -> Vec<f64> {
    crate::geometry::mat4_to_vec(m)
}

fn jf(v: &Value, path: &[&str]) -> Option<f64> {
    let mut c = v;
    for p in path {
        c = c.get(*p)?;
    }
    c.as_f64()
}

/// Stage 1 gates.
pub fn check_stage1(rep: &mut Report, s1: &crate::pipeline::Stage1, npz: &Npz, json: &Value) {
    const S: u8 = 1;
    for (name, got) in [
        ("A_hr_to_lr", mat_vec(&s1.lr.a_hr_to_lr)),
        ("A_lr_to_proc", mat_vec(&s1.proc.a_lr_to_proc)),
        ("A_hr_to_proc", mat_vec(&s1.proc.a_hr_to_proc)),
    ] {
        match arr(npz, name) {
            Some(a) => {
                rep.max_abs(S, name, &got, &a.to_f64(), 1e-9);
            }
            None => rep.push(S, name, "missing in fixture", "", false),
        }
    }
    let (w, h) = (s1.lr.geometry.size[0], s1.lr.geometry.size[1]);
    if let Some(a) = arr(npz, "Ih_lr") {
        rep.exact(S, "Ih_lr shape (H, W)", vec![h, w], a.shape[1..].to_vec());
        if a.shape[1..] == [h, w] {
            let got: Vec<f64> = s1.lr.image.iter().map(|&v| v as f64).collect();
            let want = a.to_f64();
            let m = max_abs_diff(&got, &want);
            rep.push(
                S,
                "Ih_lr max abs (info)",
                format!("{m:.3e} (mean {:.3e})", mean_abs_diff(&got, &want)),
                "info",
                true,
            );
        }
    }
    if let Some(a) = arr(npz, "Mh_lr") {
        if a.shape[1..] == [h, w] {
            let got: Vec<f64> = s1.lr.mask.iter().map(|&v| v as f64).collect();
            let diff = got
                .iter()
                .zip(a.to_f64())
                .filter(|(x, y)| **x != *y)
                .count();
            rep.push(
                S,
                "Mh_lr (nearest-neighbour mask)",
                format!("{diff} pixels differ"),
                "exact",
                diff == 0,
            );
        }
    }
    let (pw, ph) = (s1.proc.width, s1.proc.height);
    if let Some(a) = arr(npz, "proc_Ih") {
        rep.exact(S, "proc shape (H, W)", vec![ph, pw], a.shape[1..].to_vec());
        if a.shape[1..] == [ph, pw] {
            let got: Vec<f64> = s1.proc.image.iter().map(|&v| v as f64).collect();
            let want = a.to_f64();
            let m = max_abs_diff(&got, &want);
            let mean = mean_abs_diff(&got, &want);
            rep.push(
                S,
                "proc_Ih max abs",
                format!("{m:.3e}"),
                "<= 0.05",
                m <= 0.05,
            );
            rep.push(
                S,
                "proc_Ih mean abs",
                format!("{mean:.3e}"),
                "<= 0.005",
                mean <= 0.005,
            );
        }
    }
    if let Some(a) = arr(npz, "proc_Mh") {
        if a.shape[1..] == [ph, pw] {
            let got: Vec<f64> = s1.proc.mask.iter().map(|&v| v as f64).collect();
            let diff = got
                .iter()
                .zip(a.to_f64())
                .filter(|(x, y)| **x != *y)
                .count();
            rep.push(
                S,
                "proc_Mh",
                format!("{diff} pixels differ"),
                "exact",
                diff == 0,
            );
        }
    }
    if let Some(ws) = json
        .get("proc_meta")
        .and_then(|m| m.get("origin"))
        .and_then(|o| o.as_array())
    {
        let want: Vec<f64> = ws.iter().filter_map(|v| v.as_f64()).collect();
        let got = s1.proc.geometry.origin.to_vec();
        rep.max_abs(S, "proc origin (padding)", &got, &want, 1e-9);
    }
    for (name, got) in [("norm_lo", s1.slab.norm_lo), ("norm_hi", s1.slab.norm_hi)] {
        if let Some(want) = jf(json, &["slab", name]) {
            let r = if want == 0.0 {
                got.abs()
            } else {
                ((got - want) / want).abs()
            };
            rep.push(
                S,
                format!("slab {name}"),
                format!("{got} (rel {r:.2e})"),
                "rel <= 1e-6",
                r <= 1e-6,
            );
        }
    }
    if let Some(want) = jf(json, &["slab", "mask_voxels"]) {
        rep.exact(
            S,
            "slab dilated mask voxels",
            s1.slab.mask_voxels as i64,
            want as i64,
        );
    }
    if let Some(want) = json
        .get("slab")
        .and_then(|s| s.get("slab_Mm_sha256"))
        .and_then(|v| v.as_str())
    {
        let got = crate::sha256::sha256_hex(&s1.slab.mask);
        rep.exact(S, "slab dilated mask SHA-256", got, want.to_string());
    }
    if let Some(want) = json
        .get("slab")
        .and_then(|s| s.get("slab_Im_sha256"))
        .and_then(|v| v.as_str())
    {
        let got = crate::sha256::sha256_f32(&s1.slab.image);
        let same = got == want;
        let sum: f64 = s1.slab.image.iter().map(|&v| v as f64).sum();
        let want_sum = jf(json, &["slab", "slab_Im_sum_f64"]).unwrap_or(f64::NAN);
        // A bitwise-equal slab passes the max-abs gate (<= 1e-6) trivially; otherwise the
        // fixture only carries the hash and the sum, so the gate cannot be shown to pass.
        rep.push(
            S,
            "normalised slab (SHA-256 bitwise)",
            if same {
                "bitwise identical".to_string()
            } else {
                format!("hash differs; sum {sum} vs {want_sum}")
            },
            "max abs <= 1e-6",
            same,
        );
    }
}

// ---------------------------------------------------------------- Stage 2

/// Score tolerance of Stage 2 (max abs).
pub const SCORE_TOL: f64 = 5e-5;

type MatchColumns = (Vec<i64>, Vec<i64>, Vec<i64>, Vec<i64>, Vec<i64>, Vec<f64>);

fn match_fields(ms: &[&crate::matching::Match]) -> MatchColumns {
    let mut out = (vec![], vec![], vec![], vec![], vec![], vec![]);
    for m in ms {
        out.0.push(m.hist_index as i64);
        out.1.extend([m.hist_center_yx.0, m.hist_center_yx.1]);
        out.2.extend([m.hist_topleft_yx.0, m.hist_topleft_yx.1]);
        out.3
            .extend([m.mri_center_zyx.0, m.mri_center_zyx.1, m.mri_center_zyx.2]);
        out.4.extend([
            m.mri_topleft_zyx.0,
            m.mri_topleft_zyx.1,
            m.mri_topleft_zyx.2,
        ]);
        out.5.push(m.score);
    }
    out
}

/// Positions exact, scores max abs <= SCORE_TOL.
pub fn check_matches(
    rep: &mut Report,
    stage: u8,
    name: &str,
    got: &[&crate::matching::Match],
    npz: &Npz,
    prefix: &str,
) {
    let g = match_fields(got);
    let key = |k: &str| format!("{prefix}.{k}");
    let Some(hi) = arr(npz, &key("hist_index")) else {
        rep.push(stage, name, "missing in fixture", "", false);
        return;
    };
    let want_hi = hi.to_i64();
    if want_hi.len() != g.0.len() {
        rep.push(
            stage,
            format!("{name}: count"),
            format!("{} (fixture {})", g.0.len(), want_hi.len()),
            "exact",
            false,
        );
        return;
    }
    let mut diffs = vec![];
    for (field, gv) in [
        ("hist_index", &g.0),
        ("hist_center_yx", &g.1),
        ("hist_topleft_yx", &g.2),
        ("mri_center_zyx", &g.3),
        ("mri_topleft_zyx", &g.4),
    ] {
        let wv = arr(npz, &key(field))
            .map(|a| a.to_i64())
            .unwrap_or_default();
        let n = gv.iter().zip(&wv).filter(|(a, b)| a != b).count() + gv.len().abs_diff(wv.len());
        if n > 0 {
            diffs.push(format!("{field}: {n} differ"));
        }
    }
    let pass = diffs.is_empty();
    rep.push(
        stage,
        format!("{name}: positions ({} matches)", g.0.len()),
        if pass {
            "identical".into()
        } else {
            diffs.join(", ")
        },
        "exact",
        pass,
    );
    let ws = arr(npz, &key("score"))
        .map(|a| a.to_f64())
        .unwrap_or_default();
    let fin_g: Vec<bool> = g.5.iter().map(|v| v.is_finite()).collect();
    let fin_w: Vec<bool> = ws.iter().map(|v| v.is_finite()).collect();
    if fin_g != fin_w {
        rep.push(
            stage,
            format!("{name}: scores"),
            "valid/invalid pattern differs",
            "exact",
            false,
        );
    } else {
        rep.max_abs(stage, &format!("{name}: scores"), &g.5, &ws, SCORE_TOL);
    }
}

fn rng_rows(npz: &Npz, key: &str) -> Option<(Vec<i64>, usize)> {
    let a = arr(npz, key)?;
    Some((a.to_i64(), *a.shape.last().unwrap_or(&0)))
}

fn check_draws(rep: &mut Report, stage: u8, name: &str, got: &[[i64; 3]], npz: &Npz, key: &str) {
    match rng_rows(npz, key) {
        Some((want, 3)) => {
            let g: Vec<i64> = got.iter().flatten().cloned().collect();
            let same = g == want;
            rep.push(
                stage,
                format!("RNG {key} ({name})"),
                if same {
                    format!("{} draws identical", got.len())
                } else {
                    format!(
                        "{} vs {} values, first differing at {:?}",
                        g.len(),
                        want.len(),
                        g.iter().zip(&want).position(|(a, b)| a != b)
                    )
                },
                "exact",
                same,
            );
        }
        _ => rep.push(stage, format!("RNG {key}"), "missing in fixture", "", false),
    }
}

/// Stage 2 gates.
pub fn check_stage2(
    rep: &mut Report,
    s1: &crate::pipeline::Stage1,
    s2: &crate::pipeline::Stage2,
    npz: &Npz,
    json: &Value,
) {
    const S: u8 = 2;
    let rec = &s2.scale.records;
    if let Some(a) = arr(npz, "scale_grid") {
        rep.exact(
            S,
            "scale grid",
            rec.iter().map(|r| r.scale).collect::<Vec<_>>(),
            a.to_f64(),
        );
    }
    if let Some(a) = arr(npz, "scale_score") {
        rep.max_abs(
            S,
            "per-scale score vector (7 scales)",
            &rec.iter().map(|r| r.score).collect::<Vec<_>>(),
            &a.to_f64(),
            SCORE_TOL,
        );
    }
    if let Some(a) = arr(npz, "scale_n_matches") {
        rep.exact(
            S,
            "per-scale n_matches",
            rec.iter().map(|r| r.n_matches as i64).collect::<Vec<_>>(),
            a.to_i64(),
        );
    }
    if let Some(a) = arr(npz, "scale_z_center") {
        rep.exact(
            S,
            "per-scale z_center",
            rec.iter()
                .map(|r| r.z_center.unwrap_or(-1))
                .collect::<Vec<_>>(),
            a.to_i64(),
        );
    }
    if let Some(want) = jf(json, &["best_scale"]) {
        rep.exact(S, "chosen scale", s2.scale.best_scale, want);
    }
    if let Some(z) = json.get("scale_search_z_band") {
        let rb = &rec[s2.scale.best];
        rep.exact(
            S,
            "scale search z band (center, min, max)",
            (rb.z_center, rb.z_min, rb.z_max),
            (
                z["z_center"].as_i64(),
                z["z_min"].as_i64(),
                z["z_max"].as_i64(),
            ),
        );
    }
    let (im, mk, h, w) = &s2.cs.scaled;
    if let Some(a) = arr(npz, "rescaled_Ih") {
        rep.exact(
            S,
            "rescaled histology shape",
            vec![*h, *w],
            a.shape[1..].to_vec(),
        );
        if a.shape[1..] == [*h, *w] {
            let got: Vec<f64> = im.iter().map(|&v| v as f64).collect();
            rep.max_abs(S, "rescaled_Ih", &got, &a.to_f64(), 1e-4);
        }
    }
    if let Some(a) = arr(npz, "rescaled_Mh") {
        let n = mk
            .iter()
            .zip(a.to_bool())
            .filter(|(x, y)| **x != *y)
            .count();
        rep.push(
            S,
            "rescaled_Mh",
            format!("{n} pixels differ"),
            "exact",
            n == 0,
        );
    }
    let sb: Vec<&crate::matching::Match> = s2.scale.best_matches.iter().collect();
    check_matches(
        rep,
        S,
        "scale-search best matches",
        &sb,
        npz,
        "scale_best_matches",
    );

    // Patch configuration ranking.
    let ranking: Vec<(i64, i64, i64)> = s2
        .config
        .rows
        .iter()
        .map(|r| (r.patch as i64, r.hist_stride as i64, r.mri_stride as i64))
        .collect();
    if let Some(rk) = json.get("patch_config_ranking").and_then(|v| v.as_array()) {
        let want: Vec<(i64, i64, i64)> = rk
            .iter()
            .map(|r| {
                (
                    r["patch"].as_i64().unwrap_or(-1),
                    r["hist_stride"].as_i64().unwrap_or(-1),
                    r["mri_stride"].as_i64().unwrap_or(-1),
                )
            })
            .collect();
        rep.exact(S, "patch-config ranking", ranking.clone(), want);
        for (i, r) in rk.iter().enumerate().take(s2.config.rows.len()) {
            let row = &s2.config.rows[i];
            rep.exact(
                S,
                &format!("rank{i} RANSAC (ok, inliers, total_valid)"),
                (
                    row.ransac.ok,
                    row.ransac.inlier_count as i64,
                    row.ransac.total_valid as i64,
                ),
                (
                    r["ransac_ok"].as_bool().unwrap_or(false),
                    r["inlier_count"].as_i64().unwrap_or(-1),
                    r["ransac"]["total_valid"].as_i64().unwrap_or(-1),
                ),
            );
            let rs = r["robust_score"].as_f64().unwrap_or(f64::NAN);
            rep.max_abs(
                S,
                &format!("rank{i} robust score"),
                &[row.robust_score],
                &[rs],
                SCORE_TOL,
            );
            let mr = r["median_reproj"].as_f64().unwrap_or(f64::NAN);
            rep.max_abs(
                S,
                &format!("rank{i} RANSAC median reprojection"),
                &[row.ransac.median_reproj],
                &[mr],
                1e-9,
            );
            let rm: Vec<&crate::matching::Match> = row.matches.iter().collect();
            check_matches(
                rep,
                S,
                &format!("rank{i} matches"),
                &rm,
                npz,
                &format!("patchcfg_rank{i}_matches"),
            );
            if let Some(a) = arr(npz, &format!("patchcfg_rank{i}_ransac_inlier_idx")) {
                rep.exact(
                    S,
                    &format!("rank{i} RANSAC inlier index set"),
                    row.ransac
                        .inlier_idx
                        .iter()
                        .map(|&v| v as i64)
                        .collect::<Vec<_>>(),
                    a.to_i64(),
                );
            }
            if let Some(a) = arr(npz, &format!("patchcfg_rank{i}_ransac_M")) {
                rep.max_abs(
                    S,
                    &format!("rank{i} RANSAC affine M"),
                    &row.ransac.m,
                    &a.to_f64(),
                    1e-9,
                );
            }
        }
    }
    if let Some(c) = json.get("chosen") {
        let (p, hs, ms) = s2.best_patch();
        rep.exact(
            S,
            "chosen (patch, hist_stride, mri_stride)",
            (p as i64, hs as i64, ms as i64),
            (
                c["patch"].as_i64().unwrap_or(-1),
                c["hist_stride"].as_i64().unwrap_or(-1),
                c["mri_stride"].as_i64().unwrap_or(-1),
            ),
        );
    }
    if let Some(z) = jf(json, &["z_center"]) {
        rep.exact(S, "z_center", s2.config.z_center, z as i64);
    }
    if let Some(b) = json.get("z_band_from_inliers").and_then(|v| v.as_array()) {
        rep.exact(
            S,
            "z band from inliers",
            s2.config.z_band,
            (b[0].as_i64().unwrap_or(-1), b[1].as_i64().unwrap_or(-1)),
        );
    }
    if let Some(fw) = json.get("fine_z_window") {
        rep.exact(
            S,
            "fine z window (half, min, max)",
            (s2.config.z_half, s2.config.fine_z.0, s2.config.fine_z.1),
            (
                fw["z_half"].as_i64().unwrap_or(-1),
                fw["z_min"].as_i64().unwrap_or(-1),
                fw["z_max"].as_i64().unwrap_or(-1),
            ),
        );
    }
    let fa: Vec<&crate::matching::Match> = s2.fine_all.iter().collect();
    check_matches(rep, S, "fine matches (all)", &fa, npz, "fine_all");
    let fc: Vec<&crate::matching::Match> = s2.fine_clean.iter().collect();
    check_matches(rep, S, "fine matches (clean)", &fc, npz, "fine_clean");
    if let Some(a) = arr(npz, "coarse_hist_index") {
        let got: Vec<i64> = s2
            .outliers
            .coarse_idx
            .iter()
            .map(|&i| s2.fine_all[i].hist_index as i64)
            .collect();
        rep.exact(S, "coarse (plane RANSAC) hist_index set", got, a.to_i64());
    }
    if let Some(a) = arr(npz, "pts_clean") {
        let got: Vec<f64> = s2
            .outliers
            .pts_clean
            .iter()
            .flatten()
            .map(|&v| v as f64)
            .collect();
        rep.max_abs(S, "pts_clean (exact)", &got, &a.to_f64(), 0.0);
    }
    if let Some(a) = arr(npz, "sc_clean") {
        let got: Vec<f64> = s2.outliers.sc_clean.iter().map(|&v| v as f64).collect();
        rep.max_abs(S, "sc_clean", &got, &a.to_f64(), SCORE_TOL);
    }

    // RNG streams: the recorded draws of the calls made in this stage, then the standalone
    // make_monotone_lut streams (numpy choice on a large population).
    // compare_patch_results_ransac runs RANSAC on the configurations in robust-score order
    // (stable over the patch matrix), so the streams are numbered in that order.
    let mut order: Vec<&crate::matching::ConfigRow> = s2
        .cs
        .configs
        .iter()
        .filter_map(|&(p, _, _)| s2.config.rows.iter().find(|r| r.patch == p))
        .collect();
    order.sort_by(|a, b| b.robust_score.total_cmp(&a.robust_score));
    for (i, r) in order.iter().enumerate() {
        check_draws(
            rep,
            S,
            &format!("ransac_affine_from_matches, config {}", r.patch),
            &r.ransac.draws,
            npz,
            &format!("rng{i}_draws"),
        );
    }
    check_draws(
        rep,
        S,
        "ransac_plane_fit_z_from_matches_robust",
        &s2.outliers.draws,
        npz,
        "rng2_draws",
    );
    if let Some(streams) = json.get("rng_streams").and_then(|v| v.as_array()) {
        for st in streams {
            let i = st["i"].as_i64().unwrap_or(-1);
            if !st["caller"]
                .as_str()
                .unwrap_or("")
                .contains("make_monotone_lut")
            {
                continue;
            }
            let args: Vec<usize> = st["first_args"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_u64())
                        .map(|v| v as usize)
                        .collect()
                })
                .unwrap_or_default();
            let key = format!("rng{i}_draws");
            let (Some((want, _)), [pop, size]) = (rng_rows(npz, &key), args.as_slice()) else {
                continue;
            };
            let got = crate::rng::Pcg64::from_seed(st["seed"].as_u64().unwrap_or(0))
                .choice_no_replace(*pop, *size);
            let same = got == want;
            rep.push(
                S,
                format!("RNG {key} (make_monotone_lut, choice({pop}, {size}))"),
                if same {
                    format!("{size} draws identical")
                } else {
                    "differs".into()
                },
                "exact",
                same,
            );
        }
    }

    // MRI HOG descriptors of the three spot slices (bank of the scale search).
    for tag in ["zm10", "zp0", "zp10"] {
        let (Some(hf), Some(cz)) = (
            arr(npz, &format!("hog_{tag}.hog_f16")),
            arr(npz, &format!("hog_{tag}.topleft_zyx")),
        ) else {
            continue;
        };
        let tl = cz.to_i64();
        let z = tl[0] as usize;
        let spec = crate::shortlist::BankSpec::new(96, 8, s1.slab.ny, s1.slab.nx);
        let sh = crate::shortlist::shard_of(&s1.slab, z, z + 1);
        let (img, msk) = crate::shortlist::padded_slice(&sh, z, spec.hp, spec.wp);
        let bank = crate::shortlist::slice_bank(&img, &msk, &spec, s2.settings.min_mri_mask_frac);
        let got_pos: Vec<i64> = bank
            .pos
            .iter()
            .flat_map(|&(y, x)| [z as i64, y as i64, x as i64])
            .collect();
        if got_pos != tl {
            rep.push(
                S,
                format!("MRI HOG spot slice z={z}: bank rows"),
                format!("{} rows vs {}", bank.pos.len(), hf.shape[0]),
                "exact",
                false,
            );
            continue;
        }
        let want = match &hf.data {
            crate::npz::NpyData::F16(v) => v.clone(),
            _ => vec![],
        };
        let got: Vec<u16> = bank
            .hog
            .iter()
            .map(|&v| crate::f16::f32_to_f16_bits(v))
            .collect();
        let mut n_diff = 0usize;
        let mut max_ulp = 0i32;
        for (a, b) in got.iter().zip(&want) {
            if a != b {
                n_diff += 1;
                max_ulp = max_ulp.max((*a as i32 - *b as i32).abs());
            }
        }
        let frac = 100.0 * (1.0 - n_diff as f64 / want.len().max(1) as f64);
        rep.push(
            S,
            format!("MRI HOG f16 spot slice z={z} ({} rows)", bank.pos.len()),
            format!("{frac:.4} % bitwise, {n_diff} differ, max {max_ulp} ulp"),
            ">= 99.9 %, <= 1 ulp",
            frac >= 99.9 && max_ulp <= 1 && got.len() == want.len(),
        );
    }
}

// ---------------------------------------------------------------- Stage 3

fn f32v<const N: usize>(a: &[f32; N]) -> Vec<f64> {
    a.iter().map(|&v| v as f64).collect()
}

fn check_tps_state(
    rep: &mut Report,
    stage: u8,
    name: &str,
    t: &crate::tps::Tps,
    npz: &Npz,
    prefix: &str,
    limit: f64,
) {
    let names = ["x", "y", "z"];
    let mut worst = 0.0f64;
    let mut missing = false;
    let ctrl: Vec<f64> = t.ctrl.iter().flatten().cloned().collect();
    match arr(npz, &format!("{prefix}.state.ctrl_uv")) {
        Some(a) if a.len() == ctrl.len() => {
            let w = a.to_f64();
            let sc = w
                .iter()
                .fold(0.0f64, |m, v| m.max(v.abs()))
                .max(f64::MIN_POSITIVE);
            worst = worst.max(max_abs_diff(&ctrl, &w) / sc);
        }
        _ => missing = true,
    }
    for (c, cname) in names.iter().enumerate().take(t.d) {
        let (w, a) = t.component(c);
        for (k, got) in [("w", w), ("a", a)] {
            match arr(npz, &format!("{prefix}.state.{k}_{cname}")) {
                Some(f) if f.len() == got.len() => {
                    let want = f.to_f64();
                    let sc = want
                        .iter()
                        .fold(0.0f64, |m, v| m.max(v.abs()))
                        .max(f64::MIN_POSITIVE);
                    worst = worst.max(max_abs_diff(&got, &want) / sc);
                }
                _ => missing = true,
            }
        }
    }
    let pass = !missing && worst <= limit;
    rep.push(
        stage,
        format!("{name}: coefficients (ctrl_uv, w_*, a_*)"),
        if missing {
            "missing/size mismatch".to_string()
        } else {
            format!("rel {worst:.3e}")
        },
        format!("rel <= {limit:e}"),
        pass,
    );
}

fn check_robust(rep: &mut Report, name: &str, r: &crate::tps::RobustTps, npz: &Npz, json: &Value) {
    const S: u8 = 3;
    if let Some(a) = arr(npz, &format!("{name}.inlier_mask")) {
        rep.exact(
            S,
            &format!("{name}: inlier mask"),
            r.inlier_mask.clone(),
            a.to_bool(),
        );
    }
    if let Some(a) = arr(npz, &format!("{name}.hist_index")) {
        rep.exact(
            S,
            &format!("{name}: hist_index"),
            r.hist_index.iter().map(|&v| v as i64).collect::<Vec<_>>(),
            a.to_i64(),
        );
    }
    if let Some(e) = json
        .get("tps_robust")
        .and_then(|v| v.as_array())
        .and_then(|v| v.iter().find(|e| e["name"] == name))
    {
        rep.exact(
            S,
            &format!("{name}: score, n_inliers"),
            (r.score, r.inlier_mask.iter().filter(|&&b| b).count() as i64),
            (e["score"].as_i64(), e["n_inliers"].as_i64().unwrap_or(-1)),
        );
    }
    check_tps_state(rep, S, name, &r.tps, npz, name, 1e-9);
    if let Some(a) = arr(npz, &format!("{name}.residuals")) {
        let got: Vec<f64> = r.residuals.iter().map(|&v| v as f64).collect();
        let m = max_abs_diff(&got, &a.to_f64());
        rep.push(
            S,
            format!("{name}: residuals (info)"),
            format!("max abs {m:.3e} vox"),
            "info",
            true,
        );
    }
}

fn log_val(json: &Value, key: &str) -> Vec<String> {
    json.get("log_values")
        .and_then(|l| l.get(key))
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|s| s.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default()
}

/// Stage 3 gates (`npz2` is the Stage 2 fixture, which carries the RNG streams).
pub fn check_stage3(
    rep: &mut Report,
    s3: &crate::pipeline::Stage3,
    npz: &Npz,
    json: &Value,
    npz2: &Npz,
) {
    const S: u8 = 3;
    let p = &s3.plane;
    if let Some(r) = json.get("roi") {
        rep.exact(
            S,
            "ROI plane bounds (x0, x1, y0, y1)",
            (p.x0, p.x1, p.y0, p.y1),
            (
                r["x0"].as_i64().unwrap_or(0),
                r["x1"].as_i64().unwrap_or(0),
                r["y0"].as_i64().unwrap_or(0),
                r["y1"].as_i64().unwrap_or(0),
            ),
        );
    }
    let c = &s3.canvas;
    if let Some(r) = json.get("canvas") {
        let g = |k: &str| r[k].as_u64().unwrap_or(u64::MAX) as usize;
        rep.exact(
            S,
            "canvas (Hc, Wc, oy_h, ox_h, oy_m, ox_m)",
            (c.hc, c.wc, c.oy_h, c.ox_h, c.oy_m, c.ox_m),
            (g("Hc"), g("Wc"), g("oy_h"), g("ox_h"), g("oy_m"), g("ox_m")),
        );
    }
    if let Some(a) = arr(npz, "roi_plane_img") {
        let w = a.to_f64();
        let got: Vec<f64> = p.img.iter().map(|&v| v as f64).collect();
        let nan_same =
            got.len() == w.len() && got.iter().zip(&w).all(|(x, y)| x.is_nan() == y.is_nan());
        let fin: (Vec<f64>, Vec<f64>) = got
            .iter()
            .zip(&w)
            .filter(|(x, _)| !x.is_nan())
            .map(|(x, y)| (*x, *y))
            .unzip();
        rep.push(
            S,
            "ROI plane image (NaN pattern exact; values info)",
            format!(
                "NaN pattern {}, max abs {:.3e}",
                if nan_same { "identical" } else { "differs" },
                max_abs_diff(&fin.0, &fin.1)
            ),
            "NaN pattern exact",
            nan_same,
        );
    }
    for (name, got) in [("hist_common", &c.hist), ("mask_common", &c.mask)] {
        if let Some(a) = arr(npz, name) {
            let gv: Vec<f64> = got.iter().map(|&v| v as f64).collect();
            rep.max_abs(S, &format!("{name} (canvas)"), &gv, &a.to_f64(), 1e-4);
        }
    }
    // G.
    let g = &s3.g;
    let gvals: Vec<(&str, Vec<f64>)> = vec![
        ("X0", f32v(&g.x0)),
        ("e1", f32v(&g.e1)),
        ("e2", f32v(&g.e2)),
        ("n", f32v(&g.n)),
        ("A2", f32v(&g.a2)),
        ("t_xy", f32v(&g.t_xy)),
        ("A2_invT", f32v(&g.a2_inv_t)),
        ("s", vec![g.s as f64]),
        ("R2", f32v(&g.r2)),
        ("A_residual", f32v(&g.a_residual)),
        (
            "plane_abc",
            vec![g.plane_abc.0, g.plane_abc.1, g.plane_abc.2],
        ),
        (
            "origin_xy_native",
            vec![g.origin_xy_native.0, g.origin_xy_native.1],
        ),
        ("x_range", vec![g.x_range.0, g.x_range.1]),
        ("y_range", vec![g.y_range.0, g.y_range.1]),
        ("plane_step", vec![g.plane_step]),
        (
            "x_range_native",
            vec![g.x_range_native.0, g.x_range_native.1],
        ),
        (
            "y_range_native",
            vec![g.y_range_native.0, g.y_range_native.1],
        ),
    ];
    for (k, v) in gvals {
        if let Some(a) = arr(npz, &format!("G.{k}")) {
            rep.rel(S, &format!("G.{k}"), &v, &a.to_f64(), 1e-9);
        }
    }
    if let Some(t) = jf(json, &["tilt_deg"]) {
        let r = ((s3.tilt_deg - t) / t.abs().max(f64::MIN_POSITIVE)).abs();
        rep.push(
            S,
            "G tilt (deg)",
            format!("{:.6} (rel {r:.2e})", s3.tilt_deg),
            "rel <= 1e-9",
            r <= 1e-9,
        );
    }
    match rng_rows(npz2, "rng3_draws") {
        Some((want, 3)) => {
            let got: Vec<i64> = g.draws.iter().flatten().cloned().collect();
            rep.push(
                S,
                "RNG rng3_draws (fit_global_plane)",
                if got == want {
                    format!("{} draws identical", g.draws.len())
                } else {
                    "differs".into()
                },
                "exact",
                got == want,
            );
        }
        _ => rep.push(S, "RNG rng3_draws", "missing in fixture", "", false),
    }
    if let Some(a) = arr(npz2, "torch_randperm_draws") {
        let got: Vec<i64> = s3
            .tps_ransac
            .randperm_draws
            .iter()
            .flatten()
            .cloned()
            .collect();
        let want = a.to_i64();
        rep.push(
            S,
            "RNG torch_randperm_draws (fit_tps_robust RANSAC)",
            if got == want {
                format!(
                    "{} permutations identical",
                    s3.tps_ransac.randperm_draws.len()
                )
            } else {
                format!("differs ({} vs {} values)", got.len(), want.len())
            },
            "exact",
            got == want,
        );
    }
    // Clean matches on the canvas.
    if let Some(a) = arr(npz, "clean_common.hist_center_yx") {
        let got: Vec<f64> = s3
            .clean_common
            .iter()
            .flat_map(|m| [m.hist_center_yx.0, m.hist_center_yx.1])
            .collect();
        rep.max_abs(
            S,
            "clean matches on the canvas (hist centres)",
            &got,
            &a.to_f64(),
            0.0,
        );
    }
    for name in ["tps_mad_diag", "tps_ransac", "tps_mad_refit"] {
        let r = match name {
            "tps_mad_diag" => &s3.tps_diag,
            "tps_ransac" => &s3.tps_ransac,
            _ => &s3.tps_refit,
        };
        check_robust(rep, name, r, npz, json);
    }
    let lv = |k: &str| log_val(json, k);
    rep.exact(
        S,
        "adaptive RANSAC threshold (log precision)",
        format!("{:.2}", s3.adaptive_thresh),
        lv("adaptive_inlier_thresh")
            .first()
            .cloned()
            .unwrap_or_default(),
    );
    rep.exact(
        S,
        "in-plane filter kept (log)",
        vec![s3.inplane.0.to_string(), s3.inplane.1.to_string()],
        lv("inplane_kept"),
    );
    rep.exact(
        S,
        "clamp_vox (log precision)",
        format!("{:.2}", s3.clamp_vox),
        lv("clamp_vox").first().cloned().unwrap_or_default(),
    );
    // Residual TPS.
    for (name, r) in [("res3d", &s3.res3d), ("res2d", &s3.res2d)] {
        if let Some(a) = arr(npz, &format!("{name}.uv_all")) {
            let got: Vec<f64> = r.uv_all.iter().flatten().map(|&v| v as f64).collect();
            rep.max_abs(
                S,
                &format!("{name}: control (u, v) incl. {} anchors", r.uv_anchor.len()),
                &got,
                &a.to_f64(),
                1e-4,
            );
        }
        let tk = if name == "res3d" {
            "dxyz_all"
        } else {
            "dxy_all"
        };
        if let Some(a) = arr(npz, &format!("{name}.{tk}")) {
            let got: Vec<f64> = r.target_all.iter().map(|&v| v as f64).collect();
            let m = max_abs_diff(&got, &a.to_f64());
            rep.push(
                S,
                format!("{name}: residual targets (info)"),
                format!("max abs {m:.3e}"),
                "info",
                true,
            );
        }
        let n = r.tps.ctrl.len();
        let mut worst = 0.0f64;
        for (ci, cn) in ["x", "y", "z"].iter().enumerate().take(r.tps.d) {
            let (w, a) = r.tps.component(ci);
            for (k, got) in [("w", w), ("a", a)] {
                if let Some(f) = arr(npz, &format!("{name}.state.{k}_{cn}")) {
                    worst = worst.max(max_abs_diff(&got, &f.to_f64()));
                }
            }
        }
        rep.push(
            S,
            format!("{name}: float32 TPS coefficients vs container (info, {n} controls)"),
            format!("max abs {worst:.3e}"),
            "info",
            true,
        );
    }
    // Initial sheet and histology on the surface.
    if let Some(a) = arr(npz, "coords.uv_plane_flat") {
        let got: Vec<f64> = s3.cuv.uv.iter().flatten().map(|&v| v as f64).collect();
        rep.max_abs(S, "canvas (u, v) grid", &got, &a.to_f64(), 0.0);
    }
    if let Some(a) = arr(npz, "xyz_norm_init") {
        let got: Vec<f64> = s3
            .xyz_norm_init()
            .iter()
            .flatten()
            .map(|&v| v as f64)
            .collect();
        rep.max_abs(S, "initial sheet xyz_norm_init", &got, &a.to_f64(), 1e-5);
    }
    for (j, sh) in s3.sheets.iter().enumerate().skip(1) {
        if let Some(a) = arr(npz, &format!("xyz_norm_init_foldfix{}", j - 1)) {
            let got: Vec<f64> = sh.iter().flatten().map(|&v| v as f64).collect();
            rep.max_abs(S, &format!("fold-fix sheet {j}"), &got, &a.to_f64(), 1e-5);
        }
    }
    let hs = &s3.hist_surface;
    if let Some(a) = arr(npz, "hist_surface.hist_on_init_tps") {
        let got: Vec<f64> = hs.hist.iter().map(|&v| v as f64).collect();
        rep.max_abs(
            S,
            "histology on the initial surface (grey)",
            &got,
            &a.to_f64(),
            0.01,
        );
    }
    if let Some(a) = arr(npz, "hist_surface.valid_hist") {
        let n = hs
            .valid
            .iter()
            .zip(a.to_bool())
            .filter(|(x, y)| **x != *y)
            .count();
        rep.push(
            S,
            "valid_hist",
            format!("{n} pixels differ"),
            "exact",
            n == 0,
        );
    }
    if let Some(a) = arr(npz, "hist_mask_surface") {
        let n = s3
            .hist_mask
            .iter()
            .zip(a.to_bool())
            .filter(|(x, y)| **x != *y)
            .count();
        rep.push(
            S,
            "histology mask on the initial surface",
            format!("{n} pixels differ"),
            "exact",
            n == 0,
        );
    }
    if let Some(a) = arr(npz, "hist_surface.xy_map") {
        let got: Vec<f64> = hs.xy.iter().flatten().map(|&v| v as f64).collect();
        let m = max_abs_diff(&got, &a.to_f64());
        rep.push(
            S,
            "histology lookup xy_map (info)",
            format!("max abs {m:.3e} px"),
            "info",
            true,
        );
    }
    if let Some(a) = arr(npz, "hist_surface.conf_hist") {
        let got: Vec<f64> = hs.conf.iter().map(|&v| v as f64).collect();
        let m = max_abs_diff(&got, &a.to_f64());
        rep.push(
            S,
            "support confidence (info)",
            format!("max abs {m:.3e}"),
            "info",
            true,
        );
    }
    if let Some(f) = jf(json, &["initial_fold_pct"]) {
        rep.exact(S, "initial fold %", s3.folds[0], f);
    }
    if let Some(t) = json.get("fold_fix_triggered").and_then(|v| v.as_bool()) {
        rep.exact(S, "fold fix triggered", s3.folds[0] > 0.0, t);
    }
    if let Some(fv) = json
        .get("fold_values_in_call_order")
        .and_then(|v| v.as_array())
    {
        // The fixture lists every fold check (initial sheets, then final sheets); compare the
        // initial ones.
        let want: Vec<f64> = fv
            .iter()
            .filter_map(|v| v.as_f64())
            .take(s3.folds.len())
            .collect();
        rep.exact(
            S,
            "initial-sheet fold checks (call order)",
            s3.folds.clone(),
            want,
        );
    }
}
