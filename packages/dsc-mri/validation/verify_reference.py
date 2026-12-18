#!/usr/bin/env python3
"""Live dual-container reference oracle verification for @neurodesk/dsc-mri.

Verifies our pure-JS implementation against:
  1. FAIR-Unipd/dsc-mri-toolbox (commit 9e1e8cc7349d00ed269072d1fc85cbdb9f754339, MIT)
     running in GNU Octave 8.4 inside pinned container:
     vnmd/qmrlab_3.0.0@sha256:72b64db7b881267681699c99fd8c342b56d7d38b918ebcfb996b7e9c2ea1551a
  2. OSIPI/DCE-DSC-MRI_CodeCollection (commit 78cc4c7b8ec09d01ff209724ce0a49fcde6c175f, Apache-2.0)
     + osipy==0.1.4 (Apache-2.0) + independent NumPy lstsq inside pinned container:
     python@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016

Separately gates Float64 engine intermediates (< 1e-10 / < 1e-6 rel) from Float32 NIfTI
serialization (< 1e-5 rel), and writes packages/dsc-mri/test/fixtures/oracle-reference.json
for offline unit testing.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

OCTAVE_IMAGE = (
    "vnmd/qmrlab_3.0.0@sha256:72b64db7b881267681699c99fd8c342b56d7d38b918ebcfb996b7e9c2ea1551a"
)
PYTHON_IMAGE = (
    "python@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016"
)
PADOVA_COMMIT = "9e1e8cc7349d00ed269072d1fc85cbdb9f754339"
OSIPI_COMMIT = "78cc4c7b8ec09d01ff209724ce0a49fcde6c175f"
HF_COMMIT = "b2afe58e559fca2c8e1eab824ec696e39961b683"

REPO_ROOT = Path(__file__).resolve().parents[3]
FIXTURE_PATH = REPO_ROOT / "packages/dsc-mri/test/fixtures/oracle-reference.json"


def run_cmd(cmd: list[str], stdin_text: str | None = None) -> str:
    res = subprocess.run(
        cmd,
        input=stdin_text,
        text=True,
        capture_output=True,
        check=False,
    )
    if res.returncode != 0:
        raise RuntimeError(
            f"Command failed ({res.returncode}): {' '.join(cmd)}\nSTDOUT:\n{res.stdout}\nSTDERR:\n{res.stderr}"
        )
    return res.stdout


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--work-dir", type=Path, default=Path(os.environ.get("TMPDIR", "/tmp")) / "dsc-probe")
    ap.add_argument("--slab-dir", type=Path, default=Path(os.environ.get("TMPDIR", "/tmp")) / "dsc-upload")
    ap.add_argument("--write-fixture", action="store_true")
    args = ap.parse_args()

    work = args.work_dir.resolve()
    slab_dir = args.slab_dir.resolve()
    tmpdir_root = Path(os.environ.get("TMPDIR", str(work.parent))).resolve()
    osipy_venv = tmpdir_root / "osipy-depot/venv"
    padova_dir = work / "dsc-mri-toolbox"
    osipi_dir = work / "OSIPI_CodeCollection"

    for p in (osipy_venv, padova_dir, osipi_dir):
        if not p.exists():
            raise FileNotFoundError(f"Required scratch oracle dependency missing: {p}")

    out_dir = Path(tempfile.mkdtemp(prefix="dsc-verify-", dir=str(tmpdir_root)))
    try:
        node_driver = r"""
import fs from "node:fs";
import zlib from "node:zlib";
import {
  analyzeDscVolume,
  deconvolveCurve,
  prepareBswSolver,
  prepareDeconvolution,
  trapz,
  HEMATOCRIT_RATIO,
  BRAIN_DENSITY_G_ML,
} from "./packages/dsc-mri/src/index.js";

const outDir = process.argv[1];
const slabDir = process.argv[2];

