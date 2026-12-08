#!/usr/bin/env python3
"""Stage-by-stage parity validator comparing Neurodesk HippUnfold (Rust/WASM + ONNX + NiftyReg + LayNii + ants2d)
against upstream khanlab/hippunfold v2.4.1 intermediates."""
import argparse
import json
from pathlib import Path

import nibabel as nib
import numpy as np
from scipy.spatial import cKDTree
from scipy.stats import pearsonr


def dice_binary(a: np.ndarray, b: np.ndarray) -> float:
    inter = int(np.logical_and(a, b).sum())
    total = int(a.sum()) + int(b.sum())
    return 1.0 if total == 0 else (2.0 * inter / total)


def per_label_dice(a: np.ndarray, b: np.ndarray, labels=None) -> dict:
    ia = np.rint(a).astype(np.int32)
    ib = np.rint(b).astype(np.int32)
    if labels is None:
        labels = sorted(set(np.unique(ia).tolist()) | set(np.unique(ib).tolist()))
        labels = [l for l in labels if l > 0]
    return {int(l): dice_binary(ia == l, ib == l) for l in labels}


def surface_distances_mm(surf_a: Path, surf_b: Path) -> dict:
    ga = nib.load(str(surf_a))
    gb = nib.load(str(surf_b))
    pa = ga.darrays[0].data.astype(np.float64)
    pb = gb.darrays[0].data.astype(np.float64)
    da, _ = cKDTree(pb).query(pa)
    db, _ = cKDTree(pa).query(pb)
    both = np.concatenate([da, db])
    return {
        "n_verts_a": int(len(pa)),
        "n_verts_b": int(len(pb)),
        "mean_mm": float(both.mean()),
        "hd95_mm": float(np.percentile(both, 95)),
        "max_mm": float(both.max()),
    }


def metric_parity(gii_a: Path, gii_b: Path) -> dict:
    va = nib.load(str(gii_a)).darrays[0].data.astype(np.float64).ravel()
    vb = nib.load(str(gii_b)).darrays[0].data.astype(np.float64).ravel()
    assert len(va) == len(vb), f"length mismatch {len(va)} vs {len(vb)}"
    mask = np.isfinite(va) & np.isfinite(vb)
    diff = np.abs(va[mask] - vb[mask])
    r = float(pearsonr(va[mask], vb[mask])[0]) if mask.sum() > 2 and np.std(va[mask]) > 0 and np.std(vb[mask]) > 0 else 1.0
    return {
        "mae": float(diff.mean()),
        "p95": float(np.percentile(diff, 95)),
        "max": float(diff.max()),
        "pearson_r": r,
    }


def compare_volumes(vol_a: Path, vol_b: Path, labels=None) -> dict:
    ia = nib.load(str(vol_a))
    ib = nib.load(str(vol_b))
    da = np.asarray(ia.dataobj)
    db = np.asarray(ib.dataobj)
    res = {
        "shape_a": list(da.shape),
        "shape_b": list(db.shape),
        "affine_max_diff": float(np.abs(ia.affine - ib.affine).max()),
    }
    if da.shape == db.shape:
        res["dice"] = per_label_dice(da, db, labels)
        res["gm_dice"] = dice_binary(np.isin(np.rint(da), [1, 8]), np.isin(np.rint(db), [1, 8]))
    return res


def compare_subfield_volumes_pct(vol_a: Path, vol_b: Path) -> dict:
    ia = nib.load(str(vol_a))
    ib = nib.load(str(vol_b))
    da = np.rint(np.asarray(ia.dataobj)).astype(np.int32)
    db = np.rint(np.asarray(ib.dataobj)).astype(np.int32)
    va_vox = abs(float(np.linalg.det(ia.affine[:3, :3])))
    vb_vox = abs(float(np.linalg.det(ib.affine[:3, :3])))
    names = {1: "Sub", 2: "CA1", 3: "CA2", 4: "CA3", 5: "CA4", 6: "DG", 7: "SRLM", 8: "Cyst"}
    out = {}
    for l, name in names.items():
        ma = float((da == l).sum()) * va_vox
        mb = float((db == l).sum()) * vb_vox
        if mb > 0 or ma > 0:
            pct = 100.0 * abs(ma - mb) / max(mb, 1e-9)
            out[name] = {"ours_mm3": round(ma, 3), "ref_mm3": round(mb, 3), "rel_err_pct": round(pct, 3)}
    return out


def main():
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)
    p_vol = sub.add_parser("vol")
    p_vol.add_argument("a", type=Path)
    p_vol.add_argument("b", type=Path)
    p_surf = sub.add_parser("surf")
    p_surf.add_argument("a", type=Path)
    p_surf.add_argument("b", type=Path)
    p_met = sub.add_parser("metric")
    p_met.add_argument("a", type=Path)
    p_met.add_argument("b", type=Path)
    p_sf = sub.add_parser("subfields")
    p_sf.add_argument("a", type=Path)
    p_sf.add_argument("b", type=Path)
    args = p.parse_args()

    if args.cmd == "vol":
        print(json.dumps(compare_volumes(args.a, args.b), indent=2))
    elif args.cmd == "surf":
        print(json.dumps(surface_distances_mm(args.a, args.b), indent=2))
    elif args.cmd == "metric":
        print(json.dumps(metric_parity(args.a, args.b), indent=2))
    elif args.cmd == "subfields":
        out = {
            "dice": compare_volumes(args.a, args.b),
            "volumes": compare_subfield_volumes_pct(args.a, args.b),
        }
        print(json.dumps(out, indent=2))


if __name__ == "__main__":
    main()
