// Module Web Worker for EEG Explorer: streaming size-capped gzip inflation, privacy-safe
// EDF/BDF header inspection, and full quantitative EEG spectral & topographic analysis.

import {
  analyzeEegRecording,
  CANONICAL_BANDS,
  MAX_INFLATED_BYTES,
  parseEdf,
  parseEdfHeader,
} from "@neurodesk/eeg-explorer";
import { APP } from "./config.js";

function csvCell(v) {
  if (v === null || v === undefined) return "";
  const s = typeof v === "number" ? (Number.isFinite(v) ? String(Number(v.toPrecision(7))) : "") : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

function toCsv(columns, rows) {
  return [columns.join(","), ...rows.map((r) => r.map(csvCell).join(","))].join("\n") + "\n";
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Read File bytes, streaming-decompressing gzip when 0x1F 0x8B magic is present while enforcing
 * MAX_INFLATED_BYTES so compressed bombs cannot exhaust browser memory.
 */
async function readBoundedBytes(file) {
  if (!file || !file.size) throw new Error("Recording file is empty.");
  if (file.size > MAX_INFLATED_BYTES) {
    throw new Error(
      `File size (${(file.size / (1024 * 1024)).toFixed(1)} MiB) exceeds the ${Math.round(
        MAX_INFLATED_BYTES / (1024 * 1024)
      )} MiB browser limit.`
    );
  }
  const probe = new Uint8Array(await file.slice(0, 2).arrayBuffer());
  const isGzip = probe.length >= 2 && probe[0] === 0x1f && probe[1] === 0x8b;
  if (!isGzip) {
    return new Uint8Array(await file.arrayBuffer());
  }
  if (typeof DecompressionStream !== "function") {
    throw new Error("Gzipped EDF/BDF decompression requires DecompressionStream in this browser.");
  }
  const reader = file.stream().pipeThrough(new DecompressionStream("gzip")).getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_INFLATED_BYTES) {
      await reader.cancel();
      throw new Error(
        `Decompressed recording exceeds the ${Math.round(MAX_INFLATED_BYTES / (1024 * 1024))} MiB browser limit.`
      );
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const ch of chunks) {
    out.set(ch, off);
    off += ch.byteLength;
  }
  return out;
}

function buildMetricsTable(res) {
  const columns = [
    "channel",
    "canonical_1010",
    "qc_status",
    "qc_flags",
    "rms_uv",
    "peak_to_peak_uv",
    "line_noise_ratio",
    "total_power_uv2",
    "delta_uv2",
    "delta_rel_pct",
    "theta_uv2",
    "theta_rel_pct",
    "alpha_uv2",
    "alpha_rel_pct",
    "beta_uv2",
    "beta_rel_pct",
    "gamma_uv2",
    "gamma_rel_pct",
    "iaf_peak_hz",
    "iaf_cog_hz",
    "alpha_theta_ratio",
    "sef95_hz",
  ];
  const rows = res.channels.map((ch) => {
    const b = ch.metrics.bands;
    return [
      ch.label,
      ch.canonicalName ?? "",
      ch.qc.status,
      ch.qc.flags.join(";") || "none",
      ch.qc.rmsUv,
      ch.qc.peakToPeakUv,
      ch.qc.lineNoiseRatio,
      ch.metrics.totalPowerUv2,
      b.delta.absUv2,
      b.delta.relPct,
      b.theta.absUv2,
      b.theta.relPct,
      b.alpha.absUv2,
      b.alpha.relPct,
      b.beta.absUv2,
      b.beta.relPct,
      b.gamma.absUv2,
      b.gamma.relPct,
      ch.metrics.iafPeakHz,
      ch.metrics.iafCogHz,
      ch.metrics.alphaThetaRatio,
      ch.metrics.sef95Hz,
    ];
  });
  return { columns, rows, csv: toCsv(columns, rows) };
}

function buildPsdCsv(res) {
  const columns = ["freq_hz", "median_uv2_hz", ...res.channels.map((c) => c.label)];
  const rows = [];
  const nyqCap = Math.min(res.freqsHz[res.freqsHz.length - 1], Math.max(50, res.preprocessing.lowpassHz || 70));
  for (let k = 0; k < res.freqsHz.length; k++) {
    const f = res.freqsHz[k];
    if (f > nyqCap + 1e-6) break;
    const row = [f, res.medianPsd[k]];
    for (const ch of res.channels) row.push(ch.psd[k]);
    rows.push(row);
  }
  return toCsv(columns, rows);
}

function buildAnnotationsCsv(annotations) {
  const columns = ["onset_sec", "duration_sec", "label"];
  const rows = annotations.map((ev) => [ev.onsetSec, ev.durationSec, ev.label]);
  return toCsv(columns, rows);
}

self.onmessage = async ({ data }) => {
  try {
    if (data.type === "inspect") {
      const bytes = await readBoundedBytes(data.file);
      const header = parseEdfHeader(bytes);
      const eegChannels = header.eegChannelIndices.map((idx) => {
        const ch = header.channels[idx];
        return { label: ch.displayLabel, canonicalName: ch.canonicalName, isBipolar: ch.isBipolar };
      });

      // Decode a quick raw preview slice (DC-removed per channel so BioSemi mV offsets center cleanly)
      let preview = null;
      const transfer = [];
      try {
        const previewOpts = header.isDiscontinuous
          ? {}
          : { startSec: 0, durationSec: Math.min(header.durationSec, 30) };
        const parsed = parseEdf(bytes, previewOpts);
        const previewData = parsed.eegSignals.map((sig) => {
          const n = sig.length;
          let sum = 0;
          for (let i = 0; i < n; i++) sum += sig[i];
          const mean = n > 0 ? sum / n : 0;
          const out = new Float32Array(n);
          for (let i = 0; i < n; i++) out[i] = sig[i] - mean;
          transfer.push(out.buffer);
          return out;
        });
        preview = {
          isPreview: true,
          recording: {
            format: parsed.header.format,
            sampleRateHz: parsed.sampleRateHz,
            windowStartSec: parsed.windowStartSec,
            windowDurationSec: parsed.windowDurationSec,
            eegChannelCount: parsed.eegChannels.length,
          },
          annotations: parsed.annotations,
          traces: {
            sampleRateHz: parsed.sampleRateHz,
            windowStartSec: parsed.windowStartSec,
            nSamples: parsed.nSamples,
            labels: parsed.eegChannels.map((c) => c.displayLabel),
            data: previewData,
          },
        };
      } catch {
        // Header inspection still succeeds even if preview decoding exceeds budget
      }

      self.postMessage(
        {
          result: {
            format: header.format,
            sampleRateHz: header.sampleRateHz,
            durationSec: header.durationSec,
            numRecords: header.numRecords,
            eegCount: eegChannels.length,
            mapped1010Count: header.eegChannelIndices.filter((idx) => header.channels[idx].coords !== null).length,
            nonEegCount: header.nonEegChannelIndices.length + header.statusChannelIndices.length,
            hasAnnotations: header.annotationChannelIndices.length > 0 || header.statusChannelIndices.length > 0,
            eegChannels,
            warnings: header.warnings,
            preview,
          },
        },
        transfer
      );
      return;
    }

    if (data.type === "analyze") {
      self.postMessage({ progress: 0.1, message: "Reading EDF / BDF recording…" });
      const rawBytes = new Uint8Array(await data.file.arrayBuffer());
      const sourceSha256 = await sha256Hex(rawBytes);
      const bytes =
        rawBytes.length >= 2 && rawBytes[0] === 0x1f && rawBytes[1] === 0x8b
          ? await readBoundedBytes(data.file)
          : rawBytes;

      self.postMessage({ progress: 0.35, message: "Filtering, QC & spectral analysis…" });
      const analysis = analyzeEegRecording(bytes, data.parameters);

      self.postMessage({ progress: 0.85, message: "Building tables and figures…" });
      const metricsTable = buildMetricsTable(analysis);
      const psdCsv = buildPsdCsv(analysis);
      const annotationsCsv = analysis.annotations.length > 0 ? buildAnnotationsCsv(analysis.annotations) : null;

      // Downcast traces to Float32 for compact transfer to main thread Canvas viewer
      const traceFloat32 = analysis.traces.filtered.map((arr) => Float32Array.from(arr));
      const channelPsdsF32 = analysis.channels.map((ch) => Float32Array.from(ch.psd));
      const medianPsdF32 = Float32Array.from(analysis.medianPsd);
      const freqsF32 = Float32Array.from(analysis.freqsHz);

      const provenance = {
        app: APP.id,
        version: APP.version,
        method: "EEG Explorer (EDF/BDF parser, zero-phase Butterworth+notch sosfiltfilt, pre-CAR QC, Welch PSD, STFT, Perrin spherical spline topomap)",
        sources: {
          recording: [{ bytes: data.file.size, sha256: sourceSha256 }],
        },
        parameters: data.parameters,
        recording: analysis.recording,
        preprocessing: analysis.preprocessing,
        summary: analysis.summary,
        canonicalBandsHz: Object.fromEntries(CANONICAL_BANDS.map((b) => [b.id, b.rangeHz])),
        warnings: analysis.warnings,
      };

      const transfer = [
        freqsF32.buffer,
        medianPsdF32.buffer,
        analysis.spectrogram.timesSec.buffer,
        analysis.spectrogram.freqsHz.buffer,
        analysis.spectrogram.powerUv2Hz.buffer,
        analysis.spectrogram.powerDb.buffer,
        ...traceFloat32.map((a) => a.buffer),
        ...channelPsdsF32.map((a) => a.buffer),
      ];
      if (analysis.topomaps) {
        for (const tm of Object.values(analysis.topomaps)) {
          if (tm?.grid?.buffer) transfer.push(tm.grid.buffer);
        }
      }

      self.postMessage(
        {
          result: {
            recording: analysis.recording,
            preprocessing: analysis.preprocessing,
            summary: analysis.summary,
            warnings: analysis.warnings,
            annotations: analysis.annotations,
            channelsMeta: analysis.channels.map((c) => ({
              eegIndex: c.eegIndex,
              label: c.label,
              canonicalName: c.canonicalName,
              qc: c.qc,
              metrics: c.metrics,
            })),
            freqsHz: freqsF32,
            medianPsd: medianPsdF32,
            channelPsds: channelPsdsF32,
            traces: {
              sampleRateHz: analysis.traces.sampleRateHz,
              windowStartSec: analysis.traces.windowStartSec,
              nSamples: analysis.traces.nSamples,
              labels: analysis.traces.labels,
              data: traceFloat32,
            },
            spectrogram: analysis.spectrogram,
            topomaps: analysis.topomaps,
            exports: {
              metricsCsv: metricsTable.csv,
              metricsColumns: metricsTable.columns,
              metricsRows: metricsTable.rows,
              psdCsv,
              topomapSvg: analysis.topomapSvg,
              psdSvg: analysis.psdSvg,
              annotationsCsv,
              provenanceJson: JSON.stringify(provenance, null, 2) + "\n",
            },
            provenance,
          },
        },
        transfer
      );
    }
  } catch (error) {
    self.postMessage({ error: error?.message || String(error) });
  }
};
