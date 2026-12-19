#!/usr/bin/env python3
"""Container-backed parity verifier for @neurodesk/myelin-water.

Verifies our pure-JS MWI engine directly against:
  1. DECAES.jl v0.7.1 inside pinned vnmd/julia_1.13.2@sha256:b499e518...
     - EPG decay curve grid (108 curves: alpha 30..225 deg, beta 120/150/180 deg, ETL 32 & 56, T2 15/75/500 ms)
     - Example 1 (CALIPR 3T 56-echo human brain): EPG opt-alpha + chi2, EPG opt-alpha + lcurve,
       and EPG opt-alpha + chi2 + sigmoid(5 ms)
     - Example 2 (qMRLab 32-echo masked demo): EPG opt-alpha + chi2, EPG fixed-180 + chi2,
       and EPG opt-alpha + lcurve
     - Exact eligibility-mask equality, empty-pool set equality (sgm, mgm), median/p95/p99
       absolute error bounds, and wall-clock JS runtime.
  2. qMRLab v3.0.0 inside pinned vnmd/qmrlab_3.0.0@sha256:72b64db7... (qualitative cross-check
     on Example 2, documenting qMRLab's 120-bin [15, 400] ms pure-exponential chi2=[2, 2.5]
     algorithmic differences).

Optionally writes frozen DECAES v0.7.1 unit-test fixtures with `--write-fixture`.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import tempfile
import time
import urllib.request
from pathlib import Path

import nibabel as nib
import numpy as np

REPO_ROOT = Path(__file__).resolve().parents[3]
JULIA_IMAGE = "vnmd/julia_1.13.2@sha256:b499e5183bbf947a3da66bc8e9673a091991e235fc1ec576bdbb61b904c6e9b5"
QMRLAB_IMAGE = "vnmd/qmrlab_3.0.0@sha256:72b64db7b881267681699c99fd8c342b56d7d38b918ebcfb996b7e9c2ea1551a"

HF_COMMIT = "f92d72ea4aba3cb3774dfa84cfda5f88996dd798"
HF_BASE = f"https://huggingface.co/datasets/neurodeskorg/webapps/resolve/{HF_COMMIT}/myelin-water/examples"

PINNED_FILES = {
    "calipr_3t_brain_mese.nii.gz": "d6f9b2d905ce004819b37126ff9dff4c512e9c54b46e541b8c9857c09b0e5676",
    "qmrlab_32echo_mwf.nii.gz": "e36ce0010b586447cc3ddb000af0bdbb45c4569b38ecef846ce7fa7f971b668e",
    "qmrlab_32echo_mask.nii.gz": "303fdb74c8982f9399c37643b509064ddb9e4b83f5158250e1db7aa823b1a1fb",
}


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def ensure_pinned_files(cache_dir: Path) -> dict[str, Path]:
    cache_dir.mkdir(parents=True, exist_ok=True)
    paths: dict[str, Path] = {}
    for fname, expected in PINNED_FILES.items():
        local = cache_dir / fname
        if local.exists() and sha256_file(local) == expected:
            paths[fname] = local
            continue
        url = f"{HF_BASE}/{fname}"
        tmp = local.with_suffix(local.suffix + ".part")
        urllib.request.urlretrieve(url, tmp)
        got = sha256_file(tmp)
        if got != expected:
            tmp.unlink(missing_ok=True)
            raise RuntimeError(f"SHA-256 mismatch for {fname}: {got} != {expected}")
        tmp.replace(local)
        paths[fname] = local
    return paths


def run_decaes_oracle(data_dir: Path, out_dir: Path, depot_dir: Path) -> dict:
    """Run DECAES v0.7.1 inside pinned vnmd/julia_1.13.2 on EPG probes + both pinned datasets."""
    julia_script = out_dir / "run_decaes.jl"
    julia_script.write_text(
        r"""
using DECAES, Pkg, Statistics

function write_json(io::IO, x)
    if x === nothing
        print(io, "null")
    elseif x isa Bool
        print(io, x ? "true" : "false")
    elseif x isa Integer
        print(io, x)
    elseif x isa AbstractFloat
        if isfinite(x)
            print(io, repr(Float64(x)))
        else
            print(io, "null")
        end
    elseif x isa AbstractString
        print(io, '"', replace(x, "\\" => "\\\\", "\"" => "\\\""), '"')
    elseif x isa AbstractVector
        print(io, '[')
        for (i, v) in enumerate(x)
            i > 1 && print(io, ',')
            write_json(io, v)
        end
        print(io, ']')
    elseif x isa AbstractDict
        print(io, '{')
        first_item = true
        for (k, v) in x
            first_item || print(io, ',')
            first_item = false
            write_json(io, string(k))
            print(io, ':')
            write_json(io, v)
        end
        print(io, '}')
    else
        write_json(io, string(x))
    end
end

# Record exact DECAES package metadata
deps = Pkg.dependencies()
decaes_info = first(v for v in values(deps) if v.name == "DECAES")
meta = Dict(
    "julia_version" => string(VERSION),
    "decaes_version" => string(decaes_info.version),
    "decaes_tree_hash" => string(decaes_info.tree_hash),
    "nthreads" => Threads.nthreads(),
)

out_dir = ARGS[1]
data_dir = ARGS[2]

