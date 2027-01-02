#!/usr/bin/env python3
"""
Export SVRTK BOUNTI 3D fetal brain segmentation MONAI checkpoints to WebGPU/WASM-ready
FP16-weight / FP32-compute ONNX (opset 17) and verify logit parity against PyTorch.

Source checkpoints live in the official Neurodesk `fetalsegmentation` container
(`/opt/auto-proc-svrtk/trained_models/`, SVRTK/auto-proc-svrtk, GPL-3.0-only).

Usage:
  uv run --python 3.12 \
    --index-url https://download.pytorch.org/whl/cpu \
    --extra-index-url https://pypi.org/simple \
    --with "torch==2.5.1" --with "monai==1.4.0" --with onnx --with onnxruntime --with numpy \
    python3 packages/fetalsegmentation/scripts/export_model.py \
    /cvmfs/neurodesk.ardc.edu.au/containers/fetalsegmentation_20241116_20260722/fetalsegmentation_20241116_20260722.simg/opt/auto-proc-svrtk/trained_models \
    "$TMPDIR/fetalseg-onnx"
"""
import hashlib
import json
import os
import sys
import tempfile
import time
from pathlib import Path

import numpy as np
import onnx
from onnx import TensorProto, helper, numpy_helper
import onnxruntime as ort
import torch
from monai.networks.nets import AttentionUnet, UNet


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def attr_value(node, name, default=None):
    for a in node.attribute:
        if a.name == name:
            return helper.get_attribute_value(a)
    return default