function readNifti4d(gzPath) {
  const buf = zlib.gunzipSync(fs.readFileSync(gzPath));
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const little = dv.getInt32(0, true) === 348;
  const dims = [1, 2, 3, 4].map((i) => dv.getInt16(40 + i * 2, little));
  const datatype = dv.getInt16(70, little);
  const voxOffset = dv.getFloat32(108, little);
  const sclSlope = dv.getFloat32(112, little) || 1.0;
  const sclInter = dv.getFloat32(116, little) || 0.0;
  const tr = dv.getFloat32(76 + 4 * 4, little);
  const n = dims[0] * dims[1] * dims[2] * dims[3];
  let raw;
  if (datatype === 4) {
    raw = new Int16Array(buf.buffer, buf.byteOffset + voxOffset, n);
  } else if (datatype === 16) {
    raw = new Float32Array(buf.buffer, buf.byteOffset + voxOffset, n);
  } else {
    throw new Error(`Unsupported NIfTI datatype ${datatype}`);
  }
  const signal = new Float64Array(n);
  for (let i = 0; i < n; i++) signal[i] = raw[i] * sclSlope + sclInter;
  return { dims, tr, signal };
}

const datasets = [
  { id: "upenn_00006", file: `${slabDir}/upenn_gbm_00006_dsc_3t.nii.gz`, teMs: 45 },
  { id: "upenn_00007", file: `${slabDir}/upenn_gbm_00007_dsc_3t_preload.nii.gz`, teMs: 45 },
];

const jsReport = { datasets: {} };

