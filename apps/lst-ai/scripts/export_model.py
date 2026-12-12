"""Export LST-AI v2.0.0-data checkpoints to fp16-stored ONNX and graph descriptors.

    python apps/lst-ai/scripts/export_model.py <pt_bundle_dir> <onnx_out_dir> <json_out_dir>

Reads UNet3D_MS_final_mdl{A,B,C}.pt from CompImg/LST-AI v2.0.0-data (MIT),
verifies their SHA-256 checksums, strips the training-only deep supervision heads,
exports clean NCDHW ONNX (opset 17) with native InstanceNormalization (eps=1e-3)
and float16 weight storage (Cast to float32 in the graph), and emits compact JSON
graph descriptors with exact initializer byte offsets for the browser WebGPU and
streamed CPU/WASM executors.
"""
import hashlib
import json
import struct
import sys
import tempfile
from pathlib import Path

import numpy as np
import onnx
import onnxruntime as ort
import torch
import torch.nn as nn
from onnx import TensorProto, helper, numpy_helper

LEAKY_SLOPE = 0.3
NORM_EPS = 1e-3

CHECKPOINT_SHA256 = {
    'mdlA': '54d8d2be48f8d6f94dab003835a110e55f23b2c8fd2a17d8d30c303a45d1f2b6',
    'mdlB': 'b0cd640160450ecc775b4b8e20a2e29d41996d4e27913897cc4545834db71a30',
    'mdlC': '54b3c7978ca3949e25d12c9549e1c64fc7feca47d5a790d3cddc7ac0c1db10d4',
}


class ConvBlock(nn.Module):
    def __init__(self, in_c, out_c):
        super().__init__()
        self.block = nn.Sequential(
            nn.Conv3d(in_c, out_c, 3, 1, 1, bias=False),
            nn.InstanceNorm3d(out_c, eps=NORM_EPS, affine=True),
            nn.LeakyReLU(LEAKY_SLOPE, inplace=False),
            nn.Conv3d(out_c, out_c, 3, 1, 1, bias=False),
            nn.InstanceNorm3d(out_c, eps=NORM_EPS, affine=True),
            nn.LeakyReLU(LEAKY_SLOPE, inplace=False),
        )

    def forward(self, x):
        return self.block(x)


class DownConv(nn.Module):
    def __init__(self, in_c, out_c):
        super().__init__()
        self.block = nn.Sequential(
            nn.Conv3d(in_c, out_c, 4, 2, 1, bias=False),
            nn.InstanceNorm3d(out_c, eps=NORM_EPS, affine=True),
            nn.LeakyReLU(LEAKY_SLOPE, inplace=False),
        )

    def forward(self, x):
        return self.block(x)


class UpConv(nn.Module):
    def __init__(self, in_c, out_c):
        super().__init__()
        self.block = nn.Sequential(
            nn.ConvTranspose3d(in_c, out_c, 4, 2, 1, bias=False),
            nn.InstanceNorm3d(out_c, eps=NORM_EPS, affine=True),
            nn.LeakyReLU(LEAKY_SLOPE, inplace=False),
        )

    def forward(self, x):
        return self.block(x)


class NNUNet3DExport(nn.Module):
    def __init__(self, in_channels=2, n_conv_blocks=5, n_filters=32, n_classes=1, bottleneck_filters=None):
        super().__init__()
        self.n_conv_blocks = n_conv_blocks
        bf = bottleneck_filters or n_filters * n_conv_blocks
        enc_widths = [n_filters * i for i in range(1, n_conv_blocks + 1)]
        self.stem = ConvBlock(in_channels, enc_widths[0])
        self.enc_down = nn.ModuleList([DownConv(enc_widths[i - 1], enc_widths[i]) for i in range(1, n_conv_blocks)])
        self.enc_conv = nn.ModuleList([ConvBlock(enc_widths[i], enc_widths[i]) for i in range(1, n_conv_blocks)])
        self.bottleneck_down = DownConv(enc_widths[-1], bf)
        self.bottleneck_conv = ConvBlock(bf, bf)
        self.dec_up = nn.ModuleList()
        self.dec_conv = nn.ModuleList()
        prev = bf
        for level in range(n_conv_blocks - 1, -1, -1):
            w = enc_widths[level]
            self.dec_up.append(UpConv(prev, w))
            self.dec_conv.append(ConvBlock(w * 2, w))
            prev = w
        self.out_seg = nn.Conv3d(enc_widths[0], n_classes, 1)

    def forward(self, x):
        skips = []
        h = self.stem(x)
        skips.append(h)
        for down, conv in zip(self.enc_down, self.enc_conv):
            h = conv(down(h))
            skips.append(h)
        h = self.bottleneck_conv(self.bottleneck_down(h))
        for i, (up, conv) in enumerate(zip(self.dec_up, self.dec_conv)):
            level = self.n_conv_blocks - 1 - i
            h = up(h)
            h = conv(torch.cat([skips[level], h], dim=1))
        return torch.sigmoid(self.out_seg(h))


