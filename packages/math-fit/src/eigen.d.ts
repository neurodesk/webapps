export interface Eigen3x3Result {
  values: [number, number, number];
  vectors: [[number, number, number], [number, number, number], [number, number, number]];
  matrixV: [[number, number, number], [number, number, number], [number, number, number]];
}

export function eigenSym3x3(symMatrix: readonly (readonly number[])[]): Eigen3x3Result;
export function eigenSym3x3(
  dxx: number,
  dyy: number,
  dzz: number,
  dxy: number,
  dxz: number,
  dyz: number,
): Eigen3x3Result;

export function eigenSymNxN(
  symMatrix: readonly (readonly number[])[],
  options?: { maxSweeps?: number; tol?: number },
): { values: number[]; vectors: number[][] };