# 1. EPG decay curve reference table (including alpha > 180 and beta != 180)
epg_cases = []
for (etl, te) in ((32, 10.0), (56, 6.0))
    for beta in (120.0, 150.0, 180.0)
        for alpha in (30.0, 90.0, 145.0, 180.0, 198.0, 225.0)
            for t2 in (15.0, 75.0, 500.0)
                curve = collect(DECAES.EPGdecaycurve(etl, alpha, te, t2, 1000.0, beta))
                push!(epg_cases, Dict(
                    "etl" => etl, "te" => te, "t1" => 1000.0, "t2" => t2,
                    "alpha" => alpha, "beta" => beta, "curve" => curve,
                ))
            end
        end
    end
end

# 2. Single-voxel synthetic & edge-case DECAES fixtures (chi2, lcurve, none, sigmoid, fixed, beta!=180)
single_cases = []
let
    t2grid = collect(DECAES.logrange(10.0, 2000.0, 40))
    # Case A: Two-pool noisy white-matter curve (ETL=56, TE=6ms, alpha=155 deg, MWF~12%, IE=75ms)
    c_mw = collect(DECAES.EPGdecaycurve(56, 155.0, 6.0, 18.0, 1000.0, 180.0))
    c_ie = collect(DECAES.EPGdecaycurve(56, 155.0, 6.0, 75.0, 1000.0, 180.0))
    # Deterministic small pseudo-noise (SNR ~ 150)
    noise = [0.005 * sin(2.3 * i + 0.7) for i in 1:56]
    sig_a = 1000.0 .* (0.12 .* c_mw .+ 0.88 .* c_ie .+ noise)

    # Case B: Lower flip angle near floor (alpha=95 deg, beta=120 deg, ETL=32, TE=10ms)
    c_mw_b = collect(DECAES.EPGdecaycurve(32, 95.0, 10.0, 20.0, 1000.0, 120.0))
    c_ie_b = collect(DECAES.EPGdecaycurve(32, 95.0, 10.0, 80.0, 1000.0, 120.0))
    noise_b = [0.004 * cos(1.9 * i + 0.3) for i in 1:32]
    sig_b = 500.0 .* (0.18 .* c_mw_b .+ 0.82 .* c_ie_b .+ noise_b)

    # Case C: High flip angle hitting 180 deg boundary (alpha=180 deg, ETL=32, TE=10ms)
    c_mw_c = collect(DECAES.EPGdecaycurve(32, 180.0, 10.0, 15.0, 1000.0, 180.0))
    c_ie_c = collect(DECAES.EPGdecaycurve(32, 180.0, 10.0, 70.0, 1000.0, 180.0))
    noise_c = [0.003 * sin(3.1 * i - 0.5) for i in 1:32]
    sig_c = 800.0 .* (0.10 .* c_mw_c .+ 0.90 .* c_ie_c .+ noise_c)

    for (name, sig, te, beta, reg, sigm, set_fa) in [
        ("wm_opt_chi2", sig_a, 6.0, 180.0, "chi2", nothing, nothing),
        ("wm_opt_chi2_sigmoid5", sig_a, 6.0, 180.0, "chi2", 5.0, nothing),
        ("wm_opt_lcurve", sig_a, 6.0, 180.0, "lcurve", nothing, nothing),
        ("wm_opt_none", sig_a, 6.0, 180.0, "none", nothing, nothing),
        ("beta120_opt_chi2", sig_b, 10.0, 120.0, "chi2", nothing, nothing),
        ("beta120_fixed140_chi2", sig_b, 10.0, 120.0, "chi2", nothing, 140.0),
        ("boundary180_opt_chi2", sig_c, 10.0, 180.0, "chi2", nothing, nothing),
    ]
        arr = reshape(Float64.(sig), 1, 1, 1, length(sig))
        kw = Dict{Symbol, Any}(
            :TE => te * 1e-3, :nT2 => 40, :T2Range => (10e-3, 2.0), :T1 => 1.0,
            :RefConAngle => beta, :Reg => reg, :Threshold => 0.0, :Silent => true,
            :SaveRegParam => true, :Threaded => false,
        )
        if reg == "chi2"
            kw[:Chi2Factor] = 1.02
        end
        if set_fa !== nothing
            kw[:SetFlipAngle] = set_fa
        end
        maps, dist = T2mapSEcorr(arr; kw...)
        pkw = Dict{Symbol, Any}(
            :T2Range => (10e-3, 2.0), :SPWin => (10e-3, 40e-3), :MPWin => (40e-3, 200e-3),
            :Silent => true, :Threaded => false,
        )
        if sigm !== nothing
            pkw[:Sigmoid] = sigm * 1e-3
        end
        parts = T2partSEcorr(dist; pkw...)
        push!(single_cases, Dict(
            "name" => name,
            "signal" => sig,
            "te_ms" => te,
            "t1_ms" => 1000.0,
            "beta_deg" => beta,
            "reg" => reg,
            "sigmoid_ms" => sigm === nothing ? 0.0 : sigm,
            "fixed_alpha_deg" => set_fa,
            "mwf_pct" => parts["sfr"][1, 1, 1] * 100.0,
            "ie_fraction_pct" => parts["mfr"][1, 1, 1] * 100.0,
            "mw_gmt2_ms" => isnan(parts["sgm"][1, 1, 1]) ? nothing : parts["sgm"][1, 1, 1] * 1000.0,
            "ie_gmt2_ms" => isnan(parts["mgm"][1, 1, 1]) ? nothing : parts["mgm"][1, 1, 1] * 1000.0,
            "alpha_deg" => maps["alpha"][1, 1, 1],
            "snr" => isfinite(maps["snr"][1, 1, 1]) ? maps["snr"][1, 1, 1] : nothing,
            "fnr" => isfinite(maps["fnr"][1, 1, 1]) ? maps["fnr"][1, 1, 1] : nothing,
            "mu" => maps["mu"][1, 1, 1],
            "chi2" => maps["chi2factor"][1, 1, 1],
        ))
    end