def store_half_precision(model):
    graph = model.graph
    casts = []
    for initializer in list(graph.initializer):
        value = numpy_helper.to_array(initializer)
        if value.dtype != np.float32 or value.size < 1024:
            continue
        half = numpy_helper.from_array(value.astype(np.float16), initializer.name + '_f16')
        graph.initializer.remove(initializer)
        graph.initializer.append(half)
        casts.append(helper.make_node('Cast', [half.name], [initializer.name], to=TensorProto.FLOAT, name=initializer.name + '_cast'))
    for cast in reversed(casts):
        graph.node.insert(0, cast)
    return model


def _varint(blob, offset):
    value = shift = 0
    while True:
        byte = blob[offset]
        offset += 1
        value |= (byte & 127) << shift
        if byte < 128:
            return value, offset
        shift += 7


def _fields(blob, start=0, end=None):
    end = len(blob) if end is None else end
    result = {}
    while start < end:
        tag, start = _varint(blob, start)
        number, wire = tag >> 3, tag & 7
        if wire == 0:
            value, start = _varint(blob, start)
        elif wire == 2:
            length, start = _varint(blob, start)
            value = (start, start + length)
            start += length
        elif wire in (1, 5):
            length = 8 if wire == 1 else 4
            value = (start, start + length)
            start += length
        else:
            raise ValueError(f'Unsupported protobuf wire type {wire}')
        result.setdefault(number, []).append(value)
    return result


def extract_graph_descriptor(onnx_path):
    blob = onnx_path.read_bytes()
    digest = hashlib.sha256(blob).hexdigest()
    root = _fields(blob)
    graph = _fields(blob, *root[7][0])
    opset = _fields(blob, *root[8][0])[2][0]

    # Map every initializer's raw_data byte span in the ONNX file.
    raw_tensors = {}
    for span in graph[5]:
        t = _fields(blob, *span)
        name = blob[t[8][0][0]:t[8][0][1]].decode('utf-8')
        data_type = t[2][0]
        dims = t.get(1, [])
        # dims can be packed (wire 2) or unpacked (wire 0)
        flat_dims = []
        for d in dims:
            if isinstance(d, int):
                flat_dims.append(d)
            else:
                pos, end = d
                while pos < end:
                    v, pos = _varint(blob, pos)
                    flat_dims.append(v)
        if data_type == TensorProto.FLOAT16:
            dtype = 'float16'
            elem_bytes = 2
        elif data_type == TensorProto.FLOAT:
            dtype = 'float32'
            elem_bytes = 4
        else:
            raise ValueError(f'Unexpected initializer dtype {data_type} for {name}')
        count = int(np.prod(flat_dims)) if flat_dims else 1
        if 9 in t:
            off, end = t[9][0]
            assert end - off == count * elem_bytes, f'raw_data size mismatch for {name}'
            raw_tensors[name] = {'dims': flat_dims, 'offset': off, 'bytes': end - off, 'dtype': dtype}
        else:
            raise ValueError(f'Initializer {name} has no raw_data field')

    model = onnx.load_model_from_string(blob)
    # Resolve Cast(x_f16 -> x) aliases so executors reference initializers directly.
    cast_alias = {}
    nodes = []
    for node in model.graph.node:
        if node.op_type == 'Cast' and node.input[0] in raw_tensors:
            cast_alias[node.output[0]] = node.input[0]
            continue
        attrs = {}
        for a in node.attribute:
            val = helper.get_attribute_value(a)
            if isinstance(val, bytes):
                val = val.decode('utf-8')
            elif isinstance(val, (np.floating, float)):
                val = float(val)
            elif isinstance(val, (np.integer, int)):
                val = int(val)
            elif isinstance(val, list):
                val = [int(v) if isinstance(v, (np.integer, int)) else float(v) for v in val]
            attrs[a.name] = val
        nodes.append({
            'name': node.name,
            'op': node.op_type,
            'inputs': [cast_alias.get(inp, inp) for inp in node.input],
            'output': node.output[0],
            'attrs': attrs,
        })

    used = {inp for n in nodes for inp in n['inputs'] if inp in raw_tensors}
    tensors = {k: raw_tensors[k] for k in used}
    return {
        'sha256': digest,
        'bytes': len(blob),
        'opset': int(opset),
        'input': model.graph.input[0].name,
        'output': model.graph.output[0].name,
        'tensors': tensors,
        'nodes': nodes,
    }


