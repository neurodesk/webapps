//! De-identified QIBA MSK JSON metrics report and 512x512 monochrome burned-in QC rasterizer.
//!
//! Uses an original Apache-2.0 5x7 monochrome ASCII bitmap font authored inline for this crate
//! (no third-party font files or external dependencies).

use serde::Serialize;

use crate::align::RigidRegistrationReport;
use crate::compartments::CompartmentStats;
use crate::fit::RelaxationFitConfig;
use crate::{QibaError, Result};

/// Burned-in QC report width in pixels.
pub const REPORT_WIDTH: u16 = 512;
/// Burned-in QC report height in pixels.
pub const REPORT_HEIGHT: u16 = 512;

const BG_VALUE: u16 = 160;
const HEADER_BG_VALUE: u16 = 480;
const DIVIDER_VALUE: u16 = 1400;
const TEXT_VALUE: u16 = 3900;
const SUBTEXT_VALUE: u16 = 3000;
const CONTOUR_VALUE: u16 = 4095;

/// De-identified structured JSON summary written to `qiba-msk-metrics.json` inside `work_dir`.
#[derive(Debug, Clone, Serialize)]
pub struct QibaMetricsReport {
    /// Package version from `app.toml`.
    pub app_version: String,
    /// Configured segmentation model identifier (`seg_model`).
    pub seg_model: String,
    /// Configured alignment mode (`registration`).
    pub registration: String,
    /// Number of DESS echoes combined (`1` or `2`).
    pub dess_echo_count: usize,
    /// Dynamic per-axis supersampling factors `[col, row, slice]` applied during DESS->MAPSS projection.
    pub supersample_factors: [usize; 3],
    /// MAPSS T1rho spin-lock / preparation times (ms).
    pub t1rho_times_ms: Vec<f64>,
    /// Fitting configuration used for T1rho.
    pub t1rho_fit_config: RelaxationFitConfig,
    /// Per-label and aggregate `"Whole Cartilage"` T1rho statistics.
    pub t1rho_compartments: Vec<CompartmentStats>,
    /// Optional MAPSS T2 preparation times (ms) when `mapss_t2` was provided.
    pub t2_times_ms: Option<Vec<f64>>,
    /// Optional fitting configuration used for T2.
    pub t2_fit_config: Option<RelaxationFitConfig>,
    /// Optional per-label and aggregate `"Whole Cartilage"` T2 statistics.
    pub t2_compartments: Option<Vec<CompartmentStats>>,
    /// Optional 6-DOF rigid registration report for MAPSS T1rho when `registration = "rigid"` was executed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rigid_registration: Option<RigidRegistrationReport>,
    /// Optional independent 6-DOF rigid registration report for MAPSS T2 when `mapss_t2` was
    /// provided and `registration = "rigid"` was executed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub t2_rigid_registration: Option<RigidRegistrationReport>,
}

