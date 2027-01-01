"""Export TractSeg 2.10.0 PyTorch checkpoints to ONNX for browser inference.

Usage:
    python packages/tractseg/scripts/export_model.py <weights_dir> <out_dir> [--mode fp16|int8|both]

Exports the official MIC-DKFZ/TractSeg 2D multi-view U-Net with Deep Supervision
(Apache-2.0) to ONNX opset 17 with Sigmoid probability output baked into the
graph, and optional float16 or per-channel int8 weight storage (dequantized to
float32 in the graph so all arithmetic stays float32 on both WebGPU and WASM).
"""
from __future__ import annotations

import argparse
import hashlib
import json
import tempfile
from pathlib import Path

import numpy as np
import onnx
import onnxruntime as ort
import torch
import torch.nn as nn
from onnx import TensorProto, helper, numpy_helper


def conv2d(in_channels: int, out_channels: int, kernel_size: int = 3, stride: int = 1, padding: int = 1) -> nn.Sequential:
    return nn.Sequential(
        nn.Conv2d(in_channels, out_channels, kernel_size, stride=stride, padding=padding, bias=True),
        nn.LeakyReLU(inplace=False),
    )


def deconv2d(in_channels: int, out_channels: int, kernel_size: int = 2, stride: int = 2) -> nn.Sequential:
    return nn.Sequential(
        nn.ConvTranspose2d(in_channels, out_channels, kernel_size, stride=stride, padding=0, output_padding=0, bias=True),
        nn.LeakyReLU(inplace=False),
    )


class TractSegUNetDeepSup(nn.Module):
    """Exact inference architecture of MIC-DKFZ/TractSeg UNet_Pytorch_DeepSup."""

    def __init__(self, n_input_channels: int = 9, n_classes: int = 72, n_filt: int = 64, upsample: str = "bilinear"):
        super().__init__()
        self.contr_1_1 = conv2d(n_input_channels, n_filt)
        self.contr_1_2 = conv2d(n_filt, n_filt)
        self.pool_1 = nn.MaxPool2d((2, 2))

        self.contr_2_1 = conv2d(n_filt, n_filt * 2)
        self.contr_2_2 = conv2d(n_filt * 2, n_filt * 2)
        self.pool_2 = nn.MaxPool2d((2, 2))

        self.contr_3_1 = conv2d(n_filt * 2, n_filt * 4)
        self.contr_3_2 = conv2d(n_filt * 4, n_filt * 4)
        self.pool_3 = nn.MaxPool2d((2, 2))

        self.contr_4_1 = conv2d(n_filt * 4, n_filt * 8)
        self.contr_4_2 = conv2d(n_filt * 8, n_filt * 8)
        self.pool_4 = nn.MaxPool2d((2, 2))

        self.encode_1 = conv2d(n_filt * 8, n_filt * 16)
        self.encode_2 = conv2d(n_filt * 16, n_filt * 16)
        self.deconv_1 = deconv2d(n_filt * 16, n_filt * 16, kernel_size=2, stride=2)

        self.expand_1_1 = conv2d(n_filt * 8 + n_filt * 16, n_filt * 8)
        self.expand_1_2 = conv2d(n_filt * 8, n_filt * 8)
        self.deconv_2 = deconv2d(n_filt * 8, n_filt * 8, kernel_size=2, stride=2)

        self.expand_2_1 = conv2d(n_filt * 4 + n_filt * 8, n_filt * 4)
        self.expand_2_2 = conv2d(n_filt * 4, n_filt * 4)
        self.deconv_3 = deconv2d(n_filt * 4, n_filt * 4, kernel_size=2, stride=2)

        self.output_2 = nn.Conv2d(n_filt * 4 + n_filt * 8, n_classes, kernel_size=1, stride=1, padding=0, bias=True)
        self.output_2_up = nn.Upsample(scale_factor=2, mode=upsample, align_corners=False)

        self.expand_3_1 = conv2d(n_filt * 2 + n_filt * 4, n_filt * 2)
        self.expand_3_2 = conv2d(n_filt * 2, n_filt * 2)
        self.deconv_4 = deconv2d(n_filt * 2, n_filt * 2, kernel_size=2, stride=2)

        self.output_3 = nn.Conv2d(n_filt * 2 + n_filt * 4, n_classes, kernel_size=1, stride=1, padding=0, bias=True)
        self.output_3_up = nn.Upsample(scale_factor=2, mode=upsample, align_corners=False)

        self.expand_4_1 = conv2d(n_filt + n_filt * 2, n_filt)
        self.expand_4_2 = conv2d(n_filt, n_filt)

        self.conv_5 = nn.Conv2d(n_filt, n_classes, kernel_size=1, stride=1, padding=0, bias=True)

    def forward(self, inpt: torch.Tensor) -> torch.Tensor:
        contr_1_1 = self.contr_1_1(inpt)
        contr_1_2 = self.contr_1_2(contr_1_1)
        pool_1 = self.pool_1(contr_1_2)

        contr_2_1 = self.contr_2_1(pool_1)
        contr_2_2 = self.contr_2_2(contr_2_1)
        pool_2 = self.pool_2(contr_2_2)

        contr_3_1 = self.contr_3_1(pool_2)
        contr_3_2 = self.contr_3_2(contr_3_1)
        pool_3 = self.pool_3(contr_3_2)

        contr_4_1 = self.contr_4_1(pool_3)
        contr_4_2 = self.contr_4_2(contr_4_1)
        pool_4 = self.pool_4(contr_4_2)

        encode_1 = self.encode_1(pool_4)
        encode_2 = self.encode_2(encode_1)
        deconv_1 = self.deconv_1(encode_2)

        concat1 = torch.cat([deconv_1, contr_4_2], dim=1)
        expand_1_1 = self.expand_1_1(concat1)
        expand_1_2 = self.expand_1_2(expand_1_1)
        deconv_2 = self.deconv_2(expand_1_2)

        concat2 = torch.cat([deconv_2, contr_3_2], dim=1)
        expand_2_1 = self.expand_2_1(concat2)
        expand_2_2 = self.expand_2_2(expand_2_1)
        deconv_3 = self.deconv_3(expand_2_2)

        output_2 = self.output_2(concat2)
        output_2_up = self.output_2_up(output_2)

        concat3 = torch.cat([deconv_3, contr_2_2], dim=1)
        expand_3_1 = self.expand_3_1(concat3)
        expand_3_2 = self.expand_3_2(expand_3_1)
        deconv_4 = self.deconv_4(expand_3_2)

        output_3 = output_2_up + self.output_3(concat3)
        output_3_up = self.output_3_up(output_3)

        concat4 = torch.cat([deconv_4, contr_1_2], dim=1)
        expand_4_1 = self.expand_4_1(concat4)
        expand_4_2 = self.expand_4_2(expand_4_1)

        conv_5 = self.conv_5(expand_4_2)
        return torch.sigmoid(output_3_up + conv_5)


