/**
 * Unconstrained L-BFGS-B (ported from SciPy's C translation of L-BFGS-B v3.0, BSD-3-Clause),
 * plus Nelder-Mead (matching scipy.optimize.fmin) for converged non-gradient optimization.
 *
 * L-BFGS-B v3.0 attribution:
 *   Original Fortran: Ciyou Zhu, Richard H. Byrd, Jorge Nocedal, Jose Luis Morales (BSD-3-Clause).
 *   SciPy C translation & wrapper: SciPy Developers, David M. Cooke, Travis Oliphant (BSD-3-Clause).
 */

const EPSMACH = Number.EPSILON; // 2.220446049250313e-16

/**
 * Safeguarded step update (MINPACK-2 dcstep).
 * Mutates state object { stx, fx, dx, sty, fy, dy, stp, brackt }.
 */
function dcstep(s, fp, dp, stpmin, stpmax) {
  const sgnd = dp * (s.dx / Math.abs(s.dx));
  let stpf;

  if (fp > s.fx) {
    const theta = (3.0 * (s.fx - fp)) / (s.stp - s.stx) + s.dx + dp;
    const scale = Math.max(Math.abs(theta), Math.max(Math.abs(s.dx), Math.abs(dp)));
    let gamma = scale * Math.sqrt((theta / scale) ** 2 - (s.dx / scale) * (dp / scale));
    if (s.stp < s.stx) gamma = -gamma;
    const p = (gamma - s.dx) + theta;
    const q = ((gamma - s.dx) + gamma) + dp;
    const r = p / q;
    const stpc = s.stx + r * (s.stp - s.stx);
    const stpq = s.stx + ((s.dx / ((s.fx - fp) / (s.stp - s.stx) + s.dx)) / 2.0) * (s.stp - s.stx);
    stpf = Math.abs(stpc - s.stx) < Math.abs(stpq - s.stx)
      ? stpc
      : stpc + (stpq - stpc) / 2.0;
    s.brackt = true;
  } else if (sgnd < 0.0) {
    const theta = (3.0 * (s.fx - fp)) / (s.stp - s.stx) + s.dx + dp;
    const scale = Math.max(Math.abs(theta), Math.max(Math.abs(s.dx), Math.abs(dp)));
    let gamma = scale * Math.sqrt((theta / scale) ** 2 - (s.dx / scale) * (dp / scale));
    if (s.stp > s.stx) gamma = -gamma;
    const p = (gamma - dp) + theta;
    const q = ((gamma - dp) + gamma) + s.dx;
    const r = p / q;
    const stpc = s.stp + r * (s.stx - s.stp);
    const stpq = s.stp + (dp / (dp - s.dx)) * (s.stx - s.stp);
    stpf = Math.abs(stpc - s.stp) > Math.abs(stpq - s.stp) ? stpc : stpq;
    s.brackt = true;
  } else if (Math.abs(dp) < Math.abs(s.dx)) {
    const theta = (3.0 * (s.fx - fp)) / (s.stp - s.stx) + s.dx + dp;
    const scale = Math.max(Math.abs(theta), Math.max(Math.abs(s.dx), Math.abs(dp)));
    let gamma = scale * Math.sqrt(Math.max(0.0, (theta / scale) ** 2 - (s.dx / scale) * (dp / scale)));
    if (s.stp > s.stx) gamma = -gamma;
    const p = (gamma - dp) + theta;
    const q = (gamma + (s.dx - dp)) + gamma;
    const r = p / q;
    let stpc;
    if (r < 0.0 && gamma !== 0.0) {
      stpc = s.stp + r * (s.stx - s.stp);
    } else if (s.stp > s.stx) {
      stpc = stpmax;
    } else {
      stpc = stpmin;
    }
    const stpq = s.stp + (dp / (dp - s.dx)) * (s.stx - s.stp);
    if (s.brackt) {
      stpf = Math.abs(stpc - s.stp) < Math.abs(stpq - s.stp) ? stpc : stpq;
      stpf = s.stp > s.stx
        ? Math.min(s.stp + 0.66 * (s.sty - s.stp), stpf)
        : Math.max(s.stp + 0.66 * (s.sty - s.stp), stpf);
    } else {
      stpf = Math.abs(stpc - s.stp) > Math.abs(stpq - s.stp) ? stpc : stpq;
      stpf = Math.min(stpmax, stpf);
      stpf = Math.max(stpmin, stpf);
    }
  } else if (s.brackt) {
    const theta = (3.0 * (fp - s.fy)) / (s.sty - s.stp) + s.dy + dp;
    const scale = Math.max(Math.abs(theta), Math.max(Math.abs(s.dy), Math.abs(dp)));
    let gamma = scale * Math.sqrt((theta / scale) ** 2 - (s.dy / scale) * (dp / scale));
    if (s.stp > s.sty) gamma = -gamma;
    const p = (gamma - dp) + theta;
    const q = ((gamma - dp) + gamma) + s.dy;
    const r = p / q;
    stpf = s.stp + r * (s.sty - s.stp);
  } else if (s.stp > s.stx) {
    stpf = stpmax;
  } else {
    stpf = stpmin;
  }

  if (fp > s.fx) {
    s.sty = s.stp;
    s.fy = fp;
    s.dy = dp;
  } else {
    if (sgnd < 0.0) {
      s.sty = s.stx;
      s.fy = s.fx;
      s.dy = s.dx;
    }
    s.stx = s.stp;
    s.fx = fp;
    s.dx = dp;
  }
  s.stp = stpf;
}