/// Render a 512x512 12-bit (`0..=4095`) monochrome burned-in QC summary frame containing:
/// - non-PHI header banner and acquisition/alignment metadata,
/// - mid-slice derived T1rho ROI thumbnail with bright cartilage contour overlay (strictly derived
///   quantitative & label pixels — zero source MR pixels are copied into the burned-in frame),
/// - tabular T1rho (and optional T2) compartment statistics, and
/// - fit-gating threshold footnote.
///
/// `t1rho_mid_slice` (in ms, `NaN` outside ROI or on rejected fits) and `labels_mid_slice` are
/// row-major arrays of length `slice_cols * slice_rows`.
///
/// # Errors
/// Returns [`QibaError::InvalidReport`] if thumbnail buffer lengths do not match `slice_cols * slice_rows`.
pub fn render_qc_report_512(
    report: &QibaMetricsReport,
    t1rho_mid_slice: &[f32],
    labels_mid_slice: &[u16],
    slice_cols: usize,
    slice_rows: usize,
) -> Result<Vec<u16>> {
    let expected = slice_cols.checked_mul(slice_rows).unwrap_or(0);
    if slice_cols == 0
        || slice_rows == 0
        || t1rho_mid_slice.len() != expected
        || labels_mid_slice.len() != expected
    {
        return Err(QibaError::InvalidReport {
            reason: format!(
                "mid-slice buffer mismatch: expected {slice_cols}x{slice_rows} ({expected}), got t1rho={} labels={}",
                t1rho_mid_slice.len(),
                labels_mid_slice.len()
            ),
        });
    }

    let w = usize::from(REPORT_WIDTH);
    let h = usize::from(REPORT_HEIGHT);
    let mut canvas = Canvas::new(w, h, BG_VALUE);

    // Header bar.
    canvas.fill_rect(0, 0, w, 46, HEADER_BG_VALUE);
    canvas.draw_text(12, 10, 2, TEXT_VALUE, "QIBA MSK CARTILAGE QC");
    let subtitle = format!(
        "MODEL:{}  ALIGN:{}  DESS:{}E  SS:{}X{}X{}",
        report.seg_model,
        report.registration,
        report.dess_echo_count,
        report.supersample_factors[0],
        report.supersample_factors[1],
        report.supersample_factors[2]
    );
    canvas.draw_text(12, 32, 1, SUBTEXT_VALUE, &subtitle);
    canvas.fill_rect(0, 46, w, 2, DIVIDER_VALUE);

    // Mid-slice derived T1rho ROI thumbnail with cartilage contour on the top-right (152x152).
    let thumb_size = 152usize;
    let thumb_x = w - thumb_size - 12;
    let thumb_y = 58usize;
    canvas.draw_derived_roi_thumbnail(
        thumb_x,
        thumb_y,
        thumb_size,
        MidSliceView {
            t1rho_ms: t1rho_mid_slice,
            labels: labels_mid_slice,
            cols: slice_cols,
            rows: slice_rows,
        },
    );
    canvas.draw_text(
        thumb_x,
        thumb_y + thumb_size + 6,
        1,
        SUBTEXT_VALUE,
        "MID-SLICE T1RHO + ROI",
    );

    // Left acquisition summary beside thumbnail.
    let tsl_str = format_times(&report.t1rho_times_ms);
    canvas.draw_text(12, 60, 1, TEXT_VALUE, "T1RHO TIMES (MS):");
    canvas.draw_text(12, 74, 1, SUBTEXT_VALUE, &tsl_str);

    if let Some(ref t2_times) = report.t2_times_ms {
        let te_str = format_times(t2_times);
        canvas.draw_text(12, 96, 1, TEXT_VALUE, "T2 TIMES (MS):");
        canvas.draw_text(12, 110, 1, SUBTEXT_VALUE, &te_str);
    } else {
        canvas.draw_text(12, 96, 1, SUBTEXT_VALUE, "T2 SERIES: NOT PROVIDED");
    }

    let gate_line = format!(
        "T1RHO GATE: R2>={:.2} ({:.0}-{:.0}MS)",
        report.t1rho_fit_config.min_r2,
        report.t1rho_fit_config.t_min_ms,
        report.t1rho_fit_config.t_max_ms
    );
    canvas.draw_text(12, 134, 1, SUBTEXT_VALUE, &gate_line);
    if let Some(t2_cfg) = report.t2_fit_config {
        let t2_gate = format!(
            "T2 GATE:    R2>={:.2} ({:.0}-{:.0}MS)",
            t2_cfg.min_r2, t2_cfg.t_min_ms, t2_cfg.t_max_ms
        );
        canvas.draw_text(12, 148, 1, SUBTEXT_VALUE, &t2_gate);
    }
    if let Some(ref reg) = report.rigid_registration {
        let t = reg.transform.translation_mm;
        let r = reg.transform.rotation_deg;
        let reg_line = format!(
            "RIGID T=({:.1},{:.1},{:.1})MM R=({:.1},{:.1},{:.1})D NCC:{:.2}->{:.2}",
            t[0], t[1], t[2], r[0], r[1], r[2], reg.ncc_before, reg.ncc_after
        );
        canvas.draw_text(12, 160, 1, SUBTEXT_VALUE, &reg_line);
    }
    canvas.draw_text(
        12,
        172,
        1,
        SUBTEXT_VALUE,
        "DERIVED PIXELS ONLY - NO SOURCE PHI",
    );

    // T1rho table.
    let mut y = 230usize;
    canvas.fill_rect(10, y - 6, w - 20, 1, DIVIDER_VALUE);
    canvas.draw_text(12, y, 1, TEXT_VALUE, "T1RHO COMPARTMENTS (MS)");
    y += 14;
    canvas.draw_text(
        12,
        y,
        1,
        SUBTEXT_VALUE,
        "LABEL           VOX  VAL%   MEAN  SD    MED   R2",
    );
    y += 12;
    for row in report.t1rho_compartments.iter().take(7) {
        if y + 12 >= h - 18 {
            break;
        }
        canvas.draw_text(12, y, 1, TEXT_VALUE, &format_stats_row(row));
        y += 12;
    }

    // Optional T2 table.
    if let Some(ref t2_rows) = report.t2_compartments {
        y += 10;
        if y + 36 < h {
            canvas.fill_rect(10, y - 6, w - 20, 1, DIVIDER_VALUE);
            canvas.draw_text(12, y, 1, TEXT_VALUE, "T2 COMPARTMENTS (MS)");
            y += 14;
            canvas.draw_text(
                12,
                y,
                1,
                SUBTEXT_VALUE,
                "LABEL           VOX  VAL%   MEAN  SD    MED   R2",
            );
            y += 12;
            for row in t2_rows.iter().take(7) {
                if y + 12 >= h - 14 {
                    break;
                }
                canvas.draw_text(12, y, 1, TEXT_VALUE, &format_stats_row(row));
                y += 12;
            }
        }
    }

    canvas.draw_text(
        12,
        h - 14,
        1,
        SUBTEXT_VALUE,
        "NEURODESK PRIDE QIBA-MSK - RESEARCH USE ONLY",
    );

    Ok(canvas.pixels)
}

