//! NumPy / PyTorch order statistics with their exact rounding.

/// `np.percentile(a, q)` (method "linear") of float32 data, as NumPy 2 computes it: the two
/// neighbours are float32, their difference is rounded to float32, the interpolation is float64.
/// Reorders `vals`.
pub fn percentile_linear_f32(vals: &mut [f32], q: f64) -> f64 {
    let n = vals.len();
    let qf = q / 100.0;
    let virt = ((n - 1) as f64) * qf;
    let (prev, next, gamma) = if virt >= (n - 1) as f64 {
        (n - 1, n - 1, virt - (n - 1) as f64)
    } else if virt < 0.0 {
        (0, 0, virt)
    } else {
        let p = virt.floor() as usize;
        (p, p + 1, virt - p as f64)
    };
    let a = nth_f32(vals, prev);
    let b = nth_f32(vals, next);
    lerp_f32(a, b, gamma)
}

/// numpy `_lerp` with float32 bounds and a float64 weight.
pub fn lerp_f32(a: f32, b: f32, t: f64) -> f64 {
    let diff = b - a; // float32
    if t >= 0.5 {
        b as f64 - (diff as f64) * (1.0 - t)
    } else {
        a as f64 + (diff as f64) * t
    }
}

/// numpy `_lerp` in float64.
pub fn lerp_f64(a: f64, b: f64, t: f64) -> f64 {
    let diff = b - a;
    if t >= 0.5 {
        b - diff * (1.0 - t)
    } else {
        a + diff * t
    }
}

/// `np.percentile` / `np.quantile` (linear) of float64 data; `q` in percent.
pub fn percentile_linear_f64(vals: &[f64], q: f64) -> f64 {
    let mut v = vals.to_vec();
    v.sort_by(|a, b| a.total_cmp(b));
    let n = v.len();
    let virt = ((n - 1) as f64) * (q / 100.0);
    if virt >= (n - 1) as f64 {
        return v[n - 1];
    }
    if virt < 0.0 {
        return v[0];
    }
    let p = virt.floor() as usize;
    lerp_f64(v[p], v[p + 1], virt - p as f64)
}

fn nth_f32(vals: &mut [f32], k: usize) -> f32 {
    let (_, v, _) = vals.select_nth_unstable_by(k, |a, b| a.total_cmp(b));
    *v
}

/// `np.median` of float64 data (mean of the two middle values for even n).
pub fn median_f64(vals: &[f64]) -> f64 {
    let mut v = vals.to_vec();
    v.sort_by(|a, b| a.total_cmp(b));
    let n = v.len();
    if n % 2 == 1 {
        v[n / 2]
    } else {
        (v[n / 2 - 1] + v[n / 2]) / 2.0
    }
}

/// `np.median` of float32 data: float32 mean of the middle two (`np.mean` in float32).
pub fn median_f32(vals: &[f32]) -> f32 {
    let mut v = vals.to_vec();
    v.sort_by(|a, b| a.total_cmp(b));
    let n = v.len();
    if n % 2 == 1 {
        v[n / 2]
    } else {
        (v[n / 2 - 1] + v[n / 2]) / 2.0
    }
}

/// `torch.median` (no dim): the lower middle element.
pub fn torch_median_f64(vals: &[f64]) -> f64 {
    let mut v = vals.to_vec();
    v.sort_by(|a, b| a.total_cmp(b));
    v[(v.len() - 1) / 2]
}

/// `np.percentile(a, q)` / `np.quantile` with a Python scalar q on float32 data: NumPy 2 keeps the
/// result float32 ("weak" q), so the interpolation itself runs in float32. `q` is a fraction.
pub fn quantile_weak_f32(vals: &[f32], q: f64) -> f32 {
    let mut v = vals.to_vec();
    v.sort_by(|a, b| a.total_cmp(b));
    let n = v.len();
    let virt = ((n - 1) as f64) * q;
    let (a, b, t) = if virt >= (n - 1) as f64 {
        (v[n - 1], v[n - 1], virt - (n - 1) as f64)
    } else if virt < 0.0 {
        (v[0], v[0], virt)
    } else {
        let p = virt.floor() as usize;
        (v[p], v[p + 1], virt - p as f64)
    };
    let diff = b - a;
    if t >= 0.5 {
        b - diff * ((1.0 - t) as f32)
    } else {
        a + diff * (t as f32)
    }
}
