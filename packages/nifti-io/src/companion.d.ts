export interface AlignedVolumeLike {
  dims: readonly number[];
  frames: number;
  affine: readonly (readonly number[] | Float64Array)[];
}

export interface AlignedCompanionOptions {
  allowFrames?: '3d' | 'match' | '3d-or-match';
  maxCornerErrorMm?: number;
}

export function assertAlignedCompanion(
  primary: AlignedVolumeLike,
  companion: AlignedVolumeLike,
  label?: string,
  opts?: AlignedCompanionOptions | number,
): void;

export function assertAlignedInPlaneCompanion(
  primary: AlignedVolumeLike,
  companion: AlignedVolumeLike,
  label?: string,
  opts?: { maxCornerErrorMm?: number },
): void;

export function validateIntegerLabels(data: ArrayLike<number>, label?: string, maxLabel?: number): Uint16Array;
export function parseStrictDecimal(raw: unknown, name: string): number;
