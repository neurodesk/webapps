//! The OpenCV, SciPy and NumPy operations cleanslide v0.2.0 uses, reproduced for 8-bit images:
//! `cvtColor(RGB2GRAY)`, the bit-exact fixed-point `GaussianBlur`, Otsu's threshold, binary
//! morphology with rectangular and elliptic elements, `connectedComponentsWithStats`,
//! `findContours(RETR_EXTERNAL)` with `contourArea` / `arcLength`, `scipy.ndimage`'s
//! `binary_closing` and `binary_fill_holes`, CLAHE, Telea inpainting (`cv2.inpaint`) and
//! `np.percentile`.
//!
//! Images are row-major, `width` columns by `height` rows; masks hold 0 or 255.

/// `cv::borderInterpolate` with `BORDER_REFLECT_101`.
pub fn reflect101(mut p: isize, len: usize) -> usize {
    let n = len as isize;
    if n == 1 {
        return 0;
    }
    while p < 0 || p >= n {
        if p < 0 {
            p = -p;
        } else {
            p = 2 * (n - 1) - p;
        }
    }
    p as usize
}

/// `cv2.cvtColor(rgb, COLOR_RGB2GRAY)` for 8-bit input as OpenCV 5 computes it: fixed point
/// with 15 fractional bits (0.299, 0.587, 0.114 as 9798, 19235, 3735).
pub fn rgb_to_gray(rgb: &[u8]) -> Vec<u8> {
    rgb.chunks_exact(3)
        .map(|p| {
            ((p[0] as u32 * 9798 + p[1] as u32 * 19235 + p[2] as u32 * 3735 + (1 << 14)) >> 15)
                as u8
        })
        .collect()
}

/// The integer weights (sum 256) of OpenCV's bit-exact 8-bit Gaussian kernel of odd size `n`
/// with sigma 0: `getGaussianKernelBitExact` (sigma = 0.15 n + 0.35, small sizes from the fixed
/// table) quantised to 8 fractional bits by error diffusion (`getGaussianKernelFixedPoint_ED`).
pub fn gaussian_kernel_fixed(n: usize) -> Vec<u32> {
    assert!(n % 2 == 1, "Gaussian kernel size must be odd");
    let k: Vec<f64> = match n {
        1 => vec![1.0],
        3 => vec![0.25, 0.5, 0.25],
        5 => vec![0.0625, 0.25, 0.375, 0.25, 0.0625],
        7 => vec![
            0.03125, 0.109375, 0.21875, 0.28125, 0.21875, 0.109375, 0.03125,
        ],
        _ => {
            let sigma = (n as f64).mul_add(0.15, 0.35);
            let scale2 = -0.125 / (sigma * sigma);
            let n2 = (n - 1) / 2;
            let mut values = Vec::with_capacity(n2);
            let mut sum = 0.0;
            let mut x = 1 - n as i64;
            for _ in 0..n2 {
                let t = ((x * x) as f64 * scale2).exp();
                values.push(t);
                sum += t;
                x += 2;
            }
            sum *= 2.0;
            sum += 1.0;
            let mul = 1.0 / sum;
            let mut k = vec![0.0; n];
            for (i, v) in values.iter().enumerate() {
                k[i] = v * mul;
                k[n - 1 - i] = k[i];
            }
            k[n2] = mul;
            k
        }
    };
    let n2 = n / 2;
    let mut out = vec![0u32; n];
    let mut err = 0.0f64;
    let mut sum = 0i64;
    for i in 0..n2 {
        let adj = k[i] * 256.0 + err;
        let v = adj.round_ties_even() as i64;
        err = adj - v as f64;
        out[i] = v as u32;
        out[n - 1 - i] = v as u32;
        sum += v;
    }
    out[n2] = (256 - 2 * sum) as u32;
    out
}

/// `cv2.GaussianBlur(src, (n, n), 0)` for an 8-bit single-channel image: the bit-exact
/// fixed-point path (rows to 8.8 fixed point, columns to 16.16, rounded), `BORDER_REFLECT_101`.
pub fn gaussian_blur_u8(src: &[u8], width: usize, height: usize, n: usize) -> Vec<u8> {
    let k = gaussian_kernel_fixed(n);
    let r = (n / 2) as isize;
    // Horizontal pass: u8 x 8-bit weights -> 16-bit (8 fractional bits); sums never exceed 65280.
    let mut rows = vec![0u16; width * height];
    let xi: Vec<Vec<usize>> = (0..width)
        .map(|x| {
            (0..n)
                .map(|j| reflect101(x as isize + j as isize - r, width))
                .collect()
        })
        .collect();
    let interior = |x: usize| x as isize >= r && (x as isize) + r < width as isize;
    for y in 0..height {
        let s = &src[y * width..(y + 1) * width];
        let d = &mut rows[y * width..(y + 1) * width];
        for x in 0..width {
            let mut acc = 0u32;
            if interior(x) {
                let base = x - r as usize;
                for (j, &w) in k.iter().enumerate() {
                    acc += w * s[base + j] as u32;
                }
            } else {
                for (j, &w) in k.iter().enumerate() {
                    acc += w * s[xi[x][j]] as u32;
                }
            }
            d[x] = acc as u16;
        }
    }
    // Vertical pass: 16-bit x 8-bit weights -> 32-bit with 16 fractional bits, rounded to u8.
    let mut out = vec![0u8; width * height];
    let mut acc = vec![0u32; width];
    for y in 0..height {
        acc.iter_mut().for_each(|a| *a = 0);
        for (j, &w) in k.iter().enumerate() {
            let yy = reflect101(y as isize + j as isize - r, height);
            let row = &rows[yy * width..(yy + 1) * width];
            for (a, &v) in acc.iter_mut().zip(row) {
                *a += w * v as u32;
            }
        }
        for (o, &a) in out[y * width..(y + 1) * width].iter_mut().zip(&acc) {
            *o = ((a + (1 << 15)) >> 16).min(255) as u8;
        }
    }
    out
}

