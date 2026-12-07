"""Build hippunfold-<model>-fold<N>.onnx from the published HippUnfold nnU-Net v1 checkpoints.

    # Step 1 (inside HippUnfold container with nnunet 1.6.6 + torch):
    python export_model.py export <model_trainer_dir> <fold 0-4> <raw_fp32.onnx>

    # Step 2 (with onnx + onnxruntime):
    python export_model.py optimize <raw_fp32.onnx> <out_fp16.onnx> [--ref-npz <ref.npz>]

    # Or all-in-one when torch, nnunet, onnx, and onnxruntime are in the same environment:
    python export_model.py all <model_trainer_dir> <fold 0-4> <out_fp16.onnx>

Three steps, each verified numerically:
1. Load the nnU-Net v1 Generic_UNet fold checkpoint (`model_best.model`) with deep supervision
   disabled (`do_ds = False`) and export at the plans' patch size `[1, 1, 112, 224, 96]`.
   Saves a deterministic random-patch PyTorch reference output so Step 2 checks PyTorch vs ONNX.
2. Rewrite every ConvTranspose (kernel == stride, no padding, including anisotropic `[1, 2, 1]`)
   as a 1x1x1 Conv followed by depth-to-space (`Reshape -> Transpose -> Reshape`), so ONNX
   Runtime's WebGPU backend executes the whole graph on GPU without 3D ConvTranspose fallback.
3. Store convolution weights (>= 1024 elements) as float16 with explicit Cast-to-float32 nodes
   so downloads halve while ONNX Runtime folds casts into float32 arithmetic on session init.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import pickle
import sys
import tempfile
from pathlib import Path

import numpy as np


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def step_export(trainer_dir: Path, fold: int, raw_onnx: Path, ref_npz: Path | None) -> dict:
    import gc
    import torch
    from nnunet.training.model_restore import load_model_and_checkpoint_files

    plans_path = trainer_dir / "plans.pkl"
    plans = pickle.loads(plans_path.read_bytes())
    stage = max(plans["plans_per_stage"].keys())
    patch_size = [int(x) for x in plans["plans_per_stage"][stage]["patch_size"]]

    checkpoint = trainer_dir / f"fold_{fold}" / "model_best.model"
    ckpt_sha256 = sha256_file(checkpoint)

    trainer, params = load_model_and_checkpoint_files(
        str(trainer_dir),
        folds=[fold],
        mixed_precision=False,
        checkpoint_name="model_best",
    )
    trainer.load_checkpoint_ram(params[0], False)
    net = trainer.network
    net.do_ds = False
    net.eval()
    for p in net.parameters():
        p.requires_grad_(False)
    del params
    gc.collect()

    # Trace with minimal valid spatial size divisible by all pool strides [32, 64, 32]
    # (bottleneck 2x2x2 so InstanceNorm3d has >1 spatial element) and dynamic spatial axes
    # so torch.onnx.export uses ~300 MB RAM instead of > 10 GB.
    # Step 2 pins the input shape to plans' patch_size [1, 1, 112, 224, 96] before shape inference.
    trace_shape = [32, 64, 32]
    x_trace = torch.zeros((1, 1, *trace_shape), dtype=torch.float32)
    with torch.no_grad():
        torch.onnx.export(
            net,
            x_trace,
            str(raw_onnx),
            input_names=["input"],
            output_names=["logits"],
            dynamic_axes={
                "input": {2: "d", 3: "h", 4: "w"},
                "logits": {2: "d", 3: "h", 4: "w"},
            },
            opset_version=13,
            do_constant_folding=True,
            training=torch.onnx.TrainingMode.EVAL,
        )
    gc.collect()

    # Deterministic numerical parity check on a smaller valid patch (32x64x32) or full patch
    verify_shape = [32, 64, 32]
    x_np = np.random.default_rng(0).standard_normal((1, 1, *verify_shape)).astype(np.float32)
    with torch.no_grad():
        y_ref = net(torch.from_numpy(x_np)).cpu().numpy()

    if ref_npz is not None:
        np.savez(ref_npz, x=x_np, y_ref=y_ref, patch_size=np.array(patch_size, dtype=np.int64))

    meta = {
        "trainer_dir": str(trainer_dir),
        "fold": fold,
        "patch_size": patch_size,
        "num_classes": int(y_ref.shape[1]),
        "checkpoint_sha256": ckpt_sha256,
        "raw_onnx_bytes": raw_onnx.stat().st_size,
    }
    print(json.dumps(meta), flush=True)
    return meta


def _attribute(node, name):
    from onnx import helper

    for a in node.attribute:
        if a.name == name:
            return helper.get_attribute_value(a)
    return None


def replace_transposed_convolutions(model):
    import onnx
    from onnx import helper, numpy_helper, shape_inference

    model = shape_inference.infer_shapes(model)
    graph = model.graph
    initializers = {i.name: i for i in graph.initializer}
    shapes = {}
    for v in list(graph.value_info) + list(graph.input) + list(graph.output):
        if v.type.HasField("tensor_type") and v.type.tensor_type.HasField("shape"):
            shapes[v.name] = [d.dim_value for d in v.type.tensor_type.shape.dim]

    nodes = []
    rewritten = 0
    for idx, node in enumerate(graph.node):
        if node.op_type != "ConvTranspose":
            nodes.append(node)
            continue
        kernel = list(_attribute(node, "kernel_shape"))
        strides = list(_attribute(node, "strides"))
        pads = list(_attribute(node, "pads") or [0] * (2 * len(kernel)))
        group = _attribute(node, "group") or 1
        assert (
            kernel == strides and not any(pads) and group == 1
        ), f"Unsupported ConvTranspose {node.name}: kernel={kernel} strides={strides} pads={pads} group={group}"

        weight = numpy_helper.to_array(initializers[node.input[1]])
        inputs, outputs = weight.shape[:2]
        has_bias = len(node.input) >= 3 and node.input[2] in initializers
        bias = (
            numpy_helper.to_array(initializers[node.input[2]])
            if has_bias
            else np.zeros((outputs,), dtype=np.float32)
        )
        taps = int(np.prod(kernel))
        n, _, d, h, w = shapes[node.input[0]]
        name = (node.name or f"convt_{idx}").strip("/").replace("/", "_")

        # ConvTranspose weight shape: [C_in, C_out, kd, kh, kw]
        # Equivalent 1x1x1 Conv weight: [C_out * taps, C_in, 1, 1, 1]
        conv_w = (
            weight.reshape(inputs, outputs * taps)
            .T.reshape(outputs * taps, inputs, 1, 1, 1)
            .astype(np.float32)
        )
        graph.initializer.extend(
            [
                numpy_helper.from_array(conv_w, name + "_weight"),
                numpy_helper.from_array(np.repeat(bias.astype(np.float32), taps), name + "_bias"),
                numpy_helper.from_array(
                    np.array([n, outputs, *kernel, d, h, w], np.int64), name + "_split"
                ),
                numpy_helper.from_array(
                    np.array([n, outputs, d * kernel[0], h * kernel[1], w * kernel[2]], np.int64),
                    name + "_merge",
                ),
            ]
        )
        nodes += [
            helper.make_node(
                "Conv",
                [node.input[0], name + "_weight", name + "_bias"],
                [name + "_taps"],
                kernel_shape=[1, 1, 1],
                name=name + "_conv",
            ),
            helper.make_node(
                "Reshape",
                [name + "_taps", name + "_split"],
                [name + "_split_out"],
                name=name + "_split",
            ),
            helper.make_node(
                "Transpose",
                [name + "_split_out"],
                [name + "_shuffled"],
                perm=[0, 1, 5, 2, 6, 3, 7, 4],
                name=name + "_shuffle",
            ),
            helper.make_node(
                "Reshape",
                [name + "_shuffled", name + "_merge"],
                [node.output[0]],
                name=name + "_merge",
            ),
        ]
        graph.initializer.remove(initializers[node.input[1]])
        if has_bias:
            graph.initializer.remove(initializers[node.input[2]])
        rewritten += 1

    del graph.node[:]
    graph.node.extend(nodes)
    del graph.value_info[:]
    assert rewritten > 0, "Expected at least one ConvTranspose node in nnU-Net"
    return model


def store_half_precision(model):
    from onnx import TensorProto, helper, numpy_helper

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


def _run_ort(path: Path, x: np.ndarray) -> np.ndarray:
    import onnxruntime as ort

    sess = ort.InferenceSession(str(path), providers=["CPUExecutionProvider"])
    return sess.run(None, {"input": x})[0]


def pin_static_input_shape(model, patch_size):
    """Pin dynamic spatial axes on input/output to the exact plans patch_size `[1, 1, D, H, W]`."""
    inp = model.graph.input[0]
    dims = inp.type.tensor_type.shape.dim
    target = [1, 1, int(patch_size[0]), int(patch_size[1]), int(patch_size[2])]
    for d, val in zip(dims, target):
        d.ClearField("dim_param")
        d.dim_value = val
    out = model.graph.output[0]
    odims = out.type.tensor_type.shape.dim
    for idx, val in [(0, 1), (2, target[2]), (3, target[3]), (4, target[4])]:
        odims[idx].ClearField("dim_param")
        odims[idx].dim_value = val
    del model.graph.value_info[:]
    return model


def step_optimize(raw_onnx: Path, out_onnx: Path, ref_npz: Path | None) -> dict:
    import onnx

    patch_size = [112, 224, 96]
    if ref_npz is not None and ref_npz.exists():
        z = np.load(ref_npz)
        x_small = z["x"].astype(np.float32)
        y_torch = z["y_ref"].astype(np.float32)
        if "patch_size" in z:
            patch_size = [int(v) for v in z["patch_size"].tolist()]
    else:
        x_small = None
        y_torch = None

    # 1. Verify raw dynamic ONNX against PyTorch reference on x_small
    if x_small is not None and y_torch is not None:
        raw_small = _run_ort(raw_onnx, x_small)
        torch_vs_raw = float(np.abs(raw_small - y_torch).max())
        torch_vs_raw_mean = float(np.abs(raw_small - y_torch).mean())
        assert torch_vs_raw < 1e-2, f"PyTorch vs raw ONNX max diff {torch_vs_raw} >= 1e-2"
    else:
        torch_vs_raw = None
        torch_vs_raw_mean = None

    # 2. Pin static [1, 1, 112, 224, 96] shape, rewrite ConvTranspose -> 1x1x1 Conv + depth-to-space,
    #    convert weights to float16 + Cast, and verify at full patch_size
    x_full = np.random.default_rng(1).standard_normal((1, 1, *patch_size)).astype(np.float32)
    with tempfile.TemporaryDirectory() as scratch:
        pinned_path = Path(scratch) / "pinned.onnx"
        pinned_model = pin_static_input_shape(onnx.load(str(raw_onnx)), patch_size)
        onnx.save(pinned_model, str(pinned_path))
        raw_full = _run_ort(pinned_path, x_full)

        rewritten_path = Path(scratch) / "rewritten.onnx"
        rewritten_model = replace_transposed_convolutions(onnx.load(str(pinned_path)))
        onnx.save(rewritten_model, str(rewritten_path))
        rewritten_full = _run_ort(rewritten_path, x_full)
        rewrite_diff = float(np.abs(rewritten_full - raw_full).max())
        assert rewrite_diff < 1e-3, f"ConvTranspose rewrite max diff {rewrite_diff} >= 1e-3"

        fp16_model = store_half_precision(onnx.load(str(rewritten_path)))
        onnx.checker.check_model(fp16_model)
        out_onnx.parent.mkdir(parents=True, exist_ok=True)
        onnx.save(fp16_model, str(out_onnx))

    fp16_full = _run_ort(out_onnx, x_full)
    fp16_diff = float(np.abs(fp16_full - raw_full).max())
    fp16_mean = float(np.abs(fp16_full - raw_full).mean())
    argmax_match = float((np.argmax(fp16_full, axis=1) == np.argmax(raw_full, axis=1)).mean())

    result = {
        "output": str(out_onnx),
        "bytes": out_onnx.stat().st_size,
        "sha256": sha256_file(out_onnx),
        "torch_vs_raw_max_diff": torch_vs_raw,
        "torch_vs_raw_mean_diff": torch_vs_raw_mean,
        "convtranspose_rewrite_max_diff": rewrite_diff,
        "float16_max_logit_change": fp16_diff,
        "float16_mean_logit_change": fp16_mean,
        "argmax_match": argmax_match,
    }
    print(json.dumps(result), flush=True)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_exp = sub.add_parser("export")
    p_exp.add_argument("trainer_dir", type=Path)
    p_exp.add_argument("fold", type=int)
    p_exp.add_argument("raw_onnx", type=Path)
    p_exp.add_argument("--ref-npz", type=Path, default=None)

    p_opt = sub.add_parser("optimize")
    p_opt.add_argument("raw_onnx", type=Path)
    p_opt.add_argument("out_onnx", type=Path)
    p_opt.add_argument("--ref-npz", type=Path, default=None)

    p_all = sub.add_parser("all")
    p_all.add_argument("trainer_dir", type=Path)
    p_all.add_argument("fold", type=int)
    p_all.add_argument("out_onnx", type=Path)

    args = parser.parse_args()
    if args.cmd == "export":
        step_export(args.trainer_dir, args.fold, args.raw_onnx, args.ref_npz)
    elif args.cmd == "optimize":
        step_optimize(args.raw_onnx, args.out_onnx, args.ref_npz)
    elif args.cmd == "all":
        with tempfile.TemporaryDirectory() as scratch:
            raw = Path(scratch) / "raw.onnx"
            ref = Path(scratch) / "ref.npz"
            step_export(args.trainer_dir, args.fold, raw, ref)
            step_optimize(raw, args.out_onnx, ref)


if __name__ == "__main__":
    main()