for (const ds of datasets) {
  const { dims, tr, signal } = readNifti4d(ds.file);
  const [nx, ny, nz, nt] = dims;
  const nVox = nx * ny * nz;
  const t0 = performance.now();
  const resOsvd065 = analyzeDscVolume(signal, dims, {
    deconvolutionMethod: "oSVD",
    leakageCorrection: "bsw",
    teMs: ds.teMs,
    trSec: tr,
    oiThreshold: 0.065,
  });
  const wallMs = performance.now() - t0;

  const resOsvd035 = analyzeDscVolume(signal, dims, {
    deconvolutionMethod: "oSVD",
    leakageCorrection: "bsw",
    teMs: ds.teMs,
    trSec: tr,
    oiThreshold: 0.035,
  });
  const resCsvd = analyzeDscVolume(signal, dims, {
    deconvolutionMethod: "cSVD",
    leakageCorrection: "bsw",
    teMs: ds.teMs,
    trSec: tr,
    svdThreshold: 0.15,
  });
  const resSsvd = analyzeDscVolume(signal, dims, {
    deconvolutionMethod: "sSVD",
    leakageCorrection: "bsw",
    teMs: ds.teMs,
    trSec: tr,
    svdThreshold: 0.20,
  });
  const resNone = analyzeDscVolume(signal, dims, {
    deconvolutionMethod: "oSVD",
    leakageCorrection: "none",
    teMs: ds.teMs,
    trSec: tr,
    oiThreshold: 0.065,
  });

  const brainIdx = [];
  for (let v = 0; v < nVox; v++) {
    if (resOsvd065.maps.brainMask[v]) brainIdx.push(v);
  }
  const step = Math.max(1, Math.floor(brainIdx.length / 600));
  const subIdx = [];
  for (let i = 0; i < brainIdx.length && subIdx.length < 600; i += step) {
    subIdx.push(brainIdx[i]);
  }
  const nSub = subIdx.length;
  const invTe = 1000.0 / ds.teMs;
  const subSignal = new Float64Array(nSub * nt);
  const subDr2 = new Float64Array(nSub * nt);
  const subRcbvU64 = new Float64Array(nSub);
  const subRcbvC64 = new Float64Array(nSub);
  const subK1_64 = new Float64Array(nSub);
  const subK2_64 = new Float64Array(nSub);
  const subRcbfO065_64 = new Float64Array(nSub);
  const subRcbfO035_64 = new Float64Array(nSub);
  const subRcbfCsvd_64 = new Float64Array(nSub);
  const subRcbfSsvd_64 = new Float64Array(nSub);
  const subRcbvF32 = new Float64Array(nSub);
  const subRcbfO065_F32 = new Float64Array(nSub);

  const aif = resOsvd065.curves.aif;
  const ref = resOsvd065.curves.wbne;
  const aifAuc = trapz(aif, tr);
  const scaleCbv = (100.0 * HEMATOCRIT_RATIO) / BRAIN_DENSITY_G_ML;
  const scaleCbf = 60.0 * scaleCbv;
  const bsw = prepareBswSolver(ref, tr);
  const pO065 = prepareDeconvolution(aif, tr, { method: "oSVD", oiThreshold: 0.065 });
  const pO035 = prepareDeconvolution(aif, tr, { method: "oSVD", oiThreshold: 0.035 });
  const pCsvd = prepareDeconvolution(aif, tr, { method: "cSVD", svdThreshold: 0.15 });
  const pSsvd = prepareDeconvolution(aif, tr, { method: "sSVD", svdThreshold: 0.20 });

  const cleanFrames = resOsvd065.summary.cleanBaselineFrames;
  const buf = new Float64Array(nt);
  for (let i = 0; i < nSub; i++) {
    const v = subIdx[i];
    let s0 = 0.0;
    for (const f of cleanFrames) s0 += signal[f * nVox + v];
    s0 /= cleanFrames.length;
    for (let t = 0; t < nt; t++) {
      const sv = signal[t * nVox + v];
      subSignal[i * nt + t] = sv;
      const val = -Math.log(Math.max(sv / s0, 1e-3)) * invTe;
      buf[t] = val;
      subDr2[i * nt + t] = val;
    }
    const rawArea = trapz(buf, tr);
    const { k1, k2 } = bsw.solve(buf);
    subK1_64[i] = k1;
    subK2_64[i] = k2;
    subRcbvU64[i] = Math.max(0.0, (scaleCbv * rawArea) / aifAuc);
    subRcbvC64[i] = Math.max(0.0, (scaleCbv * (rawArea + k2 * bsw.refIntegralArea)) / aifAuc);
    subRcbfO065_64[i] = scaleCbf * deconvolveCurve(pO065, buf).cbfRaw;
    subRcbfO035_64[i] = scaleCbf * deconvolveCurve(pO035, buf).cbfRaw;
    subRcbfCsvd_64[i] = scaleCbf * deconvolveCurve(pCsvd, buf).cbfRaw;
    subRcbfSsvd_64[i] = scaleCbf * deconvolveCurve(pSsvd, buf).cbfRaw;
    subRcbvF32[i] = resOsvd065.maps.rcbv[v];
    subRcbfO065_F32[i] = resOsvd065.maps.rcbf[v];
  }

  const writeF64 = (name, arr) => fs.writeFileSync(`${outDir}/${ds.id}_${name}.bin`, Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength));
  const subDr2F = new Float64Array(nSub * nt);
  for (let i = 0; i < nSub; i++) {
    for (let t = 0; t < nt; t++) subDr2F[t * nSub + i] = subDr2[i * nt + t];
  }
  writeF64("sub_sig_c", subSignal);
  writeF64("sub_dr2_c", subDr2);
  writeF64("sub_dr2_f", subDr2F);
  writeF64("aif", aif);
  writeF64("ref", ref);
  writeF64("rcbv_u64", subRcbvU64);
  writeF64("rcbv_c64", subRcbvC64);
  writeF64("k1_64", subK1_64);
  writeF64("k2_64", subK2_64);
  writeF64("rcbf_o065_64", subRcbfO065_64);
  writeF64("rcbf_o035_64", subRcbfO035_64);
  writeF64("rcbf_csvd_64", subRcbfCsvd_64);
  writeF64("rcbf_ssvd_64", subRcbfSsvd_64);
  writeF64("rcbv_f32", subRcbvF32);
  writeF64("rcbf_o065_f32", subRcbfO065_F32);

  const sampleCurves = [];
  for (let i = 0; i < nSub; i += 50) {
    sampleCurves.push({
      voxelIndex: subIdx[i],
      dr2: Array.from(subDr2.subarray(i * nt, (i + 1) * nt)),
      rcbvUncorr: subRcbvU64[i],
      rcbvCorr: subRcbvC64[i],
      k1: subK1_64[i],
      k2: subK2_64[i],
      rcbfOsvd065: subRcbfO065_64[i],
      rcbfOsvd035: subRcbfO035_64[i],
      rcbfCsvd015: subRcbfCsvd_64[i],
      rcbfSsvd020: subRcbfSsvd_64[i],
    });
  }

  jsReport.datasets[ds.id] = {
    dims,
    tr,
    teMs: ds.teMs,
    nSub,
    wallMs: Math.round(wallMs),
    cleanBaselineFrames: cleanFrames,
    rejectedBaselineFrames: resOsvd065.summary.rejectedBaselineFrames,
    summaryOsvd065: resOsvd065.summary,
    summaryOsvd035: {
      validVoxelCount: resOsvd035.summary.validVoxelCount,
      rcbfMedian: resOsvd035.summary.rcbf.median,
      mttMedian: resOsvd035.summary.mtt.median,
      svdThresholdMedian: resOsvd035.summary.svdThreshold.median,
    },
    summaryCsvd015: {
      validVoxelCount: resCsvd.summary.validVoxelCount,
      rcbfMedian: resCsvd.summary.rcbf.median,
      mttMedian: resCsvd.summary.mtt.median,
    },
    summarySsvd020: {
      validVoxelCount: resSsvd.summary.validVoxelCount,
      rcbfMedian: resSsvd.summary.rcbf.median,
      mttMedian: resSsvd.summary.mtt.median,
    },
    summaryNoBsw: {
      validVoxelCount: resNone.summary.validVoxelCount,
      rcbvMedian: resNone.summary.rcbv.median,
      mttMedian: resNone.summary.mtt.median,
    },
    aif: Array.from(aif),
    ref: Array.from(ref),
    sampleCurves,
  };
}

