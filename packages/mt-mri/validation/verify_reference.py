#!/usr/bin/env python3
"""
Container-backed numerical verification for @neurodesk/mt-mri.

Verifies the pure-JS MTsat/MTR implementation directly against:
  1. Live Docker container `vnmd/qmrlab_3.0.0@sha256:72b64db7b881267681699c99fd8c342b56d7d38b918ebcfb996b7e9c2ea1551a`
     running Octave + qMRLab v3.0.0 `mt_sat` (`MTSAT_exec.m`) and `mt_ratio` (`mt_ratio.m`).
  2. Exact `hMRI-toolbox` commit `2b7e548d8bf0bfebd17e7ef50a68d4f64f16f04f` equations
     (`hmri_calc_R1.m`, `hmri_calc_A.m`, `hmri_calc_MTsat.m`, `hmri_correct_MTsat.m`)
     for Edwards et al. (2026) `2*tan(b*alpha/2)` and Helms/Lipp B1+ correction.

Usage:
  python3 packages/mt-mri/validation/verify_reference.py --data-dir "$TMPDIR/mt-mri-prep/upload"
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import pathlib
import subprocess
import tempfile
import numpy as np
import nibabel as nib

QMRLAB_IMAGE = "vnmd/qmrlab_3.0.0@sha256:72b64db7b881267681699c99fd8c342b56d7d38b918ebcfb996b7e9c2ea1551a"
REPO_ROOT = pathlib.Path(__file__).resolve().parents[3]


def verify_pinned_digests(data_dir: pathlib.Path) -> None:
    examples = json.loads((REPO_ROOT / "apps" / "mt-mri" / "examples.json").read_text(encoding="utf-8"))
    for ex in examples:
        for f in ex["files"]:
            p = data_dir / f["name"]
            assert p.exists(), f"Missing pinned example file: {p}"
            digest = hashlib.sha256(p.read_bytes()).hexdigest()
            assert digest == f["sha256"], f"SHA-256 mismatch for {f['name']}: got {digest}, expected {f['sha256']}"
            assert p.stat().st_size == f["bytes"], f"Size mismatch for {f['name']}"
    print("Verified SHA-256 digests and sizes of all 7 pinned example files against apps/mt-mri/examples.json.")


def run_js_mt_mri(files: dict[str, pathlib.Path], params: dict, out_dir: pathlib.Path) -> dict:
    """Invoke the actual @neurodesk/mt-mri JS engine via Node on NIfTI files and write output Float32 NIfTIs."""
    script = r"""
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { analyzeMtVolumes } from "./packages/mt-mri/src/index.js";

function readNii(p) {
  let buf = fs.readFileSync(p);
  if (p.endsWith(".gz")) buf = zlib.gunzipSync(buf);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const nx = dv.getInt16(42, true), ny = dv.getInt16(44, true), nz = dv.getInt16(46, true);
  const dtype = dv.getInt16(70, true);
  const voxOffset = Math.round(dv.getFloat32(108, true));
  const sclSlope = dv.getFloat32(112, true);
  const sclInter = dv.getFloat32(116, true);
  const slope = sclSlope && Number.isFinite(sclSlope) ? sclSlope : 1;
  const inter = Number.isFinite(sclInter) ? sclInter : 0;
  const n = nx * ny * nz;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let v = 0;
    if (dtype === 2) v = dv.getUint8(voxOffset + i);
    else if (dtype === 4) v = dv.getInt16(voxOffset + i * 2, true);
    else if (dtype === 8) v = dv.getInt32(voxOffset + i * 4, true);
    else if (dtype === 16) v = dv.getFloat32(voxOffset + i * 4, true);
    else if (dtype === 64) v = dv.getFloat64(voxOffset + i * 8, true);
    else if (dtype === 512) v = dv.getUint16(voxOffset + i * 2, true);
    else throw new Error("Unsupported dtype " + dtype);
    out[i] = v * slope + inter;
  }
  return { dims: [nx, ny, nz], data: out };
}

