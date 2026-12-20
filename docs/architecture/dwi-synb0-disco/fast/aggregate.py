"""Median [IQR] of each variant's scores over a session list, with native Synb0-DisCo and topup.

Usage: aggregate.py <sessions.txt> <variant-prefix or comma list> [--gates] [--tsv OUT]
Columns: the field's demeaned median |difference| from topup (Hz) from the PA and the AP b0,
their r, the PA-AP self-consistency, BBR, gross failures (BBR above the uncorrected b0's), and
with --gates the stage gates. The "native" row is the audit's own Synb0-DisCo numbers.
"""

import json
import os
import sys
from pathlib import Path

import numpy as np

A = Path(os.environ["SDC_AUDIT"])  # the SDC audit: runs/<session>/{prep,eval,topup,synb0_pa,synb0_ap}
V = Path(os.environ["SYNB0_WORK"])  # models/, atlases/, bin/ and the runs this writes


def cell(x):
    x = np.asarray([v for v in x if v is not None and np.isfinite(v)], float)
    if not len(x):
        return "n/a"
    q = np.percentile(x, [25, 50, 75])
    return f"{q[1]:.3g} [{q[0]:.3g}, {q[2]:.3g}]"


def native_row(s):
    m = json.loads((A / "runs" / s / "metrics.json").read_text())
    f = m["fields_vs_topup"]
    return {"pa": f["synb0_pa"]["mad_demeaned_hz"], "ap": f["synb0_ap"]["mad_demeaned_hz"],
            "r_pa": f["synb0_pa"]["r"], "r_ap": f["synb0_ap"]["r"],
            "pa_vs_ap": m["pa_vs_ap"]["synb0"]["mad_demeaned_hz"], "bbr": m["images"]["synb0"]["bbr_cost"],
            "gross": m["images"]["synb0"]["bbr_cost"] > m["images"]["uncorrected"]["bbr_cost"],
            "appa": m["images"]["synb0"]["appa_mad"], "nmi": m["images"]["synb0"]["nmi_t1"],
            "dice": m["images"]["synb0"]["dice_t1_mask"], "hd95": m["images"]["synb0"]["hd95_mm"]}


def variant_row(s, v, gates):
    p = V / "runs" / s / v / "eval.json"
    if not p.exists():
        return None
    e = json.loads(p.read_text())
    row = {"pa": e["field_pa"]["mad_demeaned_hz"], "ap": e["field_ap"]["mad_demeaned_hz"],
           "r_pa": e["field_pa"]["r"], "r_ap": e["field_ap"]["r"],
           "pa_vs_ap": e["pa_vs_ap"]["mad_demeaned_hz"], "bbr": e.get("bbr_cost"), "gross": e.get("gross"),
           "appa": e.get("appa_mad"), "fid_pa": e["fidelity_pa"]["mad_demeaned_hz"],
           "nmi": e.get("nmi_t1"), "dice": e.get("dice_t1_mask"), "hd95": e.get("hd95_mm")}
    g = V / "runs" / s / v / "gates.json"
    if gates and g.exists():
        gj = json.loads(g.read_text())
        for k in ("T1_norm", "T1_norm_lin_atlas_2_5", "b0_d_lin_atlas_2_5", "b0_u_lin_atlas_2_5", "b0_u"):
            row[f"g_{k}"] = np.mean([gj[d][k]["r"] for d in ("pa", "ap") if d in gj])
    return row


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    gates = "--gates" in sys.argv
    sessions = open(args[0]).read().split()
    spec = args[1]
    if "," in spec:
        variants = spec.split(",")
    else:
        variants = sorted({p.name for s in sessions for p in (V / "runs" / s).glob(spec + "*") if (p / "eval.json").exists()})
    rows = {"native": [native_row(s) for s in sessions]}
    for v in variants:
        rows[v] = [r for r in (variant_row(s, v, gates) for s in sessions) if r]
    cols = ["pa", "ap", "r_pa", "r_ap", "pa_vs_ap", "bbr", "appa", "fid_pa"] + (["nmi", "dice", "hd95"] if "--full" in sys.argv else [])
    if gates:
        cols += ["g_T1_norm", "g_T1_norm_lin_atlas_2_5", "g_b0_d_lin_atlas_2_5", "g_b0_u_lin_atlas_2_5", "g_b0_u"]
    print("| variant | n | " + " | ".join(cols) + " | gross |")
    print("|---" * (len(cols) + 3) + "|")
    for v, rs in rows.items():
        if not rs:
            continue
        gross = sum(bool(r.get("gross")) for r in rs)
        print(f"| {v} | {len(rs)} | " + " | ".join(cell([r.get(c) for r in rs]) for c in cols) + f" | {gross} |")


if __name__ == "__main__":
    main()
