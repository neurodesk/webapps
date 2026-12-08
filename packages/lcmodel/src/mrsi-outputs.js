// NIfTI-1 (.nii.gz) map export, CSV export, printable HTML report, and
// deterministic ZIP archive for multi-voxel MRSI / CSI results.
// Uses fflate (isolated from pre-install pure tests).

import { gzipSync, zipSync, strToU8 } from "fflate";
import { fileStem } from "./group.js";
import { sanitizeMetaboliteSlug } from "./mrsi.js";
import { spectrumSvg, fitSeries } from "./spectrum-plot.js";

/** Compute rotation quaternion (b, c, d) and qfac from a 4x4 RAS affine. */
function affineToQform(affine) {
  const col = (c) => [affine[0][c], affine[1][c], affine[2][c]];
  const norm = (v) => Math.hypot(v[0], v[1], v[2]) || 1;
  const pix = [norm(col(0)), norm(col(1)), norm(col(2))];
  let r0 = col(0).map((v) => v / pix[0]);
  let r1 = col(1).map((v) => v / pix[1]);
  let r2 = col(2).map((v) => v / pix[2]);
  const det = r0[0] * (r1[1] * r2[2] - r1[2] * r2[1])
    - r1[0] * (r0[1] * r2[2] - r0[2] * r2[1])
    + r2[0] * (r0[1] * r1[2] - r0[2] * r1[1]);
  let qfac = 1;
  if (det < 0) {
    qfac = -1;
    r2 = r2.map((v) => -v);
  }
  const R = [
    [r0[0], r1[0], r2[0]],
    [r0[1], r1[1], r2[1]],
    [r0[2], r1[2], r2[2]],
  ];
  let a = R[0][0] + R[1][1] + R[2][2] + 1;
  let b;
  let c;
  let d;
  if (a > 0.5) {
    a = 0.5 * Math.sqrt(a);
    b = 0.25 * (R[2][1] - R[1][2]) / a;
    c = 0.25 * (R[0][2] - R[2][0]) / a;
    d = 0.25 * (R[1][0] - R[0][1]) / a;
  } else {
    let xd = 1 + R[0][0] - (R[1][1] + R[2][2]);
    let yd = 1 + R[1][1] - (R[0][0] + R[2][2]);
    let zd = 1 + R[2][2] - (R[0][0] + R[1][1]);
    if (xd > 1) {
      b = 0.5 * Math.sqrt(xd);
      c = 0.25 * (R[0][1] + R[1][0]) / b;
      d = 0.25 * (R[0][2] + R[2][0]) / b;
      a = 0.25 * (R[2][1] - R[1][2]) / b;
    } else if (yd > 1) {
      c = 0.5 * Math.sqrt(yd);
      b = 0.25 * (R[0][1] + R[1][0]) / c;
      d = 0.25 * (R[1][2] + R[2][1]) / c;
      a = 0.25 * (R[0][2] - R[2][0]) / c;
    } else {
      d = 0.5 * Math.sqrt(Math.max(0, zd));
      b = 0.25 * (R[0][2] + R[2][0]) / d;
      c = 0.25 * (R[1][2] + R[2][1]) / d;
      a = 0.25 * (R[1][0] - R[0][1]) / d;
    }
    if (a < 0) {
      b = -b;
      c = -c;
      d = -d;
    }
  }
  return { qfac, pix, qb: b, qc: c, qd: d, qoffset: [affine[0][3], affine[1][3], affine[2][3]] };
}

/**
 * Audit max corner displacement (mm) from float64 -> float32 sform rounding
 * when exporting a NIfTI-2 MRSI grid to NIfTI-1.
 */