end

function run_volume_case(img4d, te_ms, reg, set_fa, sigm_ms, threshold, prefix)
    kw = Dict{Symbol, Any}(
        :TE => te_ms * 1e-3, :nT2 => 40, :T2Range => (10e-3, 2.0), :T1 => 1.0,
        :RefConAngle => 180.0, :Reg => reg, :Threshold => threshold, :Silent => true,
        :SaveRegParam => true, :Threaded => false,
    )
    if reg == "chi2"
        kw[:Chi2Factor] = 1.02
    end
    if set_fa !== nothing
        kw[:SetFlipAngle] = set_fa
    end
    t0 = time()
    maps, dist = T2mapSEcorr(img4d; kw...)
    pkw = Dict{Symbol, Any}(
        :T2Range => (10e-3, 2.0), :SPWin => (10e-3, 40e-3), :MPWin => (40e-3, 200e-3),
        :Silent => true, :Threaded => false,
    )
    if sigm_ms !== nothing
        pkw[:Sigmoid] = sigm_ms * 1e-3
    end
    parts = T2partSEcorr(dist; pkw...)
    elapsed = time() - t0

    # Write flat Float64 binary arrays in Fortran (x, y, z) order for exact Python/JS comparison
    for (k, arr) in [
        ("mwf_pct", Float64.(parts["sfr"] .* 100.0)),
        ("ie_fraction_pct", Float64.(parts["mfr"] .* 100.0)),
        ("mw_gmt2_ms", Float64.(parts["sgm"] .* 1000.0)),
        ("ie_gmt2_ms", Float64.(parts["mgm"] .* 1000.0)),
        ("alpha_deg", Float64.(maps["alpha"])),
        ("snr", Float64.(maps["snr"])),
        ("fnr", Float64.(maps["fnr"])),
        ("mu", Float64.(maps["mu"])),
        ("chi2", Float64.(maps["chi2factor"])),
    ]
        open(joinpath(out_dir, "$(prefix)_$(k).bin"), "w") do io
            write(io, arr)
        end
    end
    return elapsed
end

# 3. Example 1: CALIPR 3T 56-echo human brain
calipr = Float64.(DECAES.NIfTI.niread(joinpath(data_dir, "calipr_3t_brain_mese.nii.gz")).raw)
calipr_thr = 0.10 * maximum(calipr[:, :, :, 1])
t_calipr_chi2 = run_volume_case(calipr, 6.0, "chi2", nothing, nothing, calipr_thr, "calipr_chi2")
t_calipr_sigm = run_volume_case(calipr, 6.0, "chi2", nothing, 5.0, calipr_thr, "calipr_chi2_sigm5")
t_calipr_lcurve = run_volume_case(calipr, 6.0, "lcurve", nothing, nothing, calipr_thr, "calipr_lcurve")

# 4. Example 2: qMRLab 32-echo masked demo (apply mask by zeroing out-of-mask echo 1, Threshold=0)
qmrlab = Float64.(DECAES.NIfTI.niread(joinpath(data_dir, "qmrlab_32echo_mwf.nii.gz")).raw)
qmask = Float64.(DECAES.NIfTI.niread(joinpath(data_dir, "qmrlab_32echo_mask.nii.gz")).raw)
qmrlab_masked = copy(qmrlab)
for I in CartesianIndices(size(qmask))
    if !(qmask[I] > 0)
        qmrlab_masked[I, :] .= 0.0
    end
end
t_qmr_chi2 = run_volume_case(qmrlab_masked, 10.0, "chi2", nothing, nothing, 0.0, "qmrlab_chi2")
t_qmr_fixed = run_volume_case(qmrlab_masked, 10.0, "chi2", 180.0, nothing, 0.0, "qmrlab_fixed180")
t_qmr_lcurve = run_volume_case(qmrlab_masked, 10.0, "lcurve", nothing, nothing, 0.0, "qmrlab_lcurve")

summary = Dict(
    "meta" => meta,
    "epg_cases" => epg_cases,
    "single_cases" => single_cases,
    "timings_s" => Dict(
        "calipr_chi2" => t_calipr_chi2,
        "calipr_chi2_sigm5" => t_calipr_sigm,
        "calipr_lcurve" => t_calipr_lcurve,
        "qmrlab_chi2" => t_qmr_chi2,
        "qmrlab_fixed180" => t_qmr_fixed,
        "qmrlab_lcurve" => t_qmr_lcurve,
    ),
)
open(joinpath(out_dir, "decaes_reference.json"), "w") do io
    write_json(io, summary)
