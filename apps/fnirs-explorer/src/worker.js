// Web Worker running @neurodesk/fnirs-explorer off the main thread.
// Handles both fast preview inspection (on file drop/load) and full quantitative analysis.

import {
  analyzeFnirs,
  buildEventsCsv,
  buildHrfCurvesCsv,
  buildMetricsCsv,
  computeOpticalDensity,
  parseSnirf,
  projectMontage2D,
} from "@neurodesk/fnirs-explorer";
import { APP } from "./config.js";
import { buildHrfSvg, buildMontageSvg } from "./render.js";

function packTraceChannels(channels, seriesPairs, mode, snirfInfo) {
  return {
    mode,
    sfreq: snirfInfo.sfreq,
    t0Sec: snirfInfo.t0Sec,
    nSamples: snirfInfo.nSamples,
    durationSec: snirfInfo.durationSec,
    channels: channels.map((ch, i) => ({
      id: ch.id,
      isShort: ch.isShort,
      qc: ch.qcStatus,
      seriesA: Float32Array.from(seriesPairs[i][0]),
      seriesB: Float32Array.from(seriesPairs[i][1]),
    })),
  };
}

self.onmessage = async ({ data }) => {
  try {
    const buffer = await data.file.arrayBuffer();
    const bytes = new Uint8Array(buffer);

    if (data.type === "inspect") {
      self.postMessage({ progress: 0.25, message: "Reading SNIRF header & preview" });
      const snirf = await parseSnirf(bytes, { lengthUnit: data.lengthUnit || "auto" });
      const od = computeOpticalDensity(snirf.pairs);
      const montage = projectMontage2D({
        sources: snirf.sources,
        detectors: snirf.detectors,
        pairs: snirf.pairs,
        landmarks: snirf.landmarks,
        is3D: snirf.is3D,
      });
      const shortMaxMm = Number(data.shortChannelMaxMm ?? 15);
      const conditions = [...new Set(snirf.events.filter((e) => e.amplitude >= 0).map((e) => e.condition))];
      const channels = snirf.pairs.map((p, i) => ({
        id: p.id,
        distanceMm: p.distanceMm,
        isShort: snirf.geometryTrusted && p.distanceMm < shortMaxMm,
        sci: NaN,
        qcStatus: od.channelZero[i] || od.channelFlat[i] ? "bad" : "unchecked",
      }));
      const traces = packTraceChannels(channels, od.odPairs, "od", {
        sfreq: snirf.sfreq,
        t0Sec: snirf.timeSec[0],
        nSamples: snirf.nSamples,
        durationSec: snirf.durationSec,
      });
      self.postMessage({
        result: {
          mode: "preview",
          summary: {
            formatVersion: snirf.formatVersion,
            nSamples: snirf.nSamples,
            sfreq: snirf.sfreq,
            durationSec: snirf.durationSec,
            wavelengthsNm: snirf.wavelengthsNm,
            totalPairs: snirf.pairs.length,
            shortPairs: channels.filter((c) => c.isShort).length,
            longPairs: channels.filter((c) => !c.isShort).length,
            goodPairs: channels.filter((c) => c.qcStatus === "good").length,
            goodLongPairs: channels.filter((c) => !c.isShort && c.qcStatus === "good").length,
            geometryTrusted: snirf.geometryTrusted,
            mbllAvailable: false,
            hrfAvailable: false,
            conditions,
            nEvents: snirf.events.length,
          },
          options: { sciThreshold: 0.7 },
          channels,
          montage,
          events: snirf.events,
          traces,
          warnings: snirf.warnings,
        },
      });
      return;
    }

    if (data.type === "analyze") {
      const p = data.parameters || {};
      const res = await analyzeFnirs(
        bytes,
        {
          selectedCondition: p.selectedCondition ?? "auto",
          applyTddr: Boolean(p.applyTddr ?? true),
          applyShortChannel: Boolean(p.applyShortChannel ?? true),
          sciThreshold: Number(p.sciThreshold ?? 0.7),
          highpassHz: Number(p.highpassHz ?? 0.01),
          lowpassHz: Number(p.lowpassHz ?? 0.2),
          ppf: Number(p.ppf ?? 6),
          shortChannelMaxMm: Number(p.shortChannelMaxMm ?? 15),
          lengthUnit: p.lengthUnit ?? "auto",
          epochStartSec: Number(p.epochStartSec ?? -2),
          epochEndSec: Number(p.epochEndSec ?? 15),
          baselineStartSec: Number(p.epochStartSec ?? -2),
          taskWindowStartSec: Number(p.taskWindowStartSec ?? 3),
          taskWindowEndSec: Number(p.taskWindowEndSec ?? 10),
          filterOrder: Number(p.filterOrder ?? 4),
        },
        (frac, msg) => self.postMessage({ progress: frac, message: msg })
      );

      const tracePairs = res.haemo
        ? res.channels.map((_, i) => [res.haemo.hbo[i], res.haemo.hbr[i]])
        : res.odAfterTddr;
      const traces = packTraceChannels(res.channels, tracePairs, res.haemo ? "haemo" : "od", {
        sfreq: res.summary.sfreq,
        t0Sec: res.timeSec[0],
        nSamples: res.summary.nSamples,
        durationSec: res.summary.durationSec,
      });

      const metricsCsv = buildMetricsCsv(res);
      const hrfCurvesCsv = buildHrfCurvesCsv(res);
      const eventsCsv = buildEventsCsv(res.events);
      const montageSvg = buildMontageSvg(res);
      const hrfSvg = buildHrfSvg(res);

      // Privacy invariant: provenance contains only algorithmic parameters and summary statistics (zero PII / filenames)
      const provenance = {
        app: APP.id,
        version: APP.version,
        parameters: res.options,
        summary: res.summary,
        warnings: res.warnings,
      };

      self.postMessage({
        result: {
          mode: "analyze",
          options: res.options,
          summary: res.summary,
          channels: res.channels,
          montage: res.montage,
          events: res.events,
          hrf: res.hrf,
          activeCondition: res.activeCondition,
          traces,
          warnings: res.warnings,
          artifacts: {
            metricsCsv,
            hrfCurvesCsv,
            eventsCsv,
            montageSvg,
            hrfSvg,
          },
          provenance,
        },
      });
    }
  } catch (error) {
    self.postMessage({ error: error?.message || String(error) });
  }
};
