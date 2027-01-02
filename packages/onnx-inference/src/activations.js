// Pure activation, channel argmax, and logit sanity-check primitives for ONNX segmentation outputs.

export function sigmoid(logits) {
  const out = new Float32Array(logits.length);
  for (let i = 0; i < logits.length; i += 1) {
    out[i] = 1 / (1 + Math.exp(-logits[i]));
  }
  return out;
}

export function sigmoidChannels(logits, channelCount) {
  const voxelCount = Math.floor(logits.length / channelCount);
  if (voxelCount * channelCount !== logits.length) {
    throw new Error(`Channel-major logits length ${logits.length} is not divisible by channelCount=${channelCount}`);
  }
  const out = new Float32Array(logits.length);
  for (let i = 0; i < logits.length; i += 1) {
    out[i] = 1 / (1 + Math.exp(-logits[i]));
  }
  return out;
}

export function softmaxChannels(logits, channelCount) {
  const voxelCount = Math.floor(logits.length / channelCount);
  if (voxelCount * channelCount !== logits.length) {
    throw new Error(`Channel-major logits length ${logits.length} is not divisible by channelCount=${channelCount}`);
  }
  const out = new Float32Array(logits.length);
  for (let i = 0; i < voxelCount; i += 1) {
    let maxLogit = -Infinity;
    for (let c = 0; c < channelCount; c += 1) {
      const value = logits[c * voxelCount + i];
      if (value > maxLogit) maxLogit = value;
    }
    let sum = 0;
    for (let c = 0; c < channelCount; c += 1) {
      const expValue = Math.exp(logits[c * voxelCount + i] - maxLogit);
      out[c * voxelCount + i] = expValue;
      sum += expValue;
    }
    const denom = sum || 1;
    for (let c = 0; c < channelCount; c += 1) {
      out[c * voxelCount + i] /= denom;
    }
  }
  return out;
}

/** Extract the softmax probability of a single class `cls` from channel-major `[C, N]` logits. */
export function softmaxClass(logits, channelCount, voxelCount, cls) {
  const out = new Float32Array(voxelCount);
  for (let i = 0; i < voxelCount; i += 1) {
    let maxVal = -Infinity;
    for (let c = 0; c < channelCount; c += 1) {
      const v = logits[c * voxelCount + i];
      if (v > maxVal) maxVal = v;
    }
    let sum = 0;
    for (let c = 0; c < channelCount; c += 1) {
      sum += Math.exp(logits[c * voxelCount + i] - maxVal);
    }
    out[i] = Math.exp(logits[cls * voxelCount + i] - maxVal) / sum;
  }
  return out;
}

export function argmaxLabelsFromChannels(probabilities, channelCount, labels) {
  const voxelCount = Math.floor(probabilities.length / channelCount);
  if (voxelCount * channelCount !== probabilities.length) {
    throw new Error(`Channel-major probability length ${probabilities.length} is not divisible by channelCount=${channelCount}`);
  }
  const classLabels = labels || Array.from({ length: channelCount }, (_, i) => i);
  const result = new Uint8Array(voxelCount);
  for (let i = 0; i < voxelCount; i += 1) {
    let bestChannel = 0;
    let bestProbability = probabilities[i];
    for (let c = 1; c < channelCount; c += 1) {
      const p = probabilities[c * voxelCount + i];
      if (p > bestProbability) {
        bestProbability = p;
        bestChannel = c;
      }
    }
    result[i] = classLabels[bestChannel] == null ? bestChannel : classLabels[bestChannel];
  }
  return result;
}

export function splitLabelsByClassMap(labels, classMap) {
  const outputs = {};
  for (const entry of classMap || []) {
    const stage = entry.stage || entry.name;
    const sourceLabels = new Set(entry.labels || entry.sourceLabels || []);
    const mask = new Uint8Array(labels.length);
    for (let i = 0; i < labels.length; i += 1) {
      if (sourceLabels.has(labels[i])) mask[i] = 1;
    }
    outputs[stage] = mask;
  }
  return outputs;
}

/**
 * Sanity check that ONNX logits are finite and non-constant (detects degenerate virtual GPU runs).
 */
export function checkLogits(logits) {
  const first = logits[0];
  let varies = false;
  for (let i = 0; i < logits.length; i += 1) {
    const value = logits[i];
    if (!Number.isFinite(value)) throw new Error('the network returned non-finite scores');
    if (value !== first) varies = true;
  }
  if (!varies) throw new Error('the network returned the same score for every voxel');
}