export function auditNifti1AffineRounding(geometry, dims) {
  const a = geometry?.affine;
  if (!a) return null;
  const f32 = (x) => Math.fround(x);
  const [nx, ny, nz] = dims;
  let maxErr = 0;
  for (const x of [0, nx - 1]) {
    for (const y of [0, ny - 1]) {
      for (const z of [0, nz - 1]) {
        const dx = (a[0][0] * x + a[0][1] * y + a[0][2] * z + a[0][3])
          - (f32(a[0][0]) * x + f32(a[0][1]) * y + f32(a[0][2]) * z + f32(a[0][3]));
        const dy = (a[1][0] * x + a[1][1] * y + a[1][2] * z + a[1][3])
          - (f32(a[1][0]) * x + f32(a[1][1]) * y + f32(a[1][2]) * z + f32(a[1][3]));
        const dz = (a[2][0] * x + a[2][1] * y + a[2][2] * z + a[2][3])
          - (f32(a[2][0]) * x + f32(a[2][1]) * y + f32(a[2][2]) * z + f32(a[2][3]));
        maxErr = Math.max(maxErr, Math.hypot(dx, dy, dz));
      }
    }
  }
  return {
    sourceNiftiVersion: geometry.sourceNiftiVersion ?? null,
    exportNiftiVersion: 1,
    maxCornerRoundingMm: Number(maxErr.toExponential(3)),
  };
}

function isOrthogonalAffine(affine) {
  const col = (c) => [affine[0][c], affine[1][c], affine[2][c]];
  const cols = [col(0), col(1), col(2)];
  const norms = cols.map((v) => Math.hypot(v[0], v[1], v[2]));
  if (norms.some((n) => !(n > 1e-12))) return false;
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  for (let i = 0; i < 3; i += 1) {
    for (let j = i + 1; j < 3; j += 1) {
      if (Math.abs(dot(cols[i], cols[j]) / (norms[i] * norms[j])) > 1e-4) return false;
    }
  }
  return true;
}

/**
 * Write an uncompressed NIfTI-1 (`n+1\0`) FLOAT32 volume preserving sform and
 * qform independently with their own codes, and avoiding rigid qform synthesis
 * from a sheared sform.
 */
