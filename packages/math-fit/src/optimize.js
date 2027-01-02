// 1D root-finding and scalar minimization: monotonic root bracketing, Brent root-finding,
// Brent parabolic/golden minimization, and golden-section search.

const SQRT_EPS = Math.sqrt(Number.EPSILON);
const PHI = 0.5 * (1 + Math.sqrt(5));
const BRENT_ALPHA = 2 - PHI; // (3 - sqrt(5)) / 2 ≈ 0.3819660112501051

export function bracketRootMonotonic(f, a0, step0, { dilate = 1.5, mono = 1, maxiters = 6 } = {}) {
  let a = a0;
  let fa = f(a);
  if (!Number.isFinite(fa)) return { a, b: a, fa: Number.NaN, fb: Number.NaN };
  if (fa === 0) return { a, b: a, fa, fb: fa };
  const sgnDelta = Math.sign(mono) * Math.sign(fa);
  let delta = step0;
  let b = a - sgnDelta * delta;
  let fb = f(b);
  if (!Number.isFinite(fb)) return { a, b: a, fa, fb: fa };
  if (fb === 0) return { a: b, b, fa: fb, fb };
  delta *= dilate;
  let cnt = 0;
  while (fa * fb > 0 && cnt < maxiters) {
    a = b;
    fa = fb;
    b = a - sgnDelta * delta;
    fb = f(b);
    if (!Number.isFinite(fb)) return { a, b: a, fa, fb: fa };
    if (fb === 0) return { a: b, b, fa: fb, fb };
    delta *= dilate;
    cnt += 1;
  }
  return a < b ? { a, b, fa, fb } : { a: b, b: a, fa: fb, fb: fa };
}

function secantStep(a, b, fa, fb) {
  return a - (fa * (b - a)) / (fb - fa);
}

function inverseQuadraticStep(a, b, c, fa, fb, fc) {
  let s = 0;
  s += (a * fb * fc) / ((fa - fb) * (fa - fc));
  s += (b * fa * fc) / ((fb - fa) * (fb - fc));
  s += (c * fa * fb) / ((fc - fa) * (fc - fb));
  return s;
}

export function brentRoot(f, x0, x1, fx0, fx1, { xatol = 0, xrtol = 0, ftol = 0, maxiters = 100 } = {}) {
  if (fx0 === 0) return { x: x0, fx: fx0 };
  if (fx1 === 0) return { x: x1, fx: fx1 };
  let a = x0;
  let b = x1;
  let fa = fx0;
  let fb = fx1;
  if (Math.abs(fa) < Math.abs(fb)) {
    [a, b] = [b, a];
    [fa, fb] = [fb, fa];
  }
  let c = x0;
  let d = x0;
  let fc = fx0;
  let mflag = true;

  for (let iter = 0; iter < maxiters; iter += 1) {
    if (Math.abs(b - a) <= 2 * (xatol + xrtol * Math.abs(b))) {
      return { x: b, fx: fb };
    }

    let s = inverseQuadraticStep(a, b, c, fa, fb, fc);
    if (!Number.isFinite(s)) s = secantStep(a, b, fa, fb);

    let u = (3 * a + b) / 4;
    let v = b;
    if (u > v) [u, v] = [v, u];

    const tol = Math.max(xatol, xrtol * Math.max(Math.abs(b), Math.abs(c), Math.abs(d)));
    if (
      !(u < s && s < v)
      || (mflag && Math.abs(s - b) >= Math.abs(b - c) / 2)
      || (!mflag && Math.abs(s - b) >= Math.abs(b - c) / 2)
      || (mflag && Math.abs(b - c) <= tol)
      || (!mflag && Math.abs(c - d) <= tol)
    ) {
      s = 0.5 * (a + b);
      mflag = true;
    } else {
      mflag = false;
    }

    const fs = f(s);
    if (fs === 0) return { x: s, fx: fs };
    if (!Number.isFinite(fs)) return { x: b, fx: fb };
    if (Math.abs(fs) <= ftol) return { x: s, fx: fs };

    d = c;
    c = b;
    fc = fb;
    if (Math.sign(fa) * Math.sign(fs) < 0) {
      b = s;
      fb = fs;
    } else {
      a = s;
      fa = fs;
    }
    if (Math.abs(fa) < Math.abs(fb)) {
      [a, b] = [b, a];
      [fa, fb] = [fb, fa];
    }
  }
  return { x: b, fx: fb };
}

export function brentMinimize(f, x1In, x2In, { xrtol = SQRT_EPS, xatol = SQRT_EPS, maxiters = 100 } = {}) {
  let x1 = x1In;
  let x2 = x2In;
  let x = x1 + BRENT_ALPHA * (x2 - x1);
  let y = f(x);

  let dxOld = 0;
  let dx = 0;
  let xOlder = x;
  let xOld = x;
  let yOlder = y;
  let yOld = y;

  let iter = 0;
  while (iter < maxiters) {
    let p = 0;
    let q = 0;
    const xm = 0.5 * (x2 + x1);
    const dxTol = xatol + xrtol * Math.abs(x);
    if (Math.abs(x - xm) + 0.5 * (x2 - x1) <= 2 * dxTol) break;
    iter += 1;

    if (Math.abs(dxOld) > dxTol) {
      const r = (x - xOld) * (y - yOlder);
      q = (x - xOlder) * (y - yOld);
      p = (x - xOlder) * q - (x - xOld) * r;
      q = 2 * (q - r);
      if (q > 0) p = -p;
      else q = -q;
    }

    if (Math.abs(p) < Math.abs(0.5 * q * dxOld) && p < q * (x2 - x) && p < q * (x - x1)) {
      dxOld = dx;
      dx = p / q;
      const xTmp = x + dx;
      if (xTmp - x1 < 2 * dxTol || x2 - xTmp < 2 * dxTol) {
        dx = x < xm ? dxTol : -dxTol;
      }
    } else {
      dxOld = x < xm ? x2 - x : x1 - x;
      dx = BRENT_ALPHA * dxOld;
    }

    const xNew = Math.abs(dx) >= dxTol ? x + dx : x + (dx > 0 ? dxTol : -dxTol);
    const yNew = f(xNew);

    if (yNew < y) {
      if (xNew < x) x2 = x;
      else x1 = x;
      xOlder = xOld;
      xOld = x;
      x = xNew;
      yOlder = yOld;
      yOld = y;
      y = yNew;
    } else {
      if (xNew < x) x1 = xNew;
      else x2 = xNew;
      if (yNew <= yOld || xOld === x) {
        xOlder = xOld;
        xOld = xNew;
        yOlder = yOld;
        yOld = yNew;
      } else if (yNew <= yOlder || xOlder === x || xOlder === xOld) {
        xOlder = xNew;
        yOlder = yNew;
      }
    }
  }

  return { x, y, lo: x1, hi: x2 };
}

export function goldenSectionMinimize(f, aIn, bIn, { tol = 1e-9, maxIter = 100 } = {}) {
  let a = aIn;
  let b = bIn;
  let c = b - (b - a) / PHI;
  let d = a + (b - a) / PHI;
  let fc = f(c);
  let fd = f(d);
  for (let iter = 0; iter < maxIter && Math.abs(b - a) > tol; iter += 1) {
    if (fc < fd) {
      b = d;
      d = c;
      fd = fc;
      c = b - (b - a) / PHI;
      fc = f(c);
    } else {
      a = c;
      c = d;
      fc = fd;
      d = a + (b - a) / PHI;
      fd = f(d);
    }
  }
  const x = 0.5 * (a + b);
  return { x, y: f(x), lo: a, hi: b };
}