/**
 * Moré-Thuente line search (MINPACK-2 dcsrch).
 * @param {object} ls - persistent line search state
 * @param {number} f
 * @param {number} g - directional derivative g^T d
 * @param {number} ftol
 * @param {number} gtol
 * @param {number} xtol
 * @param {number} stpmin
 * @param {number} stpmax
 * @returns {'FG' | 'CONVERGENCE' | 'WARNING' | 'ERROR'}
 */
function dcsrch(ls, f, g, ftol, gtol, xtol, stpmin, stpmax) {
  const xtrapl = 1.1;
  const xtrapu = 4.0;

  if (ls.task === 'START') {
    if (ls.stp < stpmin || ls.stp > stpmax || g >= 0.0 || ftol < 0.0 || gtol < 0.0 || xtol < 0.0 || stpmin < 0.0 || stpmax < stpmin) {
      ls.task = 'ERROR';
      return ls.task;
    }
    ls.brackt = false;
    ls.stage = 1;
    ls.finit = f;
    ls.ginit = g;
    ls.gtest = ftol * ls.ginit;
    ls.width = stpmax - stpmin;
    ls.width1 = ls.width / 0.5;
    ls.stx = 0.0;
    ls.fx = ls.finit;
    ls.gx = ls.ginit;
    ls.sty = 0.0;
    ls.fy = ls.finit;
    ls.gy = ls.ginit;
    ls.stmin = 0.0;
    ls.stmax = ls.stp + xtrapu * ls.stp;
    ls.task = 'FG';
    return ls.task;
  }

  const ftest = ls.finit + ls.stp * ls.gtest;
  if (ls.stage === 1 && f <= ftest && g >= 0.0) {
    ls.stage = 2;
  }

  if (ls.brackt && (ls.stp <= ls.stmin || ls.stp >= ls.stmax)) {
    ls.task = 'WARNING';
  }
  if (ls.brackt && (ls.stmax - ls.stmin) <= xtol * ls.stmax) {
    ls.task = 'WARNING';
  }
  if (ls.stp === stpmax && f <= ftest && g <= ls.gtest) {
    ls.task = 'WARNING';
  }
  if (ls.stp === stpmin && (f > ftest || g >= ls.gtest)) {
    ls.task = 'WARNING';
  }
  if (f <= ftest && Math.abs(g) <= gtol * (-ls.ginit)) {
    ls.task = 'CONVERGENCE';
  }
  if (ls.task === 'WARNING' || ls.task === 'CONVERGENCE') {
    return ls.task;
  }

  if (ls.stage === 1 && f <= ls.fx && f > ftest) {
    const fm = f - ls.stp * ls.gtest;
    const gm = g - ls.gtest;
    const mod = {
      stx: ls.stx,
      fx: ls.fx - ls.stx * ls.gtest,
      dx: ls.gx - ls.gtest,
      sty: ls.sty,
      fy: ls.fy - ls.sty * ls.gtest,
      dy: ls.gy - ls.gtest,
      stp: ls.stp,
      brackt: ls.brackt,
    };
    dcstep(mod, fm, gm, ls.stmin, ls.stmax);
    ls.stx = mod.stx;
    ls.sty = mod.sty;
    ls.stp = mod.stp;
    ls.brackt = mod.brackt;
    ls.fx = mod.fx + ls.stx * ls.gtest;
    ls.fy = mod.fy + ls.sty * ls.gtest;
    ls.gx = mod.dx + ls.gtest;
    ls.gy = mod.dy + ls.gtest;
  } else {
    const state = {
      stx: ls.stx,
      fx: ls.fx,
      dx: ls.gx,
      sty: ls.sty,
      fy: ls.fy,
      dy: ls.gy,
      stp: ls.stp,
      brackt: ls.brackt,
    };
    dcstep(state, f, g, ls.stmin, ls.stmax);
    ls.stx = state.stx;
    ls.fx = state.fx;
    ls.gx = state.dx;
    ls.sty = state.sty;
    ls.fy = state.fy;
    ls.gy = state.dy;
    ls.stp = state.stp;
    ls.brackt = state.brackt;
  }

  if (ls.brackt) {
    if (Math.abs(ls.sty - ls.stx) >= 0.66 * ls.width1) {
      ls.stp = ls.stx + 0.5 * (ls.sty - ls.stx);
    }
    ls.width1 = ls.width;
    ls.width = Math.abs(ls.sty - ls.stx);
  }

  if (ls.brackt) {
    ls.stmin = Math.min(ls.stx, ls.sty);
    ls.stmax = Math.max(ls.stx, ls.sty);
  } else {
    ls.stmin = ls.stp + xtrapl * (ls.stp - ls.stx);
    ls.stmax = ls.stp + xtrapu * (ls.stp - ls.stx);
  }

  ls.stp = Math.max(ls.stp, stpmin);
  ls.stp = Math.min(ls.stp, stpmax);

  if ((ls.brackt && (ls.stp <= ls.stmin || ls.stp >= ls.stmax)) ||
      (ls.brackt && (ls.stmax - ls.stmin) <= xtol * ls.stmax)) {
    ls.stp = ls.stx;
  }

  ls.task = 'FG';
  return ls.task;
}

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