export function writeNifti1Float32(values, dims, geometry, { descrip = "neurodesk-mrsi" } = {}) {
  const [nx, ny, nz] = dims;
  const count = nx * ny * nz;
  const buf = new ArrayBuffer(352 + count * 4);
  const view = new DataView(buf);
  const u8 = new Uint8Array(buf);

  view.setInt32(0, 348, true); // sizeof_hdr
  // dim[0..7]
  view.setInt16(40, 3, true);
  view.setInt16(42, nx, true);
  view.setInt16(44, ny, true);
  view.setInt16(46, nz, true);
  view.setInt16(48, 1, true);
  view.setInt16(50, 1, true);
  view.setInt16(52, 1, true);
  view.setInt16(54, 1, true);
  // datatype = 16 (FLOAT32), bitpix = 32
  view.setInt16(70, 16, true);
  view.setInt16(72, 32, true);

  const fallbackAffine = [
    [10, 0, 0, 0],
    [0, 10, 0, 0],
    [0, 0, 10, 0],
    [0, 0, 0, 1],
  ];
  const primary = geometry?.affine ?? fallbackAffine;
  const sformMat = geometry?.sform ?? (geometry?.sformCode === 0 ? null : primary);
  const sformCode = sformMat
    ? (geometry?.sformCode > 0 ? geometry.sformCode : 1)
    : 0;

  // Preserve distinct qform when supplied; only synthesize qform from an orthogonal
  // primary affine when qformCode wasn't explicitly 0. Never synthesize from sheared sform.
  let qformMat = null;
  let qformCode = 0;
  if (geometry?.qform && (geometry?.qformCode ?? 1) > 0) {
    qformMat = geometry.qform;
    qformCode = geometry.qformCode > 0 ? geometry.qformCode : 1;
  } else if (geometry?.qformCode !== 0 && isOrthogonalAffine(primary)) {
    qformMat = primary;
    qformCode = geometry?.qformCode > 0 ? geometry.qformCode : 1;
  }

  const colNorm = (m, c) => Math.hypot(m[0][c], m[1][c], m[2][c]) || 1;
  const q = qformMat ? affineToQform(qformMat) : null;
  // pixdim[0..3]
  view.setFloat32(76, q ? q.qfac : 1, true);
  view.setFloat32(80, q ? q.pix[0] : colNorm(primary, 0), true);
  view.setFloat32(84, q ? q.pix[1] : colNorm(primary, 1), true);
  view.setFloat32(88, q ? q.pix[2] : colNorm(primary, 2), true);
  // vox_offset = 352
  view.setFloat32(108, 352, true);
  // scl_slope = 1, scl_inter = 0
  view.setFloat32(112, 1, true);
  view.setFloat32(116, 0, true);
  // xyzt_units = 2 (NIFTI_UNITS_MM)
  view.setUint8(123, 2);
  // descrip (offset 148, max 80 bytes)
  const descBytes = strToU8(descrip.slice(0, 79));
  u8.set(descBytes, 148);
  // qform_code & sform_code
  view.setInt16(252, qformCode, true);
  view.setInt16(254, sformCode, true);
  if (q) {
    view.setFloat32(256, q.qb, true);
    view.setFloat32(260, q.qc, true);
    view.setFloat32(264, q.qd, true);
    view.setFloat32(268, q.qoffset[0], true);
    view.setFloat32(272, q.qoffset[1], true);
    view.setFloat32(276, q.qoffset[2], true);
  }
  // srow_x, srow_y, srow_z
  if (sformMat && sformCode > 0) {
    for (let r = 0; r < 3; r += 1) {
      for (let c = 0; c < 4; c += 1) {
        view.setFloat32(280 + 4 * (r * 4 + c), sformMat[r][c], true);
      }
    }
  }
  // magic = "n+1\0"
  u8.set([0x6e, 0x2b, 0x31, 0x00], 344);
  // Data payload (replace non-finite with NaN so viewers mask cleanly)
  for (let i = 0; i < count; i += 1) {
    const v = values[i];
    view.setFloat32(352 + i * 4, Number.isFinite(v) ? v : NaN, true);
  }
  return u8;
}

export function writeNifti1Gz(values, dims, geometry, opts) {
  return gzipSync(writeNifti1Float32(values, dims, geometry, opts), { level: 6, mtime: 0 });
}

const csvEsc = (v) => (v == null || (typeof v === "number" && !Number.isFinite(v))
  ? ""
  : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));

/** Complete per-voxel MRSI quantification CSV. */
export function mrsiVoxelsCsv(result) {
  const mets = result.metabolites ?? [];
  const hasBudget = result.voxels.some((v) => v.fit?.errorBudget);
  const header = [
    "x",
    "y",
    "z",
    "world_x_mm",
    "world_y_mm",
    "world_z_mm",
    "status",
    "mask_reason",
    "raw_snr",
    "lipid_ratio",
    "fit_snr",
    "fwhm_ppm",
    "shift_ppm",
    "phase0_deg",
    ...mets.flatMap((m) => [
      `${m}_conc_${result.unit}`,
      `${m}_sd_percent`,
      ...(result.ratioTo ? [`${m}_ratio_${result.ratioTo}`] : []),
      ...(hasBudget ? [`${m}_total_sd_percent`] : []),
    ]),
  ];
  const lines = result.voxels.map((v) => {
    const s = v.fit?.coord?.summary ?? {};
    const c = v.centerMm ?? [null, null, null];
    const rowMap = new Map((v.fit?.rows ?? []).map((r) => [r.name, r]));
    const budMap = new Map((v.fit?.errorBudget?.metabolites ?? []).map((m) => [m.name, m]));
    return [
      v.coords[0],
      v.coords[1],
      v.coords[2],
      c[0] != null ? Number(c[0].toFixed(2)) : "",
      c[1] != null ? Number(c[1].toFixed(2)) : "",
      c[2] != null ? Number(c[2].toFixed(2)) : "",
      v.status,
      v.maskReason,
      Number((v.rawSnr ?? 0).toFixed(2)),
      Number((v.lipidRatio ?? 0).toFixed(2)),
      s.snr ?? "",
      s.fwhmPpm ?? "",
      s.shiftPpm ?? "",
      s.phase0Deg ?? "",
      ...mets.flatMap((m) => {
        const r = rowMap.get(m);
        const b = budMap.get(m);
        return [
          r ? r.concentration : "",
          r ? r.sdPercent : "",
          ...(result.ratioTo ? [r?.ratio ?? ""] : []),
          ...(hasBudget ? [b?.totalSdPercent ?? ""] : []),
        ];
      }),
    ];
  });
  return `${[header, ...lines].map((r) => r.map(csvEsc).join(",")).join("\n")}\n`;
}