def replace_transposed_convolutions_polyphase(model: onnx.ModelProto) -> onnx.ModelProto:
    """
    Exact polyphase rewrite of 3D ConvTranspose(kernel=3, stride=2, pad=1,
    output_padding=1, group=1) into WebGPU-native operators:
      Conv(kernel=2, stride=1, pads=[0,0,0,1,1,1], out_ch=8*C_out)
      -> Reshape([N, C_out, 2, 2, 2, D, H, W])
      -> Transpose(perm=[0, 1, 5, 2, 6, 3, 7, 4])
      -> Reshape([N, C_out, 2D, 2H, 2W])
    Computes target shapes dynamically from Shape(x) so arbitrary multiples-of-16
    spatial input sizes work identically on WebGPU and WebAssembly.
    """
    graph = model.graph
    inits = {i.name: i for i in graph.initializer}
    new_nodes = []
    removed_inits = set()

    shared_consts = [
        helper.make_tensor("__poly_c0", TensorProto.INT64, [1], [0]),
        helper.make_tensor("__poly_c1", TensorProto.INT64, [1], [1]),
        helper.make_tensor("__poly_c2", TensorProto.INT64, [1], [2]),
        helper.make_tensor("__poly_c5", TensorProto.INT64, [1], [5]),
        helper.make_tensor("__poly_s222", TensorProto.INT64, [3], [2, 2, 2]),
    ]
    added_shared = False

    for idx, node in enumerate(graph.node):
        if node.op_type != "ConvTranspose":
            new_nodes.append(node)
            continue

        k = attr_value(node, "kernel_shape")
        s = attr_value(node, "strides")
        p = attr_value(node, "pads")
        op = attr_value(node, "output_padding", [0, 0, 0])
        g = attr_value(node, "group", 1)
        d = attr_value(node, "dilations", [1, 1, 1])
        assert (
            k == [3, 3, 3]
            and s == [2, 2, 2]
            and p == [1, 1, 1, 1, 1, 1]
            and op == [1, 1, 1]
            and g == 1
            and d == [1, 1, 1]
        ), f"Unsupported ConvTranspose on {node.name}: k={k} s={s} p={p} op={op} g={g} d={d}"

        if not added_shared:
            graph.initializer.extend(shared_consts)
            added_shared = True

        x_name = node.input[0]
        w_name = node.input[1]
        b_name = node.input[2] if len(node.input) > 2 else None
        out_name = node.output[0]

        weight = numpy_helper.to_array(inits[w_name])  # [C_in, C_out, 3, 3, 3]
        c_in, c_out = weight.shape[0], weight.shape[1]
        k_poly = np.zeros((c_out, 2, 2, 2, c_in, 2, 2, 2), dtype=np.float32)
        for od in (0, 1):
            for oh in (0, 1):
                for ow in (0, 1):
                    for td in (0, 1):
                        if od == 0 and td == 1:
                            continue
                        kd = 1 if od == 0 else (2 if td == 0 else 0)
                        for th in (0, 1):
                            if oh == 0 and th == 1:
                                continue
                            kh = 1 if oh == 0 else (2 if th == 0 else 0)
                            for tw in (0, 1):
                                if ow == 0 and tw == 1:
                                    continue
                                kw = 1 if ow == 0 else (2 if tw == 0 else 0)
                                k_poly[:, od, oh, ow, :, td, th, tw] = weight[:, :, kd, kh, kw].T
        k_poly = k_poly.reshape(c_out * 8, c_in, 2, 2, 2)

        tag = f"poly_{idx}"
        w_poly_name = f"{tag}_weight"
        graph.initializer.append(numpy_helper.from_array(k_poly, name=w_poly_name))
        removed_inits.add(w_name)

        conv_inputs = [x_name, w_poly_name]
        if b_name is not None:
            bias = numpy_helper.to_array(inits[b_name]).astype(np.float32)
            b_poly_name = f"{tag}_bias"
            graph.initializer.append(numpy_helper.from_array(np.repeat(bias, 8), name=b_poly_name))
            conv_inputs.append(b_poly_name)
            removed_inits.add(b_name)

        c_out_222 = f"{tag}_cout222"
        c_out_1 = f"{tag}_cout1"
        graph.initializer.append(helper.make_tensor(c_out_222, TensorProto.INT64, [4], [c_out, 2, 2, 2]))
        graph.initializer.append(helper.make_tensor(c_out_1, TensorProto.INT64, [1], [c_out]))

        shape_x = f"{tag}_sx"
        s_n = f"{tag}_sn"
        s_dhw = f"{tag}_sdhw"
        s_2dhw = f"{tag}_s2dhw"
        split_shape = f"{tag}_split_shape"
        merge_shape = f"{tag}_merge_shape"
        taps = f"{tag}_taps"
        split_out = f"{tag}_split_out"
        shuf_out = f"{tag}_shuf_out"

        new_nodes.extend([
            helper.make_node("Shape", [x_name], [shape_x], name=f"{tag}_shape"),
            helper.make_node("Slice", [shape_x, "__poly_c0", "__poly_c1"], [s_n], name=f"{tag}_sn"),
            helper.make_node("Slice", [shape_x, "__poly_c2", "__poly_c5"], [s_dhw], name=f"{tag}_sdhw"),
            helper.make_node("Mul", [s_dhw, "__poly_s222"], [s_2dhw], name=f"{tag}_s2dhw"),
            helper.make_node("Concat", [s_n, c_out_222, s_dhw], [split_shape], axis=0, name=f"{tag}_mk_split"),
            helper.make_node("Concat", [s_n, c_out_1, s_2dhw], [merge_shape], axis=0, name=f"{tag}_mk_merge"),
            helper.make_node(
                "Conv",
                conv_inputs,
                [taps],
                kernel_shape=[2, 2, 2],
                strides=[1, 1, 1],
                pads=[0, 0, 0, 1, 1, 1],
                name=f"{tag}_conv",
            ),
            helper.make_node("Reshape", [taps, split_shape], [split_out], name=f"{tag}_split"),
            helper.make_node("Transpose", [split_out], [shuf_out], perm=[0, 1, 5, 2, 6, 3, 7, 4], name=f"{tag}_shuffle"),
            helper.make_node("Reshape", [shuf_out, merge_shape], [out_name], name=f"{tag}_merge"),
        ])

    del graph.node[:]
    graph.node.extend(new_nodes)
    remaining_inputs = {inp for n in graph.node for inp in n.input}
    for name in list(removed_inits):
        if name not in remaining_inputs and name in inits:
            graph.initializer.remove(inits[name])
    del graph.value_info[:]
    assert not any(n.op_type == "ConvTranspose" for n in graph.node), "ConvTranspose nodes remain after rewrite"
    onnx.checker.check_model(model)
    return model


