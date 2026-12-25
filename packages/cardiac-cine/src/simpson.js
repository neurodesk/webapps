// Thresholds verified against Sunnybrook SC-N-11, mouse cine, and 14 synthetic heart stacks (see test/cardiac-cine.test.mjs):
// - MAX_DISTINCT_MASK_LABELS (128): allows multi-organ/atlas integer masks (e.g. 29-label cardiac/thoracic or
//   ~104-label TotalSegmentator maps) while refusing swapped continuous-intensity cine MRIs (e.g. 453 levels).
// - MAX_PLAUSIBLE_CINE_DT_S (0.25 s) & MAX_PLAUSIBLE_CINE_SPAN_S (3.0 s): ignore default uncalibrated NIfTI
//   pixdim[4] = 1.0 s headers (20-frame span 20 s) while allowing standard human/mouse cardiac cines (8–100 ms/frame).
const MAX_DISTINCT_MASK_LABELS = 128;
const MAX_PLAUSIBLE_CINE_DT_S = 0.25;
const MAX_PLAUSIBLE_CINE_SPAN_S = 3.0;

export function validateMaskData(maskData, nx, ny, nz, nt, labels = null) {
  const expected = nx * ny * nz * nt;
  if (!maskData || maskData.length !== expected) {
    throw new Error(`Mask voxel count mismatch: expected ${expected}, got ${maskData ? maskData.length : 0}.`);
  }
  const seen = new Uint8Array(65536);
  let distinctNonZero = 0;
  for (let i = 0; i < expected; i++) {
    const v = maskData[i];
    if (!Number.isFinite(v) || v < 0 || v > 65535 || Math.abs(v - Math.round(v)) > 1e-4) {
      throw new Error("Segmentation mask must contain finite non-negative integer labels (0–65535).");
    }
    const iv = Math.round(v);
    if (iv > 0 && !seen[iv]) {
      seen[iv] = 1;
      distinctNonZero++;
    }
  }
  if (distinctNonZero > MAX_DISTINCT_MASK_LABELS) {
    throw new Error(
      `Segmentation mask contains ${distinctNonZero} distinct non-zero integer values (limit ${MAX_DISTINCT_MASK_LABELS}); this looks like an intensity image rather than a discrete label mask. Check that the cine MRI and segmentation mask files are not swapped.`
    );
  }
  const unexpectedLabels = [];
  if (labels) {
    const allowed = new Set([labels.lv, labels.myo, labels.rv].filter((x) => x > 0));
    for (let id = 1; id < 65536; id++) {
      if (seen[id] && !allowed.has(id)) unexpectedLabels.push(id);
    }
  }
  return { distinctNonZero, unexpectedLabels };
}

export function computeTimeVolumes(maskData, nx, ny, nz, nt, labels, voxVolMl, myocardialDensity) {
  const nSlice = nx * ny;
  const nVol = nSlice * nz;
  const frames = [];

  for (let t = 0; t < nt; t++) {
    const tOff = t * nVol;
    let lvVoxels = 0;
    let myoVoxels = 0;
    let rvVoxels = 0;
    const sliceLv = new Int32Array(nz);
    const sliceMyo = new Int32Array(nz);
    const sliceRv = new Int32Array(nz);

    for (let z = 0; z < nz; z++) {
      const zOff = tOff + z * nSlice;
      let sLv = 0;
      let sMyo = 0;
      let sRv = 0;
      for (let p = 0; p < nSlice; p++) {
        const v = Math.round(maskData[zOff + p]);
        if (v === 0) continue;
        if (v === labels.lv) sLv++;
        else if (labels.myo > 0 && v === labels.myo) sMyo++;
        else if (labels.rv > 0 && v === labels.rv) sRv++;
      }
      sliceLv[z] = sLv;
      sliceMyo[z] = sMyo;
      sliceRv[z] = sRv;
      lvVoxels += sLv;
      myoVoxels += sMyo;
      rvVoxels += sRv;
    }

    let lvSliceCount = 0;
    let rvSliceCount = 0;
    for (let z = 0; z < nz; z++) {
      if (sliceLv[z] > 0) lvSliceCount++;
      if (sliceRv[z] > 0) rvSliceCount++;
    }

    frames.push({
      frame: t,
      lvVoxels,
      myoVoxels,
      rvVoxels,
      lvSliceCount,
      rvSliceCount,
      lvVolumeMl: lvVoxels * voxVolMl,
      myoVolumeMl: myoVoxels * voxVolMl,
      myoMassG: myoVoxels * voxVolMl * myocardialDensity,
      rvVolumeMl: rvVoxels * voxVolMl,
      sliceLv,
      sliceMyo,
      sliceRv,
    });
  }
  return frames;
}