const escHtml = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Render a grayscale/viridian intensity heatmap SVG for one 2D slice of an MRSI map. */
export function mrsiSliceSvg(result, {
  metabolite,
  metric = "concentration",
  slice = 0,
  maxSdPercent = 20,
  cellSize = 18,
} = {}) {
  const [nx, ny] = result.dims;
  const mapEntry = result.maps?.[metabolite];
  if (!mapEntry) return "";
  const values = metric === "ratio" ? mapEntry.ratio : mapEntry.concentration;
  const sds = mapEntry.sdPercent;
  const finite = [];
  for (let y = 0; y < ny; y += 1) {
    for (let x = 0; x < nx; x += 1) {
      const idx = x + nx * (y + ny * slice);
      const val = values[idx];
      const sd = sds[idx];
      if (Number.isFinite(val) && val > 0 && (!Number.isFinite(sd) || sd <= maxSdPercent)) {
        finite.push(val);
      }
    }
  }
  finite.sort((a, b) => a - b);
  const vmax = finite.length ? finite[Math.floor((finite.length - 1) * 0.95)] || finite[finite.length - 1] : 1;
  const w = nx * cellSize + 2;
  const h = ny * cellSize + 24;
  const cells = [];
  for (let y = 0; y < ny; y += 1) {
    for (let x = 0; x < nx; x += 1) {
      const idx = x + nx * (y + ny * slice);
      const val = values[idx];
      const sd = sds[idx];
      const ok = Number.isFinite(val) && val > 0 && (!Number.isFinite(sd) || sd <= maxSdPercent);
      const norm = ok ? Math.max(0.08, Math.min(1, val / (vmax || 1))) : 0;
      const fill = ok ? `fill="currentColor" fill-opacity="${(0.12 + 0.85 * norm).toFixed(2)}"` : `fill="currentColor" fill-opacity="0.04"`;
      cells.push(`<rect x="${1 + x * cellSize}" y="${1 + y * cellSize}" width="${cellSize - 1}" height="${cellSize - 1}" ${fill}><title>(${x},${y},${slice}): ${ok ? `${val.toPrecision(4)} (%SD ${sd}%)` : "masked"}</title></rect>`);
    }
  }
  const title = metric === "ratio" && result.ratioTo ? `${metabolite} / ${result.ratioTo}` : `${metabolite} (${result.unit})`;
  return `<svg viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="${escHtml(title)} MRSI map" xmlns="http://www.w3.org/2000/svg">${cells.join("")}<text x="2" y="${h - 6}" font-size="11" fill="currentColor">${escHtml(title)} (max ${vmax.toPrecision(3)})</text></svg>`;
}