def store_half_precision(model: onnx.ModelProto, min_numel: int = 256) -> onnx.ModelProto:
    """Store Conv/ConvTranspose weights as float16 with Cast->float32 so compute stays FP32."""
    graph = model.graph
    init_map = {init.name: init for init in graph.initializer}
    target_weights = set()
    for node in graph.node:
        if node.op_type in ("Conv", "ConvTranspose") and len(node.input) >= 2:
            wname = node.input[1]
            if wname in init_map:
                arr = numpy_helper.to_array(init_map[wname])
                if arr.dtype == np.float32 and arr.size >= min_numel:
                    target_weights.add(wname)

    casts = []
    for wname in sorted(target_weights):
        init = init_map[wname]
        arr16 = numpy_helper.to_array(init).astype(np.float16)
        fp16_name = f"{wname}__fp16"
        graph.initializer.remove(init)
        graph.initializer.append(numpy_helper.from_array(arr16, name=fp16_name))
        casts.append(
            helper.make_node(
                "Cast",
                inputs=[fp16_name],
                outputs=[wname],
                to=TensorProto.FLOAT,
                name=f"Cast_{fp16_name}",
            )
        )
    for node in reversed(casts):
        graph.node.insert(0, node)
    onnx.checker.check_model(model)
    return model


def build_specs(model_root: Path):
    # Export the three AttentionUnet checkpoints: under overlapping 160^3 browser
    # sliding-window inference, adding the deeper InstanceNorm3d UNet checkpoints
    # degrades micro Dice and volume accuracy relative to AttentionUnet alone.
    return [
        {
            "id": "bet-attunet-1lab",
            "filename": "svrtk-bet-attunet-1lab.onnx",
            "network": "MONAI AttentionUnet (32,64,128,256,512)",
            "stage": "bet",
            "gestational_age": "all",
            "num_classes": 2,
            "reference_grid": 128,
            "checkpoint": model_root / "monai-checkpoints-attunet-brain-bet-1-lab" / "best_metric_model.pth",
            "model": AttentionUnet(
                spatial_dims=3, in_channels=1, out_channels=2,
                channels=(32, 64, 128, 256, 512), strides=(2, 2, 2, 2),
                kernel_size=3, up_kernel_size=3, dropout=0.5,
            ),
        },
        {
            "id": "bounti-attunet-19lab",
            "filename": "svrtk-bounti-attunet-19lab.onnx",
            "network": "MONAI AttentionUnet (16,32,64,128,256)",
            "stage": "bounti",
            "gestational_age": "21-38w",
            "num_classes": 20,
            "reference_grid": 256,
            "checkpoint": model_root / "monai-checkpoints-red-attunet-brain_bounti-19-lab" / "best_metric_model.pth",
            "model": AttentionUnet(
                spatial_dims=3, in_channels=1, out_channels=20,
                channels=(16, 32, 64, 128, 256), strides=(2, 2, 2, 2),
                kernel_size=3, up_kernel_size=3, dropout=0.5,
            ),
        },
        {
            "id": "early-bounti-attunet-19lab",
            "filename": "svrtk-early-bounti-attunet-19lab.onnx",
            "network": "MONAI AttentionUnet (16,32,64,128,256)",
            "stage": "bounti-early",
            "gestational_age": "16-21w",
            "num_classes": 20,
            "reference_grid": 256,
            "checkpoint": model_root / "monai-checkpoints-red-attunet-early_brain_bounti-19-lab" / "best_metric_model.pth",
            "model": AttentionUnet(
                spatial_dims=3, in_channels=1, out_channels=20,
                channels=(16, 32, 64, 128, 256), strides=(2, 2, 2, 2),
                kernel_size=3, up_kernel_size=3, dropout=0.5,
            ),
        },
    ]


