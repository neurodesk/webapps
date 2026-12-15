//! cleanslide v0.2.0 (`cleanslide.pipeline.clean_section` with the default `CleanParams`) for a
//! raw brightfield slide, run at a reduced working resolution.
//!
//! A raw slide at a fine pixel size (4 µm: about 520 MB of RGB) does not fit the browser's
//! budget, so the slide is box-averaged on the fly while it is read: `f` x `f` source pixels per
//! working pixel, with `f = floor(cap / pixel size)` (cap 20 µm), in float64 and rounded half
//! to even, the trailing `H mod f` rows and `W mod f` columns dropped. Only the working image is
//! held. A slide already at or above the cap is cleaned at its own pixel size (`f = 1`), as
//! cleanslide itself would.
//!
//! Every cleanslide parameter is a physical size in µm and is converted with the working pixel
//! size. Stages, in cleanslide's order: tissue mask (grey, background threshold, blur + Otsu,
//! opening, border / printed / small component removal), crop to the tissue box plus margin,
//! bubble detection and Telea inpainting, mask edge smoothing, inverted grey, percentile
//! stretch, CLAHE. Fold suppression and the sigmoid enhancement are off by default in
//! cleanslide and are not ported.

use crate::cvops::{self, Component};
use crate::{Result, bail};

/// cleanslide's default `CleanParams` (v0.2.0); only the background threshold is a run option.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct CleanParams {
    /// Grey level above which a pixel is slide; `None` estimates it per section ("auto").
    pub background_threshold: Option<u8>,
    pub mask_blur_um: f64,
    pub mask_open_um: f64,
    pub mask_drop_border_components: bool,
    pub mask_max_extent: f64,
    pub mask_min_aspect: f64,
    pub mask_printed_max_sd: f64,
    pub mask_extent_min_area_fraction: f64,
    pub mask_min_component_mm2: f64,
    pub mask_smooth_um: f64,
    pub crop_to_tissue: bool,
    pub crop_margin_um: f64,
    pub bubble_min_diameter_um: f64,
    pub bubble_max_diameter_um: f64,
    pub bubble_min_circularity: f64,
    pub bubble_dilate_um: f64,
    pub clahe_tile_um: f64,
    pub clahe_clip_limit: f64,
    pub normalise: bool,
    pub normalise_low_percentile: f64,
    pub normalise_high_percentile: f64,
}

impl Default for CleanParams {
    fn default() -> Self {
        CleanParams {
            background_threshold: Some(240),
            mask_blur_um: 1200.0,
            mask_open_um: 1100.0,
            mask_drop_border_components: true,
            mask_max_extent: 0.70,
            mask_min_aspect: 1.7,
            mask_printed_max_sd: 45.0,
            mask_extent_min_area_fraction: 0.05,
            mask_min_component_mm2: 100.0,
            mask_smooth_um: 150.0,
            crop_to_tissue: true,
            crop_margin_um: 500.0,
            bubble_min_diameter_um: 2500.0,
            bubble_max_diameter_um: 4500.0,
            bubble_min_circularity: 0.7,
            bubble_dilate_um: 100.0,
            clahe_tile_um: 12000.0,
            clahe_clip_limit: 1.0,
            normalise: true,
            normalise_low_percentile: 1.0,
            normalise_high_percentile: 99.0,
        }
    }
}

/// The working-resolution cap of the browser cleaning, in µm.
pub const WORKING_CAP_UM: f64 = 20.0;

/// `params.um_to_px`: a physical size in pixels (Python's `round`, half to even), at least 1.
pub fn um_to_px(um: f64, pixel_size_um: f64, odd: bool) -> usize {
    let mut n = ((um / pixel_size_um).round_ties_even() as i64).max(1) as usize;
    if odd && n % 2 == 0 {
        n += 1;
    }
    n
}