MODELS = {
    "tract_segmentation": {
        "checkpoint": "pretrained_weights_tract_segmentation_v3.npz",
        "checkpoint_sha256": "2723d8d358eade8a6f08abada6ca05895f36cf499db1937449f9eb7b8cfef8d9",
        "n_classes": 72,
        "output_stem": "tractseg-bundles-v3",
    },
    "endings_segmentation": {
        "checkpoint": "pretrained_weights_endings_segmentation_v4.npz",
        "checkpoint_sha256": "df91b21201c2c7d326ef350103ecc0f695b5c518869033fb4e1e76c1310c9d8b",
        "n_classes": 144,
        "output_stem": "tractseg-endings-v4",
    },
}


def store_fp16_weights(model: onnx.ModelProto) -> onnx.ModelProto:
    graph = model.graph
    casts = []
    for init in list(graph.initializer):
        arr = numpy_helper.to_array(init)
        if arr.dtype != np.float32 or arr.size < 1024:
            continue
        half = numpy_helper.from_array(arr.astype(np.float16), init.name + "_f16")
        graph.initializer.remove(init)
        graph.initializer.append(half)
        casts.append(
            helper.make_node("Cast", [half.name], [init.name], to=TensorProto.FLOAT, name=init.name + "_cast")
        )
    for node in reversed(casts):
        graph.node.insert(0, node)
    return model


