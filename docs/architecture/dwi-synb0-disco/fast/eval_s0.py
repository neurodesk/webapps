"""Score one Synb0 variant on one audit session, as the audit scored native Synb0-DisCo.

Usage: eval_s0.py <session> <variant-dir> [--no-bbr]
<variant-dir>/{pa,ap}/field_hz.nii.gz: the field (Hz, topup's sign, on the PA b0 grid) that the
variant estimated from the PA b0 and from the AP b0. Writes <variant-dir>/eval.json:
- field_{pa,ap}: the audit's field statistics against topup on the real pair (brain mask,
  regions), and against native Synb0-DisCo's field from the same b0 (fidelity).
- pa_vs_ap: the two fields against each other (self-consistency).
- appa_mad, appa_1mr: the PA b0 corrected with the PA field against the AP b0 corrected with
  the AP field (the audit's "synb0" method row).
- bbr_cost: BBR of the corrected PA b0, best of the audit's two starts; gross = above the
  uncorrected b0's cost.
"""

import json
import os
import subprocess
import sys
from pathlib import Path

import nibabel as nb
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "dwi-reverse-pe-options"))
from correct import correct  # noqa: E402

A = Path(os.environ["SDC_AUDIT"])  # the SDC audit: runs/<session>/{prep,eval,topup,synb0_pa,synb0_ap}
AXIS = 1
REGIONS = {
    "orbitofrontal": ["lateralorbitofrontal", "medialorbitofrontal", "parsorbitalis"],
    "inferior_temporal": ["inferiortemporal", "temporalpole", "entorhinal", "fusiform", "parahippocampal"],
    "posterior_fossa": ["Brain-Stem", "Cerebellum-Cortex", "Cerebellum-White-Matter"],
}


def load(p):
    return np.asarray(nb.load(p).dataobj, np.float64)


def sh(*cmd):
    return subprocess.run(cmd, check=True, capture_output=True, text=True).stdout


def field_stats(f, g, mask, regions=None):
    d = (f - g)[mask]
    off = float(np.median(d))
    out = {"r": float(np.corrcoef(f[mask], g[mask])[0, 1]), "mad_hz": float(np.median(np.abs(d))),
           "mad_demeaned_hz": float(np.median(np.abs(d - off))), "offset_hz": off,
           "spread_ratio": float(np.std(f[mask]) / np.std(g[mask]))}
    for name, rm in (regions or {}).items():
        out[f"mad_demeaned_hz_{name}"] = float(np.median(np.abs((f - g)[rm] - off)))
    return out


def bbr(img, prep, start, mat):
    fsl = os.environ["FSLDIR"]
    common = ["-ref", str(prep / "t1.nii.gz"), "-cost", "bbr", "-wmseg", str(prep / "t1_wm.nii.gz")]
    sh("flirt", "-in", str(img), "-dof", "6", *common, "-init", str(start), "-omat", str(mat),
       "-schedule", f"{fsl}/etc/flirtsch/bbr.sch")
    cost = sh("flirt", "-in", str(img), *common, "-init", str(mat),
              "-schedule", f"{fsl}/etc/flirtsch/measurecost1.sch")
    return float(cost.split()[0])


