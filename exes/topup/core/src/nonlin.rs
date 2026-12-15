// Rust port of FSL topup. Translated from miscmaths/nonlin.cpp (levmar, sccngr, NonlinParam) of
// FSL 6.0.7.20, by Jesper Andersson, FMRIB Image Analysis Group. Copyright (C) 2007 University of
// Oxford.
// Distributed under the FSL licence, solely for non-commercial use; see LICENCE.FSL.

use crate::cost::TopupCF;
use crate::par;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Method {
    /// Levenberg-Marquardt with a Jacobi-preconditioned CG equation solver.
    Lm,
    /// Møller's scaled conjugate gradient.
    Scg,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    MaxIter,
    CfConv,
    LambdaConv,
    GradConv,
}

const CFTOL: f64 = 1.0e-8;
const GTOL: f64 = 1.0e-8;
const LTOL: f64 = 1.0e20;
const EPS: f64 = 2.0e-16;

/// `NonlinParam::NextIter`: counts an iteration only when `success`.
struct Iter {
    n: usize,
    max: usize,
}

impl Iter {
    fn next(&mut self, success: bool) -> bool {
        if success {
            let stop = self.n >= self.max;
            self.n += 1;
            !stop
        } else {
            true
        }
    }
}

fn zero_cf_diff_conv(cfo: f64, cfn: f64) -> bool {
    2.0 * (cfo - cfn).abs() <= CFTOL * (cfo.abs() + cfn.abs() + EPS)
}

fn zero_grad_conv(par: &[f64], grad: &[f64], cf: f64) -> bool {
    let mut test: f64 = 0.0;
    for (p, g) in par.iter().zip(grad) {
        test = test.max(g.abs() * p.abs().max(1.0));
    }
    test / cf.max(1.0) < GTOL
}

/// Minimises `cf` from `par`; returns the final parameters and status.
pub fn minimise(cf: &mut TopupCF, method: Method, par: Vec<f64>, maxiter: usize, solver_tol: f64, solver_maxiter: usize) -> (Vec<f64>, Status) {
    match method {
        Method::Lm => levmar(cf, par, maxiter, solver_tol, solver_maxiter),
        Method::Scg => sccngr(cf, par, maxiter),
    }
}

fn levmar(cfo: &mut TopupCF, mut par: Vec<f64>, maxiter: usize, tol: f64, cgmax: usize) -> (Vec<f64>, Status) {
    let mut cf = cfo.cf(&par);
    let mut success = true;
    let mut olambda = 0.0;
    let mut lambda = 0.1;
    let mut g = Vec::new();
    let mut h = None;
    let mut it = Iter { n: 0, max: maxiter };
    while it.next(success) {
        if success {
            g = cfo.grad(&par);
            h = Some(cfo.hess(&par));
        }
        let hm = h.as_mut().unwrap();
        let f = (1.0 + lambda) / (1.0 + olambda);
        for i in 0..hm.npar() {
            hm.scale_diag(i, f);
        }
        let step: Vec<f64> = hm.solve(&g, tol, cgmax).iter().map(|v| -v).collect();
        let trial: Vec<f64> = par.iter().zip(&step).map(|(p, s)| p + s).collect();
        let ncf = cfo.cf(&trial);
        success = ncf < cf;
        if success {
            olambda = 0.0;
            par = trial;
            lambda /= 10.0;
            if zero_cf_diff_conv(cf, ncf) {
                return (par, Status::CfConv);
            }
            cf = ncf;
        } else {
            olambda = lambda;
            lambda *= 10.0;
            if lambda > LTOL {
                return (par, Status::LambdaConv);
            }
        }
    }
    (par, Status::MaxIter)
}

fn axpy(a: f64, x: &[f64], y: &[f64]) -> Vec<f64> {
    y.iter().zip(x).map(|(y, x)| y + a * x).collect()
}

fn sccngr(cfo: &mut TopupCF, mut par: Vec<f64>, maxiter: usize) -> (Vec<f64>, Status) {
    let npar = par.len();
    let mut cf = cfo.cf(&par);
    let sigma = 1.0e-2;
    let mut lambda = 0.1;
    let mut lambda_bar = 0.0;
    let mut r: Vec<f64> = cfo.grad(&par).iter().map(|v| -v).collect();
    let mut p = r.clone();
    let mut success = true;
    let mut delta = 0.0;
    let mut s = vec![0.0; npar];
    let mut it = Iter { n: 0, max: maxiter };
    while it.next(true) {
        let p2 = par::dot(&p, &p);
        if success {
            let sigma_k = sigma / p2.sqrt();
            let gp = cfo.grad(&axpy(sigma_k, &p, &par));
            s = gp.iter().zip(&r).map(|(g, r)| (g + r) / sigma_k).collect();
            delta = par::dot(&p, &s);
        }
        let dl = lambda - lambda_bar;
        for (sv, pv) in s.iter_mut().zip(&p) {
            *sv += dl * pv;
        }
        delta += dl * p2;
        if delta <= 0.0 {
            let a = lambda - 2.0 * (delta / p2);
            for (sv, pv) in s.iter_mut().zip(&p) {
                *sv += a * pv;
            }
            lambda_bar = 2.0 * (lambda - delta / p2);
            delta = lambda * p2 - delta;
            lambda = lambda_bar;
        }
        let mu = par::dot(&p, &r);
        let alpha = mu / delta;
        let trial = axpy(alpha, &p, &par);
        let tmp_cf = cfo.cf(&trial);
        let big_delta = 2.0 * delta * (cf - tmp_cf) / (mu * mu);
        if big_delta >= 0.0 {
            cf = tmp_cf;
            par = trial;
            lambda_bar = 0.0;
            success = true;
            if it.n % npar == 0 {
                r = cfo.grad(&par).iter().map(|v| -v).collect();
                p = r.clone();
            } else {
                let oldr = std::mem::take(&mut r);
                r = cfo.grad(&par).iter().map(|v| -v).collect();
                let beta = (par::dot(&r, &r) - par::dot(&oldr, &r)) / mu;
                p = axpy(beta, &p, &r);
            }
            if big_delta > 0.75 {
                lambda /= 2.0;
            }
        } else {
            lambda_bar = lambda;
            success = false;
        }
        if big_delta < 0.25 {
            lambda *= 4.0;
        }
        if zero_grad_conv(&par, &r, cf) {
            return (par, Status::GradConv);
        }
    }
    (par, Status::MaxIter)
}
