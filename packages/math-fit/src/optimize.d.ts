export function bracketRootMonotonic(
  f: (x: number) => number,
  a0: number,
  step0: number,
  options?: { dilate?: number; mono?: 1 | -1; maxiters?: number },
): { a: number; b: number; fa: number; fb: number };

export function brentRoot(
  f: (x: number) => number,
  x0: number,
  x1: number,
  fx0: number,
  fx1: number,
  options?: { xatol?: number; xrtol?: number; ftol?: number; maxiters?: number },
): { x: number; fx: number };

export function brentMinimize(
  f: (x: number) => number,
  x1: number,
  x2: number,
  options?: { xrtol?: number; xatol?: number; maxiters?: number },
): { x: number; y: number; lo: number; hi: number };

export function goldenSectionMinimize(
  f: (x: number) => number,
  a: number,
  b: number,
  options?: { tol?: number; maxIter?: number },
): { x: number; y: number; lo: number; hi: number };