/// Histogram of an 8-bit image.
pub fn histogram(src: &[u8]) -> [u64; 256] {
    let mut h = [0u64; 256];
    for &v in src {
        h[v as usize] += 1;
    }
    h
}

/// OpenCV's `getThreshVal_Otsu_8u` on a histogram of `total` pixels.
pub fn otsu_threshold(h: &[u64; 256], total: u64) -> u8 {
    let scale = 1.0 / total as f64;
    let mut mu = 0.0;
    for (i, &c) in h.iter().enumerate() {
        mu += i as f64 * c as f64;
    }
    mu *= scale;
    let (mut mu1, mut q1) = (0.0f64, 0.0f64);
    let (mut max_sigma, mut max_val) = (0.0f64, 0usize);
    let eps = f32::EPSILON as f64;
    for (i, &c) in h.iter().enumerate() {
        let p_i = c as f64 * scale;
        mu1 *= q1;
        q1 += p_i;
        let q2 = 1.0 - q1;
        if q1.min(q2) < eps || q1.max(q2) > 1.0 - eps {
            continue;
        }
        mu1 = (mu1 + i as f64 * p_i) / q1;
        let mu2 = (mu - q1 * mu1) / q2;
        let sigma = q1 * q2 * (mu1 - mu2) * (mu1 - mu2);
        if sigma > max_sigma {
            max_sigma = sigma;
            max_val = i;
        }
    }
    max_val as u8
}

/// `cv2.threshold(src, t, 255, THRESH_BINARY)` (`inverse`: `THRESH_BINARY_INV`).
pub fn threshold(src: &[u8], t: u8, inverse: bool) -> Vec<u8> {
    src.iter()
        .map(|&v| if (v > t) != inverse { 255 } else { 0 })
        .collect()
}

/// Binary erosion (`erode = true`) or dilation of a 0/255 mask with a `kw` x `kh` rectangle
/// anchored at its centre (`k / 2`), with OpenCV's default border (pixels outside are ignored).
/// Separable running counts, exact for binary input.
pub fn morph_rect(
    src: &[u8],
    width: usize,
    height: usize,
    kw: usize,
    kh: usize,
    erode: bool,
) -> Vec<u8> {
    // In a window [x - a, x + kw - 1 - a] clipped to the image: erosion needs every pixel set,
    // dilation any.
    let pass = |line: &[u8], k: usize, out: &mut [u8]| {
        let n = line.len();
        let a = k / 2;
        let mut prefix = vec![0u32; n + 1];
        for i in 0..n {
            prefix[i + 1] = prefix[i] + (line[i] != 0) as u32;
        }
        for (i, o) in out.iter_mut().enumerate() {
            let lo = i.saturating_sub(a);
            let hi = (i + k - a).min(n);
            let count = prefix[hi] - prefix[lo];
            let set = if erode {
                count as usize == hi - lo
            } else {
                count > 0
            };
            *o = if set { 255 } else { 0 };
        }
    };
    let mut tmp = vec![0u8; width * height];
    for y in 0..height {
        pass(
            &src[y * width..(y + 1) * width],
            kw,
            &mut tmp[y * width..(y + 1) * width],
        );
    }
    let mut out = vec![0u8; width * height];
    let mut col = vec![0u8; height];
    let mut res = vec![0u8; height];
    for x in 0..width {
        for y in 0..height {
            col[y] = tmp[y * width + x];
        }
        pass(&col, kh, &mut res);
        for y in 0..height {
            out[y * width + x] = res[y];
        }
    }
    out
}