/** Build a printable self-contained HTML report for an MRSI run. */
export function buildMrsiReport(result, versions) {
  const [nx, ny, nz] = result.dims;
  const metric = !result.waterScaled && result.ratioTo ? "ratio" : "concentration";
  const topNames = ["NAA+NAAG", "Cr+PCr", "GPC+PCh", "Ins", "Glu+Gln"]
    .filter((n) => result.maps?.[n])
    .slice(0, 4);
  const mapCards = topNames.map((name) => `<figure class="map-card">${mrsiSliceSvg(result, { metabolite: name, metric, slice: Math.floor(nz / 2) })}</figure>`).join("");
  const rep = result.representativeIndex != null ? result.voxels[result.representativeIndex] : null;
  const repSvg = rep?.fit?.coord
    ? spectrumSvg({
        ppm: rep.fit.coord.ppm,
        series: fitSeries(rep.fit.coord),
        range: result.range ?? [4.0, 0.2],
        height: 300,
        ariaLabel: `Representative MRSI voxel (${rep.coords.join(", ")}) fit`,
      })
    : "";
  const rowsHtml = (result.metaboliteSummaries ?? [])
    .filter((m) => m.reliableVoxels > 0)
    .map((m) => `<tr>
      <td>${escHtml(m.name)}</td>
      <td>${m.reliableVoxels}</td>
      <td>${m.medianConcentration ?? "—"} (${m.iqrConcentration ?? "—"})</td>
      ${result.ratioTo ? `<td>${m.medianRatio ?? "—"} (${m.iqrRatio ?? "—"})</td>` : ""}
      <td>${m.medianSdPercent ?? "—"}%</td>
    </tr>`)
    .join("");
  const generated = result.generated ? `${result.generated.toISOString().slice(0, 16).replace("T", " ")} UTC` : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>MRSI Report — ${escHtml(result.name)}</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; color: #1f2421; max-width: 960px; margin: 2rem auto; padding: 0 1.2rem; line-height: 1.45; }
  h1, h2 { margin-top: 1.5rem; }
  .meta { color: #555; font-size: 0.9rem; }
  .maps { display: flex; flex-wrap: wrap; gap: 1rem; margin: 1rem 0; }
  .map-card { margin: 0; border: 1px solid #d5dad7; border-radius: 6px; padding: 0.5rem; }
  table { border-collapse: collapse; width: 100%; margin: 1rem 0; font-size: 0.9rem; }
  th, td { border-bottom: 1px solid #e1e5e3; padding: 0.4rem 0.6rem; text-align: left; }
  th { background: #f6f8f7; }
</style>
</head>
<body>
<h1>MRSI Quantification Report: ${escHtml(result.name)}</h1>
<p class="meta">Generated ${escHtml(generated)} · ${escHtml(versions?.app ?? "MR-spectroscopy")} · ${escHtml(result.method === "quest" ? (versions?.quest ?? "QUEST") : (versions?.lcmodel ?? "LCModel"))}</p>
<p>Grid: <strong>${nx} × ${ny} × ${nz}</strong> (${result.geometry?.voxelSizeMm?.map((v) => v.toFixed(1)).join(" × ") ?? "—"} mm) · Fitted <strong>${result.fittedCount}</strong> voxels (${result.failedCount} failed, ${result.maskedCount} masked) · Basis: <strong>${escHtml(result.basis?.label ?? result.basis?.id ?? "—")}</strong> · Spatial Hamming: <strong>${result.hammingApplied ? "On" : "Off"}</strong></p>
<h2>Metabolite Maps (CRLB ≤ 20%)</h2>
<div class="maps">${mapCards || "<p>No reliable metabolite maps to render.</p>"}</div>
<h2>Grid Summary (voxels with %SD ≤ 20%)</h2>
<table>
  <thead><tr><th>Metabolite</th><th>Reliable voxels</th><th>Median (IQR) [${escHtml(result.unit)}]</th>${result.ratioTo ? `<th>Median / ${escHtml(result.ratioTo)} (IQR)</th>` : ""}<th>Median %SD</th></tr></thead>
  <tbody>${rowsHtml}</tbody>
</table>
${rep ? `<h2>Representative Voxel (${rep.coords.join(", ")})</h2><p class="meta">SNR ${rep.fit.coord?.summary?.snr ?? "—"}, FWHM ${rep.fit.coord?.summary?.fwhmPpm ?? "—"} ppm, Shift ${rep.fit.coord?.summary?.shiftPpm ?? "—"} ppm</p>${repSvg}` : ""}
</body>
</html>`;
}

/** Deterministic ZIP archive with manifest, CSV, HTML report, and NIfTI-1 (.nii.gz) maps. */
export function mrsiZipArchive(result, versions) {
  const stem = fileStem(result.name);
  const files = {};
  const roundingAudit = auditNifti1AffineRounding(result.geometry, result.dims);
  const manifest = {
    schemaVersion: 1,
    name: result.name,
    format: result.format,
    method: result.method,
    dims: result.dims,
    unit: result.unit,
    ratioTo: result.ratioTo,
    waterScaled: result.waterScaled,
    hammingApplied: result.hammingApplied,
    fittedCount: result.fittedCount,
    failedCount: result.failedCount,
    maskedCount: result.maskedCount,
    basis: result.basis,
    geometry: result.geometry,
    niftiExportAudit: roundingAudit,
    metabolites: result.metaboliteSummaries,
    versions,
  };
  files[`${stem}_manifest.json`] = strToU8(JSON.stringify(manifest, null, 2));
  files[`${stem}_voxels.csv`] = strToU8(mrsiVoxelsCsv(result));
  files[`${stem}_mrsi_report.html`] = strToU8(buildMrsiReport(result, versions));
  files["maps/status_mask.nii.gz"] = writeNifti1Gz(result.qcMaps.status, result.dims, result.geometry, { descrip: "MRSI status (0=mask,1=fit,2=fail)" });
  files["maps/snr.nii.gz"] = writeNifti1Gz(result.qcMaps.snr, result.dims, result.geometry, { descrip: "MRSI fit SNR" });
  files["maps/fwhm_ppm.nii.gz"] = writeNifti1Gz(result.qcMaps.fwhmPpm, result.dims, result.geometry, { descrip: "MRSI FWHM (ppm)" });

  for (const m of result.metaboliteSummaries ?? []) {
    if (m.reliableVoxels === 0) continue;
    const entry = result.maps[m.name];
    files[`maps/${m.slug}_conc.nii.gz`] = writeNifti1Gz(entry.concentration, result.dims, result.geometry, { descrip: `${m.name} (${result.unit})` });
    files[`maps/${m.slug}_sd_percent.nii.gz`] = writeNifti1Gz(entry.sdPercent, result.dims, result.geometry, { descrip: `${m.name} %SD` });
    if (result.ratioTo) {
      files[`maps/${m.slug}_ratio.nii.gz`] = writeNifti1Gz(entry.ratio, result.dims, result.geometry, { descrip: `${m.name}/${result.ratioTo}` });
    }
  }
  return zipSync(files, { level: 6, mtime: new Date(Date.UTC(1980, 0, 1)) });
}

/** Downloadable results map for an MRSI run (parallel to `resultTexts` / `fmrsResultTexts`). */
export function mrsiResultTexts(result, versions) {
  const stem = fileStem(result.name);
  return {
    mrsiReport: {
      description: "MRSI summary report (.html)",
      name: `${stem}_mrsi_report.html`,
      type: "text/html",
      make: () => buildMrsiReport(result, versions),
    },
    mrsiVoxelsCsv: {
      description: "MRSI per-voxel table (.csv)",
      name: `${stem}_mrsi_voxels.csv`,
      type: "text/csv",
      body: mrsiVoxelsCsv(result),
      viewable: false,
    },
    mrsiMapsZip: {
      description: "MRSI NIfTI maps & report bundle (.zip)",
      name: `${stem}_mrsi_maps.zip`,
      type: "application/zip",
      binary: true,
      make: () => mrsiZipArchive(result, versions),
      viewable: false,
    },
  };
}
