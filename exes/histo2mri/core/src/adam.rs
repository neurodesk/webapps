//! `torch.optim.Adam` with its defaults (betas 0.9/0.999, eps 1e-8, no weight decay, no
//! amsgrad), single-tensor CPU implementation, in float32 with the reference's operation order:
//!
//! ```text
//! exp_avg.lerp_(grad, 1 - beta1)                       # fmadd(w, grad - m, m)
//! exp_avg_sq.mul_(beta2).addcmul_(grad, grad, value=1 - beta2)
//! denom = (exp_avg_sq.sqrt() / sqrt(1 - beta2**step)).add_(eps)
//! param.addcdiv_(exp_avg, denom, value=-lr / (1 - beta1**step))
//! ```
//!
//! The bias corrections are Python floats (float64); the tensor arithmetic is float32.

#[derive(Debug, Clone)]
pub struct Adam {
    pub lr: f64,
    pub step: u32,
    m: Vec<f32>,
    v: Vec<f32>,
}

const BETA1: f64 = 0.9;
const BETA2: f64 = 0.999;
const EPS: f64 = 1e-8;

impl Adam {
    pub fn new(lr: f64, n: usize) -> Adam {
        Adam {
            lr,
            step: 0,
            m: vec![0.0; n],
            v: vec![0.0; n],
        }
    }

    /// One step on `p` (float32 parameters) with gradient `g` (rounded to float32 first, as the
    /// reference's gradient tensors are float32).
    pub fn step(&mut self, p: &mut [f32], g: &[f32]) {
        assert_eq!(p.len(), self.m.len());
        assert_eq!(g.len(), self.m.len());
        self.step += 1;
        let step = self.step as f64;
        let bc1 = 1.0 - BETA1.powf(step);
        let bc2 = 1.0 - BETA2.powf(step);
        let step_size = self.lr / bc1;
        let bc2_sqrt = bc2.sqrt() as f32;
        let w1 = (1.0 - BETA1) as f32;
        let b2 = BETA2 as f32;
        let val2 = (1.0 - BETA2) as f32;
        let eps = EPS as f32;
        let neg_step = (-step_size) as f32;
        for i in 0..p.len() {
            let gi = g[i];
            let m = w1.mul_add(gi - self.m[i], self.m[i]);
            let v = self.v[i] * b2 + (val2 * gi) * gi;
            self.m[i] = m;
            self.v[i] = v;
            let denom = v.sqrt() / bc2_sqrt + eps;
            p[i] += (neg_step * m) / denom;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_step_is_minus_lr_sign() {
        let mut a = Adam::new(1e-2, 3);
        let mut p = [0.0f32, 1.0, -1.0];
        a.step(&mut p, &[0.5, -2.0, 1e-3]);
        assert!((p[0] + 0.01).abs() < 1e-6);
        assert!((p[1] - 1.01).abs() < 1e-6);
        assert!((p[2] + 1.01).abs() < 1e-5);
    }
}