/// `cv2.getStructuringElement(MORPH_ELLIPSE, (k, k))` as row spans `(j1, j2)` (exclusive end).
pub fn ellipse_spans(k: usize) -> Vec<(usize, usize)> {
    let r = (k / 2) as i64;
    let c = (k / 2) as i64;
    let inv_r2 = if r != 0 { 1.0 / (r * r) as f64 } else { 0.0 };
    (0..k as i64)
        .map(|i| {
            let dy = i - r;
            if dy.abs() <= r {
                let dx = (c as f64 * (((r * r - dy * dy) as f64) * inv_r2).sqrt()).round_ties_even()
                    as i64;
                (
                    (c - dx).max(0) as usize,
                    ((c + dx + 1).min(k as i64)) as usize,
                )
            } else {
                (0, 0)
            }
        })
        .collect()
}

/// `cv2.dilate(src, ellipse(k))` of a 0/255 mask (anchor at the centre).
pub fn dilate_ellipse(src: &[u8], width: usize, height: usize, k: usize) -> Vec<u8> {
    let spans = ellipse_spans(k);
    let a = (k / 2) as isize;
    let mut out = vec![0u8; width * height];
    for y in 0..height {
        for x in 0..width {
            if src[y * width + x] == 0 {
                continue;
            }
            // dst(p) = max over kernel offsets d of src(p + d - a): src set at q sets p = q - d + a.
            for (i, &(j1, j2)) in spans.iter().enumerate() {
                let py = y as isize - i as isize + a;
                if py < 0 || py >= height as isize {
                    continue;
                }
                for j in j1..j2 {
                    let px = x as isize - j as isize + a;
                    if px >= 0 && px < width as isize {
                        out[py as usize * width + px as usize] = 255;
                    }
                }
            }
        }
    }
    out
}

/// One component of `connected_components`.
#[derive(Debug, Clone, Copy, Default)]
pub struct Component {
    pub area: usize,
    pub left: usize,
    pub top: usize,
    pub width: usize,
    pub height: usize,
}

/// `cv2.connectedComponentsWithStats(mask > 0, connectivity=8)`: labels (0 background, 1..n
/// numbered in raster order of each component's first pixel) and per-label stats (index 0 is
/// the background and left at its default).
pub fn connected_components(
    mask: &[u8],
    width: usize,
    height: usize,
) -> (Vec<u32>, Vec<Component>) {
    let mut labels = vec![0u32; width * height];
    let mut comps = vec![Component::default()];
    let mut stack = Vec::new();
    for start in 0..width * height {
        if mask[start] == 0 || labels[start] != 0 {
            continue;
        }
        let label = comps.len() as u32;
        labels[start] = label;
        stack.push(start);
        let (mut x0, mut y0, mut x1, mut y1, mut area) = (usize::MAX, usize::MAX, 0, 0, 0usize);
        while let Some(p) = stack.pop() {
            let (x, y) = (p % width, p / width);
            area += 1;
            x0 = x0.min(x);
            x1 = x1.max(x);
            y0 = y0.min(y);
            y1 = y1.max(y);
            for dy in -1isize..=1 {
                let yy = y as isize + dy;
                if yy < 0 || yy >= height as isize {
                    continue;
                }
                for dx in -1isize..=1 {
                    let xx = x as isize + dx;
                    if (dx == 0 && dy == 0) || xx < 0 || xx >= width as isize {
                        continue;
                    }
                    let q = yy as usize * width + xx as usize;
                    if mask[q] != 0 && labels[q] == 0 {
                        labels[q] = label;
                        stack.push(q);
                    }
                }
            }
        }
        comps.push(Component {
            area,
            left: x0,
            top: y0,
            width: x1 - x0 + 1,
            height: y1 - y0 + 1,
        });
    }
    (labels, comps)
}

/// Pixels of `region` (true) reachable from outside the image through `region` pixels, with
/// 8-connectivity (`eight`) or 4-connectivity. The image is treated as surrounded by region.
pub fn reachable_from_border(
    region: &[bool],
    width: usize,
    height: usize,
    eight: bool,
) -> Vec<bool> {
    let mut seen = vec![false; width * height];
    let mut stack = Vec::new();
    for y in 0..height {
        for x in 0..width {
            if (x == 0 || y == 0 || x + 1 == width || y + 1 == height) && region[y * width + x] {
                seen[y * width + x] = true;
                stack.push(y * width + x);
            }
        }
    }
    while let Some(p) = stack.pop() {
        let (x, y) = ((p % width) as isize, (p / width) as isize);
        for dy in -1isize..=1 {
            for dx in -1isize..=1 {
                if (dx == 0 && dy == 0) || (!eight && dx != 0 && dy != 0) {
                    continue;
                }
                let (xx, yy) = (x + dx, y + dy);
                if xx < 0 || yy < 0 || xx >= width as isize || yy >= height as isize {
                    continue;
                }
                let q = yy as usize * width + xx as usize;
                if region[q] && !seen[q] {
                    seen[q] = true;
                    stack.push(q);
                }
            }
        }
    }
    seen
}