function norm2(a) {
  return Math.sqrt(dot(a, a));
}

function normInf(a) {
  let m = 0;
  for (let i = 0; i < a.length; i++) {
    const v = Math.abs(a[i]);
    if (v > m) m = v;
  }
  return m;
}

/**
 * Forward-difference gradient matching SciPy's ScalarFunction / approx_derivative
 * when fmin_l_bfgs_b(..., approx_grad=True, epsilon=eps) is called.
 * Always steps forward by +eps and divides by (x_i + eps) - x_i.
 */
function evalFunAndGrad(func, x, epsilon, counter) {
  const n = x.length;
  const f0 = func(x);
  counter.nfev += 1;
  const g = new Float64Array(n);
  const xStep = Float64Array.from(x);
  for (let i = 0; i < n; i++) {
    const xi = x[i];
    const xPlus = xi + epsilon;
    const h = xPlus - xi;
    xStep[i] = xPlus;
    const f1 = func(xStep);
    counter.nfev += 1;
    xStep[i] = xi;
    g[i] = (f1 - f0) / h;
  }
  return { f: f0, g };
}

/**
 * Two-loop L-BFGS inverse Hessian-vector product d = -H_k * g.
 * Mathematically identical to L-BFGS-B's unconstrained compact representation B_k^{-1}(-g)
 * with initial Hessian scaling H_0 = (1/theta) * I where theta = (y^T y) / (y^T s).
 */
