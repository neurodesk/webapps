import { mat4Invert, mat4Multiply } from "./geometry.js";

/**
 * Parse an ITK MATLAB-v4 (.mat) 3D affine transform (exported by 3D Slicer / ANTs),
 * an ITK text transform (.tfm), or a 4x4 RAS matrix text file.
 *
 * Returns a forward RAS 4x4 transform matching manual_transformation.m:
 *   T_lps = [[A, c + t - A*c], [0, 0, 0, 1]]
 *   F = diag(-1, -1, 1, 1)
 *   T_ras_forward = inv(F * T_lps * F)
 */

const FLIP_LPS_RAS = new Float64Array([
  -1, 0, 0, 0,
  0, -1, 0, 0,
  0, 0, 1, 0,
  0, 0, 0, 1,
]);

export function itkLpsParamsToRasForward(params12, fixed3 = [0, 0, 0]) {
  if (!params12 || params12.length < 12) {
    throw new Error("ITK affine transform requires 12 parameters.");
  }
  for (let i = 0; i < 12; i++) {
    if (!Number.isFinite(params12[i])) throw new Error("Transform contains non-finite parameters.");
  }
  for (let i = 0; i < 3; i++) {
    if (!Number.isFinite(fixed3[i])) throw new Error("Transform contains non-finite fixed center.");
  }

  const a00 = params12[0], a01 = params12[1], a02 = params12[2];
  const a10 = params12[3], a11 = params12[4], a12 = params12[5];
  const a20 = params12[6], a21 = params12[7], a22 = params12[8];
  const tx = params12[9], ty = params12[10], tz = params12[11];
  const cx = fixed3[0], cy = fixed3[1], cz = fixed3[2];

  const ox = cx + tx - (a00 * cx + a01 * cy + a02 * cz);
  const oy = cy + ty - (a10 * cx + a11 * cy + a12 * cz);
  const oz = cz + tz - (a20 * cx + a21 * cy + a22 * cz);

  const tLps = new Float64Array([
    a00, a01, a02, ox,
    a10, a11, a12, oy,
    a20, a21, a22, oz,
    0, 0, 0, 1,
  ]);

  const tRasInverse = mat4Multiply(FLIP_LPS_RAS, mat4Multiply(tLps, FLIP_LPS_RAS));
  return mat4Invert(tRasInverse);
}

function parseMatlabV4(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const vars = {};
  let offset = 0;

  while (offset + 20 <= bytes.byteLength) {
    const typeLE = view.getInt32(offset, true);
    const typeBE = view.getInt32(offset, false);
    const littleEndian = typeLE >= 0 && typeLE < 10000;
    const type = littleEndian ? typeLE : typeBE;
    const mrows = view.getInt32(offset + 4, littleEndian);
    const ncols = view.getInt32(offset + 8, littleEndian);
    const imagf = view.getInt32(offset + 12, littleEndian);
    const namlen = view.getInt32(offset + 16, littleEndian);

    if (mrows < 0 || ncols < 0 || namlen <= 0 || namlen > 256 || offset + 20 + namlen > bytes.byteLength) {
      break;
    }

    const nameBytes = bytes.subarray(offset + 20, offset + 20 + namlen - 1);
    const name = new TextDecoder().decode(nameBytes).replace(/\0+$/, "");
    offset += 20 + namlen;

    const precision = Math.floor((type % 100) / 10);
    const elemSizes = { 0: 8, 1: 4, 2: 4, 3: 2, 4: 2, 5: 1 };
    const elemSize = elemSizes[precision];
    if (!elemSize) throw new Error(`Unsupported MATLAB v4 data precision code ${precision} for ${name}.`);

    const count = mrows * ncols;
    const byteLen = count * elemSize * (imagf ? 2 : 1);
    if (offset + byteLen > bytes.byteLength) {
      throw new Error(`Truncated MATLAB v4 variable ${name}.`);
    }

    const values = new Float64Array(count);
    for (let i = 0; i < count; i++) {
      const p = offset + i * elemSize;
      switch (precision) {
        case 0: values[i] = view.getFloat64(p, littleEndian); break;
        case 1: values[i] = view.getFloat32(p, littleEndian); break;
        case 2: values[i] = view.getInt32(p, littleEndian); break;
        case 3: values[i] = view.getInt16(p, littleEndian); break;
        case 4: values[i] = view.getUint16(p, littleEndian); break;
        case 5: values[i] = view.getUint8(p); break;
      }
    }
    vars[name] = values;
    offset += byteLen;
  }

  return vars;
}

/**
 * Parse a Slicer ITK .mat, .tfm, or 4x4 RAS text matrix into a forward RAS 4x4 affine.
 */
export function parseSlicerTransform(input, filename = "") {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const lower = filename.toLowerCase();

  // Check if ASCII text (ITK .tfm or 4x4 matrix)
  let looksAscii = true;
  const checkLen = Math.min(bytes.length, 64);
  for (let i = 0; i < checkLen; i++) {
    const b = bytes[i];
    if (b === 0 || (b < 9) || (b > 13 && b < 32)) {
      looksAscii = false;
      break;
    }
  }

  if (looksAscii) {
    const text = new TextDecoder().decode(bytes).trim();
    if (/Parameters\s*:/i.test(text)) {
      const paramMatch = text.match(/Parameters\s*:\s*([^\n\r]+)/i);
      const fixedMatch = text.match(/FixedParameters\s*:\s*([^\n\r]+)/i);
      const params = paramMatch ? paramMatch[1].trim().split(/\s+/).map(Number) : [];
      const fixed = fixedMatch ? fixedMatch[1].trim().split(/\s+/).map(Number) : [0, 0, 0];
      return {
        format: "itk-tfm",
        forwardRas: itkLpsParamsToRasForward(params, fixed),
      };
    }
    const nums = text.split(/\s+/).filter(Boolean).map(Number);
    if (nums.length === 16 && nums.every(Number.isFinite)) {
      // Greedy outputs fixed->moving RAS; invert if named greedy, else treat as 4x4 RAS forward
      const mat = Float64Array.from(nums);
      return {
        format: lower.includes("greedy") ? "greedy-ras" : "ras-matrix",
        forwardRas: lower.includes("greedy") ? mat4Invert(mat) : mat,
      };
    }
  }

  // Binary MATLAB v4 (ITK / 3D Slicer default .mat export)
  const vars = parseMatlabV4(bytes);
  const paramKey = Object.keys(vars).find((k) =>
    /^(AffineTransform|MatrixOffsetTransformBase)_(double|float)_3_3$/.test(k),
  );
  if (!paramKey) {
    throw new Error("Could not find a 3D ITK AffineTransform in this .mat file.");
  }
  const fixed = vars.fixed ?? vars.FixedParameters ?? new Float64Array([0, 0, 0]);
  return {
    format: "itk-mat-v4",
    transformName: paramKey,
    forwardRas: itkLpsParamsToRasForward(vars[paramKey], fixed),
  };
}

/**
 * Parse a Greedy fixed->moving RAS 4x4 text matrix into a forward moving->fixed RAS 4x4 affine.
 */
export function parseGreedyMatrixToForwardRas(matrixText) {
  const nums = String(matrixText).trim().split(/\s+/).filter(Boolean).map(Number);
  if (nums.length !== 16 || nums.some((n) => !Number.isFinite(n))) {
    throw new Error("Invalid 4x4 Greedy registration matrix.");
  }
  const fixedToMoving = Float64Array.from(nums);
  return mat4Invert(fixedToMoving);
}