/// `scipy.ndimage.binary_closing(m, structure=3x3 ones)`: dilation then erosion, both with
/// border value 0 (so the erosion clears every pixel on the image edge).
pub fn binary_closing_3x3(m: &[bool], width: usize, height: usize) -> Vec<bool> {
    let at = |v: &[bool], x: isize, y: isize| -> bool {
        x >= 0
            && y >= 0
            && x < width as isize
            && y < height as isize
            && v[y as usize * width + x as usize]
    };
    let mut dil = vec![false; width * height];
    for y in 0..height as isize {
        for x in 0..width as isize {
            let mut any = false;
            'n: for dy in -1..=1 {
                for dx in -1..=1 {
                    if at(m, x + dx, y + dy) {
                        any = true;
                        break 'n;
                    }
                }
            }
            dil[y as usize * width + x as usize] = any;
        }
    }
    let mut out = vec![false; width * height];
    for y in 0..height as isize {
        for x in 0..width as isize {
            let mut all = true;
            'e: for dy in -1..=1 {
                for dx in -1..=1 {
                    if !at(&dil, x + dx, y + dy) {
                        all = false;
                        break 'e;
                    }
                }
            }
            out[y as usize * width + x as usize] = all;
        }
    }
    out
}

/// `scipy.ndimage.binary_fill_holes(m, structure=3x3 ones)`: background not 8-connected to the
/// image border becomes foreground.
pub fn fill_holes_8(m: &[bool], width: usize, height: usize) -> Vec<bool> {
    let background: Vec<bool> = m.iter().map(|&v| !v).collect();
    let outside = reachable_from_border(&background, width, height, true);
    m.iter().zip(&outside).map(|(&v, &o)| v || !o).collect()
}

/// Outer border of one 8-connected component, traced as `cv2.findContours` traces it (Suzuki's
/// border following from the component's first pixel in raster order). Returns the boundary
/// pixels in order (every step, as `CHAIN_APPROX_NONE`); `contour_area` and `contour_length`
/// of these equal those of the `CHAIN_APPROX_SIMPLE` points, which only drop collinear ones.
pub fn trace_outer_border(
    labels: &[u32],
    width: usize,
    height: usize,
    label: u32,
    start: usize,
) -> Vec<(i64, i64)> {
    // Directions as OpenCV's CV_INIT_3X3_DELTAS: 0 right, 1 up-right, 2 up, 3 up-left, 4 left,
    // 5 down-left, 6 down, 7 down-right.
    const D: [(i64, i64); 8] = [
        (1, 0),
        (1, -1),
        (0, -1),
        (-1, -1),
        (-1, 0),
        (-1, 1),
        (0, 1),
        (1, 1),
    ];
    let inside = |p: (i64, i64)| -> bool {
        p.0 >= 0
            && p.1 >= 0
            && p.0 < width as i64
            && p.1 < height as i64
            && labels[p.1 as usize * width + p.0 as usize] == label
    };
    let i0 = ((start % width) as i64, (start / width) as i64);
    let step = |p: (i64, i64), s: usize| (p.0 + D[s & 7].0, p.1 + D[s & 7].1);
    // Outer border: start searching clockwise from the left neighbour.
    let s_end = 4usize;
    let mut s = s_end;
    let mut i1;
    loop {
        s = (s + 7) & 7;
        i1 = step(i0, s);
        if inside(i1) || s == s_end {
            break;
        }
    }
    if !inside(i1) {
        return vec![i0];
    }
    let mut pts = vec![i0];
    let mut i3 = i0;
    loop {
        let mut i4;
        loop {
            s += 1;
            i4 = step(i3, s);
            if inside(i4) {
                break;
            }
        }
        s &= 7;
        if i4 == i0 && i3 == i1 {
            break;
        }
        pts.push(i4);
        i3 = i4;
        s = (s + 4) & 7;
    }
    // The loop ends on the step back into i0 from i1's predecessor; the closing point i0 is
    // already the first one.
    if pts.len() > 1 && *pts.last().unwrap() == i0 {
        pts.pop();
    }
    pts
}

/// `cv2.contourArea` (absolute shoelace area of the closed polygon).
pub fn contour_area(pts: &[(i64, i64)]) -> f64 {
    if pts.len() < 3 {
        return 0.0;
    }
    let mut a = 0.0f64;
    let mut prev = pts[pts.len() - 1];
    for &p in pts {
        a += prev.0 as f64 * p.1 as f64 - prev.1 as f64 * p.0 as f64;
        prev = p;
    }
    (a * 0.5).abs()
}

/// `cv2.arcLength(contour, closed=True)`.
pub fn contour_length(pts: &[(i64, i64)]) -> f64 {
    if pts.len() < 2 {
        return 0.0;
    }
    let mut l = 0.0f64;
    let mut prev = pts[pts.len() - 1];
    for &p in pts {
        let (dx, dy) = ((p.0 - prev.0) as f64, (p.1 - prev.1) as f64);
        l += (dx * dx + dy * dy).sqrt();
        prev = p;
    }
    l
}