function lbfgsDirection(g, sHist, yHist, rhoHist, theta) {
  const n = g.length;
  const k = sHist.length;
  const q = Float64Array.from(g);
  const alpha = new Float64Array(k);

  for (let i = k - 1; i >= 0; i--) {
    const a = rhoHist[i] * dot(sHist[i], q);
    alpha[i] = a;
    const yi = yHist[i];
    for (let j = 0; j < n; j++) q[j] -= a * yi[j];
  }

  const r = new Float64Array(n);
  const invTheta = 1.0 / theta;
  for (let j = 0; j < n; j++) r[j] = invTheta * q[j];

  for (let i = 0; i < k; i++) {
    const beta = rhoHist[i] * dot(yHist[i], r);
    const diff = alpha[i] - beta;
    const si = sHist[i];
    for (let j = 0; j < n; j++) r[j] += si[j] * diff;
  }

  for (let j = 0; j < n; j++) r[j] = -r[j];
  return r;
}

/**
 * Unconstrained L-BFGS-B matching scipy.optimize.fmin_l_bfgs_b defaults.
 * @param {(x: Float64Array) => number} func
 * @param {ArrayLike<number>} x0
 * @param {{
 *   m?: number,
 *   factr?: number,
 *   pgtol?: number,
 *   epsilon?: number,
 *   maxfun?: number,
 *   maxiter?: number,
 *   maxls?: number,
 * }} [options]
 */