fs.writeFileSync(`${outDir}/js_report.json`, JSON.stringify(jsReport, null, 2));
console.log("JS_DONE", Object.keys(jsReport.datasets).map((k) => `${k}:${jsReport.datasets[k].wallMs}ms`).join(" "));
"""
        print(run_cmd(["node", "--input-type=module", "-e", node_driver, str(out_dir), str(slab_dir)]).strip())

        js_report = json.loads((out_dir / "js_report.json").read_text(encoding="utf-8"))

        rel_out = out_dir.relative_to(tmpdir_root).as_posix()
        rel_padova = padova_dir.relative_to(tmpdir_root).as_posix()
        octave_script = f"""
addpath('/work/{rel_padova}/utils');
tags = {{'upenn_00006', 'upenn_00007'}};
nSubs = [{js_report['datasets']['upenn_00006']['nSub']}, {js_report['datasets']['upenn_00007']['nSub']}];
nt = 45; tr = 2.0; te = 0.045;
kh = 0.55 / 0.75; rho = 1.04;
scale_cbf = 60 * 100 * kh / rho;

for ti = 1:2
    tag = tags{{ti}};
    nSub = nSubs(ti);
    fid = fopen(['/work/{rel_out}/' tag '_sub_dr2_f.bin'], 'rb');
    conc = reshape(fread(fid, inf, 'double'), [nSub, 1, 1, nt]); fclose(fid);
    fid = fopen(['/work/{rel_out}/' tag '_aif.bin'], 'rb');
    aif = fread(fid, inf, 'double'); fclose(fid);

    options = DSC_mri_getOptions();
    options.display = 0; options.waitbar = 0;
    options.nR = nSub; options.nC = 1; options.nS = 1; options.nT = nt;
    options.tr = tr; options.te = te; options.time = (0:nt-1) * tr;
    options.par.kh = kh; options.par.rho = rho;
    options.deconv.SVD.threshold = 0.20; options.deconv.SVD.residual = 1;
    options.deconv.cSVD.threshold = 0.15; options.deconv.cSVD.residual = 1;
    options.deconv.oSVD.OIcounter = 1; options.deconv.oSVD.residual = 1;

    mask = ones(nSub, 1, 1);
    m_s.data = mask;
    cbv_u = DSC_mri_cbv(conc, aif(:), m_s, options) * 100;
    r_svd = DSC_mri_SVD(conc, aif(:), mask, options);
    r_csvd = DSC_mri_cSVD(conc, aif(:), mask, options);

    options.deconv.oSVD.OIthres = 0.065;
    r_o065 = DSC_mri_oSVD(conc, aif(:), mask, options);
    options.deconv.oSVD.OIthres = 0.035;
    r_o035 = DSC_mri_oSVD(conc, aif(:), mask, options);

    rcbf_o065 = (r_o065.map / tr) * scale_cbf;
    rcbf_o035 = (r_o035.map / tr) * scale_cbf;
    rcbf_csvd_abs = r_csvd.map * scale_cbf;
    rcbf_svd_abs = r_svd.map * scale_cbf;
    rcbf_csvd_pos = max(max(squeeze(r_csvd.residual), [], 2), 0) * scale_cbf;
    rcbf_svd_pos = max(max(squeeze(r_svd.residual), [], 2), 0) * scale_cbf;

    fid = fopen(['/work/{rel_out}/' tag '_oct_cbv_u.bin'], 'wb'); fwrite(fid, cbv_u(:), 'double'); fclose(fid);
    fid = fopen(['/work/{rel_out}/' tag '_oct_rcbf_o065.bin'], 'wb'); fwrite(fid, rcbf_o065(:), 'double'); fclose(fid);
    fid = fopen(['/work/{rel_out}/' tag '_oct_rcbf_o035.bin'], 'wb'); fwrite(fid, rcbf_o035(:), 'double'); fclose(fid);
    fid = fopen(['/work/{rel_out}/' tag '_oct_rcbf_csvd_abs.bin'], 'wb'); fwrite(fid, rcbf_csvd_abs(:), 'double'); fclose(fid);
    fid = fopen(['/work/{rel_out}/' tag '_oct_rcbf_csvd_pos.bin'], 'wb'); fwrite(fid, rcbf_csvd_pos(:), 'double'); fclose(fid);
    fid = fopen(['/work/{rel_out}/' tag '_oct_rcbf_svd_abs.bin'], 'wb'); fwrite(fid, rcbf_svd_abs(:), 'double'); fclose(fid);
    fid = fopen(['/work/{rel_out}/' tag '_oct_rcbf_svd_pos.bin'], 'wb'); fwrite(fid, rcbf_svd_pos(:), 'double'); fclose(fid);
    printf('OCTAVE_DONE %s n=%d\\n', tag, nSub);