const cfg = JSON.parse(process.argv[1]);
const mtw = readNii(cfg.files.mtw);
const pdw = readNii(cfg.files.pdw);
const t1w = cfg.files.t1w ? readNii(cfg.files.t1w) : null;
const b1 = cfg.files.b1map ? readNii(cfg.files.b1map) : null;

const res = analyzeMtVolumes({
  mtw: mtw.data,
  pdw: pdw.data,
  t1w: t1w ? t1w.data : null,
  b1map: b1 ? b1.data : null,
  params: cfg.params,
});

for (const [key, arr] of Object.entries(res.maps)) {
  if (!arr) continue;
  const outPath = path.join(cfg.out_dir, `${key}.f32`);
  fs.writeFileSync(outPath, Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength));
}
for (const [key, arr] of Object.entries(res.validMasks)) {
  if (!arr) continue;
  const outPath = path.join(cfg.out_dir, `valid_${key}.u8`);
  fs.writeFileSync(outPath, Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength));
}
console.log(JSON.stringify({
  overall: res.overall,
  warnings: res.warnings,
  exclusions: res.exclusions,
  shape: mtw.dims,
}));
"""
    cfg = {
        "files": {k: str(v) for k, v in files.items()},
        "params": params,
        "out_dir": str(out_dir),
    }
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", script, json.dumps(cfg)],
        cwd=REPO_ROOT,
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"Node failed ({proc.returncode}):\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}")
    meta = json.loads(proc.stdout.strip().splitlines()[-1])
    shape = tuple(meta["shape"])
    maps = {}
    for f in out_dir.glob("*.f32"):
        # NIfTI voxel order is Fortran (x fastest, then y, then z)
        maps[f.stem] = np.fromfile(f, dtype=np.float32).reshape(shape, order="F")
    valid = {}
    for f in out_dir.glob("valid_*.u8"):
        valid[f.stem.replace("valid_", "")] = np.fromfile(f, dtype=np.uint8).reshape(shape, order="F") > 0
    return {"meta": meta, "maps": maps, "valid": valid}


def run_qmrlab_container(
    work_dir: pathlib.Path,
    mtw_path: pathlib.Path,
    pdw_path: pathlib.Path,
    t1w_path: pathlib.Path,
    mt_fa: float,
    mt_tr_s: float,
    pd_fa: float,
    pd_tr_s: float,
    t1_fa: float,
    t1_tr_s: float,
    b1_path: pathlib.Path | None = None,
    b1_scale: float = 1.0,
    b1_factor: float = 0.4,
) -> dict[str, np.ndarray]:
    """Run real qMRLab v3.0.0 MTSAT_exec.m + mt_ratio inside pinned Docker container."""
    cdir = work_dir / "qmrlab_io"
    cdir.mkdir(parents=True, exist_ok=True)

    # Write raw float32 binaries (Fortran voxel order) so Octave reads exact voxel arrays
    # without load_nii orientation flipping
    def write_f32(src: pathlib.Path, dst: pathlib.Path, scale: float = 1.0) -> tuple[int, int, int]:
        img = nib.load(src)
        arr = (np.asarray(img.get_fdata(dtype=np.float32)) * scale).astype(np.float32)
        arr.ravel(order="F").tofile(dst)
        return arr.shape

    shape = write_f32(mtw_path, cdir / "mtw.f32")
    write_f32(pdw_path, cdir / "pdw.f32")
    write_f32(t1w_path, cdir / "t1w.f32")
    has_b1 = b1_path is not None
    if has_b1:
        write_f32(b1_path, cdir / "b1.f32", scale=b1_scale)

    nx, ny, nz = shape
    octave_script = f"""
addpath(genpath('/opt/qmrlab'));
pkg load image;
function arr = read_f32(p, nx, ny, nz)
  f = fopen(p, 'rb');
  arr = reshape(double(fread(f, nx * ny * nz, 'single')), [nx, ny, nz]);
  fclose(f);
