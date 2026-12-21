"""Synb0-DisCo with Neurodesk's fast tools, on one audit session and one b0 direction.

Usage: synb0_fast.py <session> <pa|ap> <variant> [options]

Steps, with Synb0-DisCo's file names (src/pipeline.sh, prepare_input.sh):
  mask        MindGrab on the raw T1 (packages/brain-extraction CLI)          T1_mask.nii.gz
  n4          N4 on the raw T1, weighted by that mask (packages/n4 CLI)      T1_N4.nii.gz
  norm        brain mode scaled to 110, uint8 as mri_normalize writes it     T1_norm.nii.gz
  reg_b0      greedy-rs rigid (NMI) of the distorted b0 to the T1 brain       b0_to_T1.mat
  reg_mni     greedy-rs affine of the raw T1 to MNI 2009c 1 mm                T1_to_MNI.mat
  atlas       greedy-rs reslice to the 2.5 mm atlas grid                      T1_norm_lin_atlas_2_5, b0_d_lin_atlas_2_5
  infer       ONNX folds, Synb0-DisCo's scaling; mean (or median)            b0_u_lin_atlas_2_5
  back        greedy-rs reslice through both inverses to the b0 grid         b0_u.nii.gz
  smooth      Gaussian sigma mm on the distorted b0                           b0_d_smooth.nii.gz
  field       dwi-pepolar on [b0_d_smooth, b0_u], second readout 0           field_hz.nii.gz

Each step's output is cached under runs/<session>/cache/<dir>/<step>-<hash of its inputs and
options>/, so variants share what they have in common. The variant directory gets
<dir>/field_hz.nii.gz, links to every intermediate, and steps.json (times, cache keys).
"""

import argparse
import fcntl
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

import nibabel as nb
import numpy as np
from scipy import ndimage

A = Path(os.environ["SDC_AUDIT"])  # the SDC audit: runs/<session>/{prep,eval,topup,synb0_pa,synb0_ap}
V = Path(os.environ["SYNB0_WORK"])  # models/, atlases/, bin/ and the runs this writes
WEBAPPS = Path(__file__).resolve().parents[4]
ATLAS_1MM = V / "atlases" / "mni_icbm152_t1_tal_nlin_asym_09c.nii.gz"
ATLAS_1MM_MASK = V / "atlases" / "mni_icbm152_t1_tal_nlin_asym_09c_mask.nii.gz"
ATLAS_2_5 = V / "atlases" / "mni_icbm152_t1_tal_nlin_asym_09c_2_5.nii.gz"
GREEDY = V / "bin" / "greedy-rs"
PEPOLAR = V / "bin" / "pepolar"
NODE_ENV = os.environ.get("NODE_SETUP", "")  # e.g. "module load nodejs; "
PAD = ((2, 1), (3, 2), (2, 1))
# Bump when a step's code changes, so its cache (and everything after it) is rebuilt.
NORM_VERSION = 2


def options():
    p = argparse.ArgumentParser()
    p.add_argument("session")
    p.add_argument("direction", choices=["pa", "ap", "both"])
    p.add_argument("variant")
    # A folder laid out as the audit's runs: <root>/<session>/prep/t1_raw.nii.gz and
    # <root>/<session>/synb0_<dir>/INPUTS/{b0.nii.gz,acqparams.txt} (OUTPUTS for --native).
    p.add_argument("--root", default=str(A / "runs"))
    p.add_argument("--threads", type=int, default=int(os.environ.get("THREADS", 8)))
    # Which native intermediates to use in place of ours (ablation): any of
    # T1_norm, T1_mask, atlas (both 2.5 mm inputs), b0_u.
    p.add_argument("--native", default="")
    p.add_argument("--wm", default="mode", choices=["mode", "mode-smooth"])  # histogram smoothing 2 or 4 bins
    p.add_argument("--wm-target", type=float, default=110.0)
    p.add_argument("--no-uint8", action="store_true")
    p.add_argument("--reg-b0", default="NMI")
    p.add_argument("--reg-b0-fixed", default="brain", choices=["brain", "head"])
    p.add_argument("--reg-mni", default="NCC 2x2x2")
    p.add_argument("--reg-mni-iter", default="100x50x10")
    # head: the raw T1 to the MNI head (Synb0-DisCo's default); brain: the MindGrab brain of the
    # raw T1 to the MNI brain (Synb0-DisCo's --stripped atlas).
    p.add_argument("--reg-mni-input", default="head", choices=["head", "brain"])
    p.add_argument("--interp", default="BSPLINE 3")
    p.add_argument("--folds", default="1,2,3,4,5")
    p.add_argument("--ensemble", default="mean", choices=["mean", "median"])
    p.add_argument("--sigma", type=float, default=1.15)
    p.add_argument("--pepolar", default="--schedule synb0 --lambda 3000")
    return p.parse_args()