/// Box factor for a raw pixel size: `floor(cap / pixel)` below the cap, 1 at or above it.
pub fn working_factor(pixel_size_um: f64, cap_um: f64) -> Result<usize> {
    if !(pixel_size_um.is_finite() && pixel_size_um > 0.0) {
        bail!("The slide's pixel size must be positive, got {pixel_size_um} µm.");
    }
    if !(cap_um.is_finite() && cap_um > 0.0) {
        bail!("The working-resolution cap must be positive, got {cap_um} µm.");
    }
    if pixel_size_um >= cap_um {
        return Ok(1);
    }
    // A tiny tolerance so that 20 / 4 is 5 even if the pixel size was typed as 3.9999999999.
    Ok(((cap_um / pixel_size_um) * (1.0 + 1e-12)).floor().max(1.0) as usize)
}

/// Streams RGB rows of the raw slide (file order) into the `f` x `f` box average.
pub struct BoxDownsampler {
    pub factor: usize,
    pub raw_width: usize,
    pub raw_height: usize,
    pub width: usize,
    pub height: usize,
    acc: Vec<u32>,
    image: Vec<u8>,
    next_row: usize,
}

impl BoxDownsampler {
    pub fn new(raw_width: usize, raw_height: usize, factor: usize) -> Result<BoxDownsampler> {
        let (width, height) = (raw_width / factor, raw_height / factor);
        if width < 8 || height < 8 {
            bail!(
                "The slide is {raw_width} x {raw_height} pixels; at a box factor of {factor} that leaves under 8 x 8 working pixels."
            );
        }
        Ok(BoxDownsampler {
            factor,
            raw_width,
            raw_height,
            width,
            height,
            acc: vec![0; width * 3],
            image: vec![0; width * height * 3],
            next_row: 0,
        })
    }

    /// Bytes held (the working image and one accumulator row).
    pub fn held_bytes(&self) -> usize {
        self.image.len() + 4 * self.acc.len()
    }

    /// Raw rows read so far.
    pub fn rows_read(&self) -> usize {
        self.next_row
    }

    /// Raw RGB row `y` (3 bytes per pixel); rows must arrive in order.
    pub fn push_row(&mut self, y: usize, rgb: &[u8]) -> Result<()> {
        if y != self.next_row {
            bail!(
                "Raw slide row {y} arrived out of order (expected {}).",
                self.next_row
            );
        }
        if rgb.len() != self.raw_width * 3 {
            bail!(
                "Raw slide row {y} has {} bytes, expected {}.",
                rgb.len(),
                self.raw_width * 3
            );
        }
        self.next_row += 1;
        let f = self.factor;
        let oy = y / f;
        if oy >= self.height {
            return Ok(());
        }
        for ox in 0..self.width {
            let src = &rgb[ox * f * 3..(ox + 1) * f * 3];
            for k in 0..f {
                self.acc[ox * 3] += src[3 * k] as u32;
                self.acc[ox * 3 + 1] += src[3 * k + 1] as u32;
                self.acc[ox * 3 + 2] += src[3 * k + 2] as u32;
            }
        }
        if y % f == f - 1 {
            let n = (f * f) as f64;
            let dst = &mut self.image[oy * self.width * 3..(oy + 1) * self.width * 3];
            for (d, a) in dst.iter_mut().zip(self.acc.iter_mut()) {
                *d = (*a as f64 / n).round_ties_even().clamp(0.0, 255.0) as u8;
                *a = 0;
            }
        }
        Ok(())
    }

    pub fn finish(self) -> Result<Vec<u8>> {
        if self.next_row != self.raw_height {
            bail!(
                "Only {} of {} raw slide rows were read.",
                self.next_row,
                self.raw_height
            );
        }
        Ok(self.image)
    }
}

/// What a cleaning measured (cleanslide's `info`, the fields the run log reports).
#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct CleanInfo {
    pub pixel_size_um: f64,
    pub background_threshold: u8,
    pub background_threshold_estimated: bool,
    pub mask_blur_px: usize,
    pub mask_open_px: usize,
    pub otsu_level: u8,
    pub border_components_dropped: usize,
    pub printed_components_dropped: usize,
    pub small_components_dropped: usize,
    pub mask_area_px: usize,
    pub source_shape_hw: [usize; 2],
    pub crop_origin_xy: Option<[usize; 2]>,
    pub output_shape_hw: [usize; 2],
    pub bubbles_found: usize,
    pub bubbles_kept: usize,
    pub bubble_area_px: usize,
    pub normalise_low: Option<f64>,
    pub normalise_high: Option<f64>,
    pub mask_area_mm2: f64,
    pub mask_components: usize,
}