/// `np.percentile(values, q)` (linear method) of the pixels of `src` where `mask` is set, from
/// their histogram. `None` without any such pixel.
pub fn percentile_u8(h: &[u64; 256], q: f64) -> Option<f64> {
    let n: u64 = h.iter().sum();
    if n == 0 {
        return None;
    }
    let kth = |k: u64| -> f64 {
        let mut c = 0u64;
        for (v, &cnt) in h.iter().enumerate() {
            c += cnt;
            if c > k {
                return v as f64;
            }
        }
        255.0
    };
    let quantile = q / 100.0;
    let virtual_index = (n - 1) as f64 * quantile;
    let prev = virtual_index.floor();
    let gamma = virtual_index - prev;
    let a = kth(prev as u64);
    let b = kth((prev as u64 + 1).min(n - 1));
    let d = b - a;
    Some(if gamma >= 0.5 {
        b - d * (1.0 - gamma)
    } else {
        a + d * gamma
    })
}

/// `cv2.createCLAHE(clip, (tiles_x, tiles_y)).apply(src)` for an 8-bit image.
pub fn clahe(
    src: &[u8],
    width: usize,
    height: usize,
    tiles_x: usize,
    tiles_y: usize,
    clip: f64,
) -> Vec<u8> {
    const HIST: usize = 256;
    // The LUTs are computed on the image extended to a multiple of the grid (BORDER_REFLECT_101
    // below and to the right) whenever either side is not one already.
    let (ew, eh) = if width % tiles_x == 0 && height % tiles_y == 0 {
        (width, height)
    } else {
        (
            width + tiles_x - width % tiles_x,
            height + tiles_y - height % tiles_y,
        )
    };
    let (tw, th) = (ew / tiles_x, eh / tiles_y);
    let ext = |x: usize, y: usize| -> u8 {
        let xx = if x < width {
            x
        } else {
            reflect101(x as isize, width)
        };
        let yy = if y < height {
            y
        } else {
            reflect101(y as isize, height)
        };
        src[yy * width + xx]
    };
    let tile_total = (tw * th) as i64;
    let clip_limit: i64 = if clip > 0.0 {
        ((clip * tile_total as f64 / HIST as f64) as i64).max(1)
    } else {
        0
    };
    let lut_scale = (HIST - 1) as f32 / tile_total as f32;
    let mut lut = vec![0u8; tiles_x * tiles_y * HIST];
    for ty in 0..tiles_y {
        for tx in 0..tiles_x {
            let mut hist = [0i64; HIST];
            for y in ty * th..(ty + 1) * th {
                for x in tx * tw..(tx + 1) * tw {
                    hist[ext(x, y) as usize] += 1;
                }
            }
            if clip_limit > 0 {
                let mut clipped = 0i64;
                for h in hist.iter_mut() {
                    if *h > clip_limit {
                        clipped += *h - clip_limit;
                        *h = clip_limit;
                    }
                }
                let batch = clipped / HIST as i64;
                let mut residual = clipped - batch * HIST as i64;
                for h in hist.iter_mut() {
                    *h += batch;
                }
                if residual != 0 {
                    let step = ((HIST as i64) / residual).max(1) as usize;
                    let mut i = 0;
                    while i < HIST && residual > 0 {
                        hist[i] += 1;
                        i += step;
                        residual -= 1;
                    }
                }
            }
            let mut sum = 0i64;
            let base = (ty * tiles_x + tx) * HIST;
            for i in 0..HIST {
                sum += hist[i];
                lut[base + i] = sat_u8_f32(sum as f32 * lut_scale);
            }
        }
    }
    let inv_tw = 1.0f32 / tw as f32;
    let inv_th = 1.0f32 / th as f32;
    let xs: Vec<(usize, usize, f32, f32)> = (0..width)
        .map(|x| {
            let txf = x as f32 * inv_tw - 0.5;
            let tx1 = txf.floor() as i64;
            let xa = txf - tx1 as f32;
            let xa1 = 1.0 - xa;
            let t1 = tx1.max(0) as usize;
            let t2 = ((tx1 + 1).min(tiles_x as i64 - 1)) as usize;
            (t1 * HIST, t2 * HIST, xa, xa1)
        })
        .collect();
    let mut out = vec![0u8; width * height];
    for y in 0..height {
        let tyf = y as f32 * inv_th - 0.5;
        let ty1 = tyf.floor() as i64;
        let ya = tyf - ty1 as f32;
        let ya1 = 1.0 - ya;
        let p1 = (ty1.max(0) as usize) * tiles_x * HIST;
        let p2 = (((ty1 + 1).min(tiles_y as i64 - 1)) as usize) * tiles_x * HIST;
        for x in 0..width {
            let v = src[y * width + x] as usize;
            let (i1, i2, xa, xa1) = xs[x];
            let res = (lut[p1 + i1 + v] as f32 * xa1 + lut[p1 + i2 + v] as f32 * xa) * ya1
                + (lut[p2 + i1 + v] as f32 * xa1 + lut[p2 + i2 + v] as f32 * xa) * ya;
            out[y * width + x] = sat_u8_f32(res);
        }
    }
    out
}

