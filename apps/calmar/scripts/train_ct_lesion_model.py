#!/usr/bin/env python3
"""Opt-in: fine-tune the SynthStroke baseline into a CT lesion model for CALMaR.

The app's lesion model is the SynthStroke baseline (MIT, a MONAI 3D U-Net
trained on T1 MRI). On CT it finds nothing (scripts/benchmark_ct.mjs). This
script starts from the same weights and trains them on the cases written by
scripts/prepare_ct_training.mjs: AISD head CT, 0..100 HU, on the grid the app
aligns every image to before segmentation.

What the model is taught
  lesion   AISD labels 1, 2, 3, 5 (remote, clear acute, blurred acute, infarct)
  ignored  label 4 (acute infarct that cannot be seen on the CT): left out of
           the loss and of every score
The 52 AISD test scans are never read here. Validation scans are held out
from the training scans, once, by --seed.

Training matches inference in the app (packages/calmar/src/inference-pipeline.js):
whole-volume z-score, patches of 128 with x as the first tensor axis, and
validation with the same window positions and Gaussian blending.

  pip install torch monai safetensors numpy onnx onnxruntime
  python3 scripts/train_ct_lesion_model.py --data ~/data/aisd/training --out ~/data/aisd/ct-model
  ... --resume                    continue an interrupted run
  ... --export-only               redo validation and the ONNX export from the best weights
  python3 scripts/train_ct_lesion_model.py --smoke     a two-minute self-test on made-up volumes

Output in --out: best.safetensors, last.pt (to resume), log.jsonl, split.json,
validation.json, and ct-lesion.onnx with ct-lesion.json, the pair that
`calmar prepare --modality ct --model ct-lesion.onnx` and benchmark_ct.mjs read.

AISD is released for non-commercial purposes: keep --out outside the
repository. Every exported description says "Non-commercial research use,
trained on AISD" and carries the citations to give when the model is used.
"""
import argparse
import gzip
import hashlib
import json
import math
import os
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")

import numpy as np

LESION_LABELS = (1, 2, 3, 5)
IGNORE_LABEL = 4            # AISD: acute infarct that cannot be seen on the CT; CPAISD: penumbra
NOT_ASSESSED_LABEL = 6      # CPAISD: slices nobody outlined
IGNORE = 255
THRESHOLDS = [round(0.1 + 0.05 * i, 2) for i in range(17)]

# The weights CALMaR's own lesion model was exported from (model.manifest.json).
BASE = {
    "repo": "liamchalcroft/synthstroke-baseline",
    "revision": "b693a650026359705688fbce409219c4dbb5d6be",
    "sha256": "d56c089e8c4bcc0ad2281f1e80b7c0e265f3b7138dee17fb2d160487604eee66",
}
# What travels with every exported model. AISD is "made freely available to academic and non-academic
# entities for non-commercial purposes" (its README; no licence file), so weights trained on it carry that
# restriction, whatever the licence of the weights they started from.
MODEL_LICENCE = "Non-commercial research use, trained on AISD"
MODEL_CITATIONS = [
    {"title": "AISD (training data)",
     "reference": "Liang K, Han K, Li X, Cheng X, Li Y, Wang Y, Yu Y. Symmetry-Enhanced Attention Network for Acute "
                  "Ischemic Infarct Segmentation with Non-Contrast CT Images. MICCAI 2021.",
     "url": "https://github.com/GriffinLiang/AISD"},
    {"title": "SynthStroke (starting weights)",
     "reference": "Chalcroft L, Crinion J, Price CJ, Ashburner J. Synthetic data for robust stroke segmentation. "
                  "Machine Learning for Biomedical Imaging. 2025.",
     "url": "https://github.com/liamchalcroft/SynthStroke"},
]
ARCHITECTURE = dict(
    spatial_dims=3, in_channels=1, out_channels=2, channels=(32, 64, 128, 256, 320, 320), strides=(2, 2, 2, 2, 2),
    kernel_size=3, up_kernel_size=3, num_res_units=1, act="PRELU", norm="INSTANCE", dropout=0.0, bias=True,
    adn_ordering="NDA",
)


# ---------------------------------------------------------------- files

