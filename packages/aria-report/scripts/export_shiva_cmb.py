"""Export SHIVA-CMB v5 SavedModels (ResUnet3D-8.7.2-1.5) to WebGPU/WASM-compatible ONNX.

Usage:
    python export_shiva_cmb.py <SWI-CMB directory> <output directory> [--folds 0 1 2 3 4] [--verify-tf]

Upstream weights:
    pboutinaud/SHIVA_CMB v5 (CC BY-NC-SA 4.0, research use only).
    https://github.com/pboutinaud/SHIVA_CMB

Transformations applied to each fold:
1. Convert SavedModel (serving_default, input [1, 160, 214, 176, 1]) via tf2onnx (opset 17).
2. Promote mixed float16 compute to float32 while storing weight initializers (>=1024 elements)
   as float16 with Cast(to=FLOAT) so downloads stay ~18-22 MB and arithmetic runs natively on
   both WASM CPU and WebGPU.
3. Rewrite all 7 asymmetric stride-2 3D Conv nodes using zero-valued ConstantOfShape + Concat
   along axes with pads=(0,1) so every Conv has strictly symmetric padding (required by WebGPU).
4. Rewrite all 14 3D ConvTranspose nodes (7 SkipConv k=1,s=2,p=[0,0,0,-1,-1,-1] and 7 UpConv
   k=3,s=2,p=[0,0,0,1,1,1]) into mathematically equivalent WebGPU-safe polyphase Conv +
   depth-to-space graphs (weights stored fp16, compute executed in fp32).
"""
import argparse
import hashlib
import json
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
import onnx
import onnxruntime as ort
from onnx import TensorProto, helper, numpy_helper


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open('rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def attr_value(node, name, default=None):
    for a in node.attribute:
        if a.name == name:
            return helper.get_attribute_value(a)
    return default


def promote_compute_to_float32(model: onnx.ModelProto) -> onnx.ModelProto:
    graph = model.graph
    for inp in graph.input:
        if inp.type.tensor_type.elem_type == TensorProto.FLOAT16:
            inp.type.tensor_type.elem_type = TensorProto.FLOAT

    large_f16 = set()
    for init in list(graph.initializer):
        if init.data_type == TensorProto.FLOAT16:
            arr = numpy_helper.to_array(init)
            if arr.size < 1024:
                graph.initializer.remove(init)
                graph.initializer.append(numpy_helper.from_array(arr.astype(np.float32), init.name))
            else:
                large_f16.add(init.name)
        elif init.data_type == TensorProto.FLOAT:
            arr = numpy_helper.to_array(init)
            if arr.size >= 1024:
                graph.initializer.remove(init)
                graph.initializer.append(numpy_helper.from_array(arr.astype(np.float16), init.name))
                large_f16.add(init.name)

    for node in graph.node:
        if node.op_type == 'Cast':
            for a in node.attribute:
                if a.name == 'to' and a.i == TensorProto.FLOAT16:
                    a.i = TensorProto.FLOAT

    init_map = {i.name: i for i in graph.initializer}
    casts = []
    for name in sorted(large_f16):
        init = init_map[name]
        f16_name = name + '_f16'
        init.name = f16_name
        casts.append(
            helper.make_node('Cast', [f16_name], [name], to=TensorProto.FLOAT, name=f'cast_{name.replace("/", "_")}')
        )
    for c in reversed(casts):
        graph.node.insert(0, c)

    # Only elide redundant float-to-float casts (never integer-to-float casts)
    float_tensors = {
        i.name for i in graph.initializer if i.data_type == TensorProto.FLOAT
    } | {
        inp.name for inp in graph.input if inp.type.tensor_type.elem_type == TensorProto.FLOAT
    }
    f16_names = {i.name for i in graph.initializer if i.data_type == TensorProto.FLOAT16}
    out_names = {o.name for o in graph.output}
    alias = {}
    kept = []
    for node in graph.node:
        for idx, inp in enumerate(node.input):
            if inp in alias:
                node.input[idx] = alias[inp]
        if (
            node.op_type == 'Cast'
            and attr_value(node, 'to') == TensorProto.FLOAT
            and node.input[0] in float_tensors
            and node.input[0] not in f16_names
            and node.output[0] not in out_names
        ):
            alias[node.output[0]] = node.input[0]
            continue
        for out in node.output:
            if node.op_type == 'Cast':
                if attr_value(node, 'to') == TensorProto.FLOAT:
                    float_tensors.add(out)
            elif node.op_type not in ('Shape', 'ConstantOfShape', 'Range', 'ArgMax', 'NonZero', 'Equal', 'Less', 'Greater'):
                if any(inp in float_tensors for inp in node.input):
                    float_tensors.add(out)
        kept.append(node)
    del graph.node[:]
    graph.node.extend(kept)
    del graph.value_info[:]
    return model


def trace_shapes(model: onnx.ModelProto) -> dict[str, list[int]]:
    g = model.graph
    sh = {i.name: list(i.dims) for i in g.initializer}
    for inp in g.input:
        sh[inp.name] = [d.dim_value for d in inp.type.tensor_type.shape.dim]
    init_vals = {i.name: numpy_helper.to_array(i) for i in g.initializer}
    for n in g.node:
        op = n.op_type
        if op in ('Cast', 'Sigmoid', 'Mul', 'Add'):
            s = sh[n.input[0]]
            if op in ('Mul', 'Add') and len(n.input) > 1 and n.input[1] in sh and len(sh[n.input[1]]) > len(s):
                s = sh[n.input[1]]
            sh[n.output[0]] = list(s)
        elif op == 'Reshape':
            sh[n.output[0]] = [int(x) for x in init_vals[n.input[1]]]
        elif op == 'Conv':
            x, w = sh[n.input[0]], sh[n.input[1]]
            k = attr_value(n, 'kernel_shape')
            st = attr_value(n, 'strides', [1, 1, 1])
            p = attr_value(n, 'pads', [0] * 6)
            sh[n.output[0]] = [x[0], w[0], *[(x[2 + i] + p[i] + p[3 + i] - k[i]) // st[i] + 1 for i in range(3)]]
        elif op == 'ConvTranspose':
            x, w = sh[n.input[0]], sh[n.input[1]]
            k = attr_value(n, 'kernel_shape')
            st = attr_value(n, 'strides', [1, 1, 1])
            p = attr_value(n, 'pads', [0] * 6)
            sh[n.output[0]] = [x[0], w[1], *[st[i] * (x[2 + i] - 1) + k[i] - p[i] - p[3 + i] for i in range(3)]]
        elif op == 'Slice':
            x = list(sh[n.input[0]])
            for a, s0, e0 in zip(init_vals[n.input[3]], init_vals[n.input[1]], init_vals[n.input[2]]):
                L = x[a]
                ss = s0 if s0 >= 0 else L + s0
                ee = e0 if e0 >= 0 else L + e0
                x[a] = max(0, min(L, int(ee)) - max(0, int(ss)))
            sh[n.output[0]] = x
        elif op == 'Concat':
            ax = attr_value(n, 'axis')
            base = list(sh[n.input[0]])
            base[ax] = sum(sh[inp][ax] for inp in n.input)
            sh[n.output[0]] = base
        else:
            raise ValueError(f'Unhandled op in shape tracer: {op}')
    return sh


def rewrite_webgpu_ops(model: onnx.ModelProto) -> onnx.ModelProto:
    sh = trace_shapes(model)
    graph = model.graph
    inits = {i.name: i for i in graph.initializer}
    cast_src = {n.output[0]: n.input[0] for n in graph.node if n.op_type == 'Cast'}

    def get_weight_f32(name: str) -> np.ndarray:
        if name in inits:
            return numpy_helper.to_array(inits[name]).astype(np.float32)
        if name in cast_src and cast_src[name] in inits:
            return numpy_helper.to_array(inits[cast_src[name]]).astype(np.float32)
        raise KeyError(name)

    zero_scalar = helper.make_tensor('zero_f32', TensorProto.FLOAT, [1], [0.0])

    new_nodes = []
    used_old_casts = set()

    for node in graph.node:
        if node.op_type == 'Conv':
            pads = list(attr_value(node, 'pads', [0] * 6))
            if pads[:3] != pads[3:]:
                x_name = node.input[0]
                cur_shape = list(sh[x_name])
                new_pads = list(pads)
                base = node.name.strip('/').replace('/', '_')
                for ax in range(3):
                    p, q = pads[ax], pads[ax + 3]
                    if p == 0 and q == 1:
                        z_shape = list(cur_shape)
                        z_shape[2 + ax] = 1
                        z_shape_name = f'{base}_zshape_ax{ax}'
                        z_val_name = f'{base}_zpad_ax{ax}'
                        c_out = f'{base}_concat_ax{ax}'
                        graph.initializer.append(
                            numpy_helper.from_array(np.array(z_shape, dtype=np.int64), z_shape_name)
                        )
                        new_nodes.append(
                            helper.make_node(
                                'ConstantOfShape',
                                [z_shape_name],
                                [z_val_name],
                                value=zero_scalar,
                                name=f'{base}_zeros_{ax}',
                            )
                        )
                        new_nodes.append(
                            helper.make_node(
                                'Concat',
                                [x_name, z_val_name],
                                [c_out],
                                axis=2 + ax,
                                name=f'{base}_cat_{ax}',
                            )
                        )
                        x_name = c_out
                        cur_shape[2 + ax] += 1
                        new_pads[ax] = 0
                        new_pads[ax + 3] = 0
                    elif p != q:
                        raise ValueError(f'Unexpected asymmetric pads {pads} on {node.name}')
                node.input[0] = x_name
                for a in node.attribute:
                    if a.name == 'pads':
                        del a.ints[:]
                        a.ints.extend(new_pads)
            new_nodes.append(node)
        elif node.op_type == 'ConvTranspose':
            k = list(attr_value(node, 'kernel_shape'))
            st = list(attr_value(node, 'strides'))
            pads = list(attr_value(node, 'pads'))
            w = get_weight_f32(node.input[1])
            bias = get_weight_f32(node.input[2]) if len(node.input) > 2 else None
            used_old_casts.add(node.input[1])
            c_in, c_out = w.shape[0], w.shape[1]
            n, _, d, h, w_dim = sh[node.input[0]]
            base = node.name.strip('/').replace('/', '_')

            if k == [1, 1, 1] and st == [2, 2, 2] and pads == [0, 0, 0, -1, -1, -1]:
                # Exact 1x1x1 stride-2 transpose: phase (0,0,0) gets Conv1x1, other 7 phases are 0 (+ bias if any).
                # Keep Conv1x1 weight at original (c_out, c_in, 1, 1, 1) to avoid 8x bloat.
                cw = w[:, :, 0, 0, 0].T.reshape(c_out, c_in, 1, 1, 1)
                w_f16_name = base + '_w_f16'
                w_f32_name = base + '_w'
                z_shape_name = base + '_z7_shape'
                z_val_name = base + '_z7'
                graph.initializer.extend([
                    numpy_helper.from_array(cw.astype(np.float16), w_f16_name),
                    numpy_helper.from_array(np.array([n, c_out, 7, d, h, w_dim], np.int64), z_shape_name),
                    numpy_helper.from_array(np.array([n, c_out, 1, d, h, w_dim], np.int64), base + '_uns'),
                    numpy_helper.from_array(np.array([n, c_out, 2, 2, 2, d, h, w_dim], np.int64), base + '_split'),
                    numpy_helper.from_array(np.array([n, c_out, d * 2, h * 2, w_dim * 2], np.int64), base + '_merge'),
                ])
                conv_inputs = [node.input[0], w_f32_name]
                new_nodes += [
                    helper.make_node('Cast', [w_f16_name], [w_f32_name], to=TensorProto.FLOAT, name=base + '_wcast'),
                    helper.make_node(
                        'Conv',
                        conv_inputs,
                        [base + '_conv_out'],
                        kernel_shape=[1, 1, 1],
                        strides=[1, 1, 1],
                        pads=[0, 0, 0, 0, 0, 0],
                        name=base + '_conv',
                    ),
                    helper.make_node('Reshape', [base + '_conv_out', base + '_uns'], [base + '_p0'], name=base + '_p0_r'),
                    helper.make_node('ConstantOfShape', [z_shape_name], [z_val_name], value=zero_scalar, name=base + '_z7_c'),
                    helper.make_node('Concat', [base + '_p0', z_val_name], [base + '_p8'], axis=2, name=base + '_p8_cat'),
                    helper.make_node('Reshape', [base + '_p8', base + '_split'], [base + '_sp'], name=base + '_split'),
                    helper.make_node('Transpose', [base + '_sp'], [base + '_sh'], perm=[0, 1, 5, 2, 6, 3, 7, 4], name=base + '_shuf'),
                ]
                if bias is not None:
                    graph.initializer.append(numpy_helper.from_array(bias.reshape(1, c_out, 1, 1, 1), base + '_b'))
                    new_nodes += [
                        helper.make_node('Reshape', [base + '_sh', base + '_merge'], [base + '_pre_b'], name=base + '_merge'),
                        helper.make_node('Add', [base + '_pre_b', base + '_b'], [node.output[0]], name=base + '_add_b'),
                    ]
                else:
                    new_nodes.append(
                        helper.make_node('Reshape', [base + '_sh', base + '_merge'], [node.output[0]], name=base + '_merge')
                    )
            elif k == [3, 3, 3] and st == [2, 2, 2] and pads == [0, 0, 0, 1, 1, 1]:
                poly = np.zeros((c_out, 2, 2, 2, c_in, 2, 2, 2), dtype=np.float32)
                for p0 in (0, 1):
                    for p1 in (0, 1):
                        for p2 in (0, 1):
                            for o0 in (0, 1):
                                t0 = 2 * (1 - o0) + p0
                                if not (0 <= t0 <= 2):
                                    continue
                                for o1 in (0, 1):
                                    t1 = 2 * (1 - o1) + p1
                                    if not (0 <= t1 <= 2):
                                        continue
                                    for o2 in (0, 1):
                                        t2 = 2 * (1 - o2) + p2
                                        if not (0 <= t2 <= 2):
                                            continue
                                        poly[:, p0, p1, p2, :, o0, o1, o2] = w[:, :, t0, t1, t2].T
                cw = poly.reshape(c_out * 8, c_in, 2, 2, 2)
                w_f16_name = base + '_w_f16'
                w_f32_name = base + '_w'
                graph.initializer.extend([
                    numpy_helper.from_array(cw.astype(np.float16), w_f16_name),
                    numpy_helper.from_array(np.array([0, 0, 0], np.int64), base + '_starts'),
                    numpy_helper.from_array(np.array([d, h, w_dim], np.int64), base + '_ends'),
                    numpy_helper.from_array(np.array([2, 3, 4], np.int64), base + '_axes'),
                    numpy_helper.from_array(np.array([n, c_out, 2, 2, 2, d, h, w_dim], np.int64), base + '_split'),
                    numpy_helper.from_array(np.array([n, c_out, d * 2, h * 2, w_dim * 2], np.int64), base + '_merge'),
                ])
                conv_inputs = [node.input[0], w_f32_name]
                if bias is not None:
                    graph.initializer.append(numpy_helper.from_array(np.repeat(bias, 8).astype(np.float32), base + '_b'))
                    conv_inputs.append(base + '_b')
                new_nodes += [
                    helper.make_node('Cast', [w_f16_name], [w_f32_name], to=TensorProto.FLOAT, name=base + '_wcast'),
                    helper.make_node(
                        'Conv',
                        conv_inputs,
                        [base + '_conv_out'],
                        kernel_shape=[2, 2, 2],
                        strides=[1, 1, 1],
                        pads=[1, 1, 1, 1, 1, 1],
                        name=base + '_conv',
                    ),
                    helper.make_node(
                        'Slice',
                        [base + '_conv_out', base + '_starts', base + '_ends', base + '_axes'],
                        [base + '_sl'],
                        name=base + '_slice',
                    ),
                    helper.make_node('Reshape', [base + '_sl', base + '_split'], [base + '_sp'], name=base + '_split'),
                    helper.make_node('Transpose', [base + '_sp'], [base + '_sh'], perm=[0, 1, 5, 2, 6, 3, 7, 4], name=base + '_shuf'),
                    helper.make_node('Reshape', [base + '_sh', base + '_merge'], [node.output[0]], name=base + '_merge'),
                ]
            else:
                raise ValueError(f'Unsupported ConvTranspose {node.name}: {k} {st} {pads}')
        else:
            new_nodes.append(node)

    del graph.node[:]
    graph.node.extend([n for n in new_nodes if not (n.op_type == 'Cast' and n.output[0] in used_old_casts)])
    referenced = {inp for n in graph.node for inp in n.input}
    for init in list(graph.initializer):
        if init.name not in referenced:
            graph.initializer.remove(init)
    del graph.value_info[:]
    onnx.checker.check_model(model)
    return model


def convert_fold(model_dir: Path, out_path: Path, verify_tf: bool = False) -> dict:
    with tempfile.TemporaryDirectory() as tmp:
        raw_path = Path(tmp) / 'raw.onnx'
        subprocess.run(
            [
                sys.executable,
                '-m',
                'tf2onnx.convert',
                '--saved-model',
                str(model_dir),
                '--signature_def',
                'serving_default',
                '--output',
                str(raw_path),
                '--opset',
                '17',
                '--inputs',
                'args_0:0[1,160,214,176,1]',
            ],
            check=True,
            capture_output=True,
            text=True,
        )
        model = onnx.load(str(raw_path))
        model = promote_compute_to_float32(model)
        model = rewrite_webgpu_ops(model)
        onnx.save(model, str(out_path))

    info = {
        'source_dir': model_dir.name,
        'filename': out_path.name,
        'bytes': out_path.stat().st_size,
        'sha256': sha256_file(out_path),
        'input_shape': [1, 160, 214, 176, 1],
    }
    if verify_tf:
        import tensorflow as tf

        rng = np.random.default_rng(0)
        x = rng.uniform(0.0, 1.0, size=(1, 160, 214, 176, 1)).astype(np.float32)
        sess = ort.InferenceSession(str(out_path), providers=['CPUExecutionProvider'])
        y_ort = sess.run(None, {sess.get_inputs()[0].name: x})[0]
        loaded = tf.saved_model.load(str(model_dir))
        y_tf = loaded.serve(tf.constant(x.astype(np.float16))).numpy()
        diff = np.abs(y_ort - y_tf)
        info['tf_parity_mean_abs_diff'] = float(diff.mean())
        info['tf_parity_p9999_abs_diff'] = float(np.percentile(diff, 99.99))
        info['tf_parity_max_abs_diff'] = float(diff.max())
        assert info['tf_parity_mean_abs_diff'] < 1e-4, f'Parity check failed: {info}'
    return info


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('src_dir', type=Path)
    parser.add_argument('out_dir', type=Path)
    parser.add_argument('--folds', type=int, nargs='+', default=[0, 1, 2, 3, 4])
    parser.add_argument('--verify-tf', action='store_true')
    args = parser.parse_args()
    args.out_dir.mkdir(parents=True, exist_ok=True)
    results = []
    for fold in args.folds:
        matches = sorted(args.src_dir.glob(f'*fold_{fold}*'))
        if len(matches) != 1:
            raise FileNotFoundError(f'Expected 1 directory for fold {fold}, found {matches}')
        out_path = args.out_dir / f'shiva-cmb-v5-fold{fold}.onnx'
        res = convert_fold(matches[0], out_path, verify_tf=(args.verify_tf and fold == 0))
        results.append(res)
        print(json.dumps(res), flush=True)


if __name__ == '__main__':
    main()