function parseOptionalFrame(val, nt, name) {
  if (val === undefined || val === null || val === "" || val === "auto") return null;
  const n = Number(val);
  if (!Number.isInteger(n) || n < 0 || n >= nt) {
    throw new Error(`${name} must be "auto" or an integer between 0 and ${nt - 1}.`);
  }
  return n;
}

export function selectPhasesAndDynamics(timeVolumes, options = {}) {
  const warnings = [];
  const nt = timeVolumes.length;
  const labeledLv = timeVolumes.filter((f) => f.lvVoxels > 0);
  if (labeledLv.length < 2) {
    throw new Error(
      `Cardiac function requires LV blood-pool labels on at least 2 cardiac frames (found ${labeledLv.length}).`
    );
  }

  const edOverride = parseOptionalFrame(options.edFrame, nt, "ED frame");
  const esOverride = parseOptionalFrame(options.esFrame, nt, "ES frame");

  const getLvSliceCount = (f) => {
    if (Number.isInteger(f.lvSliceCount)) return f.lvSliceCount;
    let c = 0;
    if (f.sliceLv) {
      for (let z = 0; z < f.sliceLv.length; z++) if (f.sliceLv[z] > 0) c++;
    }
    return c;
  };

  let maxLvSlices = 0;
  for (const f of labeledLv) {
    const sc = getLvSliceCount(f);
    if (sc > maxLvSlices) maxLvSlices = sc;
  }
  // Require >= 50% of max LV slices for stacks with >= 4 slices so mid-slice-only or stray-blob frames
  // cannot hijack automatic ES, while 3-slice stacks still permit true 1-of-3 ES frames after basal descent.
  const minCoverageSlices = maxLvSlices >= 4 ? Math.max(2, Math.ceil(maxLvSlices * 0.5)) : 1;
  const completeLv = labeledLv.filter((f) => getLvSliceCount(f) >= minCoverageSlices);
  const incompleteLv = labeledLv.filter((f) => getLvSliceCount(f) < minCoverageSlices);
  const autoCandidates = completeLv.length >= 2 ? completeLv : labeledLv;

  if (incompleteLv.length > 0 && completeLv.length >= 2) {
    const list = incompleteLv.map((f) => f.frame).join(", ");
    warnings.push(
      `Skipped ${incompleteLv.length} partially contoured frame(s) ([${list}]) with fewer than ${minCoverageSlices} of ${maxLvSlices} LV slices from automatic ED/ES selection.`
    );
  } else if (incompleteLv.length > 0 && completeLv.length < 2) {
    warnings.push(
      `Fewer than 2 frames have full LV slice coverage (>= ${minCoverageSlices} of ${maxLvSlices} slices); automatic ED/ES selection fell back to partially contoured frames.`
    );
  }

  let edEntry;
  if (edOverride !== null) {
    edEntry = timeVolumes[edOverride];
    if (edEntry.lvVoxels <= 0) {
      throw new Error(`Selected ED frame ${edOverride} contains no LV blood-pool voxels.`);
    }
    const sc = getLvSliceCount(edEntry);
    if (sc < minCoverageSlices) {
      warnings.push(
        `Selected ED frame ${edOverride} has LV labels on only ${sc} of ${maxLvSlices} slices.`
      );
    }
  } else {
    edEntry = autoCandidates[0];
    for (let i = 1; i < autoCandidates.length; i++) {
      if (autoCandidates[i].lvVoxels > edEntry.lvVoxels) edEntry = autoCandidates[i];
    }
  }

  let esEntry;
  if (esOverride !== null) {
    esEntry = timeVolumes[esOverride];
    if (esEntry.lvVoxels <= 0) {
      throw new Error(`Selected ES frame ${esOverride} contains no LV blood-pool voxels.`);
    }
    const sc = getLvSliceCount(esEntry);
    if (sc < minCoverageSlices) {
      warnings.push(
        `Selected ES frame ${esOverride} has LV labels on only ${sc} of ${maxLvSlices} slices.`
      );
    }
  } else {
    esEntry = autoCandidates[0];
    for (let i = 1; i < autoCandidates.length; i++) {
      if (autoCandidates[i].lvVoxels < esEntry.lvVoxels) esEntry = autoCandidates[i];
    }
    // Warn when auto-selected ES drops >= 3 slices and falls below 75% of max stack coverage (e.g. 5–6 of 9 slices).
    const esSc = getLvSliceCount(esEntry);
    const edSc = getLvSliceCount(edEntry);
    if (maxLvSlices >= 5 && esSc <= maxLvSlices - 3 && esSc / maxLvSlices < 0.75) {
      warnings.push(
        `Selected ES frame ${esEntry.frame} has LV labels on only ${esSc} of ${maxLvSlices} slices (${Math.round((100 * esSc) / maxLvSlices)}% coverage vs ED ${edSc}/${maxLvSlices}); verify full-stack ES contouring.`
      );
    }
  }

  if (edEntry.frame === esEntry.frame || edEntry.lvVoxels <= esEntry.lvVoxels) {
    throw new Error(
      `End-diastolic LV volume (${edEntry.lvVolumeMl.toFixed(4)} mL, frame ${edEntry.frame}) must strictly exceed end-systolic LV volume (${esEntry.lvVolumeMl.toFixed(4)} mL, frame ${esEntry.frame}).`
    );
  }

  const edvMl = edEntry.lvVolumeMl;
  const esvMl = esEntry.lvVolumeMl;
  const svMl = edvMl - esvMl;
  const efPct = (100 * svMl) / edvMl;

  const hasEdMyo = edEntry.myoVoxels > 0;
  const hasEsMyo = esEntry.myoVoxels > 0;
  const myoMassEdG = hasEdMyo ? edEntry.myoMassG : null;
  const myoMassEsG = hasEsMyo ? esEntry.myoMassG : null;
  const myoMassDiffPct = hasEdMyo && hasEsMyo ? (100 * (myoMassEsG - myoMassEdG)) / myoMassEdG : null;
  const mvrGMl = hasEdMyo ? myoMassEdG / edvMl : null;

  if (myoMassDiffPct !== null && Math.abs(myoMassDiffPct) > 15) {
    warnings.push(
      `ED vs ES myocardial mass differs by ${myoMassDiffPct >= 0 ? "+" : ""}${myoMassDiffPct.toFixed(1)}% (>15%); check basal-slice inclusion or segmentation consistency.`
    );
  }
  if (!hasEdMyo) {
    warnings.push("LV myocardium is not labeled at ED; myocardial mass and ED wall thickness are unavailable.");
  } else if (!hasEsMyo) {
    warnings.push("LV myocardium is not labeled at ES; ES myocardial mass, ES wall thickness, systolic wall thickening, and mid-wall shortening are unavailable.");
  }

  // Heart rate & Cardiac Output (never fabricated when absent)
  const hrRaw = options.heartRateBpm;
  let heartRateBpm = null;
  if (hrRaw !== undefined && hrRaw !== null && hrRaw !== "") {
    const hr = Number(hrRaw);
    if (!Number.isFinite(hr) || hr <= 0 || hr > 1500) {
      throw new Error("Heart rate must be a positive number up to 1500 bpm.");
    }
    heartRateBpm = hr;
  }
  const cardiacOutputMlMin = heartRateBpm !== null ? svMl * heartRateBpm : null;
  const cardiacOutputLMin = cardiacOutputMlMin !== null ? cardiacOutputMlMin / 1000 : null;

  // BSA indexing (optional)
  const bsaRaw = options.bsaM2;
  let bsaM2 = null;
  if (bsaRaw !== undefined && bsaRaw !== null && bsaRaw !== "") {
    const bsa = Number(bsaRaw);
    if (!Number.isFinite(bsa) || bsa <= 0 || bsa > 5) {
      throw new Error("Body surface area (BSA) must be a positive number in m^2 (<= 5).");
    }
    bsaM2 = bsa;
  }

  // Independent RV function when labeled on >= 2 frames
  const labeledRv = timeVolumes.filter((f) => f.rvVoxels > 0);
  let rv = null;
  if (labeledRv.length >= 2) {
    const getRvSliceCount = (f) => {
      if (Number.isInteger(f.rvSliceCount)) return f.rvSliceCount;
      let c = 0;
      if (f.sliceRv) {
        for (let z = 0; z < f.sliceRv.length; z++) if (f.sliceRv[z] > 0) c++;
      }
      return c;
    };
    let maxRvSlices = 0;
    for (const f of labeledRv) {
      const sc = getRvSliceCount(f);
      if (sc > maxRvSlices) maxRvSlices = sc;
    }
    const minRvSlices = maxRvSlices >= 4 ? Math.max(2, Math.ceil(maxRvSlices * 0.5)) : 1;
    const completeRv = labeledRv.filter((f) => getRvSliceCount(f) >= minRvSlices);
    const rvCandidates = completeRv.length >= 2 ? completeRv : labeledRv;
    let rvEd = rvCandidates[0];
    let rvEs = rvCandidates[0];
    for (let i = 1; i < rvCandidates.length; i++) {
      if (rvCandidates[i].rvVoxels > rvEd.rvVoxels) rvEd = rvCandidates[i];
      if (rvCandidates[i].rvVoxels < rvEs.rvVoxels) rvEs = rvCandidates[i];
    }
    if (rvEd.rvVoxels > rvEs.rvVoxels) {
      const rvEdvMl = rvEd.rvVolumeMl;
      const rvEsvMl = rvEs.rvVolumeMl;
      const rvSvMl = rvEdvMl - rvEsvMl;
      const rvEfPct = (100 * rvSvMl) / rvEdvMl;
      rv = {
        edFrame: rvEd.frame,
        esFrame: rvEs.frame,
        edvMl: rvEdvMl,
        esvMl: rvEsvMl,
        svMl: rvSvMl,
        efPct: rvEfPct,
        edvVoxels: rvEd.rvVoxels,
        esvVoxels: rvEs.rvVoxels,
        edviMlM2: bsaM2 !== null ? rvEdvMl / bsaM2 : null,
        esviMlM2: bsaM2 !== null ? rvEsvMl / bsaM2 : null,
        sviMlM2: bsaM2 !== null ? rvSvMl / bsaM2 : null,
      };
    }
  }

  // Frame timing precedence for PER/PFR:
  // 1) Explicit frameDurationMs > 0
  // 2) Coded NIfTI dtSeconds > 0
  // NEVER derived from heartRateBpm alone (prospective ECG triggering may not tile RR).
  let dtSeconds = null;
  let timingSource = "none";
  const fdRaw = options.frameDurationMs;
  if (fdRaw !== undefined && fdRaw !== null && fdRaw !== "") {
    const fd = Number(fdRaw);
    if (!Number.isFinite(fd) || fd <= 0 || fd > 5000) {
      throw new Error("Frame duration must be a positive number in milliseconds (<= 5000 ms).");
    }
    dtSeconds = fd / 1000;
    timingSource = "explicit_frame_duration";
  } else if (Number.isFinite(options.dtSeconds) && options.dtSeconds > 0) {
    if (options.dtSeconds > 5.0) {
      warnings.push(
        `NIfTI temporal spacing pixdim[4] (${options.dtSeconds.toFixed(2)} s) exceeds 5.0 s and was ignored for PER/PFR; supply Frame duration (ms) explicitly if needed.`
      );
    } else if (options.dtSeconds > MAX_PLAUSIBLE_CINE_DT_S || nt * options.dtSeconds > MAX_PLAUSIBLE_CINE_SPAN_S) {
      warnings.push(
        `NIfTI temporal spacing pixdim[4] (${options.dtSeconds.toFixed(3)} s, ${nt}-frame span ${(nt * options.dtSeconds).toFixed(2)} s) is implausible for a single cardiac cycle (likely a default header value); PER/PFR omitted — supply Frame duration (ms) explicitly.`
      );
    } else {
      dtSeconds = options.dtSeconds;
      timingSource = "nifti_pixdim4";
    }
  }

  // Full-cycle PER / PFR dynamics
  let dynamics = {
    available: false,
    reason: null,
    perReason: null,
    pfrReason: null,
    dtSeconds,
    timingSource,
    periodicWrapped: false,
    perMlS: null,
    perEdvS: null,
    perFrame: null,
    pfrMlS: null,
    pfrEdvS: null,
    pfrFrame: null,
    dvdtMlS: null,
  };

  if (completeLv.length < nt) {
    dynamics.reason =
      incompleteLv.length > 0
        ? `Only ${completeLv.length} of ${nt} frames have complete LV slice coverage (>= ${minCoverageSlices} of ${maxLvSlices} slices); full-cycle PER/PFR requires all frames (>=8) to be fully contoured.`
        : `Only ${labeledLv.length} of ${nt} frames have LV labels; full-cycle PER/PFR requires all frames (>=8) to be labeled.`;
  } else if (nt < 8) {
    dynamics.reason = `Only ${nt} frames present; at least 8 labeled cardiac frames are required for PER/PFR.`;
  } else if (dtSeconds === null) {
    dynamics.reason = "Explicit frame duration or plausible coded NIfTI temporal spacing (pixdim[4]) is required for PER/PFR.";
  } else {
    if (nt < 12) {
      warnings.push(`Only ${nt} cardiac frames available for PER/PFR; coarse finite-difference temporal sampling may attenuate peak rates.`);
    }
    const acquiredSpanS = nt * dtSeconds;
    let periodic = false;
    let timingMismatchReject = false;
    if (heartRateBpm !== null) {
      const rrS = 60 / heartRateBpm;
      const relMismatch = Math.abs(acquiredSpanS - rrS) / rrS;
      if (relMismatch <= 0.10) {
        periodic = true;
      } else if (timingSource !== "explicit_frame_duration" && acquiredSpanS > rrS * 1.5) {
        timingMismatchReject = true;
        const msg = `Acquired span (${(acquiredSpanS * 1000).toFixed(1)} ms) exceeds 1.5× the RR interval (${(rrS * 1000).toFixed(1)} ms, ${(relMismatch * 100).toFixed(1)}% mismatch); PER/PFR omitted — check Frame duration (ms) and Heart rate (bpm).`;
        warnings.push(msg);
        dynamics.reason = msg;
      } else {
        warnings.push(
          `Acquired span (${(acquiredSpanS * 1000).toFixed(1)} ms) differs from RR interval (${(rrS * 1000).toFixed(1)} ms) by ${(relMismatch * 100).toFixed(1)}%; using non-periodic boundary differences for PER/PFR.`
        );
      }
    }

    if (!timingMismatchReject) {
      const dvdt = new Array(nt).fill(0);
      for (let k = 0; k < nt; k++) {
        if (periodic) {
          const prev = timeVolumes[(k - 1 + nt) % nt].lvVolumeMl;
          const next = timeVolumes[(k + 1) % nt].lvVolumeMl;
          dvdt[k] = (next - prev) / (2 * dtSeconds);
        } else if (k === 0) {
          dvdt[k] = (timeVolumes[1].lvVolumeMl - timeVolumes[0].lvVolumeMl) / dtSeconds;
        } else if (k === nt - 1) {
          dvdt[k] = (timeVolumes[nt - 1].lvVolumeMl - timeVolumes[nt - 2].lvVolumeMl) / dtSeconds;
        } else {
          dvdt[k] = (timeVolumes[k + 1].lvVolumeMl - timeVolumes[k - 1].lvVolumeMl) / (2 * dtSeconds);
        }
      }

      // Restrict PER strictly to systolic ejection (ED -> ES) and PFR strictly to diastolic filling (ES -> next ED).
      // For multi-beat cines (> 1.25 RR intervals), evaluate PER and PFR across interior frames [1..nt-2]
      // so global ED/ES on different beats cannot collapse a phase window to a single boundary frame.
      const systoleFrames = [];
      const diastoleFrames = [];
      const edIdx = edEntry.frame;
      const esIdx = esEntry.frame;
      const isMultiBeat = !periodic && heartRateBpm !== null && acquiredSpanS > (60 / heartRateBpm) * 1.25;
      if (periodic) {
        let idx = edIdx;
        while (idx !== esIdx) {
          systoleFrames.push(idx);
          idx = (idx + 1) % nt;
        }
        systoleFrames.push(esIdx);
        idx = esIdx;
        while (idx !== edIdx) {
          diastoleFrames.push(idx);
          idx = (idx + 1) % nt;
        }
        diastoleFrames.push(edIdx);
      } else if (isMultiBeat) {
        for (let k = 1; k < nt - 1; k++) {
          systoleFrames.push(k);
          diastoleFrames.push(k);
        }
      } else if (edIdx < esIdx) {
        for (let k = edIdx; k <= esIdx; k++) systoleFrames.push(k);
        for (let k = esIdx; k < nt; k++) diastoleFrames.push(k);
      } else {
        // ED near end of non-periodic stack (e.g. frame 19) -> ES earlier (e.g. frame 7):
        // systole spans [0..esIdx] (excluding unverified wrap boundary), diastole spans [esIdx..edIdx]
        for (let k = 0; k <= esIdx; k++) systoleFrames.push(k);
        for (let k = esIdx; k <= edIdx; k++) diastoleFrames.push(k);
      }

      let rawPerMlS = -Infinity;
      let rawPerFrame = null;
      for (const k of systoleFrames) {
        const rate = -dvdt[k];
        if (rate > rawPerMlS) {
          rawPerMlS = rate;
          rawPerFrame = k;
        }
      }
      let rawPfrMlS = -Infinity;
      let rawPfrFrame = null;
      for (const k of diastoleFrames) {
        const rate = dvdt[k];
        if (rate > rawPfrMlS) {
          rawPfrMlS = rate;
          rawPfrFrame = k;
        }
      }

      let perMlS;
      let perEdvS;
      let perFrame;
      let perReason = null;
      let pfrMlS;
      let pfrEdvS;
      let pfrFrame;
      let pfrReason = null;

      if (periodic) {
        perMlS = rawPerMlS > 0 ? rawPerMlS : 0;
        perEdvS = rawPerMlS > 0 ? rawPerMlS / edvMl : 0;
        perFrame = rawPerFrame;
        pfrMlS = rawPfrMlS > 0 ? rawPfrMlS : 0;
        pfrEdvS = rawPfrMlS > 0 ? rawPfrMlS / edvMl : 0;
        pfrFrame = rawPfrFrame;
      } else {
        if (systoleFrames.length >= 2 && rawPerMlS > 0) {
          perMlS = rawPerMlS;
          perEdvS = rawPerMlS / edvMl;
          perFrame = rawPerFrame;
        } else {
          perMlS = null;
          perEdvS = null;
          perFrame = null;
          perReason = systoleFrames.length < 2
            ? "ejection before end-systole was not captured"
            : "no systolic volume decrease was captured";
          warnings.push(`Peak Ejection Rate (PER) unavailable: ${perReason}.`);
        }
        if (diastoleFrames.length >= 2 && rawPfrMlS > 0) {
          pfrMlS = rawPfrMlS;
          pfrEdvS = rawPfrMlS / edvMl;
          pfrFrame = rawPfrFrame;
        } else {
          pfrMlS = null;
          pfrEdvS = null;
          pfrFrame = null;
          pfrReason = diastoleFrames.length < 2
            ? "filling after end-systole was not captured"
            : "no diastolic volume increase was captured";
          warnings.push(`Peak Filling Rate (PFR) unavailable: ${pfrReason}.`);
        }
      }

      const unavailableReasons = [perReason, pfrReason].filter(Boolean);
      dynamics = {
        available: perMlS !== null || pfrMlS !== null,
        reason: unavailableReasons.length ? unavailableReasons.join("; ") : null,
        perReason,
        pfrReason,
        dtSeconds,
        timingSource,
        periodicWrapped: periodic,
        perMlS,
        perEdvS,
        perFrame,
        pfrMlS,
        pfrEdvS,
        pfrFrame,
        dvdtMlS: dvdt,
      };
    }
  }

  const global = {
    edFrame: edEntry.frame,
    esFrame: esEntry.frame,
    labeledFrameCount: labeledLv.length,
    totalFrames: nt,
    edvMl,
    esvMl,
    svMl,
    efPct,
    edvVoxels: edEntry.lvVoxels,
    esvVoxels: esEntry.lvVoxels,
    myoVoxelsEd: edEntry.myoVoxels,
    myoVoxelsEs: esEntry.myoVoxels,
    myoMassEdG,
    myoMassEsG,
    myoMassDiffPct,
    mvrGMl,
    heartRateBpm,
    cardiacOutputMlMin,
    cardiacOutputLMin,
    bsaM2,
    edviMlM2: bsaM2 !== null ? edvMl / bsaM2 : null,
    esviMlM2: bsaM2 !== null ? esvMl / bsaM2 : null,
    sviMlM2: bsaM2 !== null ? svMl / bsaM2 : null,
    lvmiGM2: bsaM2 !== null && myoMassEdG !== null ? myoMassEdG / bsaM2 : null,
    ciLMinM2: bsaM2 !== null && cardiacOutputLMin !== null ? cardiacOutputLMin / bsaM2 : null,
  };

  return { global, rv, dynamics, warnings };
}
