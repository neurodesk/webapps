export function solveLinearSystem(
  A: ArrayLike<number>,
  b: ArrayLike<number>,
  n?: number,
  options?: { pivotTol?: number },
): Float64Array | null;

export function invertMatrix(
  A: readonly (readonly number[])[],
  options?: { pivotTol?: number },
): number[][] | null;

export interface QrFactorization {
  R: Float64Array;
  vs: Float64Array[];
  betas: Float64Array;
  m: number;
  n: number;
  ok: boolean;
  minDiag: number;
  maxDiag: number;
  condRatio: number;
}

export function factorizeQr(A: ArrayLike<number>, m: number, n: number, maxCond?: number): QrFactorization;
export function solveWithQr(qr: QrFactorization, b: ArrayLike<number>): Float64Array | null;
export function solveQrLeastSquares(
  A: ArrayLike<number>,
  b: ArrayLike<number>,
  m: number,
  n: number,
  maxCond?: number,
): { ok: boolean; x: Float64Array | null; condRatio: number };
export function solveCholesky(H: ArrayLike<number>, g: ArrayLike<number>, k: number): Float64Array | null;
export function gaussLegendre(n: number): { nodes: Float64Array; weights: Float64Array };
