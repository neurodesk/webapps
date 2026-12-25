import {
  analyzeEmg,
  buildBurstsCsv,
  buildChannelsCsv,
  buildEnvelopesCsv,
  buildFatigueCsv,
  buildSummaryJson,
  parseEmgInput,
} from "@neurodesk/emg-explorer";

const MAX_PLOT_BINS = 2400;

function downsampleMinMax(arr, maxBins = MAX_PLOT_BINS) {
  const n = arr.length;
  if (n <= maxBins) {
    return {
      bins: n,
      min: Float64Array.from(arr),
      max: Float64Array.from(arr),
    };
  }
  const min = new Float64Array(maxBins);
  const max = new Float64Array(maxBins);
  for (let b = 0; b < maxBins; b += 1) {
    const start = Math.floor((b * n) / maxBins);
    const end = Math.max(start + 1, Math.floor(((b + 1) * n) / maxBins));
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = start; i < end; i += 1) {
      const v = arr[i];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    min[b] = lo;
    max[b] = hi;
  }
  return { bins: maxBins, min, max };
}

function downsampleMax(arr, maxBins = MAX_PLOT_BINS) {
  const n = arr.length;
  if (n <= maxBins) {
    return Float64Array.from(arr);
  }
  const out = new Float64Array(maxBins);
  for (let b = 0; b < maxBins; b += 1) {
    const start = Math.floor((b * n) / maxBins);
    const end = Math.max(start + 1, Math.floor(((b + 1) * n) / maxBins));
    let hi = -Infinity;
    for (let i = start; i < end; i += 1) {
      if (arr[i] > hi) hi = arr[i];
    }
    out[b] = hi;
  }
  return out;
}

self.onmessage = async (event) => {
  const { id, type, payload } = event.data;
  try {
    if (type === "inspect") {
      const parsed = await parseEmgInput(new Uint8Array(payload.buffer), {
        filename: payload.filename,
        inputUnit: payload.inputUnit ?? "uV",
        fallbackInputUnit: payload.fallbackInputUnit,
        sampleRateHz: payload.sampleRateHz,
      });
      const previewChannels = parsed.channels.map((arr, idx) => ({
        index: idx,
        name: parsed.channelNames[idx],
        trace: downsampleMinMax(arr, 1600),
      }));
      self.postMessage({
        id,
        ok: true,
        result: {
          filename: parsed.filename,
          wasGzip: parsed.wasGzip,
          nSamples: parsed.nSamples,
          nChannels: parsed.channels.length,
          channelNames: parsed.channelNames,
          sampleRateHz: parsed.sampleRateHz,
          sampleRateSource: parsed.sampleRateSource,
          timeOriginSec: parsed.timeOriginSec ?? 0,
          durationSec: parsed.durationSec,
          inputUnit: parsed.inputUnit,
          detectedInputUnit: parsed.detectedInputUnit ?? null,
          inputUnitSource: parsed.inputUnitSource ?? "explicit",
          outputUnit: parsed.outputUnit,
          warnings: parsed.warnings,
          previewChannels,
        },
      });
      return;
    }

    if (type === "analyze") {
      const result = await analyzeEmg(
        new Uint8Array(payload.buffer),
        {
          ...payload.params,
          filename: payload.filename,
        },
        (progress, message) => {
          self.postMessage({ id, progress, message });
        },
      );

      const summaryJson = buildSummaryJson(result);
      const channelsCsv = buildChannelsCsv(result);
      const burstsCsv = buildBurstsCsv(result);
      const fatigueCsv = buildFatigueCsv(result);
      const envelopesCsv = buildEnvelopesCsv(result);

      const plotChannels = result.channels.map((ch) => ({
        index: ch.index,
        name: ch.name,
        status: ch.status,
        conditioned: downsampleMinMax(ch.series.conditioned),
        envelope: downsampleMax(ch.series.activeEnvelope),
        tkeo: downsampleMax(ch.series.tkeoEnvelope),
        tkeoThreshold: ch.series.tkeoThreshold,
        psdFreqs: ch.series.psdFreqs,
        psdValues: ch.series.psdValues,
      }));

      self.postMessage({
        id,
        ok: true,
        result: {
          summary: summaryJson,
          plotChannels,
          exports: {
            channelsCsv,
            burstsCsv,
            fatigueCsv,
            envelopesCsv,
          },
        },
      });
      return;
    }

    throw new Error(`Unknown worker action "${type}"`);
  } catch (err) {
    self.postMessage({
      id,
      ok: false,
      error: err?.message || String(err),
    });
  }
};
