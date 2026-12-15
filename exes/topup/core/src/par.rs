// Rust port of FSL topup. Thread helpers (new code, no FSL counterpart).
// Distributed under the FSL licence, solely for non-commercial use; see LICENCE.FSL.
//
// Every helper hands each output element to exactly one task and keeps the order of every sum
// fixed, so results are bit-identical for any number of threads.

#[cfg(feature = "parallel")]
use rayon::prelude::*;

/// Runs `f(chunk_index, chunk)` over consecutive chunks of `data`.
pub fn for_chunks<T: Send, F>(data: &mut [T], chunk: usize, f: F)
where
    F: Fn(usize, &mut [T]) + Sync + Send,
{
    let chunk = chunk.max(1);
    #[cfg(feature = "parallel")]
    data.par_chunks_mut(chunk).enumerate().for_each(|(i, c)| f(i, c));
    #[cfg(not(feature = "parallel"))]
    data.chunks_mut(chunk).enumerate().for_each(|(i, c)| f(i, c));
}

/// Returns `[f(0), f(1), ..., f(n-1)]`.
pub fn map<R: Send, F>(n: usize, f: F) -> Vec<R>
where
    F: Fn(usize) -> R + Sync + Send,
{
    #[cfg(feature = "parallel")]
    return (0..n).into_par_iter().map(f).collect();
    #[cfg(not(feature = "parallel"))]
    return (0..n).map(f).collect();
}

/// Sum of `f(i)` for i in 0..n, accumulated in fixed blocks and then in block order.
pub fn sum<F>(n: usize, f: F) -> f64
where
    F: Fn(usize) -> f64 + Sync + Send,
{
    const BLOCK: usize = 4096;
    let nb = n.div_ceil(BLOCK);
    let parts = map(nb, |b| {
        let mut s = 0.0;
        for i in b * BLOCK..((b + 1) * BLOCK).min(n) {
            s += f(i);
        }
        s
    });
    parts.iter().sum()
}

/// Dot product with the fixed-block order of [`sum`].
pub fn dot(a: &[f64], b: &[f64]) -> f64 {
    sum(a.len(), |i| a[i] * b[i])
}