/// A cleaned section: inverted, normalised grey (background 0) and its 0/255 tissue mask.
pub struct CleanResult {
    pub width: usize,
    pub height: usize,
    pub clean: Vec<u8>,
    pub mask: Vec<u8>,
    /// The colour section, bubbles inpainted, background black (cleanslide's `rgb`).
    pub rgb: Option<Vec<u8>>,
    pub info: CleanInfo,
}

/// `stages.estimate_background_threshold` (shoulder 0.1).
pub fn estimate_background_threshold(h: &[u64; 256]) -> u8 {
    let hf: Vec<f32> = h.iter().map(|&c| c as f32).collect();
    let bright = &hf[128..];
    let max = bright.iter().cloned().fold(f32::NEG_INFINITY, f32::max);
    if max <= 0.0 {
        return 128;
    }
    let mode = 128 + bright.iter().position(|&v| v == max).unwrap();
    let floor = hf[mode] * 0.1f32;
    let mut level = mode;
    while level > 1 && hf[level] > floor {
        level -= 1;
    }
    level as u8
}

fn drop_labels(mask: &mut [u8], labels: &[u32], drop: &[bool]) {
    for (m, &l) in mask.iter_mut().zip(labels) {
        if l != 0 && drop[l as usize] {
            *m = 0;
        }
    }
}

fn largest(comps: &[Component]) -> usize {
    let mut best = 1;
    for (i, c) in comps.iter().enumerate().skip(1) {
        if c.area > comps[best].area {
            best = i;
        }
    }
    best
}

/// `stages.drop_border_components`.
fn drop_border_components(mask: &mut [u8], w: usize, h: usize) -> usize {
    let (labels, comps) = cvops::connected_components(mask, w, h);
    if comps.len() <= 2 {
        return 0;
    }
    let big = largest(&comps);
    let mut drop = vec![false; comps.len()];
    for x in 0..w {
        drop[labels[x] as usize] = true;
        drop[labels[(h - 1) * w + x] as usize] = true;
    }
    for y in 0..h {
        drop[labels[y * w] as usize] = true;
        drop[labels[y * w + w - 1] as usize] = true;
    }
    drop[0] = false;
    drop[big] = false;
    let n = drop.iter().filter(|&&d| d).count();
    if n > 0 {
        drop_labels(mask, &labels, &drop);
    }
    n
}

/// `stages.drop_rectangular_components`.
fn drop_rectangular_components(
    mask: &mut [u8],
    gray: &[u8],
    w: usize,
    h: usize,
    p: &CleanParams,
) -> usize {
    if p.mask_max_extent > 1.0 {
        return 0;
    }
    let (labels, comps) = cvops::connected_components(mask, w, h);
    let count = comps.len();
    if count <= 2 {
        // One component: it is the largest and is never dropped.
        return 0;
    }
    let big = largest(&comps);
    let threshold_area = comps[big].area as f64 * p.mask_extent_min_area_fraction;
    let mut printed = vec![false; count];
    let mut candidates = Vec::new();
    for (label, c) in comps.iter().enumerate().skip(1) {
        if (c.area as f64) < threshold_area {
            continue;
        }
        let bx = c.width * c.height;
        if bx == 0 {
            continue;
        }
        let (cw, ch) = (c.width as f64, c.height as f64);
        let aspect = (cw / ch).max(ch / cw);
        if c.area as f64 / bx as f64 > p.mask_max_extent && aspect > p.mask_min_aspect {
            candidates.push(label);
        }
    }
    if !candidates.is_empty() {
        // Grey-level standard deviation inside each candidate (population, float64).
        let mut sum = vec![0f64; count];
        let mut n = vec![0u64; count];
        for (&l, &g) in labels.iter().zip(gray) {
            if l != 0 {
                sum[l as usize] += g as f64;
                n[l as usize] += 1;
            }
        }
        let mut ss = vec![0f64; count];
        for (&l, &g) in labels.iter().zip(gray) {
            if l != 0 {
                let d = g as f64 - sum[l as usize] / n[l as usize] as f64;
                ss[l as usize] += d * d;
            }
        }
        for &label in &candidates {
            let sd = (ss[label] / n[label] as f64).sqrt();
            if sd > p.mask_printed_max_sd {
                printed[label] = true;
            }
        }
    }
    if printed.iter().filter(|&&v| v).count() == count - 1 {
        printed[big] = false;
    }
    let n = printed.iter().filter(|&&v| v).count();
    if n > 0 {
        drop_labels(mask, &labels, &printed);
    }
    n
}