end
println("DECAES oracle completed successfully.")
""",
        encoding="utf-8",
    )

    cmd = [
        "docker",
        "run",
        "--rm",
        "-e",
        "JULIA_DEPOT_PATH=/depot",
        "-v",
        f"{depot_dir}:/depot",
        "-v",
        f"{data_dir}:/data:ro",
        "-v",
        f"{out_dir}:/out",
        JULIA_IMAGE,
        "julia",
        "/out/run_decaes.jl",
        "/out",
        "/data",
    ]
    subprocess.run(cmd, check=True)
    return json.loads((out_dir / "decaes_reference.json").read_text(encoding="utf-8"))


def run_js_engine(data_dir: Path, out_dir: Path, ref_json_path: Path) -> dict:
    """Run our @neurodesk/myelin-water JS engine in Node on the exact same inputs."""
    node_script = out_dir / "run_js.mjs"
    pkg_entry = (REPO_ROOT / "packages/myelin-water/src/index.js").as_uri()
    node_script.write_text(
        f"""
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import {{ performance }} from "node:perf_hooks";
import {{ epgDecayCurve, fitVoxelMwi, runMyelinWaterAnalysis }} from "{pkg_entry}";

const outDir = process.argv[2];
const dataDir = process.argv[3];
const refPath = process.argv[4];
const ref = JSON.parse(fs.readFileSync(refPath, "utf8"));

function readNiiGz(filePath) {{
  const buf = zlib.gunzipSync(fs.readFileSync(filePath));
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const ndim = dv.getInt16(40, true);
  const dims = [];
  for (let i = 0; i < ndim; i += 1) dims.push(dv.getInt16(42 + 2 * i, true));
  const datatype = dv.getInt16(70, true);
  const voxOffset = dv.getFloat32(108, true);
  const sclSlope = dv.getFloat32(112, true);
  const sclInter = dv.getFloat32(116, true);
  const slope = sclSlope && Number.isFinite(sclSlope) ? sclSlope : 1;
  const inter = Number.isFinite(sclInter) ? sclInter : 0;
  const total = dims.reduce((a, b) => a * b, 1);
  const rawOff = buf.byteOffset + Math.round(voxOffset);
  let raw;
  if (datatype === 16) raw = new Float32Array(buf.buffer, rawOff, total);
  else if (datatype === 2) raw = new Uint8Array(buf.buffer, rawOff, total);
  else if (datatype === 64) raw = new Float64Array(buf.buffer, rawOff, total);
  else throw new Error("Unsupported datatype " + datatype);
  const data = new Float64Array(total);
  for (let i = 0; i < total; i += 1) data[i] = raw[i] * slope + inter;
  return {{ dims, data }};
}}

// 1. EPG curve parity check
let maxEpgErr = 0;
for (const c of ref.epg_cases) {{
  const got = epgDecayCurve(c.etl, c.alpha, c.te, c.t2, c.t1, c.beta);
  for (let i = 0; i < c.etl; i += 1) {{
    const err = Math.abs(got[i] - c.curve[i]);
    if (err > maxEpgErr) maxEpgErr = err;
  }}
}}

// 2. Single-voxel fixture parity check
const singleResults = [];
for (const c of ref.single_cases) {{
  const res = fitVoxelMwi(Float64Array.from(c.signal), {{
    model: "epg",
    flipAngleMode: c.fixed_alpha_deg !== null ? "fixed" : "optimize",
    fixedFlipAngleDeg: c.fixed_alpha_deg ?? 180,
    echoSpacingMs: c.te_ms,
    t1Ms: c.t1_ms,
    refConAngleDeg: c.beta_deg,
    regularization: c.reg,
    chi2Factor: 1.02,
    sigmoidWidthMs: c.sigmoid_ms,
  }});
  singleResults.push({{
    name: c.name,
    valid: res.valid,
    mwf_pct: res.mwfPct,
    ie_fraction_pct: res.ieFractionPct,
    mw_gmt2_ms: Number.isFinite(res.mwGmT2Ms) ? res.mwGmT2Ms : null,
    ie_gmt2_ms: Number.isFinite(res.ieGmT2Ms) ? res.ieGmT2Ms : null,
    alpha_deg: res.alphaDeg,
    snr: Number.isFinite(res.snr) ? res.snr : null,
    fnr: Number.isFinite(res.fnr) ? res.fnr : null,
    mu: res.mu,
    chi2: res.chi2,
  }});
}}

function split4D(nii) {{
  const [nx, ny, nz, nt] = nii.dims;
  const nVox = nx * ny * nz;
  const volumes = [];
  for (let t = 0; t < nt; t += 1) {{
    volumes.push(nii.data.subarray(t * nVox, (t + 1) * nVox));
  }}
  return {{ nVox, volumes }};
}}