def main():
    if len(sys.argv) != 3:
        raise SystemExit("Usage: export_model.py <trained_models_dir> <output_dir>")
    model_root = Path(sys.argv[1])
    out_dir = Path(sys.argv[2])
    out_dir.mkdir(parents=True, exist_ok=True)

    torch.manual_seed(42)
    probe = torch.rand(1, 1, 32, 32, 32, dtype=torch.float32)
    manifest_assets = []

    with tempfile.TemporaryDirectory() as scratch:
        scratch_dir = Path(scratch)
        for spec in build_specs(model_root):
            t0 = time.time()
            ckpt = spec["checkpoint"]
            model = spec["model"]
            sd = torch.load(ckpt, map_location="cpu", weights_only=False)
            missing, unexpected = model.load_state_dict(sd, strict=False)
            assert not missing and not unexpected, (spec["id"], missing, unexpected)
            model.eval()

            fp32_path = scratch_dir / f"{spec['id']}-fp32.onnx"
            out_path = out_dir / spec["filename"]
            torch.onnx.export(
                model,
                probe,
                str(fp32_path),
                input_names=["input"],
                output_names=["logits"],
                dynamic_axes={
                    "input": {0: "batch", 2: "d", 3: "h", 4: "w"},
                    "logits": {0: "batch", 2: "d", 3: "h", 4: "w"},
                },
                opset_version=17,
                do_constant_folding=True,
                dynamo=False,
            )
            with torch.no_grad():
                pt_logits = model(probe).numpy()
            fp32_logits = ort.InferenceSession(str(fp32_path), providers=["CPUExecutionProvider"]).run(
                ["logits"], {"input": probe.numpy()}
            )[0]
            assert np.max(np.abs(pt_logits - fp32_logits)) < 1e-3, f"FP32 export drift for {spec['id']}"

            rewritten = replace_transposed_convolutions_polyphase(onnx.load(str(fp32_path)))
            rewritten_fp32_path = scratch_dir / f"{spec['id']}-poly-fp32.onnx"
            onnx.save(rewritten, str(rewritten_fp32_path))
            poly_logits = ort.InferenceSession(str(rewritten_fp32_path), providers=["CPUExecutionProvider"]).run(
                ["logits"], {"input": probe.numpy()}
            )[0]
            assert np.max(np.abs(pt_logits - poly_logits)) < 1e-3, f"Polyphase ConvTranspose drift for {spec['id']}"

            packed = store_half_precision(rewritten)
            onnx.save(packed, str(out_path))
            fp16_logits = ort.InferenceSession(str(out_path), providers=["CPUExecutionProvider"]).run(
                ["logits"], {"input": probe.numpy()}
            )[0]
            max_change = float(np.max(np.abs(pt_logits - fp16_logits)))
            argmax_match = float(np.mean(np.argmax(pt_logits, axis=1) == np.argmax(fp16_logits, axis=1)))

            entry = {
                "id": spec["id"],
                "filename": spec["filename"],
                "bytes": out_path.stat().st_size,
                "sha256": sha256_file(out_path),
                "checkpoint_sha256": sha256_file(ckpt),
                "float16_max_logit_change": round(max_change, 5),
                "argmax_match": round(argmax_match, 6),
                "network": spec["network"],
                "stage": spec["stage"],
                "gestational_age": spec["gestational_age"],
                "num_classes": spec["num_classes"],
                "reference_grid": spec["reference_grid"],
            }
            manifest_assets.append(entry)
            print(f"Exported {spec['filename']} ({entry['bytes'] / 1e6:.2f} MB) in {time.time() - t0:.1f}s", flush=True)

    print(json.dumps(manifest_assets, indent=2))


if __name__ == "__main__":
    main()
