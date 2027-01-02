// Unified Metal GPU 3D U-Net graph planner, MSL shader generator, weight packer, and
// (on macOS) Metal runtime executor shared by SynthSeg and SynthSR.
//
// NDHWC activation layout, blocked FP32 implicit-GEMM Conv3D, fused Conv+Elu / Add+Elu /
// single-consumer Concat+Conv3D, checked Metal buffer allocation, lifetime-tracked activation
// buffers, and per-layer command buffers inside an autorelease pool.
//
// The planner, shader generator, and weight packer compile and test on all platforms so CI
// validates both graphs on Linux, Windows, and macOS.

use crate::nifti::product;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fmt::Write;

const POSITIONS: usize = 2; // spatial positions accumulated per thread
const CHUNK: usize = 16; // reduction elements staged per barrier
const ROWS: usize = 64; // thread rows per threadgroup
const PRELUDE: &str = "#include <metal_stdlib>\nusing namespace metal;\n";

/// Per-model configuration for the shared 3D U-Net Metal executor.
#[derive(Clone, Copy, Debug)]
pub struct UnetConfig {
    /// Expected number of channels on the final graph output (33 for SynthSeg, 1 for SynthSR).
    pub output_channels: usize,
    /// Pad Conv output channels to a multiple of 4 (true for SynthSeg's 33-class classifier;
    /// false for SynthSR whose final 1-channel Conv uses the element shader).
    pub pad_conv_channels: bool,
    /// Transpose the NDHWC GPU output buffer into channel-major NCDHW (true for SynthSeg;
    /// false for single-channel SynthSR).
    pub transpose_output: bool,
    /// Human-readable model name used in contract-mismatch errors.
    pub contract_name: &'static str,
}

#[derive(Debug)]
pub struct Node {
    pub name: String,
    pub output: String,
    pub op: String,
    pub inputs: Vec<String>,
    pub attrs: Value,
    pub elu: bool,
    pub kernel: usize,
    pub dims: [usize; 3],
    pub channels: usize,
    pub in_dims: [usize; 3],
    pub in_channels: usize,
    /// Channels of the second input (non-fused Concat).
    pub other_channels: usize,
    /// Channels of the first input when a single-consumer Concat is fused into this Conv.
    pub concat_in_channels: usize,
    /// Primary activation input name (after Identity & Concat fusion).
    pub input_name: String,
    /// Second activation input name for Add or non-fused Concat.
    pub other_input_name: Option<String>,
    /// Second activation input name for fused Concat+Conv.
    pub concat_input_name: Option<String>,
    /// Exact output activation buffer size in bytes.
    pub bytes: usize,
}

#[derive(Debug)]
pub struct Plan {
    pub input_name: String,
    pub output_name: String,
    pub nodes: Vec<Node>,
    pub consumer_counts: HashMap<String, usize>,
    pub peak_activation_bytes: usize,
    pub largest_buffer_bytes: usize,
}

fn pad4(c: usize) -> usize {
    c.div_ceil(4) * 4
}

fn resolve_alias(aliases: &HashMap<String, String>, name: &str) -> String {
    aliases
        .get(name)
        .cloned()
        .unwrap_or_else(|| name.to_string())
}

