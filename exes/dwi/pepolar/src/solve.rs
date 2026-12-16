// SPDX-License-Identifier: Apache-2.0
//! Levenberg-Marquardt on the objective of one level. Each step solves the damped Gauss-Newton
//! system by preconditioned conjugate gradients, with the matrix applied, never formed.

use rayon::prelude::*;

use crate::model::{Expansion, Level, MOTION, State, dot};
use crate::spline::Cholesky;

/// When to stop.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// Accepted steps per level.
    pub steps: usize,
    /// A step that lowers the objective by less than this fraction is the last.
    pub tolerance: f64,
    pub cg_iterations: usize,
    /// Relative residual, in the preconditioner's norm.
    pub cg_tolerance: f64,
}

/// Minimises the level's objective from `state`. Returns its value before and after, and the
/// number of steps. `report` gets each accepted step and the objective after it.
pub fn minimise(
    level: &Level,
    state: &mut State,
    limits: &Limits,
    report: &mut dyn FnMut(usize, f64),
) -> Result<(f64, f64, usize), String> {
    let overlap = "The volumes do not overlap.";
    let initial = level.objective(state).ok_or(overlap)?;
    let mut objective = initial;
    let mut damping = 1e-3;
    let mut steps = 0;
    while steps < limits.steps {
        let expansion = level.expand(state);
        let system = System::new(level, &expansion);
        let mut accepted = None;
        for _ in 0..6 {
            let step = system.solve(damping, limits)?;
            let trial = moved(state, &step);
            if let Some(value) = level.objective(&trial).filter(|v| *v < objective) {
                accepted = Some((trial, value));
                damping = (damping * 0.2).max(1e-6);
                break;
            }
            damping *= 10.0;
        }
        let Some((trial, value)) = accepted else {
            break;
        };
        *state = trial;
        steps += 1;
        let decrease = (objective - value) / objective;
        objective = value;
        report(steps, objective);
        if decrease < limits.tolerance {
            break;
        }
    }
    Ok((initial, objective, steps))
}

fn moved(state: &State, step: &[f64]) -> State {
    let (field, motion) = step.split_at(state.coefficients.len());
    let mut out = state.clone();
    for (c, d) in out.coefficients.iter_mut().zip(field) {
        *c += d;
    }
    for (pose, d) in out.motion[1..].iter_mut().zip(motion.chunks_exact(MOTION)) {
        for a in 0..3 {
            pose.translation[a] += d[a];
            pose.rotation[a] += d[3 + a];
        }
    }
    out
}

/// The normal equations of a Gauss-Newton step. A vector holds the coefficients, then the
/// motion parameters.
struct System<'a> {
    level: &'a Level<'a>,
    expansion: &'a Expansion,
    diagonal: Vec<f64>,
}

impl<'a> System<'a> {
    fn new(level: &'a Level<'a>, expansion: &'a Expansion) -> Self {
        let mut diagonal = expansion.normal.diagonal(&level.basis, expansion.scale);
        for (d, b) in diagonal.iter_mut().zip(level.bending.diagonal()) {
            *d += level.lambda * b;
        }
        // A coefficient that neither the images nor the penalty determine stays where it is.
        let floor = 1e-12 * diagonal.iter().cloned().fold(0.0, f64::max);
        for d in &mut diagonal {
            *d = d.max(floor);
        }
        Self {
            level,
            expansion,
            diagonal,
        }
    }

    fn apply(&self, x: &[f64], damping: f64) -> Vec<f64> {
        let e = self.expansion;
        let (w, q) = x.split_at(self.diagonal.len());
        let mut out = vec![0.0; x.len()];
        let (top, bottom) = out.split_at_mut(w.len());
        e.normal.apply(&self.level.basis, w, e.scale, top);
        self.level.apply_penalties(w, top);
        for ((t, d), w) in top.iter_mut().zip(&self.diagonal).zip(w) {
            *t += damping * d * w;
        }
        for (column, q) in e.cross.iter().zip(q) {
            for (t, c) in top.iter_mut().zip(column) {
                *t += c * q;
            }
        }
        let by_field: Vec<f64> = e.cross.par_iter().map(|column| dot(column, w)).collect();
        let n = q.len();
        for (i, (b, f)) in bottom.iter_mut().zip(by_field).enumerate() {
            let row = &e.motion_normal[i * n..][..n];
            *b = f + dot(row, q) + damping * row[i] * q[i];
        }
        out
    }

    /// The step that minimises the damped expansion.
    fn solve(&self, damping: f64, limits: &Limits) -> Result<Vec<f64>, String> {
        let e = self.expansion;
        let n = e.motion_gradient.len();
        let mut block = e.motion_normal.clone();
        for i in 0..n {
            block[i * (n + 1)] *= 1.0 + damping;
        }
        let motion = Cholesky::new(block, n)
            .ok_or("The images do not determine the head positions; try without motion.")?;
        let precondition = |r: &[f64]| -> Vec<f64> {
            let mut z = r.to_vec();
            let (field, rest) = z.split_at_mut(self.diagonal.len());
            for (z, d) in field.iter_mut().zip(&self.diagonal) {
                *z /= d * (1.0 + damping);
            }
            motion.solve(rest);
            z
        };
        let mut x = vec![0.0; self.diagonal.len() + n];
        let mut r: Vec<f64> = e
            .gradient
            .iter()
            .chain(&e.motion_gradient)
            .map(|g| -g)
            .collect();
        let mut z = precondition(&r);
        let mut p = z.clone();
        let mut rz = dot(&r, &z);
        let target = rz * limits.cg_tolerance * limits.cg_tolerance;
        for _ in 0..limits.cg_iterations {
            if rz <= target || rz == 0.0 {
                break;
            }
            let ap = self.apply(&p, damping);
            let alpha = rz / dot(&p, &ap);
            for i in 0..x.len() {
                x[i] += alpha * p[i];
                r[i] -= alpha * ap[i];
            }
            z = precondition(&r);
            let next = dot(&r, &z);
            let beta = next / rz;
            rz = next;
            for (p, z) in p.iter_mut().zip(&z) {
                *p = z + beta * *p;
            }
        }
        Ok(x)
    }
}