/// `stages.drop_small_components`.
fn drop_small_components(
    mask: &mut [u8],
    w: usize,
    h: usize,
    pixel_um: f64,
    min_mm2: f64,
) -> usize {
    if min_mm2 <= 0.0 {
        return 0;
    }
    let (labels, comps) = cvops::connected_components(mask, w, h);
    if comps.len() <= 1 {
        return 0;
    }
    let mm2_per_px = (pixel_um * 1e-3) * (pixel_um * 1e-3);
    let mut small = vec![false; comps.len()];
    for (label, c) in comps.iter().enumerate().skip(1) {
        small[label] = (c.area as f64) * mm2_per_px < min_mm2;
    }
    if small.iter().filter(|&&s| s).count() == comps.len() - 1 {
        small[largest(&comps)] = false;
    }
    let n = small.iter().filter(|&&s| s).count();
    if n > 0 {
        drop_labels(mask, &labels, &small);
    }
    n
}

/// `stages.tissue_bbox`: `(y0, y1, x0, x1)` or None for an empty mask.
fn tissue_bbox(
    mask: &[u8],
    w: usize,
    h: usize,
    pixel_um: f64,
    margin_um: f64,
) -> Option<(usize, usize, usize, usize)> {
    let (mut r0, mut r1, mut c0, mut c1) = (usize::MAX, 0usize, usize::MAX, 0usize);
    for y in 0..h {
        for x in 0..w {
            if mask[y * w + x] != 0 {
                r0 = r0.min(y);
                r1 = r1.max(y);
                c0 = c0.min(x);
                c1 = c1.max(x);
            }
        }
    }
    if r0 == usize::MAX {
        return None;
    }
    let m = if margin_um > 0.0 {
        um_to_px(margin_um, pixel_um, false)
    } else {
        0
    };
    Some((
        r0.saturating_sub(m),
        (r1 + 1 + m).min(h),
        c0.saturating_sub(m),
        (c1 + 1 + m).min(w),
    ))
}

