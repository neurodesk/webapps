export interface BoundedLMOptions {
  maxIter?: number;
  ftol?: number;
  xtol?: number;
  gtol?: number;
  lambda0?: number;
}

export interface BoundedLMResult {
  params: Float64Array;
  cost: number;
  rmse: number;
  iterations: number;
  converged: boolean;
  hitBound: boolean;
}

export function solveBoundedLM(
  evalResJac: (p: Float64Array, rOut: Float64Array, JOut: Float64Array) => void,
  m: number,
  p0: ArrayLike<number>,
  lb: ArrayLike<number>,
  ub: ArrayLike<number>,
  opts?: BoundedLMOptions,
): BoundedLMResult;