def export_variant(pt_bundle_dir, variant, onnx_out, json_out):
    pt_path = pt_bundle_dir / 'model' / f'UNet3D_MS_final_{variant}.pt'
    digest = hashlib.sha256(pt_path.read_bytes()).hexdigest()
    assert digest == CHECKPOINT_SHA256[variant], f'{variant} checksum mismatch: {digest}'
    ckpt = torch.load(pt_path, map_location='cpu', weights_only=True)
    cfg = {k: v for k, v in ckpt['config'].items() if k != 'ds_layers'}
    net = NNUNet3DExport(**cfg).eval()
    sd = {k: v for k, v in ckpt['state_dict'].items() if not k.startswith('ds_heads.')}
    net.load_state_dict(sd, strict=True)

    with tempfile.TemporaryDirectory() as scratch:
        fp32_path = Path(scratch) / f'{variant}-fp32.onnx'
        torch.onnx.export(
            net,
            torch.zeros(1, 2, 64, 64, 64),
            str(fp32_path),
            input_names=['input'],
            output_names=['out_seg'],
            dynamic_axes={'input': {2: 'd', 3: 'h', 4: 'w'}, 'out_seg': {2: 'd', 3: 'h', 4: 'w'}},
            opset_version=17,
            dynamo=False,
        )
        m = store_half_precision(onnx.load(str(fp32_path)))
        # Ensure all initializers store raw_data so byte offsets exist cleanly.
        for init in m.graph.initializer:
            if not init.raw_data:
                arr = numpy_helper.to_array(init)
                raw = numpy_helper.from_array(arr, init.name)
                init.CopyFrom(raw)
        onnx.checker.check_model(m)
        onnx.save(m, str(onnx_out))

    # Parity check on 64^3 random input
    x = np.random.default_rng(0).standard_normal((1, 2, 64, 64, 64)).astype(np.float32)
    with torch.no_grad():
        ref = net(torch.from_numpy(x)).numpy()
    got = ort.InferenceSession(str(onnx_out), providers=['CPUExecutionProvider']).run(None, {'input': x})[0]
    max_diff = float(np.abs(got - ref).max())
    assert max_diff < 5e-3, f'{variant} export diff too large: {max_diff}'

    desc = extract_graph_descriptor(onnx_out)
    json_out.parent.mkdir(parents=True, exist_ok=True)
    json_out.write_text(json.dumps(desc, indent=2) + '\n')
    print(f'{variant}: {desc["bytes"]} bytes, sha256={desc["sha256"]}, nodes={len(desc["nodes"])}, max_diff_64={max_diff:.2e}')


def main():
    pt_bundle = Path(sys.argv[1])
    onnx_dir = Path(sys.argv[2])
    json_dir = Path(sys.argv[3])
    onnx_dir.mkdir(parents=True, exist_ok=True)
    json_dir.mkdir(parents=True, exist_ok=True)
    for variant in ['mdlA', 'mdlB', 'mdlC']:
        export_variant(pt_bundle, variant, onnx_dir / f'lst-ai-{variant}.onnx', json_dir / f'{variant}.json')


if __name__ == '__main__':
    main()