/// `stages.find_bubbles`: (bubble mask 0/255, contours found, bubbles kept).
fn find_bubbles(
    mask: &[u8],
    w: usize,
    h: usize,
    pixel_um: f64,
    p: &CleanParams,
) -> (Vec<u8>, usize, usize) {
    let tissue: Vec<bool> = mask.iter().map(|&v| v != 0).collect();
    let closed = cvops::binary_closing_3x3(&tissue, w, h);
    // Padded by one pixel of background before the fill: the frame is background, as is every
    // pixel on the image edge after the closing.
    let (pw, ph) = (w + 2, h + 2);
    let mut padded = vec![false; pw * ph];
    for y in 0..h {
        padded[(y + 1) * pw + 1..(y + 1) * pw + 1 + w].copy_from_slice(&closed[y * w..(y + 1) * w]);
    }
    let filled = cvops::fill_holes_8(&padded, pw, ph);
    let mut holes = vec![0u8; w * h];
    for y in 0..h {
        for x in 0..w {
            if filled[(y + 1) * pw + x + 1] && !tissue[y * w + x] {
                holes[y * w + x] = 255;
            }
        }
    }
    let min_px = um_to_px(p.bubble_min_diameter_um, pixel_um, false) as f64;
    let max_px = um_to_px(p.bubble_max_diameter_um, pixel_um, false) as f64;
    let min_area = std::f64::consts::PI / 4.0 * min_px * min_px;
    let max_area = std::f64::consts::PI / 4.0 * max_px * max_px;
    let (labels, comps) = cvops::connected_components(&holes, w, h);
    // RETR_EXTERNAL: only components not nested in another one's hole, i.e. touching the
    // background that is 4-connected to the outside.
    let background: Vec<bool> = holes.iter().map(|&v| v == 0).collect();
    let outside = cvops::reachable_from_border(&background, w, h, false);
    let mut external = vec![false; comps.len()];
    let mut first = vec![usize::MAX; comps.len()];
    for y in 0..h {
        for x in 0..w {
            let l = labels[y * w + x] as usize;
            if l == 0 {
                continue;
            }
            if first[l] == usize::MAX {
                first[l] = y * w + x;
            }
            if external[l] {
                continue;
            }
            let touches = (x == 0 || outside[y * w + x - 1])
                || (x + 1 == w || outside[y * w + x + 1])
                || (y == 0 || outside[(y - 1) * w + x])
                || (y + 1 == h || outside[(y + 1) * w + x]);
            external[l] = touches;
        }
    }
    let mut bubbles = vec![0u8; w * h];
    let (mut found, mut kept) = (0, 0);
    for l in 1..comps.len() {
        if !external[l] {
            continue;
        }
        found += 1;
        let pts = cvops::trace_outer_border(&labels, w, h, l as u32, first[l]);
        let area = cvops::contour_area(&pts);
        if area < min_area || area > max_area {
            continue;
        }
        let perimeter = cvops::contour_length(&pts);
        let circularity = 4.0 * std::f64::consts::PI * area / (perimeter * perimeter + 1e-6);
        if circularity < p.bubble_min_circularity {
            continue;
        }
        // drawContours(FILLED): the component and everything it encloses.
        let c = comps[l];
        let (x0, y0) = (c.left.saturating_sub(1), c.top.saturating_sub(1));
        let (x1, y1) = ((c.left + c.width + 1).min(w), (c.top + c.height + 1).min(h));
        let (bw, bh) = (x1 - x0, y1 - y0);
        let not_comp: Vec<bool> = (0..bw * bh)
            .map(|i| labels[(y0 + i / bw) * w + x0 + i % bw] as usize != l)
            .collect();
        let out = cvops::reachable_from_border(&not_comp, bw, bh, false);
        for i in 0..bw * bh {
            if !out[i] {
                bubbles[(y0 + i / bw) * w + x0 + i % bw] = 255;
            }
        }
        kept += 1;
    }
    if kept > 0 {
        let k = um_to_px(p.bubble_dilate_um, pixel_um, true);
        bubbles = cvops::dilate_ellipse(&bubbles, w, h, k);
    }
    (bubbles, found, kept)
}

/// `stages.smooth_mask_edge`.
fn smooth_mask_edge(mask: &[u8], w: usize, h: usize, pixel_um: f64, smooth_um: f64) -> Vec<u8> {
    if smooth_um <= 0.0 {
        return mask.to_vec();
    }
    let k = um_to_px(smooth_um, pixel_um, true);
    if k < 3 {
        return mask.to_vec();
    }
    cvops::threshold(&cvops::gaussian_blur_u8(mask, w, h, k), 127, false)
}