export function fminLbfgsB(func, x0, options = {}) {
  const m = options.m ?? 10;
  const factr = options.factr ?? 1e7;
  const pgtol = options.pgtol ?? 1e-5;
  const epsilon = options.epsilon ?? 0.1;
  const maxfun = options.maxfun ?? 15000;
  const maxiter = options.maxiter ?? 15000;
  const maxls = options.maxls ?? 20;

  const n = x0.length;
  const tol = factr * EPSMACH;
  const x = Float64Array.from(x0);
  const counter = { nfev: 0 };

  let { f, g } = evalFunAndGrad(func, x, epsilon, counter);
  let sbgnrm = normInf(g);
  let iter = 0;

  if (sbgnrm <= pgtol) {
    return {
      x,
      fun: f,
      grad: g,
      nit: 0,
      nfev: counter.nfev,
      status: 'CONVERGENCE',
      message: 'CONVERGENCE: NORM OF PROJECTED GRADIENT <= PGTOL',
      warnflag: 0,
    };
  }

  const sHist = [];
  const yHist = [];
  const rhoHist = [];
  let theta = 1.0;

  while (true) {
    // Search direction: -g when memory is empty, else L-BFGS two-loop
    const d = sHist.length === 0
      ? Float64Array.from(g, (v) => -v)
      : lbfgsDirection(g, sHist, yHist, rhoHist, theta);

    const dnorm = norm2(d);
    const stpmx = 1.0e10;
    const xOld = Float64Array.from(x);
    const gOld = Float64Array.from(g);
    const fold = f;

    let gd = dot(g, d);
    const gdold = gd;
    let info = 0;
    let iback = 0;
    let ifun = 0;
    let stp = iter === 0 ? Math.min(1.0 / dnorm, stpmx) : 1.0;

    if (gd >= 0.0 || !Number.isFinite(gd)) {
      info = -4;
    }

    const ls = { task: 'START', stp };
    let lsDone = info !== 0;

    while (!lsDone) {
      const lsTask = dcsrch(ls, f, gd, 1e-3, 0.9, 0.1, 0.0, stpmx);
      stp = ls.stp;

      if (lsTask === 'CONVERGENCE' || lsTask === 'WARNING') {
        lsDone = true;
      } else if (lsTask === 'ERROR') {
        info = -1;
        lsDone = true;
      } else {
        // Evaluate f, g at xOld + stp * d
        ifun += 1;
        iback = ifun - 1;
        if (iback >= maxls) {
          break;
        }
        for (let i = 0; i < n; i++) {
          x[i] = xOld[i] + stp * d[i];
        }
        const res = evalFunAndGrad(func, x, epsilon, counter);
        f = res.f;
        g = res.g;
        gd = dot(g, d);
        if (!Number.isFinite(f) || !Number.isFinite(gd)) {
          info = -4;
          lsDone = true;
        }
      }
    }

    if (info !== 0 || iback >= maxls) {
      // Restore previous iterate
      x.set(xOld);
      g = gOld;
      f = fold;

      if (sHist.length === 0) {
        return {
          x,
          fun: f,
          grad: g,
          nit: iter + 1,
          nfev: counter.nfev,
          status: 'ABNORMAL',
          message: 'ABNORMAL: line search failed with empty L-BFGS memory',
          warnflag: 2,
        };
      }
      // Refresh L-BFGS memory and restart iteration
      sHist.length = 0;
      yHist.length = 0;
      rhoHist.length = 0;
      theta = 1.0;
      continue;
    }

    iter += 1;
    sbgnrm = normInf(g);

    if (iter >= maxiter) {
      return {
        x,
        fun: f,
        grad: g,
        nit: iter,
        nfev: counter.nfev,
        status: 'STOP',
        message: 'STOP: TOTAL NO. OF ITERATIONS REACHED LIMIT',
        warnflag: 1,
      };
    }
    if (counter.nfev > maxfun) {
      return {
        x,
        fun: f,
        grad: g,
        nit: iter,
        nfev: counter.nfev,
        status: 'STOP',
        message: 'STOP: TOTAL NO. OF F,G EVALUATIONS EXCEEDS LIMIT',
        warnflag: 1,
      };
    }
    if (sbgnrm <= pgtol) {
      return {
        x,
        fun: f,
        grad: g,
        nit: iter,
        nfev: counter.nfev,
        status: 'CONVERGENCE',
        message: 'CONVERGENCE: NORM OF PROJECTED GRADIENT <= PGTOL',
        warnflag: 0,
      };
    }
    const ddum = Math.max(Math.max(Math.abs(fold), Math.abs(f)), 1.0);
    if ((fold - f) <= tol * ddum) {
      return {
        x,
        fun: f,
        grad: g,
        nit: iter,
        nfev: counter.nfev,
        status: 'CONVERGENCE',
        message: 'CONVERGENCE: RELATIVE REDUCTION OF F <= FACTR*EPSMCH',
        warnflag: 0,
      };
    }

    // L-BFGS update: s = stp * d, y = g - gOld
    const sVec = new Float64Array(n);
    const yVec = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      sVec[i] = stp * d[i];
      yVec[i] = g[i] - gOld[i];
    }
    const rr = dot(yVec, yVec);
    const dr = stp === 1.0 ? gd - gdold : (gd - gdold) * stp;
    const ddumCurv = stp === 1.0 ? -gdold : -gdold * stp;

    if (dr > EPSMACH * ddumCurv) {
      if (sHist.length >= m) {
        sHist.shift();
        yHist.shift();
        rhoHist.shift();
      }
      sHist.push(sVec);
      yHist.push(yVec);
      rhoHist.push(1.0 / dr);
      theta = rr / dr;
    }
  }
}

/**
 * Nelder-Mead simplex optimizer matching scipy.optimize.fmin defaults.
 * Provides a well-converged derivative-free alternative to PCNtoolkit's default L-BFGS-B.
 * @param {(x: Float64Array) => number} func
 * @param {ArrayLike<number>} x0
 * @param {{ xatol?: number, fatol?: number, maxiter?: number, maxfun?: number }} [options]
 */
