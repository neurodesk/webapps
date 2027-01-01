"""Quantitative validation of TractSeg ONNX models against the reference container.

Compares ONNX FP16-stored and INT8-stored models against reference TractSeg 2.10.0
container outputs across all 72 white-matter tracts:
  - Per-bundle Dice coefficient (binary masks)
  - Per-bundle volume agreement (voxels, mm^3, relative error, Pearson r)
  - Probability map MAE, max abs error, and Pearson correlation
"""
from __future__ import annotations

import json
import sys
import time
from pathlib import Path

import nibabel as nib
import numpy as np
import onnxruntime as ort
from scipy import ndimage


BUNDLES_72 = [
    "AF_left", "AF_right", "ATR_left", "ATR_right", "CA",
    "CC_1", "CC_2", "CC_3", "CC_4", "CC_5", "CC_6", "CC_7",
    "CG_left", "CG_right", "CST_left", "CST_right",
    "MLF_left", "MLF_right", "FPT_left", "FPT_right",
    "FX_left", "FX_right", "ICP_left", "ICP_right",
    "IFO_left", "IFO_right", "ILF_left", "ILF_right",
    "MCP", "OR_left", "OR_right", "POPT_left", "POPT_right",
    "SCP_left", "SCP_right",
    "SLF_I_left", "SLF_I_right", "SLF_II_left", "SLF_II_right", "SLF_III_left", "SLF_III_right",
    "STR_left", "STR_right", "UF_left", "UF_right", "CC",
    "T_PREF_left", "T_PREF_right", "T_PREM_left", "T_PREM_right",
    "T_PREC_left", "T_PREC_right", "T_POSTC_left", "T_POSTC_right",
    "T_PAR_left", "T_PAR_right", "T_OCC_left", "T_OCC_right",
    "ST_FO_left", "ST_FO_right", "ST_PREF_left", "ST_PREF_right",
    "ST_PREM_left", "ST_PREM_right", "ST_PREC_left", "ST_PREC_right",
    "ST_POSTC_left", "ST_POSTC_right", "ST_PAR_left", "ST_PAR_right",
    "ST_OCC_left", "ST_OCC_right",
]


def crop_to_nonzero(data: np.ndarray):
    orig = data.shape
    coords = np.where(data != 0)
    bbox = [
        [int(coords[0].min()), int(coords[0].max()) + 1],
        [int(coords[1].min()), int(coords[1].max()) + 1],
        [int(coords[2].min()), int(coords[2].max()) + 1],
    ]
    cropped = data[bbox[0][0]:bbox[0][1], bbox[1][0]:bbox[1][1], bbox[2][0]:bbox[2][1], :]
    return cropped, bbox, orig


def pad_and_scale(data: np.ndarray, target: int = 144):
    shape = data.shape
    biggest = max(shape)
    padded = np.zeros((biggest, biggest, biggest, shape[3]), dtype=data.dtype)
    pad1 = (biggest - shape[0]) / 2.0
    pad2 = (biggest - shape[1]) / 2.0
    pad3 = (biggest - shape[2]) / 2.0
    padded[int(pad1):int(pad1) + shape[0], int(pad2):int(pad2) + shape[1], int(pad3):int(pad3) + shape[2]] = data
    zoom = float(target) / biggest
    out = np.stack([ndimage.zoom(padded[..., c], zoom, order=0) for c in range(shape[3])], axis=-1)
    return out, {"pad_x": pad1, "pad_y": pad2, "pad_z": pad3, "zoom": zoom}


def cut_and_scale_back(data: np.ndarray, t: dict):
    inv = 1.0 / t["zoom"]
    resized = np.stack([ndimage.zoom(data[..., c], inv, order=0) for c in range(data.shape[3])], axis=-1)
    xr = 1 if (t["pad_x"] - int(t["pad_x"]) == 0.5) else 0
    yr = 1 if (t["pad_y"] - int(t["pad_y"]) == 0.5) else 0
    zr = 1 if (t["pad_z"] - int(t["pad_z"]) == 0.5) else 0
    s = resized.shape
    return resized[
        int(t["pad_x"]): s[0] - int(t["pad_x"]) - xr,
        int(t["pad_y"]): s[1] - int(t["pad_y"]) - yr,
        int(t["pad_z"]): s[2] - int(t["pad_z"]) - zr,
    ]