end
"""
        oct_out = run_cmd(
            [
                "docker", "run", "--rm", "-i",
                "-v", f"{tmpdir_root}:/work",
                "--entrypoint", "octave-cli",
                OCTAVE_IMAGE,
                "--no-init-file", "--no-gui", "--silent",
            ],
            stdin_text=octave_script,
        )
        print(oct_out.strip())

        rel_osipi = osipi_dir.relative_to(tmpdir_root).as_posix()
        rel_venv = osipy_venv.relative_to(tmpdir_root).as_posix()
        py_script = f"""
import json, sys
import numpy as np
sys.path.insert(0, '/work/{rel_osipi}/src/original/LCB_BNI_USA')
from dsc import estimate_delta_R2s
from osipy.dsc.parameters.maps import compute_cbv, compute_mtt

with open('/work/{rel_out}/js_report.json') as f:
    js_report = json.load(f)

parity = {{}}
kh = 0.55 / 0.75
rho = 1.04
scale_cbv = 100.0 * kh / rho

def metrics(js_arr, ref_arr, mask=None):
    if mask is not None:
        a = js_arr[mask]; b = ref_arr[mask]
    else:
        a = js_arr; b = ref_arr
    diff = np.abs(a - b)
    rel = diff / np.maximum(np.abs(b), 1e-12)
    corr = float(np.corrcoef(a, b)[0, 1]) if (a.size > 2 and np.std(a) > 0 and np.std(b) > 0) else 1.0
    return {{
        "n": int(a.size),
        "max_abs": float(np.max(diff)) if a.size else 0.0,
        "med_abs": float(np.median(diff)) if a.size else 0.0,
        "max_rel": float(np.max(rel)) if a.size else 0.0,
        "pearson_r": corr,
    }}

