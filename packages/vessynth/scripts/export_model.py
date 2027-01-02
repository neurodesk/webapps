#!/usr/bin/env python3
"""Export the five official VesSynth SegNet 3D U-Net models (TOF, T2star, HiPCT, OCT, fibers)
to dynamic-shape FP16-weight / FP32-compute opset-17 ONNX graphs and verify numerical parity
against PyTorch.

Pinned upstream source:
  chiara-mauri/VesSynth @ 1f02f40b6d25ec062d730812073152e5f23dfc8f (MIT)
  Neurocontainer: vnmd/vessynth_2026.10.9:20261010 (/opt/VesSynth/models)

Usage (inside the VesSynth container with onnx & onnxruntime available):
  python export_model.py --vessynth-dir /opt/VesSynth --out-dir ./onnx_models
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
import tempfile
from pathlib import Path

import numpy as np
import onnx
import onnxruntime as ort
import torch
from onnx import TensorProto, helper, numpy_helper

MODELS = [
    ("TOF", "TOF_model69_epoch126", "segnet_model_TOF.json", "vessynth-tof.onnx"),
    ("T2star", "T2star_model23_epoch465", "segnet_model_T2star.json", "vessynth-t2star.onnx"),
    ("HiPCT", "HiPCT_model50_epoch_490", "segnet_model_HiPCT.json", "vessynth-hipct.onnx"),
    ("OCT", "OCT_model37_epoch260", "segnet_model_OCT.json", "vessynth-oct.onnx"),
    ("fibers", "axons_model3_epoch206", "segnet_model_fibers.json", "vessynth-fibers.onnx"),
]


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def store_half_precision(model: onnx.ModelProto) -> onnx.ModelProto:
    """Store float32 initializers with >= 1024 elements as float16 with Cast-to-float32 nodes."""
    graph = model.graph
    casts = []
    for initializer in list(graph.initializer):
        value = numpy_helper.to_array(initializer)
        if value.dtype != np.float32 or value.size < 1024:
            continue
        half = numpy_helper.from_array(value.astype(np.float16), initializer.name + "_f16")
        graph.initializer.remove(initializer)
        graph.initializer.append(half)
        casts.append(
            helper.make_node(
                "Cast",
                [half.name],
                [initializer.name],
                to=TensorProto.FLOAT,
                name=initializer.name + "_cast",
            )
        )
    for cast in reversed(casts):
        graph.node.insert(0, cast)
    return model


def export_one(vessynth_dir: Path, modality: str, weight_file: str, json_file: str, out_path: Path) -> dict:
    from utils.networks import SegNet

    models_dir = vessynth_dir / "models"
    ckpt_path = models_dir / "weights" / weight_file
    json_path = models_dir / json_file
    with json_path.open() as fh:
        backbone_dict = json.load(fh)

    model = SegNet(
        ndim=3,
        in_channels=1,
        out_channels=1,
        init_kernel_size=3,
        final_activation="Sigmoid",
        backbone="UNet",
        kwargs_backbone=backbone_dict,
    )
    saved = torch.load(str(ckpt_path), map_location="cpu", weights_only=False)
    state_dict = saved.get("model_state_dict") or saved.get("model_state_dict_segnet")
    model.load_state_dict(state_dict)
    model.eval()

    rng = np.random.default_rng(42)
    x64 = rng.uniform(0.0, 1.0, size=(1, 1, 64, 64, 64)).astype(np.float32)

    with torch.no_grad():
        y64_pt = model(torch.from_numpy(x64)).numpy()

    with tempfile.TemporaryDirectory() as td:
        raw_path = Path(td) / "raw.onnx"
        torch.onnx.export(
            model,
            (torch.zeros(1, 1, 64, 64, 64, dtype=torch.float32),),
            str(raw_path),
            opset_version=17,
            input_names=["image"],
            output_names=["prob"],
            dynamic_axes={
                "image": {2: "d", 3: "h", 4: "w"},
                "prob": {2: "d", 3: "h", 4: "w"},
            },
            do_constant_folding=True,
        )
        m_fp32 = onnx.load(str(raw_path))
        onnx.checker.check_model(m_fp32)
        sess32 = ort.InferenceSession(str(raw_path), providers=["CPUExecutionProvider"])
        y64_fp32 = sess32.run(None, {"image": x64})[0]
        fp32_max_diff = float(np.max(np.abs(y64_pt - y64_fp32)))

        m_fp16 = store_half_precision(m_fp32)
        onnx.checker.check_model(m_fp16)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        onnx.save(m_fp16, str(out_path))

    sess16 = ort.InferenceSession(str(out_path), providers=["CPUExecutionProvider"])
    y64_fp16 = sess16.run(None, {"image": x64})[0]
    fp16_max_diff = float(np.max(np.abs(y64_pt - y64_fp16)))
    fp16_mae = float(np.mean(np.abs(y64_pt - y64_fp16)))

    ops = sorted({n.op_type for n in onnx.load(str(out_path)).graph.node})
    return {
        "id": modality.lower(),
        "modality": modality,
        "filename": out_path.name,
        "bytes": out_path.stat().st_size,
        "sha256": sha256_file(out_path),
        "checkpoint": weight_file,
        "checkpoint_sha256": sha256_file(ckpt_path),
        "activation": backbone_dict["activation"],
        "fp32_max_prob_diff": round(fp32_max_diff, 6),
        "fp16_max_prob_diff": round(fp16_max_diff, 6),
        "fp16_mae": round(fp16_mae, 7),
        "ops": ops,
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--vessynth-dir", type=Path, default=Path("/opt/VesSynth"))
    parser.add_argument("--out-dir", type=Path, required=True)
    args = parser.parse_args()

    sys.path.insert(0, str(args.vessynth_dir))
    results = []
    for modality, weight_file, json_file, out_name in MODELS:
        info = export_one(args.vessynth_dir, modality, weight_file, json_file, args.out_dir / out_name)
        print(json.dumps(info), flush=True)
        results.append(info)
    (args.out_dir / "export_summary.json").write_text(json.dumps(results, indent=2) + "\n")


if __name__ == "__main__":
    main()