def load(path):
    img = nb.load(path)
    data = np.asarray(img.dataobj, np.float64)
    return img, data.reshape(data.shape[:3]) if data.ndim > 3 and data.shape[3] == 1 else data


def save(data, like, path, dtype=np.float32):
    hdr = like.header.copy()
    hdr.set_data_dtype(dtype)
    img = nb.Nifti1Image(data.astype(dtype), like.affine, hdr)
    img.set_qform(like.affine, 1)
    img.set_sform(like.affine, 1)
    img.to_filename(path)


def run(cmd, log, shell=False):
    with open(log, "a") as f:
        f.write(("$ " + (cmd if shell else " ".join(map(str, cmd)))) + "\n")
        f.flush()
        subprocess.run(cmd if shell else list(map(str, cmd)), check=True, stdout=f, stderr=subprocess.STDOUT,
                       shell=shell, executable="/bin/bash" if shell else None)


class Pipeline:
    def __init__(self, o):
        self.o = o
        self.src = Path(o.root) / o.session / f"synb0_{o.direction}"
        self.cache = V / "runs" / o.session / "cache" / o.direction
        self.out = V / "runs" / o.session / o.variant / o.direction
        if self.out.exists() or self.out.is_symlink():
            shutil.rmtree(self.out)
        self.out.mkdir(parents=True)
        self.log = self.out / "steps.log"
        self.steps = {}
        self.native = set(filter(None, o.native.split(",")))

    def step(self, name, key, fn, outputs, t1=False):
        """Runs fn(dir) into a cache directory named by the step and its key, unless done. T1
        steps (the same for both b0 directions) share one cache."""
        digest = hashlib.sha1(json.dumps(key, sort_keys=True, default=str).encode()).hexdigest()[:12]
        d = (self.cache.parent / "t1" if t1 else self.cache) / f"{name}-{digest}"
        t0 = time.time()
        d.parent.mkdir(parents=True, exist_ok=True)
        # Variants of one session run at the same time and share steps: one builds, the others wait.
        with open(d.parent / f".{d.name}.lock", "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            if not (d / ".done").exists():
                if d.exists():
                    shutil.rmtree(d)
                d.mkdir(parents=True)
                fn(d)
                (d / ".done").write_text(json.dumps(key, default=str) + "\n")
                self.steps[name] = {"seconds": round(time.time() - t0, 2), "cache": d.name}
            else:
                self.steps[name] = {"seconds": 0, "cache": d.name, "cached": True}
        for f in outputs:
            link = self.out / f
            if link.exists() or link.is_symlink():
                link.unlink()
            link.symlink_to(d / f)
        return {f: d / f for f in outputs}, digest

    def go(self):
        o, src = self.o, self.src
        # The T1 is the same file for both directions (the audit's prep/t1_raw, copied into
        # each native run's INPUTS); naming it once lets them share the T1 steps.
        t1_raw, b0_raw = Path(o.root) / o.session / "prep" / "t1_raw.nii.gz", src / "INPUTS" / "b0.nii.gz"
        th = o.threads

        # MindGrab mask of the raw T1 (packages/brain-extraction, the web app's CPU backend).
        def mask(d):
            if "T1_mask" in self.native:
                img, m = load(src / "OUTPUTS" / "T1_mask.nii.gz")
                save((m > 0).astype(np.uint8), img, d / "T1_mask.nii.gz", np.uint8)
                return
            run(NODE_ENV + f"node {WEBAPPS}/packages/brain-extraction/bin/brain-extraction.js {t1_raw} {d}/be --method mindgrab",
                self.log, shell=True)
            produced = next((d / "be").glob("*_mindgrab_mask.nii*"))
            img, m = load(produced)
            save((m > 0.5).astype(np.uint8), nb.load(t1_raw), d / "T1_mask.nii.gz", np.uint8)
            shutil.rmtree(d / "be")
        f_mask, k_mask = self.step("mask", {"t1": str(t1_raw), "native": "T1_mask" in self.native}, mask, ["T1_mask.nii.gz"], t1=True)

        # N4 on the raw T1, with that mask as its weight (packages/n4).
        def n4(d):
            run(NODE_ENV + f"node {WEBAPPS}/packages/n4/bin/n4.js {t1_raw} {d}/n4 --mask {f_mask['T1_mask.nii.gz']}",
                self.log, shell=True)
            produced = next(p for p in (d / "n4").glob("*_desc-n4_*.nii*") if "biasfield" not in p.name)
            shutil.move(produced, d / "T1_N4.nii.gz")
            shutil.rmtree(d / "n4")
        f_n4, k_n4 = self.step("n4", {"mask": k_mask}, n4, ["T1_N4.nii.gz"], t1=True)

        # The white-matter scaling of mri_normalize: the brain's intensity mode to 110.
        def norm(d):
            if "T1_norm" in self.native:
                shutil.copy(src / "OUTPUTS" / "T1_norm.nii.gz", d / "T1_norm.nii.gz")
                return
            img, t = load(f_n4["T1_N4.nii.gz"])
            _, m = load(f_mask["T1_mask.nii.gz"])
            m = m > 0
            v = t[m]
            v = v[v > np.percentile(v, 1)]
            hist, edges = np.histogram(v, bins=256, range=(0, np.percentile(v, 99.5)))
            hist = ndimage.gaussian_filter1d(hist.astype(float), 2 if o.wm == "mode" else 4)
            # White matter is the brightest tissue of a T1w: the brightest peak of the brain's
            # histogram that is at least 30 % as high as the highest (grey matter's is often
            # the higher one).
            peaks = [i for i in range(1, len(hist) - 1)
                     if hist[i] >= hist[i - 1] and hist[i] > hist[i + 1] and hist[i] >= 0.3 * hist.max()]
            i = peaks[-1]
            peak = 0.5 * (edges[i] + edges[i + 1])
            out = t * (o.wm_target / peak)
            if not o.no_uint8:
                out = np.clip(np.rint(out), 0, 255)
                save(out, nb.load(t1_raw), d / "T1_norm.nii.gz", np.uint8)
            else:
                save(out, nb.load(t1_raw), d / "T1_norm.nii.gz")
            (d / "norm.json").write_text(json.dumps({"peak": float(peak), "scale": float(o.wm_target / peak)}) + "\n")
        f_norm, k_norm = self.step("norm", {"code": NORM_VERSION, "n4": k_n4, "mask": k_mask, "wm": o.wm, "target": o.wm_target,
                                            "uint8": not o.no_uint8, "native": "T1_norm" in self.native},
                                   norm, ["T1_norm.nii.gz"], t1=True)

        # The distorted b0 to the T1 (epi_reg's role): rigid, NMI, against the brain.
        def reg_b0(d):
            img, t = load(f_norm["T1_norm.nii.gz"])
            _, m = load(f_mask["T1_mask.nii.gz"])
            fixed = d / "T1_fixed.nii.gz"
            save(t * (m > 0) if o.reg_b0_fixed == "brain" else t, img, fixed)
            run([GREEDY, "-d", "3", "-a", "-dof", "6", "-m", *o.reg_b0.split(), "-i", fixed, b0_raw,
                 "-o", d / "b0_to_T1.mat", "-ia-image-centers", "-n", "100x50x10", "-threads", th, "-V", "0"], self.log)
            fixed.unlink()
        f_rb0, k_rb0 = self.step("reg_b0", {"norm": k_norm, "mask": k_mask, "b0": str(b0_raw), "metric": o.reg_b0,
                                            "fixed": o.reg_b0_fixed}, reg_b0, ["b0_to_T1.mat"])

        # The raw T1 to MNI 2009c 1 mm (ANTs' affine in Synb0-DisCo).
        def reg_mni(d):
            if o.reg_mni_input == "brain":
                img, t = load(t1_raw)
                _, m = load(f_mask["T1_mask.nii.gz"])
                moving, fixed = d / "T1_brain.nii.gz", ATLAS_1MM_MASK
                save(t * (m > 0), img, moving)
            else:
                moving, fixed = t1_raw, ATLAS_1MM
            run([GREEDY, "-d", "3", "-a", "-m", *o.reg_mni.split(), "-i", fixed, moving,
                 "-o", d / "T1_to_MNI.mat", "-ia-image-centers", "-n", o.reg_mni_iter, "-threads", th, "-V", "0"], self.log)
            if o.reg_mni_input == "brain":
                moving.unlink()
        mni_key = {"t1": str(t1_raw), "metric": o.reg_mni, "iter": o.reg_mni_iter}
        if o.reg_mni_input != "head":
            mni_key.update(input=o.reg_mni_input, mask=k_mask)
        f_rmni, k_rmni = self.step("reg_mni", mni_key, reg_mni, ["T1_to_MNI.mat"], t1=True)

        # Both network inputs on the 2.5 mm atlas grid.
        def atlas(d):
            if "atlas" in self.native:
                for f in ("T1_norm_lin_atlas_2_5.nii.gz", "b0_d_lin_atlas_2_5.nii.gz"):
                    shutil.copy(src / "OUTPUTS" / f, d / f)
                return
            interp = o.interp.split()
            run([GREEDY, "-d", "3", "-rf", ATLAS_2_5, "-ri", *interp, "-rm", f_norm["T1_norm.nii.gz"],
                 d / "T1_norm_lin_atlas_2_5.nii.gz", "-r", f_rmni["T1_to_MNI.mat"], "-threads", th], self.log)
            run([GREEDY, "-d", "3", "-rf", ATLAS_2_5, "-ri", *interp, "-rm", b0_raw,
                 d / "b0_d_lin_atlas_2_5.nii.gz", "-r", f_rmni["T1_to_MNI.mat"], f_rb0["b0_to_T1.mat"],
                 "-threads", th], self.log)
        f_atlas, k_atlas = self.step("atlas", {"norm": k_norm, "rmni": k_rmni, "rb0": k_rb0, "interp": o.interp,
                                               "native": "atlas" in self.native},
                                     atlas, ["T1_norm_lin_atlas_2_5.nii.gz", "b0_d_lin_atlas_2_5.nii.gz"])

        # The network: Synb0-DisCo's inference.py scaling, ONNX Runtime on the CPU.
        def infer(d):
            import onnxruntime as ort
            img, t1 = load(f_atlas["T1_norm_lin_atlas_2_5.nii.gz"])
            _, b0 = load(f_atlas["b0_d_lin_atlas_2_5.nii.gz"])
            to_torch = lambda v: np.transpose(np.pad(v, PAD), (2, 0, 1))[None, None]
            top = float(np.percentile(np.pad(b0, PAD), 99))
            x = np.concatenate([to_torch(b0) / top * 2 - 1, to_torch(t1) / 150.0 * 2 - 1], axis=1).astype(np.float32)
            so = ort.SessionOptions()
            so.intra_op_num_threads = th
            so.inter_op_num_threads = 1
            preds = []
            for k in map(int, o.folds.split(",")):
                s = ort.InferenceSession(str(V / "models" / f"fold{k}.onnx"), so, providers=["CPUExecutionProvider"])
                y = s.run(None, {"input": x})[0].astype(np.float64)
                vol = np.transpose(y[0, 0], (1, 2, 0))[2:-1, 3:-2, 2:-1]
                pred = (vol + 1) / 2 * top
                save(pred, img, d / f"b0_u_lin_atlas_2_5_FOLD_{k}.nii.gz")
                preds.append(pred)
            ens = np.mean(preds, 0) if o.ensemble == "mean" else np.median(preds, 0)
            save(ens, img, d / "b0_u_lin_atlas_2_5.nii.gz")
        f_inf, k_inf = self.step("infer", {"atlas": k_atlas, "folds": o.folds, "ensemble": o.ensemble},
                                 infer, ["b0_u_lin_atlas_2_5.nii.gz"])

        # Back to the b0 grid through both inverse transforms.
        def back(d):
            if "b0_u" in self.native:
                shutil.copy(src / "OUTPUTS" / "b0_u.nii.gz", d / "b0_u.nii.gz")
                return
            run([GREEDY, "-d", "3", "-rf", b0_raw, "-ri", *o.interp.split(), "-rm", f_inf["b0_u_lin_atlas_2_5.nii.gz"],
                 d / "b0_u.nii.gz", "-r", f"{f_rb0['b0_to_T1.mat']},-1",
                 f"{f_rmni['T1_to_MNI.mat']},-1", "-threads", th], self.log)
        f_back, k_back = self.step("back", {"infer": k_inf, "rb0": k_rb0, "rmni": k_rmni, "interp": o.interp,
                                            "native": "b0_u" in self.native}, back, ["b0_u.nii.gz"])

        # fslmaths -s sigma on the distorted b0.
        def smooth(d):
            img, b0 = load(b0_raw)
            zooms = img.header.get_zooms()[:3]
            out = ndimage.gaussian_filter(b0, [o.sigma / z for z in zooms], mode="constant") if o.sigma > 0 else b0
            save(out, img, d / "b0_d_smooth.nii.gz")
        f_sm, k_sm = self.step("smooth", {"b0": str(b0_raw), "sigma": o.sigma}, smooth, ["b0_d_smooth.nii.gz"])

        # The field: dwi-pepolar, the synthetic b0 as an undistorted target (readout 0).
        def field(d):
            img, a = load(f_sm["b0_d_smooth.nii.gz"])
            _, b = load(f_back["b0_u.nii.gz"])
            b = np.nan_to_num(b)
            hdr = img.header.copy()
            hdr.set_data_dtype(np.float32)
            nb.Nifti1Image(np.stack([a, b], -1).astype(np.float32), img.affine, hdr).to_filename(d / "b0_all.nii.gz")
            shutil.copy(src / "INPUTS" / "acqparams.txt", d / "acqparams.txt")
            run([PEPOLAR, "--image", d / "b0_all.nii.gz", "--acqparams", d / "acqparams.txt", "--fsl-acqparams",
                 "--out", d / "pp", "--threads", th, *o.pepolar.split()], d / "pp.log")
            shutil.move(d / "pp_field.nii.gz", d / "field_hz.nii.gz")
            for f in ("pp_corrected.nii.gz", "b0_all.nii.gz"):
                (d / f).unlink()
        self.step("field", {"sm": k_sm, "back": k_back, "pepolar": o.pepolar, "bin": PEPOLAR.stat().st_mtime},
                  field, ["field_hz.nii.gz"])
        (self.out / "steps.json").write_text(json.dumps({"options": vars(o), "steps": self.steps}, indent=1) + "\n")


if __name__ == "__main__":
    o = options()
    for d in (["pa", "ap"] if o.direction == "both" else [o.direction]):
        o.direction = d
        Pipeline(o).go()