struct MidSliceView<'a> {
    t1rho_ms: &'a [f32],
    labels: &'a [u16],
    cols: usize,
    rows: usize,
}

struct Canvas {
    pixels: Vec<u16>,
    width: usize,
    height: usize,
}

impl Canvas {
    fn new(width: usize, height: usize, bg: u16) -> Self {
        Self {
            pixels: vec![bg; width * height],
            width,
            height,
        }
    }

    fn fill_rect(&mut self, x: usize, y: usize, rw: usize, rh: usize, val: u16) {
        let y_end = (y + rh).min(self.height);
        let x_end = (x + rw).min(self.width);
        for py in y..y_end {
            let row = py * self.width;
            for px in x..x_end {
                self.pixels[row + px] = val;
            }
        }
    }

    fn draw_text(&mut self, x: usize, y: usize, scale: usize, val: u16, text: &str) {
        let advance = 6 * scale;
        for (idx, ch) in text.chars().enumerate() {
            let gx = x + idx * advance;
            if gx >= self.width {
                break;
            }
            let glyph = glyph_5x7(ch.to_ascii_uppercase());
            for (row_idx, &bits) in glyph.iter().enumerate() {
                for col_idx in 0..5 {
                    if (bits & (1 << (4 - col_idx))) != 0 {
                        self.fill_rect(
                            gx + col_idx * scale,
                            y + row_idx * scale,
                            scale,
                            scale,
                            val,
                        );
                    }
                }
            }
        }
    }

    fn draw_derived_roi_thumbnail(
        &mut self,
        x0: usize,
        y0: usize,
        size: usize,
        view: MidSliceView<'_>,
    ) {
        // Strictly derived visualization: dark background (0 -> 200), ROI contour -> 4095,
        // valid T1rho inside ROI linearly mapped across [0, 100] ms into [700, 3400], and
        // failed-fit (NaN) pixels inside ROI marked at 450 so dropouts are visible without
        // copying any raw source MR pixels into the burned-in report.
        const T1RHO_DISPLAY_MAX_MS: f32 = 100.0;
        for ty in 0..size {
            let sr = (ty * view.rows) / size;
            for tx in 0..size {
                let sc = (tx * view.cols) / size;
                let idx = sr * view.cols + sc;
                let lbl = view.labels[idx];
                let val = if lbl == 0 {
                    200
                } else if is_label_boundary(view.labels, view.cols, view.rows, sc, sr, lbl) {
                    CONTOUR_VALUE
                } else {
                    let t_val = view.t1rho_ms[idx];
                    if t_val.is_finite() && t_val > 0.0 {
                        let norm = (t_val / T1RHO_DISPLAY_MAX_MS).clamp(0.0, 1.0);
                        700 + (norm * 2700.0) as u16
                    } else {
                        450
                    }
                };
                let px = x0 + tx;
                let py = y0 + ty;
                if px < self.width && py < self.height {
                    self.pixels[py * self.width + px] = val;
                }
            }
        }
        self.fill_rect(x0, y0, size, 1, DIVIDER_VALUE);
        self.fill_rect(x0, y0 + size.saturating_sub(1), size, 1, DIVIDER_VALUE);
        self.fill_rect(x0, y0, 1, size, DIVIDER_VALUE);
        self.fill_rect(x0 + size.saturating_sub(1), y0, 1, size, DIVIDER_VALUE);
    }
}

