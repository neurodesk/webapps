import { mat4Det3, mat4Invert, mat4Multiply, mat4TransformPoint } from "./geometry.js";
import { eigenSym3x3 } from "./dti.js";

function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.min(sorted.length - 1, lo + 1);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/**
 * Compute principal longitudinal axis of a muscle ROI from PCA of its RAS voxel coordinates.
 */
function computeRoiPrincipalAxis(roiMaskVol) {
  if (!roiMaskVol) return [0, 0, 1];
  const [nx, ny, nz] = roiMaskVol.dims;
  const sliceSize = nx * ny;
  const d = roiMaskVol.data;
  const aff = roiMaskVol.affine;

  let count = 0;
  let mx = 0, my = 0, mz = 0;
  const pts = [];
  const stride = Math.max(1, Math.floor(d.length / 20000));

  for (let idx = 0; idx < d.length; idx += stride) {
    if (d[idx] <= 0.5) continue;
    const k = Math.floor(idx / sliceSize);
    const rem = idx - k * sliceSize;
    const j = Math.floor(rem / nx);
    const i = rem - j * nx;
    const [rx, ry, rz] = mat4TransformPoint(aff, i, j, k);
    pts.push(rx, ry, rz);
    mx += rx;
    my += ry;
    mz += rz;
    count++;
  }
  if (count < 3) return [0, 0, 1];
  mx /= count;
  my /= count;
  mz /= count;

  let cxx = 0, cxy = 0, cxz = 0, cyy = 0, cyz = 0, czz = 0;
  for (let p = 0; p < pts.length; p += 3) {
    const dx = pts[p] - mx;
    const dy = pts[p + 1] - my;
    const dz = pts[p + 2] - mz;
    cxx += dx * dx;
    cxy += dx * dy;
    cxz += dx * dz;
    cyy += dy * dy;
    cyz += dy * dz;
    czz += dz * dz;
  }

  const eig = eigenSym3x3(cxx, cxy, cxz, cyy, cyz, czz);
  return eig.vectors[0];
}

/**
 * Compute exact fraction of anatomical ROI voxels that fall inside `targetGrid` and satisfy `isValidAt(idx)`.
 */
function computeAnatomicalCoveragePct(anatomicalMaskVol, targetVol, isValidAt) {
  if (!anatomicalMaskVol || !targetVol) return null;
  const [anx, any, anz] = anatomicalMaskVol.dims;
  const [tnx, tny, tnz] = targetVol.dims;
  const aSlice = anx * any;
  const tSlice = tnx * tny;
  const aData = anatomicalMaskVol.data;
  const anatToTarget = mat4Multiply(mat4Invert(targetVol.affine), anatomicalMaskVol.affine);
  const m00 = anatToTarget[0], m01 = anatToTarget[1], m02 = anatToTarget[2], m03 = anatToTarget[3];
  const m10 = anatToTarget[4], m11 = anatToTarget[5], m12 = anatToTarget[6], m13 = anatToTarget[7];
  const m20 = anatToTarget[8], m21 = anatToTarget[9], m22 = anatToTarget[10], m23 = anatToTarget[11];

  let totalAnat = 0;
  let coveredAnat = 0;

  for (let k = 0; k < anz; k++) {
    const kBaseX = m02 * k + m03;
    const kBaseY = m12 * k + m13;
    const kBaseZ = m22 * k + m23;
    const kOff = k * aSlice;
    for (let j = 0; j < any; j++) {
      const jkX = m01 * j + kBaseX;
      const jkY = m11 * j + kBaseY;
      const jkZ = m21 * j + kBaseZ;
      const rowOff = kOff + j * anx;
      for (let i = 0; i < anx; i++) {
        if (aData[rowOff + i] <= 0.5) continue;
        totalAnat++;
        const ti = Math.round(m00 * i + jkX);
        const tj = Math.round(m10 * i + jkY);
        const tk = Math.round(m20 * i + jkZ);
        if (ti < 0 || ti >= tnx || tj < 0 || tj >= tny || tk < 0 || tk >= tnz) continue;
        if (isValidAt(tk * tSlice + tj * tnx + ti)) coveredAnat++;
      }
    }
  }
  return totalAnat > 0 ? (coveredAnat / totalAnat) * 100 : 0;
}