def main(s, vdir, do_bbr=True, full=False):
    run, vdir = A / "runs" / s, Path(vdir)
    prep, ev = run / "prep", run / "eval"
    meta = json.loads((prep / "prep.json").read_text())
    S = json.loads((run / "calibration.json").read_text())["S"]
    pa_img = nb.load(prep / "pa_b0.nii.gz")
    shape = pa_img.shape[:3]
    pa, ap = load(prep / "pa_b0.nii.gz").reshape(shape), load(prep / "ap_b0.nii.gz").reshape(shape)
    mask = load(ev / "b0_mask.nii.gz") > 0.5
    names = json.load(open(A / "scripts" / "mindsnap_labels.json"))
    labels = load(ev / "mindsnap_dwi.nii.gz").astype(int).reshape(shape)
    regions = {}
    for region, parts in REGIONS.items():
        ids = [i for i, n in enumerate(names) if any(n.endswith(p) for p in parts)]
        regions[region] = np.isin(labels, ids) & mask
    regions["rest"] = mask & ~np.any(list(regions.values()), axis=0)
    topup = load(run / "topup" / "topup_fout.nii.gz").reshape(shape)
    f = {d: load(vdir / d / "field_hz.nii.gz").reshape(shape) for d in ("pa", "ap") if (vdir / d / "field_hz.nii.gz").exists()}
    res = {"session": s, "variant": vdir.name}
    for d, field in f.items():
        res[f"field_{d}"] = field_stats(field, topup, mask, regions)
        res[f"fidelity_{d}"] = field_stats(field, load(run / f"synb0_{d}" / "field_hz.nii.gz").reshape(shape), mask)
    if len(f) == 2:
        res["pa_vs_ap"] = field_stats(f["pa"], f["ap"], mask)
        c_pa = correct(pa, f["pa"], meta["pa"]["trt"], 1.0, AXIS, S)
        c_ap = correct(ap, f["ap"], meta["ap"]["trt"], -1.0, AXIS, S)
        mean = 0.5 * (c_pa + c_ap)
        res["appa_mad"] = float(np.mean(np.abs(c_pa - c_ap)[mask]) / np.mean(mean[mask]))
        res["appa_1mr"] = float(1 - np.corrcoef(c_pa[mask], c_ap[mask])[0, 1])
    if do_bbr and "pa" in f:
        c_pa = correct(pa, f["pa"], meta["pa"]["trt"], 1.0, AXIS, S)
        img = vdir / "pa_corrected.nii.gz"
        nb.Nifti1Image(c_pa.astype(np.float32), pa_img.affine).to_filename(img)
        costs = {"shared": bbr(img, prep, ev / "init.mat", vdir / "bbr_shared.mat"),
                 "topup": bbr(img, prep, ev / "topup_bbr.mat", vdir / "bbr_topup.mat")}
        res["bbr_starts"] = costs
        res["bbr_cost"] = min(costs.values())
        audit = json.loads((run / "metrics.json").read_text())["images"]
        res["bbr_uncorrected"] = audit["uncorrected"]["bbr_cost"]
        res["bbr_native_synb0"] = audit["synb0"]["bbr_cost"]
        res["gross"] = res["bbr_cost"] > res["bbr_uncorrected"]
        if full:
            # The audit's image metrics, through this variant's own best BBR rigid.
            sys.path.insert(0, str(A / "scripts"))
            import evaluate as au
            from scipy import ndimage
            best = vdir / f"bbr_{min(costs, key=costs.get)}.mat"
            zooms = pa_img.header.get_zooms()[:3]
            t1_dwi = au.to_dwi(prep / "t1.nii.gz", img, best, vdir / "t1_dwi.nii.gz", "trilinear")
            t1_mask = au.to_dwi(prep / "t1_mask.nii.gz", img, best, vdir / "t1mask_dwi.nii.gz", "nearestneighbour") > 0.5
            b0m = au.synthstrip(img, vdir / "pa_mask.nii.gz")
            roi = ndimage.binary_dilation(t1_mask, iterations=2)
            res["nmi_t1"] = au.nmi(c_pa[roi], t1_dwi[roi])
            res["dice_t1_mask"] = float(2 * (b0m & t1_mask).sum() / (b0m.sum() + t1_mask.sum()))
            res["hd95_mm"] = au.surface_distance_95(b0m, t1_mask, zooms)
            (vdir / "t1_dwi.nii.gz").unlink()
    (vdir / "eval.json").write_text(json.dumps(res, indent=1) + "\n")
    return res


if __name__ == "__main__":
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    r = main(*args, do_bbr="--no-bbr" not in sys.argv, full="--full" in sys.argv)
    for d in ("pa", "ap"):
        if f"field_{d}" in r:
            x, y = r[f"field_{d}"], r[f"fidelity_{d}"]
            print(f"{d}: vs topup r {x['r']:.3f} mad_dm {x['mad_demeaned_hz']:.2f} Hz offset {x['offset_hz']:.2f}; vs native synb0 r {y['r']:.3f} mad_dm {y['mad_demeaned_hz']:.2f}")
    if "bbr_cost" in r:
        print(f"bbr {r['bbr_cost']:.3f} (native synb0 {r['bbr_native_synb0']:.3f}, uncorrected {r['bbr_uncorrected']:.3f})")
    if "appa_mad" in r:
        print(f"appa_mad {r['appa_mad']:.3f}; pa_vs_ap mad_dm {r['pa_vs_ap']['mad_demeaned_hz']:.2f}")