fn is_label_boundary(
    labels: &[u16],
    cols: usize,
    rows: usize,
    col: usize,
    row: usize,
    lbl: u16,
) -> bool {
    if col == 0 || row == 0 || col + 1 >= cols || row + 1 >= rows {
        return true;
    }
    labels[row * cols + (col - 1)] != lbl
        || labels[row * cols + (col + 1)] != lbl
        || labels[(row - 1) * cols + col] != lbl
        || labels[(row + 1) * cols + col] != lbl
}

fn format_times(times: &[f64]) -> String {
    times
        .iter()
        .map(|t| format!("{t:.1}"))
        .collect::<Vec<_>>()
        .join(", ")
}

fn format_stats_row(row: &CompartmentStats) -> String {
    let mut short_name: String = row.name.chars().take(15).collect();
    while short_name.len() < 15 {
        short_name.push(' ');
    }
    let val_pct = (row.valid_fit_fraction * 100.0).round() as usize;
    let mean = row
        .mean_ms
        .map(|v| format!("{v:5.1}"))
        .unwrap_or_else(|| "  N/A".to_string());
    let std = row
        .std_ms
        .map(|v| format!("{v:4.1}"))
        .unwrap_or_else(|| " N/A".to_string());
    let med = row
        .median_ms
        .map(|v| format!("{v:5.1}"))
        .unwrap_or_else(|| "  N/A".to_string());
    let r2 = row
        .mean_r2
        .map(|v| format!("{v:4.2}"))
        .unwrap_or_else(|| " N/A".to_string());
    format!(
        "{short_name} {:4} {:3}% {mean} {std} {med} {r2}",
        row.voxel_count, val_pct
    )
}