// ponytail: the graph JSON is checksum-tied to the embedded model and validated by parity tests,
// so only what selects a kernel and validates lifetimes is inspected here.
pub fn plan(dims: [usize; 3], graph: &Value, cfg: UnetConfig) -> Result<Plan, String> {
    if dims.iter().any(|&d| d < 32 || !d.is_multiple_of(32)) {
        return Err("Metal dimensions must be positive multiples of 32.".into());
    }
    let raw = graph["nodes"]
        .as_array()
        .ok_or("Missing Metal graph nodes.")?;
    let input_name = graph["input"]
        .as_str()
        .ok_or("Missing Metal graph input.")?;
    let raw_output_name = graph["output"]
        .as_str()
        .ok_or("Missing Metal graph output.")?;

    let mut uses: HashMap<String, usize> = HashMap::from([(raw_output_name.to_string(), 1)]);
    for n in raw {
        for inp in n["inputs"].as_array().unwrap() {
            *uses.entry(inp.as_str().unwrap().to_string()).or_default() += 1;
        }
    }

    let mut shapes: HashMap<String, ([usize; 3], usize)> =
        HashMap::from([(input_name.to_string(), (dims, 1))]);
    let mut aliases: HashMap<String, String> = HashMap::new();
    let mut raw_nodes = Vec::new();
    let mut i = 0;
    while i < raw.len() {
        let src = &raw[i];
        let op = src["op"].as_str().unwrap().to_string();
        let inputs: Vec<String> = src["inputs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| resolve_alias(&aliases, v.as_str().unwrap()))
            .collect();
        let mut output = src["output"].as_str().unwrap().to_string();
        if op == "Identity" {
            aliases.insert(output, inputs[0].clone());
            i += 1;
            continue;
        }
        let (in_dims, in_channels) = *shapes
            .get(&inputs[0])
            .ok_or_else(|| format!("Missing Metal graph input: {}", inputs[0]))?;
        let (mut out_dims, mut channels, mut kernel, mut other_channels) =
            (in_dims, in_channels, 0, 0);
        match op.as_str() {
            "Conv" => {
                let w = graph["tensors"][&inputs[1]]["dims"].as_array().unwrap();
                let raw_out = w[0].as_u64().unwrap() as usize;
                channels = if cfg.pad_conv_channels {
                    pad4(raw_out)
                } else {
                    raw_out
                };
                kernel = w[2].as_u64().unwrap() as usize;
            }
            "MaxPool" => out_dims = in_dims.map(|d| d / 2),
            "Resize" => out_dims = in_dims.map(|d| d * 2),
            "Concat" => {
                let (other_dims, other_ch) =
                    *shapes.get(&inputs[1]).ok_or("Missing Concat input")?;
                if other_dims != in_dims {
                    return Err("Metal Concat spatial shape mismatch.".into());
                }
                other_channels = other_ch;
                channels = in_channels + other_channels;
            }
            "Add" => {
                let (other_dims, other_ch) = *shapes.get(&inputs[1]).ok_or("Missing Add input")?;
                if other_dims != in_dims || other_ch != in_channels {
                    return Err("Metal Add shape mismatch.".into());
                }
            }
            "Softmax" => channels = cfg.output_channels,
            "Elu" | "BatchNormalization" => {}
            other => return Err(format!("Unsupported Metal operator: {other}")),
        }
        let mut elu = false;
        if matches!(op.as_str(), "Conv" | "Add") {
            if let Some(next) = raw.get(i + 1) {
                if next["op"] == "Elu"
                    && resolve_alias(&aliases, next["inputs"][0].as_str().unwrap()) == output
                    && uses.get(&output) == Some(&1)
                {
                    output = next["output"].as_str().unwrap().to_string();
                    elu = true;
                    i += 1;
                }
            }
        }
        shapes.insert(output.clone(), (out_dims, channels));
        let bytes = product(&out_dims) * channels * 4;
        let input0 = inputs[0].clone();
        let other_input_name = matches!(op.as_str(), "Concat" | "Add").then(|| inputs[1].clone());
        raw_nodes.push(Node {
            name: src["name"].as_str().unwrap().to_string(),
            output,
            op,
            inputs,
            attrs: src["attrs"].clone(),
            elu,
            kernel,
            dims: out_dims,
            channels,
            in_dims,
            in_channels,
            other_channels,
            concat_in_channels: 0,
            input_name: input0,
            other_input_name,
            concat_input_name: None,
            bytes,
        });
        i += 1;
    }
    let output_name = resolve_alias(&aliases, raw_output_name);
    if shapes.get(&output_name) != Some(&(dims, cfg.output_channels)) {
        return Err(format!(
            "Metal output does not match the {} contract.",
            cfg.contract_name
        ));
    }

    // Fuse a single-consumer Concat into its following blocked Conv3D so the merged
    // activation is never materialized while preserving channel and FMA order.
    let mut plan_uses: HashMap<String, usize> = HashMap::from([(output_name.clone(), 1)]);
    for n in &raw_nodes {
        for name in &n.inputs {
            if shapes.contains_key(name) {
                *plan_uses.entry(name.clone()).or_default() += 1;
            }
        }
    }
    let mut fused_concats: HashMap<String, (String, String, usize)> = HashMap::new();
    for (idx, n) in raw_nodes.iter().enumerate() {
        if n.op != "Concat" || plan_uses.get(&n.output) != Some(&1) {
            continue;
        }
        if let Some(consumer) = raw_nodes[idx + 1..]
            .iter()
            .find(|next| next.inputs.iter().any(|inp| inp == &n.output))
        {
            if consumer.op == "Conv"
                && consumer.channels != 1
                && consumer.inputs[0] == n.output
                && n.in_channels > 0
                && n.in_channels < consumer.in_channels
            {
                fused_concats.insert(
                    n.output.clone(),
                    (n.inputs[0].clone(), n.inputs[1].clone(), n.in_channels),
                );
            }
        }
    }

    let mut nodes = Vec::with_capacity(raw_nodes.len().saturating_sub(fused_concats.len()));
    for mut n in raw_nodes {
        if fused_concats.contains_key(&n.output) {
            continue;
        }
        if n.op == "Conv" {
            if let Some((first, second, split)) = fused_concats.get(&n.inputs[0]) {
                n.input_name = first.clone();
                n.concat_input_name = Some(second.clone());
                n.concat_in_channels = *split;
                n.other_input_name = None;
            }
        }
        nodes.push(n);
    }

    let mut activation_names: HashSet<String> = HashSet::from([input_name.to_string()]);
    for n in &nodes {
        activation_names.insert(n.output.clone());
    }
    let mut consumer_counts: HashMap<String, usize> = HashMap::from([(output_name.clone(), 1)]);
    for n in &nodes {
        for name in [
            Some(n.input_name.as_str()),
            n.other_input_name.as_deref(),
            n.concat_input_name.as_deref(),
        ]
        .into_iter()
        .flatten()
        {
            if activation_names.contains(name) {
                *consumer_counts.entry(name.to_string()).or_default() += 1;
            }
        }
    }

    // Verify exact lifetime liveness and compute peak live activation bytes.
    let input_bytes = product(&dims) * 4;
    let mut remaining = consumer_counts.clone();
    let mut live: HashMap<&str, usize> = HashMap::from([(input_name, input_bytes)]);
    let mut current_bytes = input_bytes;
    let mut peak_activation_bytes = input_bytes;
    let mut largest_buffer_bytes = input_bytes;
    for n in &nodes {
        for name in [
            Some(n.input_name.as_str()),
            n.other_input_name.as_deref(),
            n.concat_input_name.as_deref(),
        ]
        .into_iter()
        .flatten()
        {
            if !live.contains_key(name) {
                return Err(format!("Metal graph reads unavailable activation: {name}"));
            }
        }
        if live.insert(n.output.as_str(), n.bytes).is_some() {
            return Err(format!(
                "Metal graph overwrites live activation: {}",
                n.output
            ));
        }
        current_bytes += n.bytes;
        peak_activation_bytes = peak_activation_bytes.max(current_bytes);
        largest_buffer_bytes = largest_buffer_bytes.max(n.bytes);
        for name in [
            Some(n.input_name.as_str()),
            n.other_input_name.as_deref(),
            n.concat_input_name.as_deref(),
        ]
        .into_iter()
        .flatten()
        {
            if let Some(left) = remaining.get_mut(name) {
                *left -= 1;
                if *left == 0 {
                    if let Some(freed) = live.remove(name) {
                        current_bytes -= freed;
                    }
                }
            }
        }
        if remaining.get(&n.output).copied().unwrap_or(0) == 0 {
            if let Some(freed) = live.remove(n.output.as_str()) {
                current_bytes -= freed;
            }
        }
    }
    if live.len() != 1 || !live.contains_key(output_name.as_str()) {
        return Err("Metal graph did not reduce to the sole output activation.".into());
    }

    Ok(Plan {
        input_name: input_name.to_string(),
        output_name,
        nodes,
        consumer_counts,
        peak_activation_bytes,
        largest_buffer_bytes,
    })
}

fn channel_block(out: usize) -> (usize, usize) {
    for channels in [8, 4] {
        let mut tile = out.min(32);
        while tile >= channels {
            if out.is_multiple_of(tile) && tile.is_multiple_of(channels) {
                return (channels, tile);
            }
            tile -= channels;
        }
    }
    panic!("Blocked Conv3D requires output channels divisible by four.")
}

/// Generates the blocked FP32 implicit-GEMM Conv3D MSL kernel and `(groups, threads)` grid.
pub fn conv3d_shader(n: &Node) -> (String, [u64; 3], [u64; 3]) {
    let [d, h, w] = n.dims;
    let (spatial, k, ci, co) = (product(&n.dims), n.kernel, n.in_channels, n.channels);
    let concat_ci = n.concat_in_channels;
    let second_ci = if concat_ci > 0 { ci - concat_ci } else { 0 };
    let reduction = k * k * k * ci;
    let (channels, tile) = channel_block(co);
    let (columns, positions, lanes, out_vectors) =
        (tile / channels, POSITIONS * ROWS, channels / 4, co / 4);
    let groups = spatial.div_ceil(positions);
    let groups_x = groups.min(65535);
    let gather_params = if concat_ci > 0 {
        "device const float* input, device const float* concat_input, uint position, uint k"
    } else {
        "device const float* input, uint position, uint k"
    };
    let gather_read = if concat_ci > 0 {
        format!(
            "uint channel = k % {ci}u;
  uint voxel = (uint(x)*{h}u+uint(y))*{w}u+uint(z);
  if (channel < {concat_ci}u) {{ return input[voxel*{concat_ci}u+channel]; }}
  return concat_input[voxel*{second_ci}u+channel-{concat_ci}u];"
        )
    } else {
        format!("return input[((uint(x)*{h}u+uint(y))*{w}u+uint(z))*{ci}u+k%{ci}u];")
    };
    let concat_binding = if concat_ci > 0 {
        ", device const float* concat_input [[buffer(4)]]"
    } else {
        ""
    };
    let gather_call = if concat_ci > 0 {
        format!("gather(input, concat_input, base+i%{positions}u, start+i/{positions}u)")
    } else {
        format!("gather(input, base+i%{positions}u, start+i/{positions}u)")
    };
    let mut s = String::from(PRELUDE);
    let _ = write!(
        s,
        "static inline float gather({gather_params}) {{
  if (position >= {spatial}u || k >= {reduction}u) {{ return 0.0f; }}
  uint tap = k / {ci}u;
  int z = int(position % {w}u) + int(tap % {k}u) - {p};
  int y = int(position / {w}u % {h}u) + int(tap / {k}u % {k}u) - {p};
  int x = int(position / {wh}u) + int(tap / {kk}u) - {p};
  if (x < 0 || y < 0 || z < 0 || x >= {d} || y >= {h} || z >= {w}) {{ return 0.0f; }}
  {gather_read}
}}
kernel void main0(device const float* input [[buffer(0)]], device const float4* weights [[buffer(1)]],
  device const float4* biases [[buffer(2)]], device float4* result [[buffer(3)]]{concat_binding},
  uint3 group [[threadgroup_position_in_grid]], uint3 local_id [[thread_position_in_threadgroup]]) {{
  threadgroup float a[{a_len}];
  threadgroup float4 b[{b_len}];
  uint base = (group.x + group.y*{groups_x}u)*{positions}u;
  uint channel = group.z*{tile}u + local_id.x*{channels}u;
  uint tid = local_id.y*{columns}u+local_id.x;
",
        p = k / 2,
        wh = w * h,
        kk = k * k,
        a_len = CHUNK * positions,
        b_len = CHUNK * tile / 4
    );
    for p in 0..POSITIONS {
        for j in 0..lanes {
            let _ = writeln!(s, "  float4 sum{p}_{j} = float4(0.0f);");
        }
    }
    let _ = write!(
        s,
        "  for (uint start=0u; start<{reduction}u; start+={CHUNK}u) {{
    for (uint i=tid; i<{a_len}u; i+={stride}u) {{ a[i]={gather_call}; }}
    for (uint i=tid; i<{b_len}u; i+={stride}u) {{
      uint k=start+i/{tile4}u;
      uint c=group.z*{tile}u+(i%{tile4}u)*4u;
      float4 value=float4(0.0f);
      if (k<{reduction}u) {{ value=weights[k*{out_vectors}u+c/4u]; }}
      b[i]=value;
    }}
    threadgroup_barrier(mem_flags::mem_threadgroup);
    for (uint k=0u;k<{CHUNK}u;k++) {{
",
        a_len = CHUNK * positions,
        b_len = CHUNK * tile / 4,
        stride = columns * ROWS,
        tile4 = tile / 4
    );
    for j in 0..lanes {
        let _ = writeln!(
            s,
            "      float4 weight{j} = b[k * {}u + local_id.x * {lanes}u + {j}u];",
            tile / 4
        );
    }
    for p in 0..POSITIONS {
        let _ = writeln!(
            s,
            "      float activation{p} = a[k * {positions}u + local_id.y + {}u];",
            p * ROWS
        );
        for j in 0..lanes {
            let _ = writeln!(s, "      sum{p}_{j} += activation{p} * weight{j};");
        }
    }
    s.push_str("    }\n    threadgroup_barrier(mem_flags::mem_threadgroup);\n  }\n");
    for p in 0..POSITIONS {
        let _ = writeln!(
            s,
            "  uint position{p} = base + local_id.y + {}u;\n  if (position{p} < {spatial}u) {{",
            p * ROWS
        );
        for j in 0..lanes {
            let bias = if n.inputs.len() > 2 {
                format!(" + biases[channel / 4u + {j}u]")
            } else {
                String::new()
            };
            let elu = if n.elu {
                "value = select(exp(value) - float4(1.0f), value, value >= float4(0.0f));"
            } else {
                ""
            };
            let _ = writeln!(
                s,
                "    {{ float4 value = sum{p}_{j}{bias}; {elu} result[position{p} * {out_vectors}u + channel / 4u + {j}u] = value; }}"
            );
        }
        s.push_str("  }\n");
    }
    s.push_str("}\n");
    (
        s,
        [
            groups_x as u64,
            groups.div_ceil(groups_x) as u64,
            (co / tile) as u64,
        ],
        [columns as u64, ROWS as u64, 1],
    )
}

/// Generates an elementwise / pooling / resize / concat / softmax / 1-channel 1x1x1 conv MSL kernel.
pub fn element_shader(n: &Node) -> (String, [u64; 3], [u64; 3]) {
    let [d, h, w] = n.dims;
    let c = n.channels;
    let [_, ih, iw] = n.in_dims;
    let ci = n.in_channels;
    let mut size = d * h * w * c;
    let body = match n.op.as_str() {
        "Elu" => "float x=input[i];result[i]=select(exp(x)-1.0f,x,x>=0.0f);".to_string(),
        "Add" => format!(
            "float x=input[i]+other[i];result[i]={};",
            if n.elu {
                "select(exp(x)-1.0f,x,x>=0.0f)"
            } else {
                "x"
            }
        ),
        "BatchNormalization" => format!(
            "uint channel=i%{c}u;
    result[i]=(input[i]-params[{c2}u+channel])/sqrt(params[{c3}u+channel]+{eps:?}f)*params[channel]+params[{c}u+channel];",
            c2 = 2 * c,
            c3 = 3 * c,
            eps = n.attrs["epsilon"].as_f64().unwrap() as f32
        ),
        "Resize" => format!(
            "uint channel=i%{c}u;uint p=i/{c}u;
    uint z=p%{w}u/2u;uint y=p/{w}u%{h}u/2u;uint x=p/{wh}u/2u;
    result[i]=input[((x*{ih}u+y)*{iw}u+z)*{c}u+channel];",
            wh = w * h
        ),
        "MaxPool" => format!(
            "uint channel=i%{c}u;uint p=i/{c}u;
    uint z=(p%{w}u)*2u;uint y=(p/{w}u%{h}u)*2u;uint x=(p/{wh}u)*2u;
    float value=-3.402823466e38f;
    for(uint dx=0u;dx<2u;dx++){{for(uint dy=0u;dy<2u;dy++){{for(uint dz=0u;dz<2u;dz++){{
      value=max(value,input[(((x+dx)*{ih}u+y+dy)*{iw}u+z+dz)*{c}u+channel]);
    }}}}}}result[i]=value;",
            wh = w * h
        ),
        "Concat" => format!(
            "uint channel=i%{c}u;uint p=i/{c}u;
    result[i]=channel<{ci}u?input[p*{ci}u+channel]:other[p*{co}u+channel-{ci}u];",
            co = n.other_channels
        ),
        "Conv" => {
            let bias = if n.inputs.len() > 2 {
                " + params[0]"
            } else {
                ""
            };
            let elu = if n.elu {
                "value=select(exp(value)-1.0f,value,value>=0.0f);"
            } else {
                ""
            };
            format!(
                "float value=0.0f;for(uint k=0u;k<{ci}u;k++){{value+=input[i*{ci}u+k]*other[k];}}value=value{bias};{elu}result[i]=value;"
            )
        }
        // One thread per voxel over the padded classifier channels; only the first output_channels count.
        "Softmax" => {
            size = d * h * w;
            format!(
                "float m=input[i*{ci}u];for(uint k=1u;k<{c}u;k++){{m=max(m,input[i*{ci}u+k]);}}
    float s=0.0f;for(uint k=0u;k<{c}u;k++){{float e=exp(input[i*{ci}u+k]-m);result[i*{c}u+k]=e;s+=e;}}
    for(uint k=0u;k<{c}u;k++){{result[i*{c}u+k]/=s;}}"
            )
        }
        _ => unreachable!("plan() admits only the ops above"),
    };
    let groups = size.div_ceil(256);
    let x = groups.min(65535);
    let code = format!(
        "{PRELUDE}kernel void main0(device const float* input [[buffer(0)]], device const float* other [[buffer(1)]],
  device const float* params [[buffer(2)]], device float* result [[buffer(3)]],
  uint3 group [[threadgroup_position_in_grid]], uint tid [[thread_index_in_threadgroup]]) {{
  uint i=(group.x+group.y*{x}u)*256u+tid;if(i>={size}u){{return;}} {body}}}
"
    );
    (code, [x as u64, groups.div_ceil(x) as u64, 1], [256, 1, 1])
}

/// ONNX `[co, ci, k, k, k]` -> `[tap][ci][co_padded]` so a reduction index `k*ci+i` addresses
/// one `float4` row per 4 output channels.
pub fn pack_conv_weights(values: &[f32], dims: &[usize], co_padded: usize) -> Vec<f32> {
    let (co, ci) = (dims[0], dims[1]);
    let taps = dims[2..].iter().product::<usize>();
    let mut packed = vec![0f32; taps * ci * co_padded];
    for o in 0..co {
        for i in 0..ci {
            for k in 0..taps {
                packed[(k * ci + i) * co_padded + o] = values[(o * ci + i) * taps + k];
            }
        }
    }
    packed
}

#[cfg(target_os = "macos")]
mod runtime {
    use super::*;
    use metal::foreign_types::{ForeignType, ForeignTypeRef};
    use metal::objc::runtime::{Object, Sel};
    use metal::objc::Message;
    use metal::*;

    struct Step {
        name: String,
        output: String,
        bytes: usize,
        input: String,
        other_input: Option<String>,
        concat_input: Option<String>,
        other: Buffer,
        params: Buffer,
        pipeline: ComputePipelineState,
        groups: MTLSize,
        threads: MTLSize,
    }

    pub struct Session {
        device: Device,
        queue: CommandQueue,
        steps: Vec<Step>,
        input_name: String,
        output_name: String,
        consumer_counts: HashMap<String, usize>,
        dims: [usize; 3],
        config: UnetConfig,
        device_name: String,
        peak_activation_bytes: usize,
        largest_buffer_bytes: usize,
        recommended_working_set_bytes: u64,
    }

    fn alloc_buffer(device: &DeviceRef, bytes: usize, label: &str) -> Result<Buffer, String> {
        let size = bytes.max(16) as NSUInteger;
        let max = device.max_buffer_length();
        if size > max {
            return Err(format!(
                "Metal buffer for {label} needs {size} bytes, above device maxBufferLength ({max} bytes). \
                 Retry with --device cpu."
            ));
        }
        // Check the raw Objective-C pointer for nil before constructing metal::Buffer,
        // whose foreign-types wrapper stores NonNull.
        let raw: *mut MTLBuffer = unsafe {
            let obj = &*(device.as_ptr() as *const Object);
            obj.send_message(
                Sel::register("newBufferWithLength:options:"),
                (size, MTLResourceOptions::StorageModeShared),
            )
            .map_err(|e| format!("Metal buffer allocation failed for {label}: {e}"))?
        };
        if raw.is_null() {
            return Err(format!(
                "Metal failed to allocate {size} bytes for {label}. Retry with --device cpu."
            ));
        }
        let buffer = unsafe { Buffer::from_ptr(raw) };
        if buffer.contents().is_null() {
            return Err(format!(
                "Metal buffer for {label} ({size} bytes) is not CPU-accessible. Retry with --device cpu."
            ));
        }
        Ok(buffer)
    }

    fn upload_buffer(device: &DeviceRef, v: &[f32], label: &str) -> Result<Buffer, String> {
        let padded;
        let v = if v.len() < 4 {
            padded = [v, &[0.0; 4][..4 - v.len()]].concat();
            &padded[..]
        } else {
            v
        };
        let size = (v.len() * 4) as NSUInteger;
        let max = device.max_buffer_length();
        if size > max {
            return Err(format!(
                "Metal constant buffer for {label} needs {size} bytes, above device maxBufferLength ({max} bytes). \
                 Retry with --device cpu."
            ));
        }
        let raw: *mut MTLBuffer = unsafe {
            let obj = &*(device.as_ptr() as *const Object);
            obj.send_message(
                Sel::register("newBufferWithBytes:length:options:"),
                (
                    v.as_ptr().cast::<std::ffi::c_void>(),
                    size,
                    MTLResourceOptions::StorageModeShared,
                ),
            )
            .map_err(|e| format!("Metal upload failed for {label}: {e}"))?
        };
        if raw.is_null() {
            return Err(format!(
                "Metal failed to upload {size} bytes for {label}. Retry with --device cpu."
            ));
        }
        Ok(unsafe { Buffer::from_ptr(raw) })
    }

    fn mtl_size(s: [u64; 3]) -> MTLSize {
        MTLSize::new(s[0], s[1], s[2])
    }

    impl Session {
        pub fn new(
            graph_json: &str,
            model: &[u8],
            dims: [usize; 3],
            config: UnetConfig,
        ) -> Result<Self, String> {
            let graph: Value = serde_json::from_str(graph_json)
                .map_err(|e| format!("Invalid Metal graph JSON: {e}"))?;
            let plan = plan(dims, &graph, config)?;
            let device = Device::system_default()
                .ok_or("No Metal device is available; use --device cpu.")?;
            let max_buffer = device.max_buffer_length();
            if (plan.largest_buffer_bytes as u64) > max_buffer {
                return Err(format!(
                    "Metal activation needs {} bytes, above device maxBufferLength ({max_buffer} bytes) on {}. \
                     Retry with --device cpu.",
                    plan.largest_buffer_bytes,
                    device.name(),
                ));
            }
            let queue = device.new_command_queue();
            let opts = CompileOptions::new();
            opts.set_fast_math_enabled(false); // keep IEEE FP32 like ONNX Runtime
            let upload = |v: &[f32], label: &str| upload_buffer(&device, v, label);
            let values = |name: &str| -> Vec<f32> {
                let t = &graph["tensors"][name];
                let (off, len) = (
                    t["offset"].as_u64().unwrap() as usize,
                    t["bytes"].as_u64().unwrap() as usize,
                );
                model[off..off + len]
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .map(|c| f32::from_le_bytes(*c))
                    .collect()
            };
            let dummy = upload(&[0f32; 4], "unused")?;
            let mut steps = Vec::with_capacity(plan.nodes.len());
            for n in &plan.nodes {
                let (mut other, mut params) = (dummy.clone(), dummy.clone());
                let (code, groups, threads) = if n.op == "Conv" {
                    let wdims: Vec<usize> = graph["tensors"][&n.inputs[1]]["dims"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|v| v.as_u64().unwrap() as usize)
                        .collect();
                    let raw = values(&n.inputs[1]);
                    other = upload(
                        &if n.channels == 1 {
                            raw
                        } else {
                            pack_conv_weights(&raw, &wdims, n.channels)
                        },
                        &n.inputs[1],
                    )?;
                    if n.inputs.len() > 2 {
                        let mut bias = values(&n.inputs[2]);
                        bias.resize(n.channels, 0.0);
                        params = upload(&bias, &n.inputs[2])?;
                    }
                    if n.channels == 1 {
                        element_shader(n)
                    } else {
                        conv3d_shader(n)
                    }
                } else {
                    if n.op == "BatchNormalization" {
                        let data: Vec<f32> = (1..5).flat_map(|i| values(&n.inputs[i])).collect();
                        params = upload(&data, &n.name)?;
                    }
                    element_shader(n)
                };
                let library = device
                    .new_library_with_source(&code, &opts)
                    .map_err(|e| format!("Metal shader {}: {e}", n.name))?;
                let function = library
                    .get_function("main0", None)
                    .map_err(|e| e.to_string())?;
                let pipeline = device
                    .new_compute_pipeline_state_with_function(&function)
                    .map_err(|e| format!("Metal pipeline {}: {e}", n.name))?;
                steps.push(Step {
                    name: n.name.clone(),
                    output: n.output.clone(),
                    bytes: n.bytes,
                    input: n.input_name.clone(),
                    other_input: n.other_input_name.clone(),
                    concat_input: n.concat_input_name.clone(),
                    other,
                    params,
                    pipeline,
                    groups: mtl_size(groups),
                    threads: mtl_size(threads),
                });
            }
            let device_name = device.name().to_string();
            let recommended_working_set_bytes = device.recommended_max_working_set_size();
            Ok(Session {
                device,
                queue,
                steps,
                input_name: plan.input_name,
                output_name: plan.output_name,
                consumer_counts: plan.consumer_counts,
                dims,
                config,
                device_name,
                peak_activation_bytes: plan.peak_activation_bytes,
                largest_buffer_bytes: plan.largest_buffer_bytes,
                recommended_working_set_bytes,
            })
        }

        // Native outputs own their Vec (including any layout transpose); WebGPU alone
        // lends a mapped readback view until dispose, the next run, or session release.
        pub fn run(&self, input: &[f32]) -> Result<Vec<f32>, String> {
            let voxels = product(&self.dims);
            if input.len() != voxels {
                return Err("Metal input size mismatch.".into());
            }
            let mut remaining = self.consumer_counts.clone();
            let mut live: HashMap<&str, Buffer> = HashMap::new();
            let input_buffer = alloc_buffer(&self.device, voxels * 4, &self.input_name)?;
            unsafe {
                std::ptr::copy_nonoverlapping(
                    input.as_ptr(),
                    input_buffer.contents().cast::<f32>(),
                    input.len(),
                );
            }
            live.insert(self.input_name.as_str(), input_buffer);
            // Complete each layer in its own command buffer and release activations once their
            // last consumer finishes, avoiding Metal watchdog timeouts and bounding peak memory.
            for step in &self.steps {
                let output_buffer = alloc_buffer(&self.device, step.bytes, &step.name)?;
                let status = metal::objc::rc::autoreleasepool(|| {
                    let cmd = self.queue.new_command_buffer();
                    let enc = cmd.new_compute_command_encoder();
                    enc.set_compute_pipeline_state(&step.pipeline);
                    enc.set_buffer(0, Some(&live[step.input.as_str()]), 0);
                    let other = step
                        .other_input
                        .as_deref()
                        .map_or(&step.other, |name| &live[name]);
                    enc.set_buffer(1, Some(other), 0);
                    enc.set_buffer(2, Some(&step.params), 0);
                    enc.set_buffer(3, Some(&output_buffer), 0);
                    if let Some(concat_name) = step.concat_input.as_deref() {
                        enc.set_buffer(4, Some(&live[concat_name]), 0);
                    }
                    enc.dispatch_thread_groups(step.groups, step.threads);
                    enc.end_encoding();
                    cmd.commit();
                    cmd.wait_until_completed();
                    cmd.status()
                });
                if status != MTLCommandBufferStatus::Completed {
                    return Err(format!(
                        "Metal inference failed at {}: {:?}; device: {}; volume: {:?}; \
                         peak activation buffers: {} bytes (largest {} bytes); \
                         recommended Metal working set: {} bytes. \
                         Retry with --device cpu on resource-limited systems.",
                        step.name,
                        status,
                        self.device_name,
                        self.dims,
                        self.peak_activation_bytes,
                        self.largest_buffer_bytes,
                        self.recommended_working_set_bytes,
                    ));
                }
                live.insert(step.output.as_str(), output_buffer);
                for name in [
                    Some(step.input.as_str()),
                    step.other_input.as_deref(),
                    step.concat_input.as_deref(),
                ]
                .into_iter()
                .flatten()
                {
                    if let Some(left) = remaining.get_mut(name) {
                        *left -= 1;
                        if *left == 0 {
                            live.remove(name);
                        }
                    }
                }
                if remaining.get(&step.output).copied().unwrap_or(0) == 0 {
                    live.remove(step.output.as_str());
                }
            }
            let output_buffer = live
                .remove(self.output_name.as_str())
                .ok_or("Metal output activation missing.")?;
            let classes = self.config.output_channels;
            let out = unsafe {
                std::slice::from_raw_parts(output_buffer.contents().cast::<f32>(), voxels * classes)
            };
            let result = if self.config.transpose_output && classes > 1 {
                let mut transposed = vec![0f32; voxels * classes];
                for (v, chunk) in out.chunks_exact(classes).enumerate() {
                    for (c, &x) in chunk.iter().enumerate() {
                        transposed[c * voxels + v] = x;
                    }
                }
                transposed
            } else {
                out.to_vec()
            };
            drop(output_buffer);
            Ok(result)
        }
    }
}

#[cfg(target_os = "macos")]
pub use runtime::Session;

#[cfg(test)]
mod tests {
    use super::*;

    const SYNTHSEG_GRAPH: &str = include_str!("../../../packages/synthseg/src/gpu-model.json");
    const SYNTHSR_GRAPH: &str = include_str!("../../../packages/synthsr/src/gpu-model.json");

    #[test]
    fn synthseg_full_volume_plan_fuses_concats_and_bounds_live_memory() {
        let graph: Value = serde_json::from_str(SYNTHSEG_GRAPH).unwrap();
        let cfg = UnetConfig {
            output_channels: 33,
            pad_conv_channels: true,
            transpose_output: true,
            contract_name: "SynthSeg",
        };
        let planned = plan([192, 224, 160], &graph, cfg).unwrap();
        assert_eq!(planned.nodes.len(), 37);
        assert!(planned.nodes.iter().all(|n| n.op != "Concat"));
        let fused: Vec<&Node> = planned
            .nodes
            .iter()
            .filter(|n| n.concat_input_name.is_some())
            .collect();
        assert_eq!(fused.len(), 4);
        for node in &fused {
            assert_eq!(node.op, "Conv");
            assert!(node.concat_in_channels > 0 && node.concat_in_channels < node.in_channels);
            let (shader, _, _) = conv3d_shader(node);
            assert!(shader.contains("[[buffer(4)]]"));
            assert!(shader.contains("concat_input"));
        }
        assert_eq!(planned.peak_activation_bytes, 2_642_411_520);
        assert_eq!(planned.largest_buffer_bytes, 1_321_205_760);
        assert_eq!(planned.output_name, "output");
    }

    #[test]
    fn synthsr_full_volume_plan_resolves_identities_and_generates_all_shaders() {
        let graph: Value = serde_json::from_str(SYNTHSR_GRAPH).unwrap();
        let cfg = UnetConfig {
            output_channels: 1,
            pad_conv_channels: false,
            transpose_output: false,
            contract_name: "SynthSR",
        };
        let planned = plan([192, 224, 160], &graph, cfg).unwrap();
        assert!(planned.nodes.iter().all(|n| n.op != "Identity"));
        let last = planned.nodes.last().unwrap();
        assert_eq!(last.op, "Conv");
        assert_eq!(last.channels, 1);
        for node in &planned.nodes {
            let (code, groups, threads) = if node.op == "Conv" && node.channels != 1 {
                conv3d_shader(node)
            } else {
                element_shader(node)
            };
            assert!(code.contains("kernel void main0"), "{}", node.name);
            assert!(groups.iter().all(|&g| g >= 1));
            assert!(threads.iter().all(|&t| t >= 1));
        }
    }

    #[test]
    fn pack_conv_weights_handles_unpadded_and_padded_channels() {
        // co=2, ci=1, k=1x1x1, padded to 4
        let packed = pack_conv_weights(&[3.0, 5.0], &[2, 1, 1, 1, 1], 4);
        assert_eq!(packed, vec![3.0, 5.0, 0.0, 0.0]);
    }
}