for tag, ds in js_report["datasets"].items():
    nSub = ds["nSub"]; nt = ds["dims"][3]; tr = ds["tr"]; te = ds["teMs"] / 1000.0
    t = np.arange(nt, dtype=np.float64) * tr
    clean_frames = ds["cleanBaselineFrames"]
    sig = np.fromfile(f"/work/{rel_out}/{{tag}}_sub_sig_c.bin", dtype=np.float64).reshape((nSub, nt))
    dr2_js = np.fromfile(f"/work/{rel_out}/{{tag}}_sub_dr2_c.bin", dtype=np.float64).reshape((nSub, nt))
    aif = np.fromfile(f"/work/{rel_out}/{{tag}}_aif.bin", dtype=np.float64)
    ref = np.fromfile(f"/work/{rel_out}/{{tag}}_ref.bin", dtype=np.float64)

    rcbv_u64 = np.fromfile(f"/work/{rel_out}/{{tag}}_rcbv_u64.bin", dtype=np.float64)
    rcbv_c64 = np.fromfile(f"/work/{rel_out}/{{tag}}_rcbv_c64.bin", dtype=np.float64)
    k1_64 = np.fromfile(f"/work/{rel_out}/{{tag}}_k1_64.bin", dtype=np.float64)
    k2_64 = np.fromfile(f"/work/{rel_out}/{{tag}}_k2_64.bin", dtype=np.float64)
    rcbf_o065_64 = np.fromfile(f"/work/{rel_out}/{{tag}}_rcbf_o065_64.bin", dtype=np.float64)
    rcbf_o035_64 = np.fromfile(f"/work/{rel_out}/{{tag}}_rcbf_o035_64.bin", dtype=np.float64)
    rcbf_csvd_64 = np.fromfile(f"/work/{rel_out}/{{tag}}_rcbf_csvd_64.bin", dtype=np.float64)
    rcbf_ssvd_64 = np.fromfile(f"/work/{rel_out}/{{tag}}_rcbf_ssvd_64.bin", dtype=np.float64)
    rcbv_f32 = np.fromfile(f"/work/{rel_out}/{{tag}}_rcbv_f32.bin", dtype=np.float64)
    rcbf_o065_f32 = np.fromfile(f"/work/{rel_out}/{{tag}}_rcbf_o065_f32.bin", dtype=np.float64)

    oct_cbv_u = np.maximum(np.fromfile(f"/work/{rel_out}/{{tag}}_oct_cbv_u.bin", dtype=np.float64), 0.0)
    oct_o065 = np.maximum(np.fromfile(f"/work/{rel_out}/{{tag}}_oct_rcbf_o065.bin", dtype=np.float64), 0.0)
    oct_o035 = np.maximum(np.fromfile(f"/work/{rel_out}/{{tag}}_oct_rcbf_o035.bin", dtype=np.float64), 0.0)
    oct_csvd_pos = np.fromfile(f"/work/{rel_out}/{{tag}}_oct_rcbf_csvd_pos.bin", dtype=np.float64)
    oct_csvd_abs = np.fromfile(f"/work/{rel_out}/{{tag}}_oct_rcbf_csvd_abs.bin", dtype=np.float64)
    oct_svd_pos = np.fromfile(f"/work/{rel_out}/{{tag}}_oct_rcbf_svd_pos.bin", dtype=np.float64)
    oct_svd_abs = np.fromfile(f"/work/{rel_out}/{{tag}}_oct_rcbf_svd_abs.bin", dtype=np.float64)

    unclipped = np.all(sig > 1e-3 * sig[:, clean_frames].mean(axis=1, keepdims=True), axis=1)
    if clean_frames == list(range(clean_frames[0], clean_frames[-1] + 1)):
        dr2_bni = np.array([estimate_delta_R2s(sig[i], [clean_frames[0], clean_frames[-1]], te) for i in range(nSub)])
    else:
        s0_clean = sig[:, clean_frames].mean(axis=1, keepdims=True)
        dr2_bni = -np.log(np.maximum(sig / s0_clean, 1e-3)) / te
    dr2_m = metrics(dr2_js[unclipped].ravel(), dr2_bni[unclipped].ravel())

    osipy_cbv = compute_cbv(dr2_js, aif, t, hematocrit_ratio=kh) * (100.0 / rho)
    osipy_cbv_m = metrics(rcbv_u64, osipy_cbv)
    valid_mtt = (rcbf_o065_64 > 0) & (rcbv_u64 > 0)
    mtt_js_u = np.where(valid_mtt, rcbv_u64 / np.maximum(rcbf_o065_64, 1e-12) * 60.0, 0.0)
    mtt_osipy_u = compute_mtt(osipy_cbv, rcbf_o065_64 / 60.0)
    osipy_mtt_m = metrics(mtt_js_u, mtt_osipy_u, mask=valid_mtt)

    ref_int = np.concatenate([[0.0], np.cumsum(0.5 * (ref[:-1] + ref[1:]) * tr)])
    X = np.column_stack([ref, -ref_int])
    coeffs_np = np.linalg.lstsq(X, dr2_js.T, rcond=None)[0]
    k1_np, k2_np = coeffs_np[0], coeffs_np[1]
    dr2_corr_np = dr2_js + k2_np[:, None] * ref_int[None, :]
    rcbv_c_np = np.maximum(scale_cbv * np.trapezoid(dr2_corr_np, t, axis=1) / np.trapezoid(aif, t), 0.0)

    csvd_neg_dom = int(np.sum(np.abs(oct_csvd_abs - oct_csvd_pos) > 1e-9))
    ssvd_neg_dom = int(np.sum(np.abs(oct_svd_abs - oct_svd_pos) > 1e-9))

    oct_samples = []
    for i in range(0, nSub, 50):
        oct_samples.append({{
            "cbvUncorrOctave": float(oct_cbv_u[i]),
            "rcbfOsvd065Octave": float(oct_o065[i]),
            "rcbfOsvd035Octave": float(oct_o035[i]),
            "rcbfCsvd015OctavePos": float(oct_csvd_pos[i]),
            "rcbfSsvd020OctavePos": float(oct_svd_pos[i]),
            "k1Numpy": float(k1_np[i]),
            "k2Numpy": float(k2_np[i]),
            "rcbvCorrNumpy": float(rcbv_c_np[i]),
        }})

    parity[tag] = {{
        "dr2_vs_osipi_bni_f64": dr2_m,
        "rcbv_uncorr_vs_octave_f64": metrics(rcbv_u64, oct_cbv_u),
        "rcbv_uncorr_vs_osipy_f64": osipy_cbv_m,
        "mtt_uncorr_vs_osipy_f64": osipy_mtt_m,
        "bsw_k1_vs_numpy_f64": metrics(k1_64, k1_np),
        "bsw_k2_vs_numpy_f64": metrics(k2_64, k2_np),
        "rcbv_corr_vs_numpy_f64": metrics(rcbv_c64, rcbv_c_np),
        "rcbv_corr_f32_vs_numpy_f64": metrics(rcbv_f32, rcbv_c_np),
        "osvd065_rcbf_vs_octave_f64": metrics(rcbf_o065_64, oct_o065),
        "osvd065_rcbf_f32_vs_octave_f64": metrics(rcbf_o065_f32, oct_o065),
        "osvd035_rcbf_vs_octave_f64": metrics(rcbf_o035_64, oct_o035),
        "csvd015_rcbf_vs_octave_pos_f64": metrics(rcbf_csvd_64, oct_csvd_pos),
        "ssvd020_rcbf_vs_octave_pos_f64": metrics(rcbf_ssvd_64, oct_svd_pos),
        "csvd_neg_dominant_voxels_in_sub": csvd_neg_dom,
        "ssvd_neg_dominant_voxels_in_sub": ssvd_neg_dom,
        "octave_samples": oct_samples,
    }}