/// Original Apache-2.0 5x7 monochrome uppercase ASCII bitmap font (each byte encodes 5 columns in
/// bits 4..=0 from left to right across 7 rows).
const fn glyph_5x7(ch: char) -> [u8; 7] {
    match ch {
        'A' => [0x0E, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11],
        'B' => [0x1E, 0x11, 0x11, 0x1E, 0x11, 0x11, 0x1E],
        'C' => [0x0E, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0E],
        'D' => [0x1C, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1C],
        'E' => [0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x1F],
        'F' => [0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x10],
        'G' => [0x0E, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0F],
        'H' => [0x11, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11],
        'I' => [0x0E, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0E],
        'J' => [0x07, 0x02, 0x02, 0x02, 0x12, 0x12, 0x0C],
        'K' => [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
        'L' => [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1F],
        'M' => [0x11, 0x1B, 0x15, 0x15, 0x11, 0x11, 0x11],
        'N' => [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
        'O' => [0x0E, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E],
        'P' => [0x1E, 0x11, 0x11, 0x1E, 0x10, 0x10, 0x10],
        'Q' => [0x0E, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0D],
        'R' => [0x1E, 0x11, 0x11, 0x1E, 0x14, 0x12, 0x11],
        'S' => [0x0F, 0x10, 0x10, 0x0E, 0x01, 0x01, 0x1E],
        'T' => [0x1F, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
        'U' => [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E],
        'V' => [0x11, 0x11, 0x11, 0x11, 0x11, 0x0A, 0x04],
        'W' => [0x11, 0x11, 0x11, 0x15, 0x15, 0x1B, 0x11],
        'X' => [0x11, 0x11, 0x0A, 0x04, 0x0A, 0x11, 0x11],
        'Y' => [0x11, 0x11, 0x0A, 0x04, 0x04, 0x04, 0x04],
        'Z' => [0x1F, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1F],
        '0' => [0x0E, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0E],
        '1' => [0x04, 0x0C, 0x04, 0x04, 0x04, 0x04, 0x0E],
        '2' => [0x0E, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1F],
        '3' => [0x1E, 0x01, 0x01, 0x0E, 0x01, 0x01, 0x1E],
        '4' => [0x02, 0x06, 0x0A, 0x12, 0x1F, 0x02, 0x02],
        '5' => [0x1F, 0x10, 0x1E, 0x01, 0x01, 0x11, 0x0E],
        '6' => [0x06, 0x08, 0x10, 0x1E, 0x11, 0x11, 0x0E],
        '7' => [0x1F, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
        '8' => [0x0E, 0x11, 0x11, 0x0E, 0x11, 0x11, 0x0E],
        '9' => [0x0E, 0x11, 0x11, 0x0F, 0x01, 0x02, 0x0C],
        '.' => [0x00, 0x00, 0x00, 0x00, 0x00, 0x0C, 0x0C],
        ',' => [0x00, 0x00, 0x00, 0x00, 0x00, 0x04, 0x08],
        ':' => [0x00, 0x0C, 0x0C, 0x00, 0x0C, 0x0C, 0x00],
        '-' => [0x00, 0x00, 0x00, 0x1F, 0x00, 0x00, 0x00],
        '+' => [0x00, 0x04, 0x04, 0x1F, 0x04, 0x04, 0x00],
        '/' => [0x01, 0x01, 0x02, 0x04, 0x08, 0x10, 0x10],
        '%' => [0x19, 0x19, 0x02, 0x04, 0x08, 0x13, 0x13],
        '(' => [0x02, 0x04, 0x08, 0x08, 0x08, 0x04, 0x02],
        ')' => [0x08, 0x04, 0x02, 0x02, 0x02, 0x04, 0x08],
        '=' => [0x00, 0x00, 0x1F, 0x00, 0x1F, 0x00, 0x00],
        '_' => [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1F],
        '>' => [0x10, 0x08, 0x04, 0x02, 0x04, 0x08, 0x10],
        '<' => [0x02, 0x04, 0x08, 0x10, 0x08, 0x04, 0x02],
        ' ' => [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
        _ => [0x0E, 0x11, 0x01, 0x06, 0x04, 0x00, 0x04],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_non_empty_512x512_qc_report_with_contour_and_text() {
        let report = QibaMetricsReport {
            app_version: "0.1.0".to_string(),
            seg_model: "goyal_sagittal".to_string(),
            registration: "for-identity".to_string(),
            dess_echo_count: 2,
            supersample_factors: [1, 1, 4],
            t1rho_times_ms: vec![0.0, 10.0, 40.0, 80.0],
            t1rho_fit_config: RelaxationFitConfig::t1rho_default(),
            t1rho_compartments: vec![CompartmentStats {
                label_id: None,
                name: "Whole Cartilage".to_string(),
                voxel_count: 42,
                volume_mm3: 31.5,
                valid_fit_count: 40,
                valid_fit_fraction: 40.0 / 42.0,
                mean_ms: Some(41.2),
                std_ms: Some(3.4),
                median_ms: Some(41.0),
                iqr_ms: Some(2.8),
                mean_r2: Some(0.97),
            }],
            t2_times_ms: None,
            t2_fit_config: None,
            t2_compartments: None,
            rigid_registration: None,
            t2_rigid_registration: None,
        };

        let anatomy = vec![100.0_f32; 16 * 16];
        let mut labels = vec![0_u16; 16 * 16];
        for r in 4..10 {
            for c in 4..10 {
                labels[r * 16 + c] = 1;
            }
        }
        let img = render_qc_report_512(&report, &anatomy, &labels, 16, 16).unwrap();
        assert_eq!(img.len(), 512 * 512);
        assert!(img.contains(&TEXT_VALUE));
        assert!(img.contains(&CONTOUR_VALUE));
        assert!(img.iter().all(|&p| p <= 4095));
    }
}
