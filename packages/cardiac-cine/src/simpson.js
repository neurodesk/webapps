export function validateMaskData(maskData, nx, ny, nz, nt) {
  const expected = nx * ny * nz * nt;
  if (!maskData || maskData.length !== expected) {
    throw new Error(`Mask voxel count mismatch: expected ${expected}, got ${maskData ? maskData.length : 0}.`);
  }
  for (let i = 0; i < expected; i++) {
    const v = maskData[i];
    if (!Number.isFinite(v) || v < 0 || v > 65535 || Math.abs(v - Math.round(v)) > 1e-4) {
      throw new Error("Segmentation mask must contain finite non-negative integer labels (0–65535).");
    }
  }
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

    frames.push({
      frame: t,
      lvVoxels,
      myoVoxels,
      rvVoxels,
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

  let edEntry;
  if (edOverride !== null) {
    edEntry = timeVolumes[edOverride];
    if (edEntry.lvVoxels <= 0) {
      throw new Error(`Selected ED frame ${edOverride} contains no LV blood-pool voxels.`);
    }
  } else {
    edEntry = labeledLv[0];
    for (let i = 1; i < labeledLv.length; i++) {
      if (labeledLv[i].lvVoxels > edEntry.lvVoxels) edEntry = labeledLv[i];
    }
  }

  let esEntry;
  if (esOverride !== null) {
    esEntry = timeVolumes[esOverride];
    if (esEntry.lvVoxels <= 0) {
      throw new Error(`Selected ES frame ${esOverride} contains no LV blood-pool voxels.`);
    }
  } else {
    esEntry = labeledLv[0];
    for (let i = 1; i < labeledLv.length; i++) {
      if (labeledLv[i].lvVoxels < esEntry.lvVoxels) esEntry = labeledLv[i];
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
    let rvEd = labeledRv[0];
    let rvEs = labeledRv[0];
    for (let i = 1; i < labeledRv.length; i++) {
      if (labeledRv[i].rvVoxels > rvEd.rvVoxels) rvEd = labeledRv[i];
      if (labeledRv[i].rvVoxels < rvEs.rvVoxels) rvEs = labeledRv[i];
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
    if (options.dtSeconds <= 5.0) {
      dtSeconds = options.dtSeconds;
      timingSource = "nifti_pixdim4";
    } else {
      warnings.push(
        `NIfTI temporal spacing pixdim[4] (${options.dtSeconds.toFixed(2)} s) exceeds 5.0 s and was ignored for PER/PFR; supply Frame duration (ms) explicitly if needed.`
      );
    }
  }

  // Full-cycle PER / PFR dynamics
  let dynamics = {
    available: false,
    reason: null,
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

  if (labeledLv.length < nt) {
    dynamics.reason = `Only ${labeledLv.length} of ${nt} frames have LV labels; full-cycle PER/PFR requires all frames (>=8) to be labeled.`;
  } else if (nt < 8) {
    dynamics.reason = `Only ${nt} frames present; at least 8 labeled cardiac frames are required for PER/PFR.`;
  } else if (dtSeconds === null) {
    dynamics.reason = "Explicit frame duration or coded NIfTI temporal spacing (pixdim[4]) is required for PER/PFR.";
  } else {
    if (nt < 12) {
      warnings.push(`Only ${nt} cardiac frames available for PER/PFR; coarse finite-difference temporal sampling may attenuate peak rates.`);
    }
    const acquiredSpanS = nt * dtSeconds;
    let periodic = false;
    if (heartRateBpm !== null) {
      const rrS = 60 / heartRateBpm;
      const relMismatch = Math.abs(acquiredSpanS - rrS) / rrS;
      if (relMismatch <= 0.10) {
        periodic = true;
      } else {
        warnings.push(
          `Acquired span (${(acquiredSpanS * 1000).toFixed(1)} ms) differs from RR interval (${(rrS * 1000).toFixed(1)} ms) by ${(relMismatch * 100).toFixed(1)}%; using non-periodic boundary differences for PER/PFR.`
        );
      }
    }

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

    // Restrict PER strictly to systolic ejection (ED -> ES) and PFR strictly to diastolic filling (ES -> next ED)
    const systoleFrames = [];
    const diastoleFrames = [];
    const edIdx = edEntry.frame;
    const esIdx = esEntry.frame;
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
    } else if (edIdx < esIdx) {
      for (let k = edIdx; k <= esIdx; k++) systoleFrames.push(k);
      for (let k = esIdx; k < nt; k++) diastoleFrames.push(k);
    } else {
      // ED near end of non-periodic stack (e.g. frame 19) -> ES earlier (e.g. frame 7):
      // systole spans [0..esIdx] (excluding unverified wrap boundary), diastole spans [esIdx..edIdx]
      for (let k = 0; k <= esIdx; k++) systoleFrames.push(k);
      for (let k = esIdx; k <= edIdx; k++) diastoleFrames.push(k);
    }

    let perMlS = -Infinity;
    let perFrame = null;
    for (const k of systoleFrames) {
      const rate = -dvdt[k];
      if (rate > perMlS) {
        perMlS = rate;
        perFrame = k;
      }
    }
    let pfrMlS = -Infinity;
    let pfrFrame = null;
    for (const k of diastoleFrames) {
      const rate = dvdt[k];
      if (rate > pfrMlS) {
        pfrMlS = rate;
        pfrFrame = k;
      }
    }

    dynamics = {
      available: true,
      reason: null,
      dtSeconds,
      timingSource,
      periodicWrapped: periodic,
      perMlS: perMlS > 0 ? perMlS : 0,
      perEdvS: perMlS > 0 ? perMlS / edvMl : 0,
      perFrame,
      pfrMlS: pfrMlS > 0 ? pfrMlS : 0,
      pfrEdvS: pfrMlS > 0 ? pfrMlS / edvMl : 0,
      pfrFrame,
      dvdtMlS: dvdt,
    };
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