def bundle_specific_post(probs: np.ndarray) -> np.ndarray:
    spec = {"CA": (0.3, 200), "FX_left": (0.4, 100), "FX_right": (0.4, 100)}
    out = np.zeros(probs.shape, dtype=np.uint8)
    for idx, name in enumerate(BUNDLES_72):
        p = probs[..., idx]
        if name in spec:
            low_thr, big_thr = spec[name]
            lbl, _ = ndimage.label(p > 0.5)
            counts = np.bincount(lbl.ravel())
            has_two = len(counts) > 1 and np.sum(np.sort(counts)[::-1][1:] > big_thr) >= 2
            thr = low_thr if has_two else 0.5
            m = ndimage.binary_closing(p > thr, structure=np.ones((6, 6, 6)))
            out[..., idx] = m.astype(np.uint8)
        else:
            out[..., idx] = (p > 0.5).astype(np.uint8)
    return out


def remove_small_blobs(mask: np.ndarray, blob_thr: int = 25) -> np.ndarray:
    lbl, n = ndimage.label(mask)
    if n <= 1:
        return mask.astype(np.uint8)
    counts = np.bincount(lbl.ravel())
    largest_val = np.sort(counts)[-2]
    largest_idx = int(np.where(counts == largest_val)[0][0])
    out = lbl.copy()
    for idx in np.nonzero(counts <= blob_thr)[0]:
        if idx != largest_idx:
            out[out == idx] = 0
    return (out > 0).astype(np.uint8)


def run_onnx_3dir(peaks: np.ndarray, onnx_path: Path, batch_size: int = 8, single_y: bool = False):
    so = ort.SessionOptions()
    so.intra_op_num_threads = 4
    sess = ort.InferenceSession(str(onnx_path), sess_options=so, providers=["CPUExecutionProvider"])
    data = np.nan_to_num(peaks).astype(np.float32)
    cropped, bbox, orig = crop_to_nonzero(data)
    cube, t = pad_and_scale(cropped, 144)

    axes = [1] if single_y else [0, 1, 2]
    accum = np.zeros((144, 144, 144, 72), dtype=np.float32)
    zero_cache = None

    def run_zero():
        nonlocal zero_cache
        if zero_cache is None:
            zero_cache = sess.run(None, {"input": np.zeros((1, 9, 144, 144), dtype=np.float32)})[0][0]
        return zero_cache

    for axis in axes:
        nz_slices = []
        for s in range(144):
            sl = cube[s, :, :, :] if axis == 0 else cube[:, s, :, :] if axis == 1 else cube[:, :, s, :]
            if not np.any(sl):
                out_sl = run_zero().transpose(1, 2, 0)
                if axis == 0:
                    accum[s, :, :, :] += out_sl
                elif axis == 1:
                    accum[:, s, :, :] += out_sl
                else:
                    accum[:, :, s, :] += out_sl
            else:
                nz_slices.append(s)

        for i in range(0, len(nz_slices), batch_size):
            batch_idx = nz_slices[i:i + batch_size]
            xs = []
            for s in batch_idx:
                sl = cube[s, :, :, :] if axis == 0 else cube[:, s, :, :] if axis == 1 else cube[:, :, s, :]
                x = sl.transpose(2, 0, 1).astype(np.float32)
                mean = x.mean()
                std = x.std() + 1e-7
                xs.append((x - mean) / std)
            inp = np.stack(xs, axis=0)
            out = sess.run(None, {"input": inp})[0]
            for b, s in enumerate(batch_idx):
                out_sl = out[b].transpose(1, 2, 0)
                if axis == 0:
                    accum[s, :, :, :] += out_sl
                elif axis == 1:
                    accum[:, s, :, :] += out_sl
                else:
                    accum[:, :, s, :] += out_sl

    probs_144 = accum / float(len(axes))
    probs_crop = cut_and_scale_back(probs_144, t)
    probs_orig = np.zeros(orig[:3] + (72,), dtype=np.float32)
    probs_orig[bbox[0][0]:bbox[0][1], bbox[1][0]:bbox[1][1], bbox[2][0]:bbox[2][1], :] = probs_crop

    bin_144 = bundle_specific_post(probs_144)
    bin_crop = cut_and_scale_back(bin_144, t)
    bin_orig = np.zeros(orig[:3] + (72,), dtype=np.uint8)
    bin_orig[bbox[0][0]:bbox[0][1], bbox[1][0]:bbox[1][1], bbox[2][0]:bbox[2][1], :] = bin_crop
    for c in range(72):
        bin_orig[..., c] = remove_small_blobs(bin_orig[..., c], 25)
    return probs_orig, bin_orig