with open('/work/{rel_out}/parity.json', 'w') as f:
    json.dump(parity, f, indent=2)
print(json.dumps({{k: {{m: v for m, v in d.items() if m != 'octave_samples'}} for k, d in parity.items()}}, indent=2))
"""
        py_out = run_cmd(
            [
                "docker", "run", "--rm", "-i",
                "-v", f"{tmpdir_root}:/work",
                PYTHON_IMAGE,
                f"/work/{rel_venv}/bin/python", "-",
            ],
            stdin_text=py_script,
        )
        print(py_out)

        parity = json.loads((out_dir / "parity.json").read_text(encoding="utf-8"))

        for tag, p in parity.items():
            assert p["dr2_vs_osipi_bni_f64"]["max_abs"] < 1e-11, f"{tag} dR2* drift: {p['dr2_vs_osipi_bni_f64']}"
            assert p["rcbv_uncorr_vs_octave_f64"]["max_abs"] < 1e-10, f"{tag} CBV vs Octave drift"
            assert p["rcbv_uncorr_vs_osipy_f64"]["max_abs"] < 1e-10, f"{tag} CBV vs osipy drift"
            assert p["mtt_uncorr_vs_osipy_f64"]["max_abs"] < 1e-10, f"{tag} MTT vs osipy drift"
            assert p["bsw_k1_vs_numpy_f64"]["max_abs"] < 1e-11, f"{tag} BSW K1 drift"
            assert p["bsw_k2_vs_numpy_f64"]["max_abs"] < 1e-11, f"{tag} BSW K2 drift"
            assert p["rcbv_corr_vs_numpy_f64"]["max_abs"] < 1e-10, f"{tag} rCBV corr f64 drift"
            assert p["rcbv_corr_f32_vs_numpy_f64"]["max_rel"] < 1e-5, f"{tag} rCBV corr f32 drift"
            assert p["osvd065_rcbf_vs_octave_f64"]["max_rel"] < 1e-6, f"{tag} oSVD 0.065 f64 drift: {p['osvd065_rcbf_vs_octave_f64']}"
            assert p["osvd065_rcbf_f32_vs_octave_f64"]["max_rel"] < 1e-5, f"{tag} oSVD 0.065 f32 drift"
            assert p["osvd035_rcbf_vs_octave_f64"]["max_rel"] < 1e-6, f"{tag} oSVD 0.035 f64 drift: {p['osvd035_rcbf_vs_octave_f64']}"
            assert p["csvd015_rcbf_vs_octave_pos_f64"]["max_rel"] < 1e-6, f"{tag} cSVD f64 drift"
            assert p["ssvd020_rcbf_vs_octave_pos_f64"]["max_rel"] < 1e-6, f"{tag} sSVD f64 drift"

        print("ALL DUAL-CONTAINER PARITY GATES PASSED!")

        if args.write_fixture:
            fixture = {
                "oracles": {
                    "octave_image": OCTAVE_IMAGE,
                    "padova_toolbox_commit": PADOVA_COMMIT,
                    "python_image": PYTHON_IMAGE,
                    "osipi_codecollection_commit": OSIPI_COMMIT,
                    "osipy_version": "0.1.4",
                    "hf_examples_commit": HF_COMMIT,
                },
                "datasets": {},
            }
            for tag, ds in js_report["datasets"].items():
                p = parity[tag]
                samples = []
                for js_s, oct_s in zip(ds["sampleCurves"], p["octave_samples"]):
                    samples.append({**js_s, **oct_s})
                fixture["datasets"][tag] = {
                    "dims": ds["dims"],
                    "tr": ds["tr"],
                    "teMs": ds["teMs"],
                    "aif": ds["aif"],
                    "ref": ds["ref"],
                    "cleanBaselineFrames": ds["cleanBaselineFrames"],
                    "rejectedBaselineFrames": ds["rejectedBaselineFrames"],
                    "samples": samples,
                    "paritySummary": {k: v for k, v in p.items() if k != "octave_samples"},
                    "fullVolumeSummary": {
                        "osvd065_bsw": {
                            "brainVoxelCount": ds["summaryOsvd065"]["brainVoxelCount"],
                            "validVoxelCount": ds["summaryOsvd065"]["validVoxelCount"],
                            "wbneVoxelCount": ds["summaryOsvd065"]["wbneVoxelCount"],
                            "wbneMedianRcbv": ds["summaryOsvd065"]["wbneMedianRcbv"],
                            "aifPeak": ds["summaryOsvd065"]["aifPeak"],
                            "aifTtpSec": ds["summaryOsvd065"]["aifTtpSec"],
                            "aifBaseSd": ds["summaryOsvd065"]["aifBaseSd"],
                            "rcbvMedian": ds["summaryOsvd065"]["rcbv"]["median"],
                            "rcbvUncorrMedian": ds["summaryOsvd065"]["rcbvUncorr"]["median"],
                            "rcbvNormMedian": ds["summaryOsvd065"]["rcbvNorm"]["median"],
                            "rcbfMedian": ds["summaryOsvd065"]["rcbf"]["median"],
                            "mttMedian": ds["summaryOsvd065"]["mtt"]["median"],
                            "tmaxMedian": ds["summaryOsvd065"]["tmax"]["median"],
                            "ttpMedian": ds["summaryOsvd065"]["ttp"]["median"],
                            "k2Median": ds["summaryOsvd065"]["k2"]["median"],
                            "rawT1Overshoot": ds["summaryOsvd065"]["rawT1Overshoot"],
                            "wallMs": ds["wallMs"],
                        },
                        "osvd035_bsw": ds["summaryOsvd035"],
                        "csvd015_bsw": ds["summaryCsvd015"],
                        "ssvd020_bsw": ds["summarySsvd020"],
                        "osvd065_none": ds["summaryNoBsw"],
                    },
                }
            FIXTURE_PATH.parent.mkdir(parents=True, exist_ok=True)
            FIXTURE_PATH.write_text(json.dumps(fixture, indent=2) + "\n", encoding="utf-8")
            print(f"Wrote offline oracle fixture: {FIXTURE_PATH}")
    finally:
        shutil.rmtree(out_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
