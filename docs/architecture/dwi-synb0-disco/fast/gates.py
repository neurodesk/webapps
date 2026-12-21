"""Stage gates: each intermediate of a fast Synb0 variant against native Synb0-DisCo's.

Usage: gates.py <session> <variant-dir>   (both directions; writes <variant-dir>/gates.json)

For an image: Pearson r and the median absolute difference over the native median (rel_mad),
in a region: the native T1 mask for T1_norm, the 2.5 mm MNI brain mask for the atlas-grid
images, the audit's b0 brain mask for b0_u. The mask itself: Dice with native T1_mask.
"""

import json
import os
import sys
from pathlib import Path

import nibabel as nb
import numpy as np

A = Path(os.environ["SDC_AUDIT"])  # the SDC audit: runs/<session>/{prep,eval,topup,synb0_pa,synb0_ap}
V = Path(os.environ["SYNB0_WORK"])  # models/, atlases/, bin/ and the runs this writes
ATLAS_MASK = V / "atlases" / "mni_icbm152_t1_tal_nlin_asym_09c_mask_2_5.nii.gz"


def load(p):
    d = np.asarray(nb.load(p).dataobj, np.float64)
    return d.reshape(d.shape[:3]) if d.ndim > 3 else d


def compare(a, b, m):
    a, b = a[m], b[m]
    return {"r": float(np.corrcoef(a, b)[0, 1]), "rel_mad": float(np.median(np.abs(a - b)) / np.median(np.abs(b))),
            "ratio_median": float(np.median(a) / np.median(b))}


def main(s, vdir):
    vdir = Path(vdir)
    run = A / "runs" / s
    atlas = load(ATLAS_MASK) > 0.5
    b0_mask = load(run / "eval" / "b0_mask.nii.gz") > 0.5
    res = {"session": s}
    for d in ("pa", "ap"):
        ours, nat = vdir / d, run / f"synb0_{d}" / "OUTPUTS"
        if not ours.exists():
            continue
        g = {}
        m_n = load(nat / "T1_mask.nii.gz") > 0
        if (ours / "T1_mask.nii.gz").exists():
            m_o = load(ours / "T1_mask.nii.gz") > 0
            g["T1_mask_dice"] = float(2 * (m_o & m_n).sum() / (m_o.sum() + m_n.sum()))
        g["T1_norm"] = compare(load(ours / "T1_norm.nii.gz"), load(nat / "T1_norm.nii.gz"), m_n)
        for f in ("T1_norm_lin_atlas_2_5", "b0_d_lin_atlas_2_5", "b0_u_lin_atlas_2_5"):
            g[f] = compare(load(ours / f"{f}.nii.gz"), load(nat / f"{f}.nii.gz"), atlas)
        g["b0_u"] = compare(load(ours / "b0_u.nii.gz"), load(nat / "b0_u.nii.gz"), b0_mask)
        res[d] = g
    (vdir / "gates.json").write_text(json.dumps(res, indent=1) + "\n")
    return res


if __name__ == "__main__":
    r = main(*sys.argv[1:])
    for d in ("pa", "ap"):
        if d in r:
            g = r[d]
            line = [f"{d}: mask dice {g.get('T1_mask_dice', float('nan')):.3f}"]
            for k in ("T1_norm", "T1_norm_lin_atlas_2_5", "b0_d_lin_atlas_2_5", "b0_u_lin_atlas_2_5", "b0_u"):
                line.append(f"{k} r {g[k]['r']:.3f} rmad {g[k]['rel_mad']:.3f} med {g[k]['ratio_median']:.2f}")
            print("\n   ".join(line))