def store_int8_per_channel_weights(model: onnx.ModelProto) -> onnx.ModelProto:
    """Symmetric per-output-channel int8 weight storage with float32 dequantize (Cast + Mul)."""
    graph = model.graph
    dequant_nodes = []
    for init in list(graph.initializer):
        arr = numpy_helper.to_array(init)
        if arr.dtype != np.float32 or arr.ndim != 4 or arr.size < 4096:
            continue
        # Symmetric per-channel quantization along axis 0
        max_abs = np.max(np.abs(arr), axis=(1, 2, 3), keepdims=True)
        scales = np.where(max_abs > 0, max_abs / 127.0, 1.0).astype(np.float32)
        q = np.clip(np.round(arr / scales), -127, 127).astype(np.int8)

        q_init = numpy_helper.from_array(q, init.name + "_q8")
        s_init = numpy_helper.from_array(scales, init.name + "_scale")
        graph.initializer.remove(init)
        graph.initializer.append(q_init)
        graph.initializer.append(s_init)
        cast_out = init.name + "_q8_f32"
        dequant_nodes.append(
            helper.make_node("Cast", [q_init.name], [cast_out], to=TensorProto.FLOAT, name=init.name + "_cast")
        )
        dequant_nodes.append(
            helper.make_node("Mul", [cast_out, s_init.name], [init.name], name=init.name + "_dequant")
        )
    for node in reversed(dequant_nodes):
        graph.node.insert(0, node)
    return model


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def export_one(weights_dir: Path, out_dir: Path, key: str, mode: str) -> dict:
    spec = MODELS[key]
    ckpt_path = weights_dir / spec["checkpoint"]
    ckpt_sha = sha256_file(ckpt_path)
    expected_sha = spec.get("checkpoint_sha256")
    if expected_sha and ckpt_sha != expected_sha:
        raise ValueError(
            f"Checkpoint SHA-256 mismatch for {ckpt_path.name}: expected {expected_sha}, got {ckpt_sha}"
        )
    # Try safe weights_only=True first; fall back to weights_only=False only after the
    # pinned SHA-256 check above has verified the upstream TractSeg checkpoint byte-for-byte.
    try:
        ckpt = torch.load(ckpt_path, map_location="cpu", weights_only=True)
    except Exception:
        ckpt = torch.load(ckpt_path, map_location="cpu", weights_only=False)
    net = TractSegUNetDeepSup(n_input_channels=9, n_classes=spec["n_classes"], n_filt=64, upsample="bilinear").eval()
    net.load_state_dict(ckpt["unet"], strict=True)

    with tempfile.TemporaryDirectory() as scratch:
        fp32_path = Path(scratch) / f"{spec['output_stem']}-fp32.onnx"
        dummy = torch.zeros(1, 9, 144, 144, dtype=torch.float32)
        torch.onnx.export(
            net,
            dummy,
            str(fp32_path),
            input_names=["input"],
            output_names=["probs"],
            dynamic_axes={"input": {0: "batch"}, "probs": {0: "batch"}},
            opset_version=17,
            dynamo=False,
        )
        rng = np.random.default_rng(42)
        x = rng.standard_normal((2, 9, 144, 144)).astype(np.float32)
        with torch.no_grad():
            ref = net(torch.from_numpy(x)).numpy()

        variants = ["fp16", "int8"] if mode == "both" else [mode]
        results = {}
        for variant in variants:
            m = onnx.load(str(fp32_path))
            if variant == "fp16":
                m = store_fp16_weights(m)
            elif variant == "int8":
                m = store_int8_per_channel_weights(m)
            onnx.checker.check_model(m)
            out_path = out_dir / f"{spec['output_stem']}-{variant}.onnx"
            onnx.save(m, str(out_path))
            sess = ort.InferenceSession(str(out_path), providers=["CPUExecutionProvider"])
            got = sess.run(None, {"input": x})[0]
            max_diff = float(np.abs(got - ref).max())
            mae = float(np.abs(got - ref).mean())
            info = {
                "filename": out_path.name,
                "bytes": out_path.stat().st_size,
                "sha256": sha256_file(out_path),
                "checkpoint_sha256": ckpt_sha,
                "n_classes": spec["n_classes"],
                "max_prob_diff_random": max_diff,
                "mean_prob_diff_random": mae,
            }
            results[variant] = info
            print(
                f"{key} [{variant}]: {info['bytes'] / 1e6:.2f} MB, "
                f"max_diff={max_diff:.5f}, mae={mae:.6f}, sha256={info['sha256'][:12]}..."
            )
    return results


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("weights_dir", type=Path)
    parser.add_argument("out_dir", type=Path)
    parser.add_argument("--mode", choices=["fp16", "int8", "both"], default="both")
    parser.add_argument("--models", nargs="+", choices=list(MODELS.keys()), default=list(MODELS.keys()))
    args = parser.parse_args()
    args.out_dir.mkdir(parents=True, exist_ok=True)
    report = {}
    for key in args.models:
        report[key] = export_one(args.weights_dir, args.out_dir, key, args.mode)
    (args.out_dir / "export-report.json").write_text(json.dumps(report, indent=2) + "\n")


if __name__ == "__main__":
    main()
