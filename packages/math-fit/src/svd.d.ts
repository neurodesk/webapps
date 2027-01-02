export const MAX_CONDITION_NUMBER: number;

export interface JacobiSvdResult {
  U: Float64Array;
  S: Float64Array;
  V: Float64Array;
  m: number;
  n: number;
  converged: boolean;
  sweeps: number;
}

export interface SvdFactor {
  n: number;
  U: Float64Array;
  S: Float64Array;
  V: Float64Array;
  conditionNumber: number;
  rank: number;
}

export interface SvdSolveResult {
  solution: Float64Array;
  conditionNumber: number;
  rank: number;
  singularValues: Float64Array;
}

export function jacobiSvd(
  aRowMajor: ArrayLike<number>,
  m: number,
  n: number,
  options?: { maxSweeps?: number; tol?: number },
): JacobiSvdResult;

export function svdSquare(
  matrix: ArrayLike<number>,
  n: number,
  maxSweeps?: number,
): { U: Float64Array; S: Float64Array; V: Float64Array; n: number };

export function factorSvd(
  matrix: ArrayLike<number>,
  n: number,
  options?: { maxConditionNumber?: number; label?: string },
): SvdFactor;

export function solveFromFactor(factor: SvdFactor, rhs: ArrayLike<number>): SvdSolveResult;
export function solveSvd(
  matrix: ArrayLike<number>,
  rhs: ArrayLike<number>,
  n: number,
  options?: { maxConditionNumber?: number; label?: string },
): SvdSolveResult;