/// `cv::saturate_cast<uchar>(float)`: round half to even, clamp to 0..255.
pub fn sat_u8_f32(v: f32) -> u8 {
    let r = v.round_ties_even();
    if r.is_nan() {
        0
    } else {
        r.clamp(0.0, 255.0) as u8
    }
}

// ---------------------------------------------------------------- Telea inpainting

const KNOWN: u8 = 0;
const BAND: u8 = 1;
const INSIDE: u8 = 2;
const CHANGE: u8 = 3;

/// OpenCV's `CvPriorityQueueFloat`: smallest T first, equal T in insertion order.
struct Queue {
    heap: std::collections::BinaryHeap<std::cmp::Reverse<(OrdF32, u64, usize, usize)>>,
    seq: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, PartialOrd)]
struct OrdF32(f32);
impl Eq for OrdF32 {}
#[allow(clippy::derive_ord_xor_partial_ord)]
impl Ord for OrdF32 {
    fn cmp(&self, o: &Self) -> std::cmp::Ordering {
        self.0
            .partial_cmp(&o.0)
            .unwrap_or(std::cmp::Ordering::Equal)
    }
}

impl Queue {
    fn new() -> Queue {
        Queue {
            heap: Default::default(),
            seq: 0,
        }
    }
    fn push(&mut self, i: usize, j: usize, t: f32) {
        self.heap
            .push(std::cmp::Reverse((OrdF32(t), self.seq, i, j)));
        self.seq += 1;
    }
    fn pop(&mut self) -> Option<(usize, usize)> {
        self.heap
            .pop()
            .map(|std::cmp::Reverse((_, _, i, j))| (i, j))
    }
}

fn fm_solve(i1: usize, j1: usize, i2: usize, j2: usize, f: &[u8], t: &[f32], ec: usize) -> f32 {
    let a11 = t[i1 * ec + j1] as f64;
    let a22 = t[i2 * ec + j2] as f64;
    let m12 = a11.min(a22);
    let sol = if f[i1 * ec + j1] != INSIDE {
        if f[i2 * ec + j2] != INSIDE {
            if (a11 - a22).abs() >= 1.0 {
                1.0 + m12
            } else {
                (a11 + a22 + (2.0 - (a11 - a22) * (a11 - a22)).sqrt()) * 0.5
            }
        } else {
            1.0 + a11
        }
    } else if f[i2 * ec + j2] != INSIDE {
        1.0 + a22
    } else {
        1.0 + m12
    };
    sol as f32
}

fn fm_dist(i: usize, j: usize, f: &[u8], t: &[f32], ec: usize) -> f32 {
    fm_solve(i - 1, j, i, j - 1, f, t, ec)
        .min(fm_solve(i + 1, j, i, j - 1, f, t, ec))
        .min(fm_solve(i - 1, j, i, j + 1, f, t, ec).min(fm_solve(i + 1, j, i, j + 1, f, t, ec)))
}

const NEIGHBOURS: [(isize, isize); 4] = [(-1, 0), (0, -1), (1, 0), (0, 1)];