def read_nifti(path):
    """A NIfTI-1 volume as an array indexed [x, y, z]."""
    raw = gzip.open(path, "rb").read() if str(path).endswith(".gz") else Path(path).read_bytes()
    if np.frombuffer(raw, "<i4", 1, 0)[0] != 348:
        raise ValueError(f"{path}: not a little-endian NIfTI-1 file")
    dims = [int(v) for v in np.frombuffer(raw, "<i2", 8, 40)[1:4]]
    code = int(np.frombuffer(raw, "<i2", 1, 70)[0])
    dtype = {2: "u1", 4: "<i2", 16: "<f4"}.get(code)
    if dtype is None:
        raise ValueError(f"{path}: datatype {code} is not read here")
    offset = int(np.frombuffer(raw, "<f4", 1, 108)[0])
    return np.frombuffer(raw, dtype, dims[0] * dims[1] * dims[2], offset).reshape(dims, order="F")


def write_nifti(path, data):
    """Only for the self-test: a 1 mm volume with an identity affine."""
    header = np.zeros(352, "u1")
    header[0:4] = np.frombuffer(np.int32(348).tobytes(), "u1")
    header[40:56] = np.frombuffer(np.array([3, *data.shape, 1, 1, 1, 1], "<i2").tobytes(), "u1")
    code, bits = {"uint8": (2, 8), "float32": (16, 32)}[str(data.dtype)]
    header[70:72] = np.frombuffer(np.int16(code).tobytes(), "u1")
    header[72:74] = np.frombuffer(np.int16(bits).tobytes(), "u1")
    header[76:108] = np.frombuffer(np.array([1, 1, 1, 1, 0, 0, 0, 0], "<f4").tobytes(), "u1")
    header[108:112] = np.frombuffer(np.float32(352).tobytes(), "u1")
    header[344:348] = np.frombuffer(b"n+1\0", "u1")
    with gzip.open(path, "wb", compresslevel=1) as handle:
        handle.write(header.tobytes() + np.asfortranarray(data).tobytes(order="F"))


def zscore(volume):
    """The app's normalisation: mean and standard deviation of every voxel of the volume."""
    mean = float(volume.mean(dtype=np.float64))
    std = float(np.sqrt(((volume.astype(np.float64) - mean) ** 2).mean())) or 1.0
    return ((volume - mean) / std).astype(np.float32)


def load_case(root, case_id, masked):
    """Model input [x, y, z] and target (0 background, 1 lesion, 255 ignored) for one prepared case."""
    folder = Path(root) / case_id
    ct = read_nifti(folder / "ct.nii.gz").astype(np.float32)
    labels = read_nifti(folder / "labels.nii.gz")
    target = np.zeros(labels.shape, np.uint8)
    target[np.isin(labels, LESION_LABELS)] = 1
    target[np.isin(labels, (IGNORE_LABEL, NOT_ASSESSED_LABEL))] = IGNORE
    if masked:
        brain = read_nifti(folder / "brain.nii.gz") > 0
        ct = np.where(brain, ct, 0).astype(np.float32)
        target[(target == 1) & ~brain] = IGNORE     # lesion the model cannot see is not counted against it
    return zscore(ct), target


def fetch_base_weights(path):
    """SynthStroke baseline weights at the revision the app uses, checked by hash."""
    path = Path(path).expanduser()
    if not path.exists():
        url = f"https://huggingface.co/{BASE['repo']}/resolve/{BASE['revision']}/model.safetensors"
        print(f"Downloading {url}")
        path.parent.mkdir(parents=True, exist_ok=True)
        partial = path.with_suffix(".partial")
        with urllib.request.urlopen(url) as response, open(partial, "wb") as handle:
            while chunk := response.read(1 << 20):
                handle.write(chunk)
        partial.rename(path)
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    if digest != BASE["sha256"]:
        raise SystemExit(f"{path} is not the SynthStroke baseline the app uses (sha256 {digest}).\n"
                         f"Delete it to download again, or pass --init with the right file.")
    return path


# ---------------------------------------------------------------- training samples

