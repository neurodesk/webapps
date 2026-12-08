/**
 * Rigid / affine transform utilities verified against upstream HippUnfold v2.4.1
 * (`c3d_affine_tool -oitk`, `antsApplyTransforms`, `CoronalOblique_rigid.txt`).
 *
 * Conventions:
 * - All 4x4 matrices are row-major Float64Array(16).
 * - NiftyReg `reg_aladin -flo flo -ref ref -aff aff.txt` outputs `M_ras` mapping
 *   reference RAS physical coordinates -> floating RAS physical coordinates.
 * - ITK `MatrixOffsetTransformBase_double_3_3` (`c3d_affine_tool ras -oitk itk`)
 *   maps fixed LPS -> moving LPS via `M_lps = D * M_ras * D` where `D = diag(-1, -1, 1, 1)`.
 * - Composing `from-Mod_to-CITI168` (`M1`) with `CITI168 -> CoronalOblique` (`M2`)
 *   produces `M_mod_to_corobl = M1 * M2` in both RAS and ITK LPS spaces.
 */

export function mat4Identity() {
  return Float64Array.from([
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1,
  ]);
}

export function mat4Mul(a, b) {
  const out = new Float64Array(16);
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      out[r * 4 + c] =
        a[r * 4 + 0] * b[0 * 4 + c] +
        a[r * 4 + 1] * b[1 * 4 + c] +
        a[r * 4 + 2] * b[2 * 4 + c] +
        a[r * 4 + 3] * b[3 * 4 + c];
    }
  }
  return out;
}

export function mat4Invert(m) {
  const a00 = m[0], a01 = m[1], a02 = m[2], tx = m[3];
  const a10 = m[4], a11 = m[5], a12 = m[6], ty = m[7];
  const a20 = m[8], a21 = m[9], a22 = m[10], tz = m[11];

  const c00 = a11 * a22 - a12 * a21;
  const c01 = -(a10 * a22 - a12 * a20);
  const c02 = a10 * a21 - a11 * a20;
  const det = a00 * c00 + a01 * c01 + a02 * c02;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) {
    throw new Error('Affine matrix is singular and cannot be inverted.');
  }
  const invDet = 1 / det;
  const r00 = c00 * invDet;
  const r01 = (a02 * a21 - a01 * a22) * invDet;
  const r02 = (a01 * a12 - a02 * a11) * invDet;
  const r10 = c01 * invDet;
  const r11 = (a00 * a22 - a02 * a20) * invDet;
  const r12 = (a02 * a10 - a00 * a12) * invDet;
  const r20 = c02 * invDet;
  const r21 = (a01 * a20 - a00 * a21) * invDet;
  const r22 = (a00 * a11 - a01 * a10) * invDet;

  return Float64Array.from([
    r00, r01, r02, -(r00 * tx + r01 * ty + r02 * tz),
    r10, r11, r12, -(r10 * tx + r11 * ty + r12 * tz),
    r20, r21, r22, -(r20 * tx + r21 * ty + r22 * tz),
    0, 0, 0, 1,
  ]);
}

export function mat4Apply(m, p) {
  return [
    m[0] * p[0] + m[1] * p[1] + m[2] * p[2] + m[3],
    m[4] * p[0] + m[5] * p[1] + m[6] * p[2] + m[7],
    m[8] * p[0] + m[9] * p[1] + m[10] * p[2] + m[11],
  ];
}

/** Conjugate a 4x4 matrix between RAS and ITK LPS: `D * M * D` with `D = diag(-1, -1, 1, 1)`. */
export function rasToLpsAffine(m) {
  return Float64Array.from([
    m[0], m[1], -m[2], -m[3],
    m[4], m[5], -m[6], -m[7],
    -m[8], -m[9], m[10], m[11],
    0, 0, 0, 1,
  ]);
}

export const lpsToRasAffine = rasToLpsAffine;

export function parseRasAffine(text) {
  const nums = text
    .trim()
    .split(/\s+/)
    .map(Number)
    .filter((v) => Number.isFinite(v));
  if (nums.length < 16) {
    throw new Error(`Expected 16 numbers in RAS affine text, got ${nums.length}`);
  }
  return Float64Array.from(nums.slice(0, 16));
}

export function formatRasAffine(m) {
  const rows = [];
  for (let r = 0; r < 4; r++) {
    rows.push(
      [m[r * 4], m[r * 4 + 1], m[r * 4 + 2], m[r * 4 + 3]]
        .map((v) => Number(v).toPrecision(10))
        .join(' '),
    );
  }
  return rows.join('\n') + '\n';
}

export function parseItkAffineText(text) {
  const paramsMatch = text.match(/^Parameters:\s*(.+)$/m);
  if (!paramsMatch) {
    throw new Error('ITK transform file is missing Parameters line.');
  }
  const p = paramsMatch[1].trim().split(/\s+/).map(Number);
  if (p.length < 12 || p.some((v) => !Number.isFinite(v))) {
    throw new Error(`Invalid ITK Parameters count (${p.length}).`);
  }
  const fixedMatch = text.match(/^FixedParameters:\s*(.+)$/m);
  const c = fixedMatch
    ? fixedMatch[1].trim().split(/\s+/).map(Number)
    : [0, 0, 0];
  const cx = c[0] || 0;
  const cy = c[1] || 0;
  const cz = c[2] || 0;

  const tx = p[9] + cx - (p[0] * cx + p[1] * cy + p[2] * cz);
  const ty = p[10] + cy - (p[3] * cx + p[4] * cy + p[5] * cz);
  const tz = p[11] + cz - (p[6] * cx + p[7] * cy + p[8] * cz);

  return Float64Array.from([
    p[0], p[1], p[2], tx,
    p[3], p[4], p[5], ty,
    p[6], p[7], p[8], tz,
    0, 0, 0, 1,
  ]);
}

export function formatItkAffineText(lpsMat) {
  const params = [
    lpsMat[0], lpsMat[1], lpsMat[2],
    lpsMat[4], lpsMat[5], lpsMat[6],
    lpsMat[8], lpsMat[9], lpsMat[10],
    lpsMat[3], lpsMat[7], lpsMat[11],
  ].map((v) => Number(v).toPrecision(12));

  return [
    '#Insight Transform File V1.0',
    '#Transform 0',
    'Transform: MatrixOffsetTransformBase_double_3_3',
    `Parameters: ${params.join(' ')}`,
    'FixedParameters: 0 0 0',
    '',
  ].join('\n');
}

export function composeCoronalObliqueTransforms(modToTemplateRas, coronalObliqueItkText) {
  const modToTemplateItk = rasToLpsAffine(modToTemplateRas);
  const templateToCoroblItk = parseItkAffineText(coronalObliqueItkText);
  const modToCoroblItk = mat4Mul(modToTemplateItk, templateToCoroblItk);
  const modToCoroblRas = lpsToRasAffine(modToCoroblItk);
  const coroblToModItk = mat4Invert(modToCoroblItk);
  const coroblToModRas = lpsToRasAffine(coroblToModItk);

  return {
    modToTemplateItk,
    modToTemplateItkText: formatItkAffineText(modToTemplateItk),
    modToCoroblItk,
    modToCoroblItkText: formatItkAffineText(modToCoroblItk),
    modToCoroblRas,
    coroblToModItk,
    coroblToModItkText: formatItkAffineText(coroblToModItk),
    coroblToModRas,
  };
}