/// `cv2.inpaint(rgb, mask, radius, cv2.INPAINT_TELEA)` for an 8-bit, 3-channel image.
pub fn inpaint_telea(rgb: &[u8], mask: &[u8], width: usize, height: usize, radius: f64) -> Vec<u8> {
    let mut out = rgb.to_vec();
    if !mask.iter().any(|&v| v != 0) {
        return out;
    }
    let range = (radius.round_ties_even() as i64).clamp(1, 100) as isize;
    let (er, ec) = (height + 2, width + 2);
    // Masks on the image framed by one pixel.
    let mut m = vec![KNOWN; er * ec];
    for y in 0..height {
        for x in 0..width {
            if mask[y * width + x] != 0 {
                m[(y + 1) * ec + x + 1] = INSIDE;
            }
        }
    }
    let frame = |a: &mut [u8]| {
        for x in 0..ec {
            a[x] = 0;
            a[(er - 1) * ec + x] = 0;
        }
        for y in 0..er {
            a[y * ec] = 0;
            a[y * ec + ec - 1] = 0;
        }
    };
    frame(&mut m);
    let mut f = vec![KNOWN; er * ec];
    let mut t = vec![1.0e6f32; er * ec];
    // Narrow band: the mask dilated by a 3x3 cross, minus the mask.
    let dilate = |src: &[u8], rx: isize, cross: bool| -> Vec<u8> {
        let mut d = vec![0u8; er * ec];
        for y in 0..er as isize {
            for x in 0..ec as isize {
                let mut v = 0u8;
                for dy in -rx..=rx {
                    for dx in -rx..=rx {
                        if cross && dx != 0 && dy != 0 {
                            continue;
                        }
                        let (yy, xx) = (y + dy, x + dx);
                        if yy >= 0 && xx >= 0 && yy < er as isize && xx < ec as isize {
                            v = v.max(src[yy as usize * ec + xx as usize]);
                        }
                    }
                }
                d[y as usize * ec + x as usize] = v;
            }
        }
        d
    };
    let mut band = dilate(&m, 1, true);
    for (b, &v) in band.iter_mut().zip(&m) {
        *b = b.saturating_sub(v);
    }
    frame(&mut band);
    let mut heap = Queue::new();
    for i in 0..er {
        for j in 0..ec {
            if band[i * ec + j] != 0 {
                heap.push(i, j, 0.0);
            }
        }
    }
    for k in 0..er * ec {
        if band[k] != 0 {
            f[k] = BAND;
            t[k] = 0.0;
        }
        if m[k] != 0 {
            f[k] = INSIDE;
        }
    }
    // Distances outside the mask, within `range` (negated), for the level-set weight.
    let mut ring = dilate(&m, range, false);
    for (o, &v) in ring.iter_mut().zip(&m) {
        *o = o.saturating_sub(v);
    }
    let mut outq = Queue::new();
    for i in 0..er {
        for j in 0..ec {
            if band[i * ec + j] != 0 {
                outq.push(i, j, 0.0);
            }
        }
    }
    for (o, &b) in ring.iter_mut().zip(&band) {
        *o = o.saturating_sub(b);
    }
    frame(&mut ring);
    {
        let fo = &mut ring;
        while let Some((ii, jj)) = outq.pop() {
            fo[ii * ec + jj] = CHANGE;
            for (di, dj) in NEIGHBOURS {
                let (i, j) = (ii as isize + di, jj as isize + dj);
                if i <= 0 || j <= 0 || i >= er as isize || j >= ec as isize {
                    continue;
                }
                let (i, j) = (i as usize, j as usize);
                if fo[i * ec + j] == INSIDE {
                    let d = fm_dist(i, j, fo, &t, ec);
                    t[i * ec + j] = d;
                    fo[i * ec + j] = BAND;
                    outq.push(i, j, d);
                }
            }
        }
        for k in 0..er * ec {
            if fo[k] == CHANGE {
                fo[k] = KNOWN;
                t[k] = -t[k];
            }
        }
    }
    let r2 = range * range;
    let px = |o: &[u8], y: isize, x: isize, c: usize| -> f32 {
        o[(y as usize * width + x as usize) * 3 + c] as f32
    };
    while let Some((ii, jj)) = heap.pop() {
        f[ii * ec + jj] = KNOWN;
        for (di, dj) in NEIGHBOURS {
            let (i, j) = (ii as isize + di, jj as isize + dj);
            if i <= 0 || j <= 0 || i > er as isize - 1 || j > ec as isize - 1 {
                continue;
            }
            let (iu, ju) = (i as usize, j as usize);
            if f[iu * ec + ju] != INSIDE {
                continue;
            }
            let dist = fm_dist(iu, ju, &f, &t, ec);
            t[iu * ec + ju] = dist;
            let fv = |y: isize, x: isize| f[y as usize * ec + x as usize];
            let tv = |y: isize, x: isize| t[y as usize * ec + x as usize];
            // Gradient of T at (i, j) (the same for every channel).
            let gx = if fv(i, j + 1) != INSIDE {
                if fv(i, j - 1) != INSIDE {
                    (tv(i, j + 1) - tv(i, j - 1)) * 0.5
                } else {
                    tv(i, j + 1) - tv(i, j)
                }
            } else if fv(i, j - 1) != INSIDE {
                tv(i, j) - tv(i, j - 1)
            } else {
                0.0
            };
            let gy = if fv(i + 1, j) != INSIDE {
                if fv(i - 1, j) != INSIDE {
                    (tv(i + 1, j) - tv(i - 1, j)) * 0.5
                } else {
                    tv(i + 1, j) - tv(i, j)
                }
            } else if fv(i - 1, j) != INSIDE {
                tv(i, j) - tv(i - 1, j)
            } else {
                0.0
            };
            let mut ia = [0f32; 3];
            let mut jx = [0f32; 3];
            let mut jy = [0f32; 3];
            let mut s = [1.0e-20f32; 3];
            for k in i - range..=i + range {
                let km = k - 1 + (k == 1) as isize;
                let kp = k - 1 - (k == er as isize - 2) as isize;
                for l in j - range..=j + range {
                    let lm = l - 1 + (l == 1) as isize;
                    let lp = l - 1 - (l == ec as isize - 2) as isize;
                    if !(k > 0 && l > 0 && k < er as isize - 1 && l < ec as isize - 1) {
                        continue;
                    }
                    if fv(k, l) == INSIDE || (l - j) * (l - j) + (k - i) * (k - i) > r2 {
                        continue;
                    }
                    let ry = (i - k) as f32;
                    let rx = (j - l) as f32;
                    let len2 = rx * rx + ry * ry;
                    let dst = (1.0 / (len2 as f64 * (len2 as f64).sqrt())) as f32;
                    let lev = (1.0 / (1.0 + (tv(k, l) - tv(i, j)).abs() as f64)) as f32;
                    let mut dir = rx * gx + ry * gy;
                    if (dir as f64).abs() <= 0.01 {
                        dir = 0.000001;
                    }
                    let w = (dst * lev * dir).abs();
                    for c in 0..3 {
                        let gix = if fv(k, l + 1) != INSIDE {
                            if fv(k, l - 1) != INSIDE {
                                (px(&out, km, lp + 1, c) - px(&out, km, lm - 1, c)) * 2.0
                            } else {
                                px(&out, km, lp + 1, c) - px(&out, km, lm, c)
                            }
                        } else if fv(k, l - 1) != INSIDE {
                            px(&out, km, lp, c) - px(&out, km, lm - 1, c)
                        } else {
                            0.0
                        };
                        let giy = if fv(k + 1, l) != INSIDE {
                            if fv(k - 1, l) != INSIDE {
                                (px(&out, kp + 1, lm, c) - px(&out, km - 1, lm, c)) * 2.0
                            } else {
                                px(&out, kp + 1, lm, c) - px(&out, km, lm, c)
                            }
                        } else if fv(k - 1, l) != INSIDE {
                            px(&out, kp, lm, c) - px(&out, km - 1, lm, c)
                        } else {
                            0.0
                        };
                        ia[c] += w * px(&out, km, lm, c);
                        jx[c] -= w * (gix * rx);
                        jy[c] -= w * (giy * ry);
                        s[c] += w;
                    }
                }
            }
            for c in 0..3 {
                let norm = ((jx[c] * jx[c] + jy[c] * jy[c]) as f64).sqrt() as f32 + 1.0e-20;
                let sat = ia[c] / s[c] + (jx[c] + jy[c]) / norm + 0.5;
                out[((iu - 1) * width + (ju - 1)) * 3 + c] = sat_u8_f32(sat);
            }
            f[iu * ec + ju] = BAND;
            heap.push(iu, ju, dist);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rgb_to_gray_matches_opencv5() {
        // cv2.cvtColor(..., COLOR_RGB2GRAY), OpenCV 5.1.0.
        let rgb = [
            255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255, 13, 200, 77, 250, 1, 128, 3, 4, 5, 128,
            128, 129,
        ];
        assert_eq!(rgb_to_gray(&rgb), vec![76, 150, 29, 255, 130, 90, 4, 128]);
    }

    #[test]
    fn fixed_gaussian_kernels_match_opencv() {
        // Extracted from cv2.GaussianBlur (OpenCV 5.1.0) on a 255 column.
        assert_eq!(gaussian_kernel_fixed(3), vec![64, 128, 64]);
        assert_eq!(gaussian_kernel_fixed(7), vec![8, 28, 56, 72, 56, 28, 8]);
        assert_eq!(
            gaussian_kernel_fixed(9),
            vec![4, 13, 30, 51, 60, 51, 30, 13, 4]
        );
        assert_eq!(
            gaussian_kernel_fixed(13),
            vec![1, 5, 10, 19, 30, 41, 44, 41, 30, 19, 10, 5, 1]
        );
        for n in [11, 61, 151, 301] {
            assert_eq!(gaussian_kernel_fixed(n).iter().sum::<u32>(), 256);
        }
    }

    #[test]
    fn reflect101_matches_opencv() {
        assert_eq!(reflect101(-1, 5), 1);
        assert_eq!(reflect101(-2, 5), 2);
        assert_eq!(reflect101(5, 5), 3);
        assert_eq!(reflect101(6, 5), 2);
        assert_eq!(reflect101(-7, 5), 1);
    }

    #[test]
    fn percentile_is_numpys_linear_method() {
        let mut h = [0u64; 256];
        for v in [3u8, 7, 7, 10, 200] {
            h[v as usize] += 1;
        }
        // np.percentile([3, 7, 7, 10, 200], [1, 50, 99]) = [3.16, 7.0, 192.4]
        assert!((percentile_u8(&h, 1.0).unwrap() - 3.16).abs() < 1e-12);
        assert_eq!(percentile_u8(&h, 50.0).unwrap(), 7.0);
        assert!((percentile_u8(&h, 99.0).unwrap() - 192.4).abs() < 1e-9);
    }

    #[test]
    fn contour_of_a_square_and_a_diamond() {
        let (w, h) = (8, 8);
        let mut m = vec![0u8; w * h];
        for y in 2..5 {
            for x in 2..6 {
                m[y * w + x] = 255;
            }
        }
        let (labels, _) = connected_components(&m, w, h);
        let pts = trace_outer_border(&labels, w, h, 1, 2 * w + 2);
        // A 4 x 3 block: the polygon through the pixel centres is 3 x 2.
        assert_eq!(contour_area(&pts), 6.0);
        assert_eq!(contour_length(&pts), 10.0);
    }

    #[test]
    fn otsu_splits_two_levels() {
        let mut h = [0u64; 256];
        h[10] = 50;
        h[200] = 50;
        let t = otsu_threshold(&h, 100);
        assert!((10..200).contains(&(t as i32)));
    }
}