/// `pipeline.clean_section(rgb, pixel_size_um, params)`.
pub fn clean_section(
    rgb: &[u8],
    w: usize,
    h: usize,
    pixel_um: f64,
    p: &CleanParams,
    keep_rgb: bool,
) -> Result<CleanResult> {
    if rgb.len() != w * h * 3 {
        bail!("Expected {w} x {h} RGB pixels, got {} bytes.", rgb.len());
    }
    if !(pixel_um.is_finite() && pixel_um > 0.0) {
        bail!("pixel_size_um must be positive, got {pixel_um}");
    }
    if p.bubble_min_diameter_um >= p.bubble_max_diameter_um {
        bail!("bubble_min_diameter_um must be below the maximum");
    }
    let mut info = CleanInfo {
        pixel_size_um: pixel_um,
        ..Default::default()
    };
    // ---- tissue mask
    let gray = cvops::rgb_to_gray(rgb);
    let hist = cvops::histogram(&gray);
    let threshold = match p.background_threshold {
        Some(t) => t,
        None => {
            info.background_threshold_estimated = true;
            estimate_background_threshold(&hist)
        }
    };
    info.background_threshold = threshold;
    let coarse = cvops::threshold(&gray, threshold, true);
    let blur_px = um_to_px(p.mask_blur_um, pixel_um, true);
    let blurred = cvops::gaussian_blur_u8(&coarse, w, h, blur_px);
    drop(coarse);
    let otsu = cvops::otsu_threshold(&cvops::histogram(&blurred), (w * h) as u64);
    info.otsu_level = otsu;
    let mask = cvops::threshold(&blurred, otsu, false);
    drop(blurred);
    let open_px = um_to_px(p.mask_open_um, pixel_um, false);
    let eroded = cvops::morph_rect(&mask, w, h, open_px, open_px, true);
    let mut mask = cvops::morph_rect(&eroded, w, h, open_px, open_px, false);
    drop(eroded);
    info.mask_blur_px = blur_px;
    info.mask_open_px = open_px;
    if p.mask_drop_border_components {
        info.border_components_dropped = drop_border_components(&mut mask, w, h);
    }
    info.printed_components_dropped = drop_rectangular_components(&mut mask, &gray, w, h, p);
    info.small_components_dropped =
        drop_small_components(&mut mask, w, h, pixel_um, p.mask_min_component_mm2);
    drop(gray);
    info.mask_area_px = mask.iter().filter(|&&v| v != 0).count();
    // ---- crop (after the mask: the border filter needs the real image edge)
    info.source_shape_hw = [h, w];
    let (mut cw, mut ch) = (w, h);
    let (mut crgb, mut cmask) = (None, None);
    if p.crop_to_tissue {
        if let Some((y0, y1, x0, x1)) = tissue_bbox(&mask, w, h, pixel_um, p.crop_margin_um) {
            let (bw, bh) = (x1 - x0, y1 - y0);
            let mut r = Vec::with_capacity(bw * bh * 3);
            let mut m = Vec::with_capacity(bw * bh);
            for y in y0..y1 {
                r.extend_from_slice(&rgb[(y * w + x0) * 3..(y * w + x1) * 3]);
                m.extend_from_slice(&mask[y * w + x0..y * w + x1]);
            }
            crgb = Some(r);
            cmask = Some(m);
            cw = bw;
            ch = bh;
            info.crop_origin_xy = Some([x0, y0]);
        }
    }
    let rgb: Vec<u8> = crgb.unwrap_or_else(|| rgb.to_vec());
    let mask = cmask.unwrap_or(mask);
    info.output_shape_hw = [ch, cw];
    // ---- bubbles: found on the mask's holes, inpainted in colour
    let (bubbles, found, kept) = find_bubbles(&mask, cw, ch, pixel_um, p);
    info.bubbles_found = found;
    info.bubbles_kept = kept;
    info.bubble_area_px = bubbles.iter().filter(|&&v| v != 0).count();
    let repaired = if info.bubble_area_px > 0 {
        let radius = um_to_px(p.bubble_dilate_um, pixel_um, false) as f64;
        cvops::inpaint_telea(&rgb, &bubbles, cw, ch, radius)
    } else {
        rgb
    };
    drop(bubbles);
    // ---- smooth the mask outline (last mask operation)
    let mask = smooth_mask_edge(&mask, cw, ch, pixel_um, p.mask_smooth_um);
    // ---- grey, inverted inside the tissue, zero outside
    let grey = cvops::rgb_to_gray(&repaired);
    let mut gray: Vec<u8> = grey
        .iter()
        .zip(&mask)
        .map(|(&g, &m)| if m != 0 { 255 - g } else { 0 })
        .collect();
    drop(grey);
    let colour = keep_rgb.then(|| {
        let mut out = vec![0u8; cw * ch * 3];
        for (i, &m) in mask.iter().enumerate() {
            if m != 0 {
                out[3 * i..3 * i + 3].copy_from_slice(&repaired[3 * i..3 * i + 3]);
            }
        }
        out
    });
    drop(repaired);
    // ---- percentile stretch inside the tissue
    if p.normalise {
        let mut hist = [0u64; 256];
        for (&g, &m) in gray.iter().zip(&mask) {
            if m != 0 {
                hist[g as usize] += 1;
            }
        }
        if let (Some(low), Some(high)) = (
            cvops::percentile_u8(&hist, p.normalise_low_percentile),
            cvops::percentile_u8(&hist, p.normalise_high_percentile),
        ) {
            info.normalise_low = Some(low);
            info.normalise_high = Some(high);
            if high > low {
                let scale = 255.0 / (high - low);
                for (g, &m) in gray.iter_mut().zip(&mask) {
                    *g = if m != 0 {
                        ((*g as f64 - low) * scale).clamp(0.0, 255.0) as u8
                    } else {
                        0
                    };
                }
            }
        }
    }
    // ---- CLAHE inside the tissue
    let tile = um_to_px(p.clahe_tile_um, pixel_um, false);
    let grid = ((cw / tile).max(1), (ch / tile).max(1));
    let eq = cvops::clahe(&gray, cw, ch, grid.0, grid.1, p.clahe_clip_limit);
    for ((g, &e), &m) in gray.iter_mut().zip(&eq).zip(&mask) {
        if m != 0 {
            *g = e;
        }
    }
    let area = mask.iter().filter(|&&v| v != 0).count();
    info.mask_area_mm2 = area as f64 * (pixel_um * 1e-3) * (pixel_um * 1e-3);
    info.mask_components = cvops::connected_components(&mask, cw, ch).1.len() - 1;
    Ok(CleanResult {
        width: cw,
        height: ch,
        clean: gray,
        mask,
        rgb: colour,
        info,
    })
}