/**
 * Compute quantitative architectural, diffusion, and UTE tendon metrics for a single muscle ROI.
 */
export function computeMuscleMetrics({
  roi,
  anatomicalMaskVol = null,
  dtiRoiMaskVol = null,
  tensorResult = null,
  uteRoiMaskVol = null,
  desVol = null,
  desValidMask = null,
  tractResult = null,
}) {
  // Anatomical volume in mL (1 mL = 1000 mm^3), using |det(affine_3x3)| for exact volume under shear
  let volumeMl = null;
  let anatVoxels = 0;
  if (anatomicalMaskVol) {
    const voxelMl = Math.abs(mat4Det3(anatomicalMaskVol.affine)) / 1000;
    const d = anatomicalMaskVol.data;
    for (let i = 0; i < d.length; i++) if (d[i] > 0.5) anatVoxels++;
    volumeMl = anatVoxels * voxelMl;
  }

  // Diffusion metrics on DTI grid
  let dtiVoxels = 0;
  let validTensorVoxels = 0;
  const faVals = [];
  let faSum = 0, mdSum = 0, adSum = 0, rdSum = 0;

  if (dtiRoiMaskVol && tensorResult) {
    const m = dtiRoiMaskVol.data;
    const valid = tensorResult.validMask;
    const fa = tensorResult.fa.data;
    const md = tensorResult.md.data;
    const ad = tensorResult.ad.data;
    const rd = tensorResult.rd.data;
    for (let i = 0; i < m.length; i++) {
      if (m[i] <= 0.5) continue;
      dtiVoxels++;
      if (valid[i] > 0) {
        validTensorVoxels++;
        const f = fa[i];
        faVals.push(f);
        faSum += f;
        mdSum += md[i];
        adSum += ad[i];
        rdSum += rd[i];
      }
    }
  }
  faVals.sort((a, b) => a - b);

  const dtiCoveragePct = anatomicalMaskVol && tensorResult
    ? computeAnatomicalCoveragePct(anatomicalMaskVol, tensorResult.fa, (idx) => tensorResult.validMask[idx] > 0)
    : (dtiVoxels > 0 ? (validTensorVoxels / dtiVoxels) * 100 : 0);

  // UTE dES signal inside ROI (if UTE covers this muscle)
  let uteVoxels = 0;
  let uteValidVoxels = 0;
  let desSum = 0;
  if (uteRoiMaskVol && desVol) {
    const m = uteRoiMaskVol.data;
    const des = desVol.data;
    for (let i = 0; i < m.length; i++) {
      if (m[i] <= 0.5) continue;
      uteVoxels++;
      const ok = (!desValidMask || desValidMask[i] > 0) && Number.isFinite(des[i]);
      if (ok) {
        uteValidVoxels++;
        desSum += des[i];
      }
    }
  }

  const uteCoveragePct = anatomicalMaskVol && desVol
    ? computeAnatomicalCoveragePct(
        anatomicalMaskVol,
        desVol,
        (idx) => (!desValidMask || desValidMask[idx] > 0) && Number.isFinite(desVol.data[idx]),
      )
    : (uteVoxels > 0 ? (uteValidVoxels / uteVoxels) * 100 : 0);

  // Fiber tract metrics
  const streamlines = tractResult?.streamlines ?? [];
  const lengths = [];
  const tortuosities = [];
  let endToEndSum = 0;
  let angleSum = 0;
  const longAxis = computeRoiPrincipalAxis(anatomicalMaskVol ?? dtiRoiMaskVol);

  for (const line of streamlines) {
    const nPts = line.length / 3;
    if (nPts < 2) continue;
    let arcLen = 0;
    for (let p = 1; p < nPts; p++) {
      arcLen += Math.hypot(
        line[p * 3] - line[(p - 1) * 3],
        line[p * 3 + 1] - line[(p - 1) * 3 + 1],
        line[p * 3 + 2] - line[(p - 1) * 3 + 2],
      );
    }
    const cx = line[(nPts - 1) * 3] - line[0];
    const cy = line[(nPts - 1) * 3 + 1] - line[1];
    const cz = line[(nPts - 1) * 3 + 2] - line[2];
    const chord = Math.hypot(cx, cy, cz);
    lengths.push(arcLen);
    endToEndSum += chord;
    tortuosities.push(arcLen / Math.max(chord, 1e-6));

    if (chord > 1e-6) {
      const cosAng = Math.min(1, Math.abs((cx * longAxis[0] + cy * longAxis[1] + cz * longAxis[2]) / chord));
      angleSum += (Math.acos(cosAng) * 180) / Math.PI;
    }
  }
  lengths.sort((a, b) => a - b);
  tortuosities.sort((a, b) => a - b);

  const nTracts = lengths.length;
  const q25 = quantile(lengths, 0.25);
  const q50 = quantile(lengths, 0.5);
  const q75 = quantile(lengths, 0.75);

  return {
    code: roi.code,
    name: roi.name,
    source: roi.source,
    volumeMl,
    dtiVoxels,
    validTensorVoxels,
    dtiCoveragePct,
    meanFA: validTensorVoxels > 0 ? faSum / validTensorVoxels : null,
    medianFA: quantile(faVals, 0.5),
    meanMD: validTensorVoxels > 0 ? (mdSum / validTensorVoxels) * 1000 : null, // 10^-3 mm^2/s
    meanAD: validTensorVoxels > 0 ? (adSum / validTensorVoxels) * 1000 : null,
    meanRD: validTensorVoxels > 0 ? (rdSum / validTensorVoxels) * 1000 : null,
    tractCount: nTracts,
    attemptedSeeds: tractResult?.attempted ?? 0,
    meanLengthMm: nTracts > 0 ? lengths.reduce((a, b) => a + b, 0) / nTracts : null,
    medianLengthMm: q50,
    iqrLengthMm: q75 !== null && q25 !== null ? q75 - q25 : null,
    meanEndToEndMm: nTracts > 0 ? endToEndSum / nTracts : null,
    medianTortuosity: quantile(tortuosities, 0.5),
    pennationProxyDeg: nTracts > 0 ? angleSum / nTracts : null,
    uteCoveragePct,
    meanDes: uteValidVoxels > 0 ? desSum / uteValidVoxels : null,
    note: nTracts === 0 && tractResult ? "No tracts met FA/length criteria" : "",
  };
}