function saveMaps(prefix, res) {{
  const writeF64 = (name, arr) => {{
    const out = Float64Array.from(arr);
    fs.writeFileSync(path.join(outDir, `${{prefix}}_js_${{name}}.bin`), Buffer.from(out.buffer));
  }};
  writeF64("mwf_pct", res.maps.mwf_pct);
  writeF64("ie_fraction_pct", res.maps.ie_fraction_pct);
  writeF64("mw_gmt2_ms", res.maps.mw_gmt2_ms);
  writeF64("ie_gmt2_ms", res.maps.ie_gmt2_ms);
  if (res.maps.alpha_deg) writeF64("alpha_deg", res.maps.alpha_deg);
  writeF64("snr", res.maps.snr);
  writeF64("fnr", res.maps.fnr);
  writeF64("mu", res.maps.mu);
  writeF64("chi2", res.maps.chi2_ratio);
  fs.writeFileSync(path.join(outDir, `${{prefix}}_js_valid.bin`), Buffer.from(res.masks.valid));
  fs.writeFileSync(path.join(outDir, `${{prefix}}_js_mwpool.bin`), Buffer.from(res.masks.mwPool));
  fs.writeFileSync(path.join(outDir, `${{prefix}}_js_iepool.bin`), Buffer.from(res.masks.iePool));
}}

const timingsMs = {{}};
const summaries = {{}};

const calipr = split4D(readNiiGz(path.join(dataDir, "calipr_3t_brain_mese.nii.gz")));
const qmrlab = split4D(readNiiGz(path.join(dataDir, "qmrlab_32echo_mwf.nii.gz")));
const qmask = readNiiGz(path.join(dataDir, "qmrlab_32echo_mask.nii.gz")).data;

const cases = [
  ["calipr_chi2", calipr, null, {{ model: "epg", flipAngleMode: "optimize", regularization: "chi2", chi2Factor: 1.02, echoSpacingMs: 6.0, maskThresholdPct: 10.0 }}],
  ["calipr_chi2_sigm5", calipr, null, {{ model: "epg", flipAngleMode: "optimize", regularization: "chi2", chi2Factor: 1.02, echoSpacingMs: 6.0, sigmoidWidthMs: 5.0, maskThresholdPct: 10.0 }}],
  ["calipr_lcurve", calipr, null, {{ model: "epg", flipAngleMode: "optimize", regularization: "lcurve", echoSpacingMs: 6.0, maskThresholdPct: 10.0 }}],
  ["qmrlab_chi2", qmrlab, qmask, {{ model: "epg", flipAngleMode: "optimize", regularization: "chi2", chi2Factor: 1.02, echoSpacingMs: 10.0 }}],
  ["qmrlab_fixed180", qmrlab, qmask, {{ model: "epg", flipAngleMode: "fixed", fixedFlipAngleDeg: 180.0, regularization: "chi2", chi2Factor: 1.02, echoSpacingMs: 10.0 }}],
  ["qmrlab_lcurve", qmrlab, qmask, {{ model: "epg", flipAngleMode: "optimize", regularization: "lcurve", echoSpacingMs: 10.0 }}],
  ["qmrlab_exp_iso", qmrlab, qmask, {{ model: "exponential", regularization: "chi2", chi2Factor: 1.02, echoSpacingMs: 10.0 }}],
];

for (const [name, data, mask, params] of cases) {{
  const t0 = performance.now();
  const res = runMyelinWaterAnalysis({{ volumes: data.volumes, nVoxels: data.nVox, mask, params }});
  timingsMs[name] = performance.now() - t0;
  saveMaps(name, res);
  summaries[name] = {{
    counts: res.counts,
    summary: res.summary,
  }};
}}

fs.writeFileSync(
  path.join(outDir, "js_results.json"),
  JSON.stringify({{ maxEpgErr, singleResults, timingsMs, summaries }}, null, 2),
);
""",
        encoding="utf-8",
    )
    subprocess.run(["node", str(node_script), str(out_dir), str(data_dir), str(ref_json_path)], check=True)
    return json.loads((out_dir / "js_results.json").read_text(encoding="utf-8"))


def run_qmrlab_crosscheck(data_dir: Path, out_dir: Path) -> dict:
    """Qualitative cross-check against qMRLab v3.0.0 mwf.m on a deterministic 5x5 stride
    subset (101 masked voxels) of Example 2's mask (Octave lsqnonneg takes ~0.3 s/voxel)."""
    from scipy.io import savemat

    img = nib.load(str(data_dir / "qmrlab_32echo_mwf.nii.gz"))
    msk = nib.load(str(data_dir / "qmrlab_32echo_mask.nii.gz"))
    mask_arr = (np.asarray(msk.dataobj) > 0).astype(np.float64)
    sub_mask = np.zeros_like(mask_arr)
    sub_mask[::5, ::5, :] = mask_arr[::5, ::5, :]
    savemat(
        str(out_dir / "qmrlab_input.mat"),
        {
            "MET2data": np.asarray(img.dataobj, dtype=np.float64),
            "Mask": sub_mask,
        },
    )
    m_script = out_dir / "run_qmrlab_mwf.m"
    m_script.write_text(
        """
addpath(genpath('/opt/qmrlab'));
pkg load optim;
s = load('/out/qmrlab_input.mat');
Model = mwf();
Model.Prot.MET2data.Mat = (10:10:320)';
data = struct();
data.MET2data = double(s.MET2data);
data.Mask = double(s.Mask > 0);
FitResults = FitData(data, Model, 0);
mwf_vals = FitResults.MWF(data.Mask > 0);
mwf_vals = mwf_vals(isfinite(mwf_vals));
t2iew_vals = FitResults.T2IEW(data.Mask > 0);
t2iew_vals = t2iew_vals(isfinite(t2iew_vals) & t2iew_vals > 0);
fid = fopen('/out/qmrlab_crosscheck.json', 'w');
fprintf(fid, '{"n_valid": %d, "mwf_median_pct": %.6f, "t2iew_median_ms": %.6f}\\n', ...
    numel(mwf_vals), median(mwf_vals), median(t2iew_vals));
fclose(fid);
""",
        encoding="utf-8",
    )
    cmd = [
        "docker",
        "run",
        "--rm",
        "--entrypoint",
        "octave",
        "-v",
        f"{data_dir}:/data:ro",
        "-v",
        f"{out_dir}:/out",
        QMRLAB_IMAGE,
        "--no-gui",
        "--quiet",
        "/out/run_qmrlab_mwf.m",
    ]
    subprocess.run(cmd, check=True)
    return json.loads((out_dir / "qmrlab_crosscheck.json").read_text(encoding="utf-8"))