def crop_start(target, patch, lesion_chance, torch):
    """Where to cut a patch: around a lesion voxel with `lesion_chance`, anywhere otherwise."""
    limit = [size - patch for size in target.shape]
    if float(torch.rand(1)) < lesion_chance:
        lesion = np.flatnonzero(target.reshape(-1) == 1)
        if lesion.size:
            centre = np.unravel_index(int(lesion[int(torch.randint(lesion.size, (1,)))]), target.shape)
            jitter = torch.randint(-patch // 4, patch // 4 + 1, (3,)).tolist()
            return [int(min(max(centre[a] - patch // 2 + jitter[a], 0), limit[a])) for a in range(3)]
    return [int(torch.randint(limit[a] + 1, (1,))) for a in range(3)]


def augment(image, target, torch):
    """Mirrorings, a small rotation and scaling, and scanner-like changes of contrast, noise and sharpness."""
    F = torch.nn.functional
    image = image[None, None]
    target = target[None, None].float()
    if float(torch.rand(1)) < 0.6:
        angles = (torch.rand(3) * 2 - 1) * math.radians(15)
        scale = 1 + (torch.rand(1) * 2 - 1) * 0.1
        cx, cy, cz = torch.cos(angles)
        sx, sy, sz = torch.sin(angles)
        rx = torch.tensor([[1, 0, 0], [0, cx, -sx], [0, sx, cx]])
        ry = torch.tensor([[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]])
        rz = torch.tensor([[cz, -sz, 0], [sz, cz, 0], [0, 0, 1]])
        theta = torch.cat([(rz @ ry @ rx) * scale, torch.zeros(3, 1)], 1)[None]
        grid = F.affine_grid(theta, image.shape, align_corners=False)
        image = F.grid_sample(image, grid, mode="bilinear", padding_mode="border", align_corners=False)
        # Voxels pulled in from outside the patch have no label: they are ignored, not called background.
        target = F.grid_sample(target + 1, grid, mode="nearest", padding_mode="zeros", align_corners=False)
        target = torch.where(target == 0, torch.full_like(target, IGNORE), target - 1)
    flips = [axis + 2 for axis in range(3) if float(torch.rand(1)) < 0.5]
    if flips:
        image, target = image.flip(flips), target.flip(flips)
    if float(torch.rand(1)) < 0.2:
        sigma = 0.5 + float(torch.rand(1)) * 0.5
        taps = torch.arange(-2, 3, dtype=torch.float32)
        kernel = torch.exp(-taps ** 2 / (2 * sigma ** 2))
        kernel = (kernel / kernel.sum())
        for axis in range(3):
            shape = [1, 1, 1, 1, 1]
            shape[axis + 2] = 5
            padding = [0, 0, 0]
            padding[axis] = 2
            image = F.conv3d(F.pad(image, [p for a in (2, 1, 0) for p in (padding[a], padding[a])], mode="replicate"),
                             kernel.reshape(shape))
    if float(torch.rand(1)) < 0.5:
        image = image * (0.9 + float(torch.rand(1)) * 0.2) + (float(torch.rand(1)) * 0.2 - 0.1)
    if float(torch.rand(1)) < 0.3:
        image = image + torch.randn_like(image) * float(torch.rand(1)) * 0.1
    return image[0], target[0, 0].long()


class Patches:
    """Random training patches. A plain top-level class, so data-loading workers can be started on any system."""

    def __init__(self, root, cases, patch, samples, masked, lesion_chance):
        self.root, self.cases, self.patch, self.samples = str(root), list(cases), patch, samples
        self.masked, self.lesion_chance = masked, lesion_chance

    def __len__(self):
        return self.samples

    def __getitem__(self, _):
        import torch
        case_id = self.cases[int(torch.randint(len(self.cases), (1,)))]
        image, target = load_case(self.root, case_id, self.masked)
        if min(image.shape) < self.patch:
            raise ValueError(f"{case_id}: volume {image.shape} is smaller than the patch")
        x, y, z = crop_start(target, self.patch, self.lesion_chance, torch)
        window = (slice(x, x + self.patch), slice(y, y + self.patch), slice(z, z + self.patch))
        return augment(torch.from_numpy(np.ascontiguousarray(image[window])),
                       torch.from_numpy(np.ascontiguousarray(target[window])), torch)


def loss_function(torch, logits, target):
    """Cross-entropy plus soft Dice of the lesion class, both over the voxels that are not ignored."""
    F = torch.nn.functional
    logits = logits.float()
    valid = target != IGNORE
    if not bool(valid.any()):
        return logits.sum() * 0
    cross_entropy = F.cross_entropy(logits, target, ignore_index=IGNORE)
    probability = torch.softmax(logits, 1)[:, 1] * valid
    truth = (target == 1).float()
    dice = 1 - (2 * (probability * truth).sum() + 1) / (probability.sum() + truth.sum() + 1)
    return cross_entropy + dice


# ---------------------------------------------------------------- inference as the app does it

def window_positions(dims, patch, overlap):
    step = max(1, round(patch * (1 - overlap)))
    axes = []
    for size in dims:
        count = 1 if size <= patch else max(1, math.ceil((size - patch) / step) + 1)
        axes.append(sorted({max(0, size - patch) if i * step + patch > size else i * step for i in range(count)}))
    return [(x, y, z) for z in axes[2] for y in axes[1] for x in axes[0]]


def predict(torch, model, volume, patch, device, overlap=0.25, tta=False, amp=False):
    """Lesion probability for a whole normalised volume: overlapping windows, Gaussian blending, optional mirrorings."""
    image = torch.from_numpy(np.ascontiguousarray(volume)).to(device)
    axis = torch.arange(patch, dtype=torch.float32, device=device) - (patch - 1) / 2
    bell = torch.exp(-axis ** 2 / (2 * (patch / 8) ** 2))
    weight = bell[:, None, None] * bell[None, :, None] * bell[None, None, :]
    total = torch.zeros(image.shape, device=device)
    weights = torch.zeros(image.shape, device=device)
    mirrorings = [[a + 2 for a in range(3) if bits >> a & 1] for bits in range(8)] if tta else [[]]
    with torch.no_grad():
        for x, y, z in window_positions(image.shape, patch, overlap):
            piece = image[x:x + patch, y:y + patch, z:z + patch][None, None]
            probability = torch.zeros((patch, patch, patch), device=device)
            for flips in mirrorings:
                with torch.autocast(device_type=device.type, enabled=amp):
                    logits = model(piece.flip(flips) if flips else piece)
                logits = logits.float().flip(flips) if flips else logits.float()
                probability += torch.softmax(logits, 1)[0, 1]
            total[x:x + patch, y:y + patch, z:z + patch] += probability / len(mirrorings) * weight
            weights[x:x + patch, y:y + patch, z:z + patch] += weight
    return (total / weights.clamp_min(1e-30)).cpu().numpy()


def validate(torch, model, root, cases, patch, device, masked, tta, amp):
    """Per validation scan: lesion volume and, at each threshold, overlap with the reference in the aligned grid."""
    model.eval()
    records = {}
    for case_id in cases:
        volume, target = load_case(root, case_id, masked)
        probability = predict(torch, model, volume, patch, device, tta=tta, amp=amp)
        valid = target != IGNORE
        truth = (target == 1) & valid
        counts = {}
        for threshold in THRESHOLDS:
            predicted = (probability >= threshold) & valid
            tp = int((predicted & truth).sum())
            counts[threshold] = (tp, int(predicted.sum()) - tp, int(truth.sum()) - tp)
        records[case_id] = {"referenceMl": round(int(truth.sum()) / 1000, 2), "counts": counts}
    return records


def dice_of(counts):
    tp, fp, fn = counts
    return 1.0 if tp + fp + fn == 0 else 2 * tp / (2 * tp + fp + fn)


def summarise(records, threshold):
    with_lesion = [r for r in records.values() if r["referenceMl"] > 0]
    dice = sorted(dice_of(r["counts"][threshold]) for r in with_lesion)
    if not dice:
        return {"threshold": threshold, "scans": 0, "diceMean": 0.0, "diceMedian": 0.0, "detected": 0}
    return {
        "threshold": threshold, "scans": len(dice), "diceMean": round(sum(dice) / len(dice), 4),
        "diceMedian": round(dice[len(dice) // 2], 4),
        "detected": sum(1 for r in with_lesion if r["counts"][threshold][0] > 0),
        "predictedMlMedian": round(sorted((r["counts"][threshold][0] + r["counts"][threshold][1]) / 1000 for r in with_lesion)[len(dice) // 2], 2),
        "referenceMlMedian": round(sorted(r["referenceMl"] for r in with_lesion)[len(dice) // 2], 2),
    }


# ---------------------------------------------------------------- export

def export_onnx(torch, model, out, patch, description):
    """ct-lesion.onnx (static 1 x 1 x patch^3, opset 17, weights inside) and its description."""
    model = model.cpu().eval()
    generator = torch.Generator().manual_seed(0)
    dummy = torch.randn(1, 1, patch, patch, patch, generator=generator)
    with torch.no_grad():
        expected = model(dummy).numpy()
    path = out / "ct-lesion.onnx"
    for stale in (path, Path(str(path) + ".data")):
        stale.unlink(missing_ok=True)
    torch.onnx.export(model, dummy, str(path), input_names=["input"], output_names=["logits"], opset_version=17,
                      do_constant_folding=True, dynamo=False)
    try:
        import onnxruntime
        session = onnxruntime.InferenceSession(str(path), providers=["CPUExecutionProvider"])
        difference = float(np.abs(session.run(None, {"input": dummy.numpy()})[0] - expected).max())
        print(f"ONNX against PyTorch: largest difference {difference:.2e}")
        if difference > 1e-2:
            raise SystemExit("The exported model does not reproduce the trained one.")
        description["conversionValidation"] = f"torch-vs-onnxruntime max abs diff {difference:.1e} (limit 1e-2)"
    except ImportError:
        print("onnxruntime is not installed: the export was not compared with PyTorch.")
        description["conversionValidation"] = "not checked (onnxruntime missing)"
    description["checksum"] = "sha256:" + hashlib.sha256(path.read_bytes()).hexdigest()
    (out / "ct-lesion.json").write_text(json.dumps(description, indent=1) + "\n")
    print(f"{path} ({path.stat().st_size / 1e6:.0f} MB) and {out / 'ct-lesion.json'}")


# ---------------------------------------------------------------- self-test data

def make_smoke_data(root, count=6, dims=(80, 80, 96)):
    """Made-up 'CT': a brain-density ellipsoid in a skull shell with a darker blob as the lesion."""
    rng = np.random.default_rng(0)
    grid = np.stack(np.meshgrid(*[np.arange(n, dtype=np.float32) for n in dims], indexing="ij"))
    cases = {}
    for index in range(count):
        centre = np.array(dims)[:, None, None, None] / 2
        radius = np.sqrt((((grid - centre) / (np.array(dims)[:, None, None, None] * 0.4)) ** 2).sum(0))
        ct = np.where(radius < 0.9, 32, np.where(radius < 1.0, 100, 0)).astype(np.float32)
        ct += rng.normal(0, 2, dims).astype(np.float32) * (radius < 0.9)
        spot = rng.uniform(0.35, 0.65, 3) * np.array(dims)
        lesion = np.sqrt(((grid - spot[:, None, None, None]) ** 2).sum(0)) < rng.uniform(6, 10)
        ct[lesion] -= 8
        labels = np.where(lesion, 2, 0).astype(np.uint8)
        labels[(np.sqrt(((grid - (spot + 14)[:, None, None, None]) ** 2).sum(0)) < 4) & (radius < 0.9)] = IGNORE_LABEL
        case_id = f"smoke{index:02d}"
        (root / case_id).mkdir(parents=True)
        write_nifti(root / case_id / "ct.nii.gz", np.clip(ct, 0, 100))
        write_nifti(root / case_id / "labels.nii.gz", labels)
        write_nifti(root / case_id / "brain.nii.gz", (radius < 0.9).astype(np.uint8))
        cases[case_id] = {"id": case_id, "split": "train"}
    (root / "index.json").write_text(json.dumps({"dataset": "made up", "cases": cases}))


def self_checks(torch):
    """Checks that need no training: labels stay on the image through augmentation, and windows are put back in place."""
    torch.manual_seed(1)
    blob = torch.zeros(64, 64, 64)
    blob[20:40, 14:30, 30:50] = 1
    for _ in range(12):
        image, target = augment(blob.clone() * 10, blob.clone().to(torch.uint8), torch)
        seen, kept = image[0] > 5, target != IGNORE
        overlap = 2 * float((seen & (target == 1)).sum()) / max(1.0, float((seen & kept).sum() + (target == 1).sum()))
        assert overlap > 0.9, f"augmentation moved the labels off the image (overlap {overlap:.2f})"
    assert window_positions((160, 160, 192), 128, 0.25) == [(x, y, z) for z in (0, 64) for y in (0, 32) for x in (0, 32)]

    class Pointwise(torch.nn.Module):          # lesion probability = sigmoid(voxel value), so the answer is known everywhere
        def forward(self, x):
            return torch.cat([torch.zeros_like(x), x], 1)
    volume = np.random.default_rng(0).normal(size=(80, 72, 96)).astype(np.float32)
    for tta in (False, True):
        probability = predict(torch, Pointwise(), volume, 64, torch.device("cpu"), tta=tta)
        assert np.abs(probability - 1 / (1 + np.exp(-volume))).max() < 1e-4, "windows or mirrorings are not put back where they came from"
    raw = np.arange(24, dtype=np.float32).reshape(2, 3, 4)
    assert abs(float(zscore(raw).std()) - 1) < 1e-5 and float(zscore(np.ones((2, 2, 2), np.float32)).max()) == 0


# ---------------------------------------------------------------- main

def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--data", help="folder written by prepare_ct_training.mjs")
    parser.add_argument("--out", help="where the model and logs go (outside the repository)")
    parser.add_argument("--init", default="~/.cache/neurodesk/calmar-training/synthstroke-baseline.safetensors",
                        help="SynthStroke baseline weights; downloaded here when missing. 'none' starts from random weights")
    parser.add_argument("--input", choices=["head", "brain"],
                        help="head: the windowed CT as it is (default). brain: everything outside the brain mask set to 0")
    parser.add_argument("--epochs", type=int, default=100)
    parser.add_argument("--steps-per-epoch", type=int, default=250)
    parser.add_argument("--batch", type=int, default=2)
    parser.add_argument("--patch", type=int, default=128)
    parser.add_argument("--lr", type=float, default=3e-4)
    parser.add_argument("--warmup", type=int, default=200, help="steps of linear warm-up")
    parser.add_argument("--lesion-crops", type=float, default=0.7, help="share of patches cut around a lesion voxel")
    parser.add_argument("--val-count", type=int, default=45, help="training scans held out for validation")
    parser.add_argument("--val-every", type=int, default=5, help="epochs between validations")
    parser.add_argument("--seed", type=int, default=20261127)
    parser.add_argument("--workers", type=int, default=min(8, max(1, (os.cpu_count() or 2) - 1)))
    parser.add_argument("--device", default="auto", help="auto, cuda, mps or cpu")
    parser.add_argument("--no-amp", action="store_true", help="full precision on CUDA")
    parser.add_argument("--resume", action="store_true")
    parser.add_argument("--export-only", action="store_true")
    parser.add_argument("--smoke", action="store_true", help="self-test on made-up volumes; needs no data and no download")
    args = parser.parse_args()

    scratch = None
    if args.smoke:
        scratch = tempfile.TemporaryDirectory(prefix="calmar-ct-smoke-")
        make_smoke_data(Path(scratch.name) / "data")
        args.data, args.out, args.init = str(Path(scratch.name) / "data"), str(Path(scratch.name) / "out"), "none"
        args.epochs, args.steps_per_epoch, args.batch, args.patch = 2, 3, 1, 64
        args.val_count, args.val_every, args.workers, args.warmup = 2, 1, 1, 2
    if not args.data or not args.out:
        parser.error("--data and --out are required (or --smoke)")

    import torch
    from monai.networks.nets import UNet
    from safetensors.torch import load_file, save_file

    if args.smoke:
        self_checks(torch)
    root = Path(args.data).expanduser()
    out = Path(args.out).expanduser().resolve()
    repository = next((p for p in Path(__file__).resolve().parents if (p / "packages" / "calmar").is_dir()), None)
    if repository and (out == repository or repository in out.parents):
        raise SystemExit("Choose --out outside the repository: files derived from AISD must not be committed.")
    out.mkdir(parents=True, exist_ok=True)
    device = torch.device(args.device if args.device != "auto" else
                          "cuda" if torch.cuda.is_available() else "mps" if torch.backends.mps.is_available() else "cpu")
    amp = device.type == "cuda" and not args.no_amp
    torch.manual_seed(args.seed)

    index = json.loads((root / "index.json").read_text())
    available = sorted(c["id"] for c in index["cases"].values() if c["split"] == "train" and (root / c["id"] / "ct.nii.gz").exists())
    held_back = sum(1 for c in index["cases"].values() if c["split"] != "train")
    split_path = out / "split.json"
    if split_path.exists():
        # A run keeps the scans, the input and the starting weights it began with.
        split = json.loads(split_path.read_text())
        missing = [c for c in split["train"] + split["validation"] if c not in available]
        if missing:
            raise SystemExit(f"{split_path} names {len(missing)} cases that are not in --data (first: {missing[0]}).")
        if args.input and args.input != split["input"]:
            raise SystemExit(f"This run was started with --input {split['input']}. Use a new --out for --input {args.input}.")
        if not (args.resume or args.export_only):
            raise SystemExit(f"{out} already holds a run. Add --resume to continue it, or choose a new --out.")
    else:
        if len(available) <= args.val_count:
            raise SystemExit(f"Only {len(available)} training cases in {root}: not enough to hold out {args.val_count}.")
        order = np.random.default_rng(args.seed).permutation(len(available))
        validation = sorted(available[i] for i in order[:args.val_count])
        split = {"seed": args.seed, "input": args.input or "head",
                 "startedFrom": "random weights" if args.init == "none" else f"{BASE['repo']}@{BASE['revision']} (MIT)",
                 "validation": validation, "train": [c for c in available if c not in validation]}
    masked = split["input"] == "brain"
    print(f"{len(split['train'])} training and {len(split['validation'])} validation scans"
          + (f"; {held_back} test scans in --data are not read" if held_back else "") + f". Device: {device}"
          + (" with mixed precision" if amp else "") + f". Input: {split['input']}.")

    model = UNet(**ARCHITECTURE)
    fresh = not split_path.exists()
    if fresh and args.export_only:
        raise SystemExit(f"{out} holds no run to export.")
    if fresh and args.init != "none":
        state = load_file(str(fetch_base_weights(args.init)))
        missing, unexpected = model.load_state_dict(state, strict=False)
        if missing or unexpected:
            raise SystemExit(f"The weights do not fit the network: {len(missing)} missing, {len(unexpected)} unexpected keys.")
        print("Starting from the SynthStroke baseline.")
    if fresh:
        split_path.write_text(json.dumps(split, indent=1) + "\n")
    model.to(device)

    total_steps = args.epochs * args.steps_per_epoch
    optimizer = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=1e-4)
    schedule = torch.optim.lr_scheduler.LambdaLR(optimizer, lambda step: min(1.0, (step + 1) / max(1, args.warmup))
                                                 * max(0.0, 1 - step / total_steps) ** 0.9)
    scaler = torch.amp.GradScaler("cuda", enabled=amp)
    state = {"epoch": 0, "best": -1.0, "bestEpoch": 0}
    if not fresh and (out / "last.pt").exists():
        saved = torch.load(out / "last.pt", map_location=device, weights_only=False)
        model.load_state_dict(saved["model"])
        optimizer.load_state_dict(saved["optimizer"])
        schedule.load_state_dict(saved["schedule"])
        scaler.load_state_dict(saved["scaler"])
        state = saved["state"]
    elif not fresh and args.init != "none":
        model.load_state_dict(load_file(str(fetch_base_weights(args.init))))     # stopped before the first epoch ended
    if not fresh and not args.export_only:
        print("Starting this run again: no epoch was completed." if not state["epoch"] else
              f"Resuming after epoch {state['epoch']} (best validation Dice {state['best']:.3f} at epoch {state['bestEpoch']}).")

    if not args.export_only:
        dataset = Patches(root, split["train"], args.patch, args.steps_per_epoch * args.batch, masked, args.lesion_crops)
        # Workers are started the same way on every system (as macOS does), so a run on Linux tests what a Mac will do.
        loader = torch.utils.data.DataLoader(dataset, batch_size=args.batch, num_workers=args.workers,
                                             persistent_workers=args.workers > 0, drop_last=True,
                                             multiprocessing_context="spawn" if args.workers > 0 else None)
        log = open(out / "log.jsonl", "a")
        began = time.time()
        first_epoch = state["epoch"] + 1
        for epoch in range(first_epoch, args.epochs + 1):
            model.train()
            running, steps, started = 0.0, 0, time.time()
            for image, target in loader:
                image, target = image.to(device), target.to(device)
                optimizer.zero_grad(set_to_none=True)
                with torch.autocast(device_type=device.type, enabled=amp):
                    logits = model(image)
                loss = loss_function(torch, logits, target)
                scaler.scale(loss).backward()
                scaler.unscale_(optimizer)
                torch.nn.utils.clip_grad_norm_(model.parameters(), 12)
                scaler.step(optimizer)
                scaler.update()
                schedule.step()
                running += loss.item()
                steps += 1
                if epoch == first_epoch and steps == 20:
                    per_step = (time.time() - started) / steps
                    print(f"  {per_step:.2f} s per step: about {per_step * (args.epochs - epoch + 1) * args.steps_per_epoch / 3600:.1f} h of training ahead, plus validation.")
            entry = {"epoch": epoch, "loss": round(running / max(1, steps), 4), "lr": optimizer.param_groups[0]["lr"],
                     "secondsPerStep": round((time.time() - started) / max(1, steps), 3)}
            state["epoch"] = epoch
            if epoch % args.val_every == 0 or epoch == args.epochs:
                records = validate(torch, model, root, split["validation"], args.patch, device, masked, tta=False, amp=amp)
                entry["validation"] = summarise(records, 0.5)
                if entry["validation"]["diceMean"] > state["best"]:
                    state["best"], state["bestEpoch"] = entry["validation"]["diceMean"], epoch
                    save_file({k: v.detach().cpu().contiguous() for k, v in model.state_dict().items()}, str(out / "best.safetensors"))
            torch.save({"model": model.state_dict(), "optimizer": optimizer.state_dict(), "schedule": schedule.state_dict(),
                        "scaler": scaler.state_dict(), "state": state}, out / "last.pt")
            log.write(json.dumps(entry) + "\n")
            log.flush()
            validation = entry.get("validation")
            print(f"epoch {epoch}/{args.epochs}: loss {entry['loss']:.4f}"
                  + (f", validation Dice mean {validation['diceMean']:.3f} median {validation['diceMedian']:.3f}, "
                     f"lesion found in {validation['detected']}/{validation['scans']} (best {state['best']:.3f} at epoch {state['bestEpoch']})" if validation else "")
                  + f" [{(time.time() - began) / 60:.0f} min]")
        log.close()

    # The weights that validated best, scored again as the app will run them (with mirrorings), at every threshold.
    best_path = out / "best.safetensors"
    if not best_path.exists():
        raise SystemExit(f"{best_path} is missing: nothing was validated yet.")
    model.load_state_dict(load_file(str(best_path)))
    model.to(device)
    records = validate(torch, model, root, split["validation"], args.patch, device, masked, tta=True, amp=amp)
    table = [summarise(records, threshold) for threshold in THRESHOLDS]
    chosen = max(table, key=lambda row: (row["diceMean"], -abs(row["threshold"] - 0.5)))
    (out / "validation.json").write_text(json.dumps({
        "note": "Held-out training scans, aligned grid, 8 mirrorings, before small components are removed.",
        "chosen": chosen, "byThreshold": table,
        "scans": {case_id: {"referenceMl": r["referenceMl"], "dice": round(dice_of(r["counts"][chosen["threshold"]]), 4)} for case_id, r in records.items()},
    }, indent=1) + "\n")
    print(f"Validation with mirrorings: Dice mean {chosen['diceMean']:.3f}, median {chosen['diceMedian']:.3f} at threshold {chosen['threshold']} "
          f"(lesion found in {chosen['detected']}/{chosen['scans']}).")

    export_onnx(torch, model, out, args.patch, {
        "id": "calmar-ct-lesion-aisd",
        "licence": MODEL_LICENCE,
        "citations": MODEL_CITATIONS if split["startedFrom"] != "random weights" else MODEL_CITATIONS[:1],
        "inputModality": "CT",
        "patchSize": [args.patch] * 3,
        "probabilityThreshold": chosen["threshold"],
        "minComponentSize": 30,
        "overlap": 0.25,
        "testTimeAugmentation": True,
        "preprocessing": {"normalize": "zscore", "paddingMode": "minimum", "channelOrder": "xyz", "windowHu": [0, 100], "brainMasked": masked},
        "conversionOpset": 17,
        "training": {
            "script": "apps/calmar/scripts/train_ct_lesion_model.py",
            "startedFrom": split["startedFrom"],
            "dataset": "AISD, released for non-commercial research",
            "lesionLabels": list(LESION_LABELS), "ignoredLabel": IGNORE_LABEL,
            "trainingScans": len(split["train"]), "validationScans": len(split["validation"]), "seed": split.get("seed"),
            "epochs": state["epoch"], "bestEpoch": state["bestEpoch"], "stepsPerEpoch": args.steps_per_epoch, "batch": args.batch,
            "learningRate": args.lr, "validation": chosen,
            "torch": torch.__version__, "date": time.strftime("%Y-%m-%d"),
        },
    })
    if args.smoke:
        entries = [json.loads(line) for line in (out / "log.jsonl").read_text().splitlines()]
        assert len(entries) == 2 and all(math.isfinite(e["loss"]) for e in entries), entries
        written = json.loads((out / "ct-lesion.json").read_text())
        assert written["inputModality"] == "CT" and written["licence"] == MODEL_LICENCE and written["citations"], written
        print("Self-test passed.")
        scratch.cleanup()


if __name__ == "__main__":
    main()