/// A raw slide cleaned at the working resolution, with the way back to the raw slide.
pub struct CleanedSlide {
    pub result: CleanResult,
    /// Box factor: working pixel = `factor` raw pixels per side.
    pub factor: usize,
    pub raw_pixel_size_um: f64,
    pub working_pixel_size_um: f64,
    /// Raw slide shape (h, w).
    pub raw_shape_hw: [usize; 2],
    /// Crop origin in raw-slide pixels (x, y): the working crop origin times the factor.
    pub raw_crop_origin_xy: Option<[usize; 2]>,
    pub seconds_clean: f64,
}

/// Raw RGB rows in, cleaned section out: `BoxDownsampler` then `clean_section`.
pub struct RawCleaner {
    pub ds: BoxDownsampler,
    pub raw_pixel_size_um: f64,
    pub params: CleanParams,
}

impl RawCleaner {
    pub fn new(
        raw_width: usize,
        raw_height: usize,
        raw_pixel_size_um: f64,
        cap_um: f64,
        params: CleanParams,
    ) -> Result<RawCleaner> {
        let f = working_factor(raw_pixel_size_um, cap_um)?;
        Ok(RawCleaner {
            ds: BoxDownsampler::new(raw_width, raw_height, f)?,
            raw_pixel_size_um,
            params,
        })
    }

    pub fn working_pixel_size_um(&self) -> f64 {
        self.ds.factor as f64 * self.raw_pixel_size_um
    }

    pub fn push_row(&mut self, y: usize, rgb: &[u8]) -> Result<()> {
        self.ds.push_row(y, rgb)
    }