def compare(ref_probs: np.ndarray, ref_bin: np.ndarray, got_probs: np.ndarray, got_bin: np.ndarray, voxel_vol_mm3: float):
    rows = []
    for idx, name in enumerate(BUNDLES_72):
        rb = ref_bin[..., idx] > 0
        gb = got_bin[..., idx] > 0
        r_vox = int(rb.sum())
        g_vox = int(gb.sum())
        inter = int(np.logical_and(rb, gb).sum())
        dice = 1.0 if (r_vox + g_vox == 0) else (2.0 * inter) / (r_vox + g_vox)

        rp = ref_probs[..., idx].ravel()
        gp = got_probs[..., idx].ravel()
        mae = float(np.mean(np.abs(rp - gp)))
        max_err = float(np.max(np.abs(rp - gp)))
        if rp.std() > 1e-12 and gp.std() > 1e-12:
            corr = float(np.corrcoef(rp, gp)[0, 1])
        else:
            corr = 1.0
        vol_rel = 0.0 if r_vox == 0 else abs(g_vox - r_vox) / r_vox
        rows.append({
            "bundle": name,
            "ref_voxels": r_vox,
            "got_voxels": g_vox,
            "ref_mm3": round(r_vox * voxel_vol_mm3, 1),
            "got_mm3": round(g_vox * voxel_vol_mm3, 1),
            "vol_rel_err": round(vol_rel, 6),
            "dice": round(dice, 6),
            "prob_mae": round(mae, 6),
            "prob_max_err": round(max_err, 6),
            "prob_corr": round(corr, 6),
        })

    dices = [r["dice"] for r in rows]
    corrs = [r["prob_corr"] for r in rows]
    maes = [r["prob_mae"] for r in rows]
    ref_vols = np.array([r["ref_voxels"] for r in rows], dtype=np.float64)
    got_vols = np.array([r["got_voxels"] for r in rows], dtype=np.float64)
    vol_corr = float(np.corrcoef(ref_vols, got_vols)[0, 1])

    summary = {
        "n_bundles": len(rows),
        "n_detected_ref": int(np.sum(ref_vols > 0)),
        "n_detected_got": int(np.sum(got_vols > 0)),
        "dice_mean": round(float(np.mean(dices)), 6),
        "dice_median": round(float(np.median(dices)), 6),
        "dice_min": round(float(np.min(dices)), 6),
        "dice_min_bundle": rows[int(np.argmin(dices))]["bundle"],
        "dice_max": round(float(np.max(dices)), 6),
        "prob_corr_mean": round(float(np.mean(corrs)), 6),
        "prob_corr_min": round(float(np.min(corrs)), 6),
        "prob_mae_mean": round(float(np.mean(maes)), 6),
        "prob_mae_max": round(float(np.max(maes)), 6),
        "volume_pearson_r": round(vol_corr, 6),
        "volume_mean_rel_err": round(float(np.mean([r["vol_rel_err"] for r in rows])), 6),
    }
    return summary, rows


def main():
    work = Path(sys.argv[1])
    peaks_img = nib.load(str(work / "ref_out/raw_csd/peaks.nii.gz"))
    peaks = peaks_img.get_fdata()
    zooms = peaks_img.header.get_zooms()[:3]
    voxel_vol = float(zooms[0] * zooms[1] * zooms[2])

    ref_probs = nib.load(str(work / "ref_out/validation/ref_bundle_probs.nii.gz")).get_fdata()
    ref_bin = nib.load(str(work / "ref_out/validation/ref_bundle_binary.nii.gz")).get_fdata()

    report = {}
    for variant in ["fp16", "int8"]:
        model_path = work / f"models/tractseg-bundles-v3-{variant}.onnx"
        t0 = time.time()
        got_probs, got_bin = run_onnx_3dir(peaks, model_path, batch_size=8)
        dt = time.time() - t0
        summary, rows = compare(ref_probs, ref_bin, got_probs, got_bin, voxel_vol)
        summary["elapsed_s"] = round(dt, 2)
        summary["model_bytes"] = model_path.stat().st_size
        report[variant] = {"summary": summary, "per_bundle": rows}
        print(f"\n=== ONNX [{variant}] vs Reference Container (TractSeg 2.10.0) ===")
        print(json.dumps(summary, indent=2))
        worst = sorted(rows, key=lambda r: r["dice"])[:5]
        print("Lowest 5 Dice bundles:", [(w["bundle"], w["dice"], w["ref_voxels"], w["got_voxels"]) for w in worst])

    out_path = work / "ref_out/validation/parity_report.json"
    out_path.write_text(json.dumps(report, indent=2) + "\n")
    print(f"\nWrote full report to {out_path}")


if __name__ == "__main__":
    main()