end

Model = mt_sat;
Model.Prot.MTw.Mat = [{mt_fa}, {mt_tr_s}];
Model.Prot.PDw.Mat = [{pd_fa}, {pd_tr_s}];
Model.Prot.T1w.Mat = [{t1_fa}, {t1_tr_s}];
Model.options.B1correctionfactor = {b1_factor};

data = struct();
data.MTw = read_f32('/work/mtw.f32', {nx}, {ny}, {nz});
data.PDw = read_f32('/work/pdw.f32', {nx}, {ny}, {nz});
data.T1w = read_f32('/work/t1w.f32', {nx}, {ny}, {nz});
{"data.B1map = read_f32('/work/b1.f32', " + f"{nx}, {ny}, {nz});" if has_b1 else ""}

FitResults = FitData(data, Model, 0);
mtsat = single(FitResults.MTSAT);
t1 = single(FitResults.T1);
f = fopen('/work/out_mtsat.f32', 'wb'); fwrite(f, mtsat, 'single'); fclose(f);
f = fopen('/work/out_t1.f32', 'wb'); fwrite(f, t1, 'single'); fclose(f);

% Also run qMRLab mt_ratio
MtrModel = mt_ratio;
mtr_data = struct();
mtr_data.MTon = data.MTw;
mtr_data.MToff = data.PDw;
MtrRes = FitData(mtr_data, MtrModel, 0);
mtr = single(MtrRes.MTR);
f = fopen('/work/out_mtr.f32', 'wb'); fwrite(f, mtr, 'single'); fclose(f);
"""
    (cdir / "run_qmrlab.m").write_text(octave_script, encoding="utf-8")

    cmd = [
        "docker", "run", "--rm",
        "--entrypoint", "bash",
        "-v", f"{cdir}:/work",
        QMRLAB_IMAGE,
        "-c", "octave-cli --no-gui --quiet /work/run_qmrlab.m",
    ]
    subprocess.run(cmd, check=True, capture_output=True, text=True)

    return {
        "mtsat": np.fromfile(cdir / "out_mtsat.f32", dtype=np.float32).reshape(shape, order="F"),
        "t1": np.fromfile(cdir / "out_t1.f32", dtype=np.float32).reshape(shape, order="F"),
        "mtr": np.fromfile(cdir / "out_mtr.f32", dtype=np.float32).reshape(shape, order="F"),
    }


def hmri_reference_2b7e548(
    mtw: np.ndarray,
    pdw: np.ndarray,
    t1w: np.ndarray,
    mt_fa_deg: float,
    mt_tr_s: float,
    pd_fa_deg: float,
    pd_tr_s: float,
    t1_fa_deg: float,
    t1_tr_s: float,
    b1_rel: np.ndarray | None,
    small_angle_approx: bool,
    b1_model: str,
    b1_factor: float,
) -> dict[str, np.ndarray]:
    """Line-for-line port of hMRI-toolbox commit 2b7e548d8bf0bfebd17e7ef50a68d4f64f16f04f
    (hmri_calc_R1.m, hmri_calc_A.m, hmri_calc_MTsat.m, hmri_correct_MTsat.m)."""
    S_pd = pdw.astype(np.float64)
    S_t1 = t1w.astype(np.float64)
    S_mt = mtw.astype(np.float64)

    def calc_r1_a(b1_arr):
        t_pd = b1_arr * np.deg2rad(pd_fa_deg)
        t_t1 = b1_arr * np.deg2rad(t1_fa_deg)
        if not small_angle_approx:
            t_pd = 2.0 * np.tan(t_pd / 2.0)
            t_t1 = 2.0 * np.tan(t_t1 / 2.0)
        r1 = 0.5 * (S_pd * t_pd / pd_tr_s - S_t1 * t_t1 / t1_tr_s) / (S_t1 / t_t1 - S_pd / t_pd)
        A = S_t1 * S_pd * (t1_tr_s * t_pd / t_t1 - pd_tr_s * t_t1 / t_pd) / (S_pd * t1_tr_s * t_pd - S_t1 * pd_tr_s * t_t1)
        return r1, A

    ones = np.ones_like(S_pd, dtype=np.float64)
    b1_r1 = ones if b1_rel is None else b1_rel.astype(np.float64)
    b1_mt = b1_r1 if (b1_rel is not None and b1_model == "lipp") else ones

    with np.errstate(divide="ignore", invalid="ignore"):
        r1_out, _ = calc_r1_a(b1_r1)
        r1_mt, A_mt = calc_r1_a(b1_mt)
        # hmri_calc_MTsat.m always uses linear B1 * fa_mt
        fa_mt = b1_mt * np.deg2rad(mt_fa_deg)
        delta_raw = ((A_mt * fa_mt - S_mt) / S_mt * r1_mt * mt_tr_s - 0.5 * (fa_mt ** 2)) * 100.0
        if b1_rel is None:
            delta_corr = delta_raw
        elif b1_model == "helms":
            delta_corr = delta_raw * (1.0 - b1_factor) / (1.0 - b1_factor * b1_r1)
        elif b1_model == "lipp":
            delta_corr = delta_raw * (1.0 / (1.0 + b1_factor * (b1_r1 - 1.0)))
        else:
            raise ValueError(b1_model)
        t1_out = 1.0 / r1_out

    return {"mtsat": delta_corr, "r1": r1_out, "t1": t1_out}


def metrics(a: np.ndarray, b: np.ndarray, mask: np.ndarray, min_voxels: int = 100000) -> dict:
    mask_n = int(np.count_nonzero(mask))
    assert mask_n >= min_voxels, f"Comparison mask too small: {mask_n} < {min_voxels}"
    av = a[mask].astype(np.float64)
    bv = b[mask].astype(np.float64)
    fin = np.isfinite(av) & np.isfinite(bv)
    fin_n = int(np.count_nonzero(fin))
    assert fin_n == mask_n, f"Non-finite values in compared voxels: {fin_n}/{mask_n}"
    diff = np.abs(av - bv)
    rel = diff / np.maximum(1.0, np.abs(bv))
    corr = float(np.corrcoef(av, bv)[0, 1])
    assert np.isfinite(corr), "Non-finite Pearson r"
    return {
        "n": fin_n,
        "max_abs": float(np.max(diff)),
        "max_rel": float(np.max(rel)),
        "p99_abs": float(np.percentile(diff, 99)),
        "median_abs": float(np.median(diff)),
        "pearson_r": corr,
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--data-dir",
        type=pathlib.Path,
        default=pathlib.Path(tempfile.gettempdir()) / "mt-mri-prep" / "upload",
    )
    args = parser.parse_args()
    data_dir = args.data_dir
    verify_pinned_digests(data_dir)

    with tempfile.TemporaryDirectory(prefix="mt-mri-verify-") as tmp:
        work = pathlib.Path(tmp)

        # ------------------------------------------------------------------
        # 1. Example 1: qMRLab ds-mtsat (no B1+, T1w TR = 18 ms)
        # ------------------------------------------------------------------
        ex1_files = {
            "mtw": data_dir / "mtsat_mtw.nii.gz",
            "pdw": data_dir / "mtsat_pdw.nii.gz",
            "t1w": data_dir / "mtsat_t1w.nii.gz",
        }
        print("Running live vnmd/qmrlab_3.0.0 container on Example 1 (qmrlab-ds-mtsat)...")
        qmr1 = run_qmrlab_container(
            work / "ex1_qmr",
            ex1_files["mtw"], ex1_files["pdw"], ex1_files["t1w"],
            mt_fa=6, mt_tr_s=0.028, pd_fa=6, pd_tr_s=0.028, t1_fa=20, t1_tr_s=0.018,
        )

        js1_sa_dir = work / "ex1_js_sa"
        js1_sa_dir.mkdir()
        js1_sa = run_js_mt_mri(ex1_files, {
            "mode": "mtsat",
            "mtFlipDeg": 6, "mtTrMs": 28,
            "pdFlipDeg": 6, "pdTrMs": 28,
            "t1FlipDeg": 20, "t1TrMs": 18,
            "angleApprox": "small_angle",
            "b1Units": "relative",
            "b1CorrectionModel": "helms",
            "b1Factor": 0.4,
        }, js1_sa_dir)

        js1_tan_dir = work / "ex1_js_tan"
        js1_tan_dir.mkdir()
        js1_tan = run_js_mt_mri(ex1_files, {
            "mode": "mtsat",
            "mtFlipDeg": 6, "mtTrMs": 28,
            "pdFlipDeg": 6, "pdTrMs": 28,
            "t1FlipDeg": 20, "t1TrMs": 18,
            "angleApprox": "tangent",
            "b1Units": "relative",
            "b1CorrectionModel": "helms",
            "b1Factor": 0.4,
        }, js1_tan_dir)

        mtw1 = np.asarray(nib.load(ex1_files["mtw"]).get_fdata(dtype=np.float32))
        pdw1 = np.asarray(nib.load(ex1_files["pdw"]).get_fdata(dtype=np.float32))
        t1w1 = np.asarray(nib.load(ex1_files["t1w"]).get_fdata(dtype=np.float32))

        valid_mtsat_1 = js1_sa["valid"]["mtsat"]
        # qMRLab MTSAT_exec.m:23 restricts R1/T1 to Inds = find(PDw & T1w & MTw), setting T1=Inf where MTw==0
        valid_t1_qmr_1 = js1_sa["valid"]["t1"] & (mtw1 > 0)
        valid_mtr_1 = js1_sa["valid"]["mtr"]

        m1_mtsat = metrics(js1_sa["maps"]["mtsat"], qmr1["mtsat"], valid_mtsat_1, min_voxels=800000)
        m1_t1 = metrics(js1_sa["maps"]["t1"], qmr1["t1"], valid_t1_qmr_1, min_voxels=800000)
        m1_mtr = metrics(js1_sa["maps"]["mtr"], qmr1["mtr"], valid_mtr_1, min_voxels=800000)

        # Also check tangent JS vs exact hMRI 2b7e548 (where R1/T1 is defined on all valid_t1 voxels regardless of MTw)
        hmri1_tan = hmri_reference_2b7e548(
            mtw1, pdw1, t1w1, 6, 0.028, 6, 0.028, 20, 0.018,
            b1_rel=None, small_angle_approx=False, b1_model="helms", b1_factor=0.4,
        )
        m1_tan_mtsat = metrics(js1_tan["maps"]["mtsat"], hmri1_tan["mtsat"], js1_tan["valid"]["mtsat"], min_voxels=800000)
        m1_tan_t1 = metrics(js1_tan["maps"]["t1"], hmri1_tan["t1"], js1_tan["valid"]["t1"], min_voxels=800000)

        print("Example 1 (ds-mtsat, small_angle vs live qMRLab 3.0.0):")
        print("  MTsat:", m1_mtsat)
        print("  T1   :", m1_t1)
        print("  MTR  :", m1_mtr)
        print("Example 1 (ds-mtsat, tangent vs hMRI 2b7e548):")
        print("  MTsat:", m1_tan_mtsat)
        print("  T1   :", m1_tan_t1)
        print("  JS tangent summary:", json.dumps(js1_tan["meta"]["overall"], indent=2))

        assert m1_mtsat["max_rel"] < 1e-6 and m1_mtsat["pearson_r"] > 0.999999, f"Ex1 MTsat failed: {m1_mtsat}"
        assert m1_t1["max_rel"] < 1e-6 and m1_t1["pearson_r"] > 0.999999, f"Ex1 T1 failed: {m1_t1}"
        assert m1_mtr["max_rel"] < 1e-5 and m1_mtr["pearson_r"] > 0.999999, f"Ex1 MTR failed: {m1_mtr}"
        assert m1_tan_mtsat["max_rel"] < 1e-6 and m1_tan_t1["max_rel"] < 1e-6, "Ex1 tangent hMRI failed"

        # ------------------------------------------------------------------
        # 2. Example 2: qMRI-BIDS ds-mpm with B1+ (percent; true NIfTI/BIDS protocol: 6/25, 6/25, 21/25 ms)
        # ------------------------------------------------------------------
        ex2_files = {
            "mtw": data_dir / "mpm_b1_mtw.nii.gz",
            "pdw": data_dir / "mpm_b1_pdw.nii.gz",
            "t1w": data_dir / "mpm_b1_t1w.nii.gz",
            "b1map": data_dir / "mpm_b1_map_pct.nii.gz",
        }
        print("\nRunning live vnmd/qmrlab_3.0.0 container on Example 2 (qmri-bids-ds-mpm-b1)...")
        qmr2 = run_qmrlab_container(
            work / "ex2_qmr",
            ex2_files["mtw"], ex2_files["pdw"], ex2_files["t1w"],
            mt_fa=6, mt_tr_s=0.025, pd_fa=6, pd_tr_s=0.025, t1_fa=21, t1_tr_s=0.025,
            b1_path=ex2_files["b1map"], b1_scale=0.01, b1_factor=0.4,
        )

        js2_sa_dir = work / "ex2_js_sa"
        js2_sa_dir.mkdir()
        js2_sa = run_js_mt_mri(ex2_files, {
            "mode": "mtsat",
            "mtFlipDeg": 6, "mtTrMs": 25,
            "pdFlipDeg": 6, "pdTrMs": 25,
            "t1FlipDeg": 21, "t1TrMs": 25,
            "angleApprox": "small_angle",
            "b1Units": "percent",
            "b1CorrectionModel": "helms",
            "b1Factor": 0.4,
        }, js2_sa_dir)

        js2_tan_dir = work / "ex2_js_tan"
        js2_tan_dir.mkdir()
        js2_tan = run_js_mt_mri(ex2_files, {
            "mode": "mtsat",
            "mtFlipDeg": 6, "mtTrMs": 25,
            "pdFlipDeg": 6, "pdTrMs": 25,
            "t1FlipDeg": 21, "t1TrMs": 25,
            "angleApprox": "tangent",
            "b1Units": "percent",
            "b1CorrectionModel": "helms",
            "b1Factor": 0.4,
        }, js2_tan_dir)

        js2_lipp_dir = work / "ex2_js_lipp"
        js2_lipp_dir.mkdir()
        js2_lipp = run_js_mt_mri(ex2_files, {
            "mode": "mtsat",
            "mtFlipDeg": 6, "mtTrMs": 25,
            "pdFlipDeg": 6, "pdTrMs": 25,
            "t1FlipDeg": 21, "t1TrMs": 25,
            "angleApprox": "tangent",
            "b1Units": "percent",
            "b1CorrectionModel": "lipp",
            "b1Factor": 1.2,
        }, js2_lipp_dir)

        mtw2 = np.asarray(nib.load(ex2_files["mtw"]).get_fdata(dtype=np.float32))
        pdw2 = np.asarray(nib.load(ex2_files["pdw"]).get_fdata(dtype=np.float32))
        t1w2 = np.asarray(nib.load(ex2_files["t1w"]).get_fdata(dtype=np.float32))
        b1_2 = np.asarray(nib.load(ex2_files["b1map"]).get_fdata(dtype=np.float32)) * 0.01

        hmri2_sa = hmri_reference_2b7e548(
            mtw2, pdw2, t1w2, 6, 0.025, 6, 0.025, 21, 0.025,
            b1_rel=b1_2, small_angle_approx=True, b1_model="helms", b1_factor=0.4,
        )
        hmri2_tan = hmri_reference_2b7e548(
            mtw2, pdw2, t1w2, 6, 0.025, 6, 0.025, 21, 0.025,
            b1_rel=b1_2, small_angle_approx=False, b1_model="helms", b1_factor=0.4,
        )
        hmri2_lipp = hmri_reference_2b7e548(
            mtw2, pdw2, t1w2, 6, 0.025, 6, 0.025, 21, 0.025,
            b1_rel=b1_2, small_angle_approx=False, b1_model="lipp", b1_factor=1.2,
        )

        # T1 & MTR match live qMRLab 3.0.0 container with B1+ (qMRLab restricts T1 to MTw > 0)
        m2_t1_qmr = metrics(js2_sa["maps"]["t1"], qmr2["t1"], js2_sa["valid"]["t1"] & (mtw2 > 0), min_voxels=300000)
        m2_mtr_qmr = metrics(js2_sa["maps"]["mtr"], qmr2["mtr"], js2_sa["valid"]["mtr"], min_voxels=300000)
        # Documented qMRLab PR #497 MTSAT_exec.m:41 B1+ divergence
        m2_mtsat_qmr_div = metrics(js2_sa["maps"]["mtsat"], qmr2["mtsat"], js2_sa["valid"]["mtsat"], min_voxels=300000)
        # Exact hMRI 2b7e548 parity for small_angle+helms, tangent+helms, tangent+lipp
        m2_sa_hmri = metrics(js2_sa["maps"]["mtsat"], hmri2_sa["mtsat"], js2_sa["valid"]["mtsat"], min_voxels=300000)
        m2_tan_hmri = metrics(js2_tan["maps"]["mtsat"], hmri2_tan["mtsat"], js2_tan["valid"]["mtsat"], min_voxels=300000)
        m2_tan_t1_hmri = metrics(js2_tan["maps"]["t1"], hmri2_tan["t1"], js2_tan["valid"]["t1"], min_voxels=300000)
        m2_lipp_hmri = metrics(js2_lipp["maps"]["mtsat"], hmri2_lipp["mtsat"], js2_lipp["valid"]["mtsat"], min_voxels=300000)

        print("Example 2 (ds-mpm + B1+, small_angle vs live qMRLab 3.0.0):")
        print("  T1   :", m2_t1_qmr)
        print("  MTR  :", m2_mtr_qmr)
        print("  MTsat (documented qMRLab PR #497 hybrid divergence):", m2_mtsat_qmr_div)
        print("Example 2 (ds-mpm + B1+, JS vs hMRI 2b7e548):")
        print("  small_angle + helms MTsat:", m2_sa_hmri)
        print("  tangent + helms MTsat    :", m2_tan_hmri)
        print("  tangent + helms T1       :", m2_tan_t1_hmri)
        print("  tangent + lipp MTsat     :", m2_lipp_hmri)
        print("  JS tangent summary:", json.dumps(js2_tan["meta"]["overall"], indent=2))

        assert m2_t1_qmr["max_rel"] < 1e-5 and m2_t1_qmr["pearson_r"] > 0.999999, f"Ex2 T1 vs qMRLab failed: {m2_t1_qmr}"
        assert m2_mtr_qmr["max_rel"] < 1e-5 and m2_mtr_qmr["pearson_r"] > 0.999999, f"Ex2 MTR vs qMRLab failed: {m2_mtr_qmr}"
        assert m2_sa_hmri["max_rel"] < 1e-6, f"Ex2 small_angle hMRI failed: {m2_sa_hmri}"
        assert m2_tan_hmri["max_rel"] < 1e-6 and m2_tan_t1_hmri["max_rel"] < 1e-6, "Ex2 tangent hMRI failed"
        assert m2_lipp_hmri["max_rel"] < 1e-5 and m2_lipp_hmri["p99_abs"] < 1e-5, f"Ex2 lipp hMRI failed: {m2_lipp_hmri}"

        print("\nALL CONTAINER AND hMRI PARITY CHECKS PASSED.")


if __name__ == "__main__":
    main()