export function fminNelderMead(func, x0, options = {}) {
  const n = x0.length;
  const xatol = options.xatol ?? 1e-4;
  const fatol = options.fatol ?? 1e-4;
  const maxiter = options.maxiter ?? n * 200;
  const maxfun = options.maxfun ?? n * 200;

  const rho = 1.0;
  const chi = 2.0;
  const psi = 0.5;
  const sigma = 0.5;
  const nonzdelt = 0.05;
  const zdelt = 0.00025;

  const sim = new Array(n + 1);
  const fsim = new Float64Array(n + 1);
  sim[0] = Float64Array.from(x0);
  fsim[0] = func(sim[0]);
  let nfev = 1;

  for (let k = 0; k < n; k++) {
    const y = Float64Array.from(x0);
    y[k] = y[k] !== 0 ? (1 + nonzdelt) * y[k] : zdelt;
    sim[k + 1] = y;
    fsim[k + 1] = func(y);
    nfev += 1;
  }

  const order = Array.from({ length: n + 1 }, (_, i) => i);
  const sortSimplex = () => {
    order.sort((a, b) => fsim[a] - fsim[b]);
    const newSim = order.map((idx) => sim[idx]);
    const newF = order.map((idx) => fsim[idx]);
    for (let i = 0; i <= n; i++) {
      sim[i] = newSim[i];
      fsim[i] = newF[i];
      order[i] = i;
    }
  };
  sortSimplex();

  let nit = 1;
  const xbar = new Float64Array(n);
  const xr = new Float64Array(n);
  const xe = new Float64Array(n);
  const xc = new Float64Array(n);

  while (nfev < maxfun && nit < maxiter) {
    let maxDx = 0;
    let maxDf = 0;
    for (let i = 1; i <= n; i++) {
      const df = Math.abs(fsim[i] - fsim[0]);
      if (df > maxDf) maxDf = df;
      for (let j = 0; j < n; j++) {
        const dx = Math.abs(sim[i][j] - sim[0][j]);
        if (dx > maxDx) maxDx = dx;
      }
    }
    if (maxDx <= xatol && maxDf <= fatol) {
      return {
        x: Float64Array.from(sim[0]),
        fun: fsim[0],
        nit,
        nfev,
        status: 'CONVERGENCE',
        message: 'CONVERGENCE: simplex converged within xatol and fatol',
        warnflag: 0,
      };
    }

    // Centroid of best n vertices
    xbar.fill(0);
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) xbar[j] += sim[i][j];
    }
    for (let j = 0; j < n; j++) xbar[j] /= n;

    // Reflection
    for (let j = 0; j < n; j++) xr[j] = (1 + rho) * xbar[j] - rho * sim[n][j];
    const fxr = func(xr);
    nfev += 1;
    let doShrink = false;

    if (fxr < fsim[0]) {
      for (let j = 0; j < n; j++) xe[j] = (1 + rho * chi) * xbar[j] - rho * chi * sim[n][j];
      const fxe = func(xe);
      nfev += 1;
      if (fxe < fxr) {
        sim[n] = Float64Array.from(xe);
        fsim[n] = fxe;
      } else {
        sim[n] = Float64Array.from(xr);
        fsim[n] = fxr;
      }
    } else if (fxr < fsim[n - 1]) {
      sim[n] = Float64Array.from(xr);
      fsim[n] = fxr;
    } else if (fxr < fsim[n]) {
      // Outside contraction
      for (let j = 0; j < n; j++) xc[j] = (1 + psi * rho) * xbar[j] - psi * rho * sim[n][j];
      const fxc = func(xc);
      nfev += 1;
      if (fxc <= fxr) {
        sim[n] = Float64Array.from(xc);
        fsim[n] = fxc;
      } else {
        doShrink = true;
      }
    } else {
      // Inside contraction
      for (let j = 0; j < n; j++) xc[j] = (1 - psi) * xbar[j] + psi * sim[n][j];
      const fxc = func(xc);
      nfev += 1;
      if (fxc < fsim[n]) {
        sim[n] = Float64Array.from(xc);
        fsim[n] = fxc;
      } else {
        doShrink = true;
      }
    }

    if (doShrink) {
      for (let i = 1; i <= n; i++) {
        const si = new Float64Array(n);
        for (let j = 0; j < n; j++) {
          si[j] = sim[0][j] + sigma * (sim[i][j] - sim[0][j]);
        }
        sim[i] = si;
        fsim[i] = func(si);
        nfev += 1;
      }
    }

    sortSimplex();
    nit += 1;
  }

  return {
    x: Float64Array.from(sim[0]),
    fun: fsim[0],
    nit,
    nfev,
    status: 'STOP',
    message: 'STOP: maximum iterations or evaluations reached',
    warnflag: 1,
  };
}