const COLUMNS = [
  ["code", "ROI"],
  ["name", "Muscle"],
  ["source", "Source"],
  ["volumeMl", "Volume_mL"],
  ["dtiCoveragePct", "DTI_Coverage_pct"],
  ["meanFA", "FA_mean"],
  ["medianFA", "FA_median"],
  ["meanMD", "MD_1e-3_mm2_s"],
  ["meanAD", "AD_1e-3_mm2_s"],
  ["meanRD", "RD_1e-3_mm2_s"],
  ["tractCount", "Tracts"],
  ["medianLengthMm", "Length_median_mm"],
  ["iqrLengthMm", "Length_IQR_mm"],
  ["medianTortuosity", "Tortuosity_median"],
  ["pennationProxyDeg", "FiberAngle_proxy_deg"],
  ["meanDes", "UTE_dES_mean"],
  ["note", "Note"],
];

function fmtCell(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : v.toFixed(4);
  return String(v);
}

export function formatMetricsTable(rows, delimiter = ",") {
  const header = COLUMNS.map(([, label]) => label).join(delimiter);
  const body = rows.map((row) =>
    COLUMNS.map(([key]) => {
      const cell = fmtCell(row[key]);
      return delimiter === "," && cell.includes(",") ? `"${cell.replaceAll('"', '""')}"` : cell;
    }).join(delimiter),
  );
  return `${[header, ...body].join("\n")}\n`;
}