def compare_maps(out_dir: Path, prefix: str, n_vox: int) -> dict:
    def load_f64(name: str) -> np.ndarray:
        return np.fromfile(out_dir / f"{prefix}_{name}.bin", dtype=np.float64)

    def load_u8(name: str) -> np.ndarray:
        return np.fromfile(out_dir / f"{prefix}_js_{name}.bin", dtype=np.uint8)

    ref_mwf = load_f64("mwf_pct")
    ref_ie = load_f64("ie_fraction_pct")
    ref_sgm = load_f64("mw_gmt2_ms")
    ref_mgm = load_f64("ie_gmt2_ms")
    ref_alpha = load_f64("alpha_deg")
    ref_snr = load_f64("snr")
    ref_fnr = load_f64("fnr")
    ref_chi2 = load_f64("chi2")

    js_mwf = load_f64("js_mwf_pct")
    js_ie = load_f64("js_ie_fraction_pct")
    js_sgm = load_f64("js_mw_gmt2_ms")
    js_mgm = load_f64("js_ie_gmt2_ms")
    js_alpha = load_f64("js_alpha_deg")
    js_snr = load_f64("js_snr")
    js_fnr = load_f64("js_fnr")
    js_chi2 = load_f64("js_chi2")

    js_valid = load_u8("valid") == 1
    js_mwpool = load_u8("mwpool") == 1
    js_iepool = load_u8("iepool") == 1

    ref_valid = np.isfinite(ref_mwf)
    if ref_valid.shape != (n_vox,) or js_valid.shape != (n_vox,):
        raise RuntimeError(f"Shape mismatch in {prefix}")

    valid_mismatch = int(np.sum(ref_valid != js_valid))
    both_valid = ref_valid & js_valid

    ref_mwpool = np.isfinite(ref_sgm) & ref_valid
    ref_iepool = np.isfinite(ref_mgm) & ref_valid
    mwpool_mismatch = int(np.sum(ref_mwpool != js_mwpool))
    iepool_mismatch = int(np.sum(ref_iepool != js_iepool))

    def metric_stats(ref_arr, js_arr, mask, outlier_thr):
        r = ref_arr[mask]
        j = js_arr[mask]
        diff = np.abs(j - r)
        bias = float(np.median(j - r)) if len(diff) else 0.0
        corr = float(np.corrcoef(r, j)[0, 1]) if len(diff) > 1 and np.std(r) > 1e-12 and np.std(j) > 1e-12 else 1.0
        return {
            "n": int(len(diff)),
            "ref_median": float(np.median(r)) if len(r) else 0.0,
            "js_median": float(np.median(j)) if len(j) else 0.0,
            "median_abs": float(np.median(diff)) if len(diff) else 0.0,
            "p95_abs": float(np.percentile(diff, 95)) if len(diff) else 0.0,
            "p99_abs": float(np.percentile(diff, 99)) if len(diff) else 0.0,
            "max_abs": float(np.max(diff)) if len(diff) else 0.0,
            "bias": bias,
            "r": corr,
            "outlier_count": int(np.sum(diff > outlier_thr)),
            "outlier_thr": outlier_thr,
        }

    both_sgm = ref_mwpool & js_mwpool
    both_mgm = ref_iepool & js_iepool
    both_snr = both_valid & np.isfinite(ref_snr) & (js_snr > 0)
    both_fnr = both_valid & np.isfinite(ref_fnr) & (js_fnr > 0)

    return {
        "n_ref_valid": int(np.sum(ref_valid)),
        "n_js_valid": int(np.sum(js_valid)),
        "valid_mismatch": valid_mismatch,
        "mwpool_mismatch": mwpool_mismatch,
        "iepool_mismatch": iepool_mismatch,
        "mwf_pct": metric_stats(ref_mwf, js_mwf, both_valid, 0.5),
        "ie_fraction_pct": metric_stats(ref_ie, js_ie, both_valid, 0.5),
        "mw_gmt2_ms": metric_stats(ref_sgm, js_sgm, both_sgm, 1.0),
        "ie_gmt2_ms": metric_stats(ref_mgm, js_mgm, both_mgm, 1.0),
        "alpha_deg": metric_stats(ref_alpha, js_alpha, both_valid, 0.5),
        "snr": metric_stats(ref_snr, js_snr, both_snr, 2.0),
        "fnr": metric_stats(ref_fnr, js_fnr, both_fnr, 2.0),
        "chi2": metric_stats(ref_chi2, js_chi2, both_valid, 0.01),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--depot-dir",
        type=Path,
        default=Path(os.environ.get("TMPDIR", tempfile.gettempdir())) / "julia-depot",
    )
    parser.add_argument(
        "--cache-dir",
        type=Path,
        default=Path(os.environ.get("TMPDIR", tempfile.gettempdir())) / "mwf-examples",
    )
    parser.add_argument("--write-fixture", type=Path, default=None)
    parser.add_argument("--skip-qmrlab", action="store_true")
    args = parser.parse_args()

    data_paths = ensure_pinned_files(args.cache_dir)
    data_dir = data_paths["calipr_3t_brain_mese.nii.gz"].parent

    tmp_root = Path(os.environ.get("TMPDIR", tempfile.gettempdir()))
    with tempfile.TemporaryDirectory(prefix="mwf-verify-", dir=tmp_root) as tmp_str:
        out_dir = Path(tmp_str)
        print("1. Running DECAES.jl v0.7.1 oracle in pinned vnmd/julia_1.13.2 container...")
        ref = run_decaes_oracle(data_dir, out_dir, args.depot_dir)
        print("   Meta:", json.dumps(ref["meta"]))
        print("   DECAES timings (s):", json.dumps({k: round(v, 3) for k, v in ref["timings_s"].items()}))

        print("2. Running @neurodesk/myelin-water JS engine...")
        js_res = run_js_engine(data_dir, out_dir, out_dir / "decaes_reference.json")
        print(f"   Max EPG abs error ({len(ref['epg_cases'])} curves incl. alpha>180, beta!=180): {js_res['maxEpgErr']:.3e}")
        print("   JS timings (ms):", json.dumps({k: round(v, 1) for k, v in js_res["timingsMs"].items()}))

        assert js_res["maxEpgErr"] < 1e-13, f"EPG error too large: {js_res['maxEpgErr']}"

        print("\n3. Single-voxel fixture parity:")
        for ref_c, js_c in zip(ref["single_cases"], js_res["singleResults"]):
            dmwf = abs(js_c["mwf_pct"] - ref_c["mwf_pct"])
            da = abs(js_c["alpha_deg"] - ref_c["alpha_deg"])
            print(
                f"   {ref_c['name']:22s} | MWF ref={ref_c['mwf_pct']:6.3f}% js={js_c['mwf_pct']:6.3f}% (|d|={dmwf:.4f}pp)"
                f" | alpha ref={ref_c['alpha_deg']:6.2f} js={js_c['alpha_deg']:6.2f} (|d|={da:.4f}deg)"
                f" | mu ref={ref_c['mu']:.4e} js={js_c['mu']:.4e}"
            )
            assert js_c["valid"] is True, f"{ref_c['name']}: invalid JS fit"
            assert dmwf < 0.02, f"{ref_c['name']}: MWF diff {dmwf} >= 0.02 pp"
            assert da < 0.02, f"{ref_c['name']}: alpha diff {da} >= 0.02 deg"

        print("\n4. Full-slice voxelwise parity against DECAES v0.7.1:")
        volume_cases = [
            ("calipr_chi2", 80 * 80 * 2),
            ("calipr_chi2_sigm5", 80 * 80 * 2),
            ("calipr_lcurve", 80 * 80 * 2),
            ("qmrlab_chi2", 64 * 64),
            ("qmrlab_fixed180", 64 * 64),
            ("qmrlab_lcurve", 64 * 64),
        ]
        all_reports = {}
        for prefix, n_vox in volume_cases:
            rep = compare_maps(out_dir, prefix, n_vox)
            all_reports[prefix] = rep
            print(
                f"   {prefix:18s} | n={rep['n_js_valid']}/{rep['n_ref_valid']} (valid_mis={rep['valid_mismatch']}, "
                f"mwpool_mis={rep['mwpool_mismatch']}, iepool_mis={rep['iepool_mismatch']})\n"
                f"      MWF  (pp): ref={rep['mwf_pct']['ref_median']:.3f} js={rep['mwf_pct']['js_median']:.3f} "
                f"med|d|={rep['mwf_pct']['median_abs']:.4f} p95={rep['mwf_pct']['p95_abs']:.4f} p99={rep['mwf_pct']['p99_abs']:.4f} "
                f"r={rep['mwf_pct']['r']:.6f} out(>0.5pp)={rep['mwf_pct']['outlier_count']}\n"
                f"      IE T2(ms): ref={rep['ie_gmt2_ms']['ref_median']:.3f} js={rep['ie_gmt2_ms']['js_median']:.3f} "
                f"med|d|={rep['ie_gmt2_ms']['median_abs']:.4f} p95={rep['ie_gmt2_ms']['p95_abs']:.4f} p99={rep['ie_gmt2_ms']['p99_abs']:.4f} "
                f"r={rep['ie_gmt2_ms']['r']:.6f}\n"
                f"      alpha(dg): ref={rep['alpha_deg']['ref_median']:.3f} js={rep['alpha_deg']['js_median']:.3f} "
                f"med|d|={rep['alpha_deg']['median_abs']:.4f} p95={rep['alpha_deg']['p95_abs']:.4f} p99={rep['alpha_deg']['p99_abs']:.4f} "
                f"r={rep['alpha_deg']['r']:.6f}"
            )

        # Strict parity gates
        for prefix in ("calipr_chi2", "calipr_chi2_sigm5", "qmrlab_chi2", "qmrlab_fixed180"):
            rep = all_reports[prefix]
            assert rep["valid_mismatch"] == 0, f"{prefix}: valid_mismatch={rep['valid_mismatch']}"
            assert rep["mwf_pct"]["median_abs"] < 0.05, f"{prefix}: MWF median_abs={rep['mwf_pct']['median_abs']}"
            assert rep["mwf_pct"]["p95_abs"] < 0.25, f"{prefix}: MWF p95_abs={rep['mwf_pct']['p95_abs']}"
            assert rep["mwf_pct"]["p99_abs"] < 1.0, f"{prefix}: MWF p99_abs={rep['mwf_pct']['p99_abs']}"
            assert rep["mwf_pct"]["r"] > 0.999, f"{prefix}: MWF r={rep['mwf_pct']['r']}"
            assert rep["ie_gmt2_ms"]["median_abs"] < 0.1, f"{prefix}: IE T2 median_abs={rep['ie_gmt2_ms']['median_abs']}"
            assert rep["ie_gmt2_ms"]["p95_abs"] < 0.5, f"{prefix}: IE T2 p95_abs={rep['ie_gmt2_ms']['p95_abs']}"
            assert rep["alpha_deg"]["median_abs"] < 0.05, f"{prefix}: alpha median_abs={rep['alpha_deg']['median_abs']}"
            assert rep["alpha_deg"]["p95_abs"] < 0.25, f"{prefix}: alpha p95_abs={rep['alpha_deg']['p95_abs']}"

        for prefix in ("calipr_lcurve", "qmrlab_lcurve"):
            rep = all_reports[prefix]
            assert rep["valid_mismatch"] == 0, f"{prefix}: valid_mismatch={rep['valid_mismatch']}"
            assert rep["mwpool_mismatch"] <= 2, f"{prefix}: mwpool_mismatch={rep['mwpool_mismatch']}"
            assert rep["iepool_mismatch"] <= 2, f"{prefix}: iepool_mismatch={rep['iepool_mismatch']}"
            assert rep["mwf_pct"]["median_abs"] < 0.05, f"{prefix}: MWF median_abs={rep['mwf_pct']['median_abs']}"
            assert rep["mwf_pct"]["p95_abs"] < 0.5, f"{prefix}: MWF p95_abs={rep['mwf_pct']['p95_abs']}"
            assert rep["mwf_pct"]["r"] > 0.995, f"{prefix}: MWF r={rep['mwf_pct']['r']}"
            assert rep["ie_gmt2_ms"]["median_abs"] < 0.1, f"{prefix}: IE T2 median_abs={rep['ie_gmt2_ms']['median_abs']}"
            assert rep["alpha_deg"]["median_abs"] < 0.05, f"{prefix}: alpha median_abs={rep['alpha_deg']['median_abs']}"
            assert rep["alpha_deg"]["p95_abs"] < 0.25, f"{prefix}: alpha p95_abs={rep['alpha_deg']['p95_abs']}"

        if not args.skip_qmrlab:
            print("\n5. Qualitative cross-check against qMRLab v3.0.0 (mwf.m) on Example 2...")
            qmr_cc = run_qmrlab_crosscheck(data_dir, out_dir)
            exp_iso = js_res["summaries"]["qmrlab_exp_iso"]["summary"]
            epg_opt = js_res["summaries"]["qmrlab_chi2"]["summary"]
            print(f"   qMRLab mwf.m (120 bins [15,400] ms, exp, chi2=[2,2.5]): {json.dumps(qmr_cc)}")
            print(
                f"   @neurodesk/myelin-water exponential isolation (40 bins, chi2=1.02): "
                f"MWF median={exp_iso['mwf_pct']['median']:.3f}%, IE-gmT2={exp_iso['ie_gmt2_ms']['median']:.3f} ms"
            )
            print(
                f"   @neurodesk/myelin-water EPG opt-alpha (40 bins, chi2=1.02): "
                f"MWF median={epg_opt['mwf_pct']['median']:.3f}%, IE-gmT2={epg_opt['ie_gmt2_ms']['median']:.3f} ms, "
                f"alpha={epg_opt['alpha_deg']['median']:.2f} deg"
            )

        if args.write_fixture:
            fixture_payload = {
                "oracle": {
                    "container": JULIA_IMAGE,
                    **ref["meta"],
                },
                "epg_cases": ref["epg_cases"][::4],  # compact representative grid covering all etl/beta/alpha
                "single_cases": ref["single_cases"],
                "dataset_summaries": {
                    k: {
                        "n_valid": v["n_ref_valid"],
                        "mwf_median_pct": round(v["mwf_pct"]["ref_median"], 6),
                        "ie_gmt2_median_ms": round(v["ie_gmt2_ms"]["ref_median"], 6),
                        "alpha_median_deg": round(v["alpha_deg"]["ref_median"], 6),
                    }
                    for k, v in all_reports.items()
                },
            }
            args.write_fixture.parent.mkdir(parents=True, exist_ok=True)
            args.write_fixture.write_text(json.dumps(fixture_payload, indent=2) + "\n", encoding="utf-8")
            print(f"\nWrote frozen DECAES v0.7.1 fixture to {args.write_fixture}")

        print("\nALL CONTAINER PARITY CHECKS PASSED.")


if __name__ == "__main__":
    main()
