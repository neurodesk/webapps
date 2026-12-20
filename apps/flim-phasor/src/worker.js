import { analyzeFlimPhasor, recomputeCursors } from "@neurodesk/flim-phasor";
import {
  decodePrimaryFlimFile,
  decodeReferenceFlimFile,
  encodeFloat32MapTiff,
  encodePhasorStackTiff,
  encodeCursorMaskTiff,
} from "./io.js";

function toFloat32Copy(arr) {
  if (!arr) return null;
  const out = new Float32Array(arr.length);
  for (let i = 0; i < arr.length; i++) out[i] = arr[i];
  return out;
}

self.onmessage = async (event) => {
  const { id, type, payload } = event.data;
  try {
    if (type === "inspect") {
      const decoded = await decodePrimaryFlimFile(payload.primaryName, payload.primaryBuffer);
      let intensity;
      if (decoded.kind === "tcspc") {
        const nPix = decoded.height * decoded.width;
        intensity = new Float32Array(nPix);
        for (let k = 0; k < decoded.bins; k++) {
          const off = k * nPix;
          for (let p = 0; p < nPix; p++) intensity[p] += decoded.data[off + p];
        }
      } else {
        intensity = toFloat32Copy(decoded.intensity);
      }
      let total = 0;
      let maxI = 0;
      for (let i = 0; i < intensity.length; i++) {
        const v = intensity[i];
        if (Number.isFinite(v)) {
          total += v;
          if (v > maxI) maxI = v;
        }
      }
      self.postMessage(
        {
          id,
          ok: true,
          result: {
            kind: decoded.kind,
            format: decoded.format,
            width: decoded.width,
            height: decoded.height,
            bins: decoded.bins ?? null,
            hasHarmonic1: decoded.kind === "simfcs" ? decoded.hasHarmonic1 : true,
            hasHarmonic2: decoded.kind === "simfcs" ? decoded.hasHarmonic2 : decoded.bins > 4,
            meanIntensity: intensity.length > 0 ? total / intensity.length : 0,
            maxIntensity: maxI,
            previewIntensity: intensity,
          },
        },
        [intensity.buffer],
      );
      return;
    }

    if (type === "analyze") {
      self.postMessage({ id, progress: 0.12, message: "Decoding FLIM input…" });
      const primary = await decodePrimaryFlimFile(payload.primaryName, payload.primaryBuffer);

      let referenceDecay = null;
      const hasAttachedReference = Boolean(payload.referenceBuffer && payload.referenceName);
      if (hasAttachedReference && primary.kind === "tcspc") {
        self.postMessage({ id, progress: 0.25, message: "Decoding IRF reference…" });
        const ref = await decodeReferenceFlimFile(payload.referenceName, payload.referenceBuffer);
        referenceDecay = ref.decay;
      }

      self.postMessage({ id, progress: 0.45, message: "Computing harmonic phasors & lifetimes…" });
      const analysis = analyzeFlimPhasor(
        { ...primary, referenceDecay, hasAttachedReference },
        {
          ...payload.params,
          enableFret: payload.params.enableFret === true || payload.params.enableFret === "true",
        },
      );

      self.postMessage({ id, progress: 0.82, message: "Encoding lifetime & cursor maps…" });
      const tauPhiTiff = encodeFloat32MapTiff(
        analysis.tauPhi,
        analysis.width,
        analysis.height,
        `FLIM phase lifetime tau_phi (ns, f=${analysis.summary.frequencyMhz} MHz, h=${analysis.summary.harmonic})`,
      );
      const tauModTiff = encodeFloat32MapTiff(
        analysis.tauMod,
        analysis.width,
        analysis.height,
        `FLIM modulation lifetime tau_m (ns, f=${analysis.summary.frequencyMhz} MHz, h=${analysis.summary.harmonic})`,
      );
      const phasorGsTiff = encodePhasorStackTiff(
        analysis.intensity,
        analysis.g,
        analysis.s,
        analysis.width,
        analysis.height,
        `FLIM phasor stack [intensity, g, s] (f=${analysis.summary.frequencyMhz} MHz, h=${analysis.summary.harmonic})`,
      );
      const fretTiff = analysis.fretEfficiency
        ? encodeFloat32MapTiff(
            analysis.fretEfficiency,
            analysis.width,
            analysis.height,
            `FLIM FRET efficiency E in [0, 1] (tau_D=${analysis.summary.fret.donorLifetimeNs.toFixed(4)} ns)`,
          )
        : null;
      const cursorMaskTiff = encodeCursorMaskTiff(
        analysis.cursorMask,
        analysis.width,
        analysis.height,
        "FLIM phasor-ROI cursor back-projection mask (0=none, 1=Cursor 1, 2=Cursor 2, 3=overlap)",
      );

      // Compute mean & max intensity for sidebar inspection refresh (e.g. WebMCP runs)
      let totalI = 0;
      let maxI = 0;
      for (let i = 0; i < analysis.intensity.length; i++) {
        const v = analysis.intensity[i];
        if (Number.isFinite(v)) {
          totalI += v;
          if (v > maxI) maxI = v;
        }
      }

      // Preserve exact Float64 arrays so interactive cursor recomputation has zero Float32 rounding drift
      const intensityF64 = analysis.intensity;
      const gF64 = analysis.g;
      const sF64 = analysis.s;
      const tauPhiF64 = analysis.tauPhi;
      const tauModF64 = analysis.tauMod;
      const tauNormF64 = analysis.tauNorm;
      const deltaTauF64 = analysis.deltaTau;
      const fretF64 = analysis.fretEfficiency;
      const validMask = analysis.validMask;
      const cursorMask = analysis.cursorMask;

      const transfers = [
        intensityF64.buffer,
        gF64.buffer,
        sF64.buffer,
        tauPhiF64.buffer,
        tauModF64.buffer,
        tauNormF64.buffer,
        deltaTauF64.buffer,
        validMask.buffer,
        cursorMask.buffer,
        tauPhiTiff.buffer,
        tauModTiff.buffer,
        phasorGsTiff.buffer,
        cursorMaskTiff.buffer,
      ];
      if (fretF64) transfers.push(fretF64.buffer);
      if (fretTiff) transfers.push(fretTiff.buffer);

      self.postMessage(
        {
          id,
          ok: true,
          result: {
            width: analysis.width,
            height: analysis.height,
            hasHarmonic2: primary.kind === "simfcs" ? primary.hasHarmonic2 : primary.bins > 4,
            meanIntensity: analysis.intensity.length > 0 ? totalI / analysis.intensity.length : 0,
            maxIntensity: maxI,
            summary: analysis.summary,
            metricsCsv: analysis.metricsCsv,
            intensity: intensityF64,
            g: gF64,
            s: sF64,
            validMask,
            tauPhi: tauPhiF64,
            tauMod: tauModF64,
            tauNorm: tauNormF64,
            deltaTau: deltaTauF64,
            fretEfficiency: fretF64,
            fretTrajectory: analysis.fretTrajectory
              ? {
                  g: Array.from(analysis.fretTrajectory.g),
                  s: Array.from(analysis.fretTrajectory.s),
                  donorG: analysis.fretTrajectory.donorG,
                  donorS: analysis.fretTrajectory.donorS,
                  inputDonorG: analysis.fretTrajectory.inputDonorG,
                  inputDonorS: analysis.fretTrajectory.inputDonorS,
                  backgroundG: analysis.fretTrajectory.backgroundG,
                  backgroundS: analysis.fretTrajectory.backgroundS,
                }
              : null,
            cursorMask,
            files: {
              tauPhiTiff,
              tauModTiff,
              phasorGsTiff,
              fretTiff,
              cursorMaskTiff,
            },
          },
        },
        transfers,
      );
      return;
    }

    if (type === "cursors") {
      const updated = recomputeCursors(payload.analysis, payload.cursors);
      const cursorMaskTiff = encodeCursorMaskTiff(
        updated.cursorMask,
        updated.width,
        updated.height,
        "FLIM phasor-ROI cursor back-projection mask (0=none, 1=Cursor 1, 2=Cursor 2, 3=overlap)",
      );
      self.postMessage(
        {
          id,
          ok: true,
          result: {
            summary: updated.summary,
            metricsCsv: updated.metricsCsv,
            cursorMask: updated.cursorMask,
            cursorMaskTiff,
          },
        },
        [updated.cursorMask.buffer, cursorMaskTiff.buffer],
      );
      return;
    }

    throw new Error(`Unknown worker message type "${type}".`);
  } catch (err) {
    self.postMessage({ id, ok: false, error: err?.message || String(err) });
  }
};
