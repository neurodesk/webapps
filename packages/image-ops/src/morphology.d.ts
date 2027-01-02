export function erodeMask3D<T extends ArrayBufferView & ArrayLike<number> = Uint8Array>(
  mask: T,
  dims: readonly number[],
  OutputCtor?: new (length: number) => T,
  options?: { borderOutside?: boolean },
): T;
export function dilateMask3D<T extends ArrayBufferView & ArrayLike<number> = Uint8Array>(
  mask: T,
  dims: readonly number[],
  iterations?: number,
  OutputCtor?: new (length: number) => T,
): T;
export function fillHoles3D<T extends ArrayBufferView & ArrayLike<number> = Uint8Array>(
  mask: T,
  dims: readonly number[],
  OutputCtor?: new (length: number) => T,
): T;
export function robustMask<T extends ArrayBufferView & ArrayLike<number> = Uint8Array>(
  mask: T,
  dims: readonly number[],
  options?: { dilations?: number; erosions?: number; fillHoles?: boolean },
): T;
export function modifyBinaryMask(
  mask: ArrayLike<number>,
  dims: readonly number[],
  shape?: 'sphere' | 'cube' | 'cross' | 'None',
  size?: number,
  operation?: 'dilate' | 'erode',
): Uint8Array;
