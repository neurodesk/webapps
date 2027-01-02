export function computeDataResidualSq(
  A: ArrayLike<number>,
  m: number,
  n: number,
  b: ArrayLike<number>,
  x: ArrayLike<number>,
): number;

export interface NnlsSolveResult {
  x: Float64Array;
  activeIndices: Int32Array;
  nPassive: number;
  resNormSq: number;
  seminormSq: number;
  invQuadForm: number;
  converged: boolean;
}

export function nnlsSolve(
  A: ArrayLike<number>,
  m: number,
  n: number,
  b: ArrayLike<number>,
  mu?: number,
  opts?: { maxIter?: number; tol?: number; choleskySolve?: boolean },
): NnlsSolveResult;

export function activeSetSignature(activeIndices: ArrayLike<number>, count: number): string;

export class NNLSGramWorkspace {
  readonly m: number;
  readonly n: number;
  readonly P: Int32Array;
  readonly inP: Uint8Array;
  np: number;
  readonly xp: Float64Array;
  readonly r: Float64Array;
  constructor(m: number, n: number);
  load(A: ArrayLike<number>, b: ArrayLike<number>, Gfull?: Float64Array | null): this;
  setActive(A: ArrayLike<number>, indices: ArrayLike<number>, count: number): this;
  refreshGram(A: ArrayLike<number>): this;
  invQuadForm(): number;
  activeSignature(): string;
  copySolutionInto(out: Float64Array): Float64Array;
  solve(A: ArrayLike<number>, b: ArrayLike<number>, mu: number): number;
}

export function solveNnls2Gram(
  g00: number,
  g01: number,
  g11: number,
  d0: number,
  d1: number,
  yy: number,
  bMax?: number,
): { a: number; b: number; rss: number };