    /// Clean the working image. `now` is a clock in seconds (the host's), for the timing.
    pub fn finish(self, keep_rgb: bool, now: &dyn Fn() -> f64) -> Result<(CleanedSlide, Vec<u8>)> {
        let (w, h, f) = (self.ds.width, self.ds.height, self.ds.factor);
        let raw_shape_hw = [self.ds.raw_height, self.ds.raw_width];
        let working = self.working_pixel_size_um();
        let image = self.ds.finish()?;
        let t = now();
        let result = clean_section(&image, w, h, working, &self.params, keep_rgb)?;
        let seconds_clean = now() - t;
        let raw_crop_origin_xy = result.info.crop_origin_xy.map(|[x, y]| [x * f, y * f]);
        Ok((
            CleanedSlide {
                result,
                factor: f,
                raw_pixel_size_um: self.raw_pixel_size_um,
                working_pixel_size_um: working,
                raw_shape_hw,
                raw_crop_origin_xy,
                seconds_clean,
            },
            image,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn um_to_px_rounds_half_to_even() {
        assert_eq!(um_to_px(1200.0, 20.0, true), 61);
        assert_eq!(um_to_px(1100.0, 20.0, false), 55);
        assert_eq!(um_to_px(150.0, 20.0, true), 9); // 7.5 -> 8 -> odd 9
        assert_eq!(um_to_px(100.0, 20.0, true), 5);
        assert_eq!(um_to_px(12000.0, 20.0, false), 600);
        assert_eq!(um_to_px(10.0, 20.0, false), 1); // 0.5 -> 0 -> at least 1
    }

    #[test]
    fn working_factor_caps_at_20_um() {
        assert_eq!(working_factor(4.0, 20.0).unwrap(), 5);
        assert_eq!(working_factor(0.25, 20.0).unwrap(), 80);
        assert_eq!(working_factor(6.0, 20.0).unwrap(), 3);
        assert_eq!(working_factor(15.0, 20.0).unwrap(), 1);
        assert_eq!(working_factor(20.0, 20.0).unwrap(), 1);
        assert_eq!(working_factor(31.75, 20.0).unwrap(), 1);
        assert!(working_factor(0.0, 20.0).is_err());
    }

    #[test]
    fn box_average_rounds_half_to_even_and_drops_the_tail() {
        // 5 x 3 raw, factor 2: output 2 x 1, last row and column dropped.
        let mut ds = BoxDownsampler {
            factor: 2,
            raw_width: 5,
            raw_height: 3,
            width: 2,
            height: 1,
            acc: vec![0; 6],
            image: vec![0; 6],
            next_row: 0,
        };
        let r0 = [1u8, 0, 0, 2, 0, 0, 3, 0, 0, 3, 0, 0, 9, 9, 9];
        let r1 = [0u8, 0, 0, 1, 0, 0, 4, 0, 0, 4, 0, 0, 9, 9, 9];
        ds.push_row(0, &r0).unwrap();
        ds.push_row(1, &r1).unwrap();
        ds.push_row(2, &[7u8; 15]).unwrap();
        let img = ds.finish().unwrap();
        // (1 + 2 + 0 + 1) / 4 = 1.0; (3 + 3 + 4 + 4) / 4 = 3.5 -> 4 (half to even).
        assert_eq!(img, vec![1, 0, 0, 4, 0, 0]);
    }

    #[test]
    fn auto_threshold_walks_down_from_the_bright_peak() {
        let mut h = [0u64; 256];
        h[240] = 1000;
        h[239] = 500;
        h[238] = 99;
        h[100] = 300;
        assert_eq!(estimate_background_threshold(&h), 238);
    }

    #[test]
    fn a_synthetic_slide_is_cropped_inverted_and_masked() {
        // 400 x 300 px at 100 µm: a dark disc (tissue) on a bright background.
        let (w, h) = (400usize, 300usize);
        let mut rgb = vec![250u8; w * h * 3];
        for y in 0..h {
            for x in 0..w {
                let (dx, dy) = (x as f64 - 200.0, y as f64 - 150.0);
                if dx * dx + dy * dy < 100.0 * 100.0 {
                    let v = 120 + ((x + y) % 40) as u8;
                    rgb[(y * w + x) * 3..(y * w + x) * 3 + 3].copy_from_slice(&[v, v - 20, v + 10]);
                }
            }
        }
        let r = clean_section(&rgb, w, h, 100.0, &CleanParams::default(), false).unwrap();
        let [x0, y0] = r.info.crop_origin_xy.unwrap();
        assert!(
            (90..=100).contains(&x0) && (40..=50).contains(&y0),
            "{x0},{y0}"
        );
        assert!(r.mask.contains(&255));
        for (&c, &m) in r.clean.iter().zip(&r.mask) {
            if m == 0 {
                assert_eq!(c, 0);
            }
        }
        let area_mm2 = std::f64::consts::PI * 10.0 * 10.0;
        assert!((r.info.mask_area_mm2 - area_mm2).abs() / area_mm2 < 0.05);
    }
}
