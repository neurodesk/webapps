"""packages/sdc's Synb0-DisCo module (Node, node_run.mjs) against the validated Python driver.

Usage: compare_node.py <out json> <session>:<dir> ...
For each: the field against final2's and against topup on the real pair (the audit's b0 brain
mask, demeaned median |difference|), the synthetic b0 and T1_norm against final2's, and the
registration matrices' largest difference in mm over a 100 mm sphere's corners.
"""
import json, os, sys
from pathlib import Path
import nibabel as nb, numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "dwi-reverse-pe-options"))
from correct import correct  # noqa: E402

A = Path(os.environ["SDC_AUDIT"]) / "runs"
V = Path(os.environ["SYNB0_WORK"]) / "runs"


def load(p):
    d = np.asarray(nb.load(p).dataobj, np.float64)
    return d.reshape(d.shape[:3]) if d.ndim > 3 else d


def stats(f, g, m):
    d = (f - g)[m]
    off = np.median(d)
    return {"r": float(np.corrcoef(f[m], g[m])[0, 1]), "mad_dm_hz": float(np.median(np.abs(d - off))), "offset_hz": float(off)}


def mat_mm(a, b):
    corners = np.array([[x, y, z, 1] for x in (-50, 50) for y in (-50, 50) for z in (-50, 50)], float).T
    return float(np.abs((np.loadtxt(a) - np.loadtxt(b)) @ corners)[:3].max())


rows = []
for item in sys.argv[2:]:
    s, d = item.split(":")
    node, py = V / s / "node" / d, V / s / "final2" / d
    m = load(A / s / "eval" / "b0_mask.nii.gz") > 0.5
    topup = load(A / s / "topup" / "topup_fout.nii.gz")
    f_node, f_py = load(node / "field_hz.nii.gz"), load(py / "field_hz.nii.gz")
    mt = load(py / "T1_mask.nii.gz") > 0
    row = {"session": s, "dir": d,
           "field_vs_python": stats(f_node, f_py, m),
           "node_vs_topup": stats(f_node, topup.reshape(f_node.shape), m),
           "python_vs_topup": stats(f_py, topup.reshape(f_py.shape), m),
           "b0_u_vs_python": stats(load(node / "b0_u.nii.gz"), load(py / "b0_u.nii.gz"), m),
           "T1_norm_vs_python": stats(load(node / "T1_norm.nii.gz"), load(py / "T1_norm.nii.gz"), mt),
           "b0_to_T1_mm": mat_mm(node / "b0_to_T1.mat", py / "b0_to_T1.mat"),
           "T1_to_MNI_mm": mat_mm(node / "T1_to_MNI.mat", py / "T1_to_MNI.mat"),
           "run": json.loads((node / "run.json").read_text())}
    # The module's unwarped b0 against the audit's own correction with the same field (calibrated
    # sign S): the sign convention check. The opposite sign is the control.
    b0 = load(A / s / f"synb0_{d}" / "INPUTS" / "b0.nii.gz")
    trt, v, S = row["run"]["readout"], (1.0 if d == "pa" else -1.0), json.loads((A / s / "calibration.json").read_text())["S"]
    ours = load(next(node.glob("*_desc-sdc_dwi.nii.gz")))
    for name, sign in (("unwarp_vs_audit_r", S), ("unwarp_vs_audit_flipped_r", -S)):
        ref = correct(b0, f_node, trt, v, 1, sign)
        row[name] = float(np.corrcoef(ours[m], ref[m])[0, 1])
    rows.append(row)
    print(f"{s} {d}: field vs python r {row['field_vs_python']['r']:.4f} mad {row['field_vs_python']['mad_dm_hz']:.2f} Hz | "
          f"vs topup node {row['node_vs_topup']['mad_dm_hz']:.2f} python {row['python_vs_topup']['mad_dm_hz']:.2f} | "
          f"b0_u r {row['b0_u_vs_python']['r']:.4f} | T1_norm r {row['T1_norm_vs_python']['r']:.4f} | "
          f"mats {row['b0_to_T1_mm']:.2f} {row['T1_to_MNI_mm']:.2f} mm | unwarp r {row['unwarp_vs_audit_r']:.4f} (flipped {row['unwarp_vs_audit_flipped_r']:.4f}) | {row['run']['seconds']} s")
Path(sys.argv[1]).write_text(json.dumps(rows, indent=1) + "\n")
