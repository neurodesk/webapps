// Wavelength-matched nearest short-channel regression on Optical Density.
// References: Scholkmann et al. (2014) Physiological Measurement 35:717-731 (Eq. 26-27);
// Saager & Berger (2005) JOSA A 22:1874-1882; mne-nirs PR #745 (commit 65bd6e8).

function dist3(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i += 1) s += a[i] * b[i];
  return s;
}

export function applyShortChannelRegression(
  odPairs,
  pairs,
  qcStatus,
  channelZero,
  { shortChannelMaxMm = 15, requireGoodShortChannels = true } = {}
) {
  const warnings = [];
  const nPairs = pairs.length;
  const outOd = odPairs.map((pair) => [Float64Array.from(pair[0]), Float64Array.from(pair[1])]);
  const isShort = pairs.map((p) => p.distanceMm < shortChannelMaxMm);
  const shortChannelUsed = new Array(nPairs).fill(null);
  const regressionAlpha = new Array(nPairs).fill(null);

  const shortIndices = [];
  const longIndices = [];
  for (let i = 0; i < nPairs; i += 1) {
    if (isShort[i]) shortIndices.push(i);
    else longIndices.push(i);
  }

  if (shortIndices.length === 0) {
    warnings.push(
      `No short-separation channels found (< ${shortChannelMaxMm} mm); short-channel regression skipped.`
    );
    return {
      odPairs: outOd,
      isShort,
      shortChannelUsed,
      regressionAlpha,
      scrApplied: false,
      shortPairCount: 0,
      longPairCount: longIndices.length,
      warnings,
    };
  }
  if (longIndices.length === 0) {
    warnings.push("No long-separation channels found; short-channel regression skipped.");
    return {
      odPairs: outOd,
      isShort,
      shortChannelUsed,
      regressionAlpha,
      scrApplied: false,
      shortPairCount: shortIndices.length,
      longPairCount: 0,
      warnings,
    };
  }

  // Precompute valid positive-energy short regressors per wavelengthIndex
  const goodShorts = [];
  const allFiniteShorts = [];
  let anyUncheckedShort = false;
  for (const sIdx of shortIndices) {
    if (channelZero[sIdx]) continue;
    const e0 = dot(odPairs[sIdx][0], odPairs[sIdx][0]);
    const e1 = dot(odPairs[sIdx][1], odPairs[sIdx][1]);
    if (!Number.isFinite(e0) || !Number.isFinite(e1) || e0 <= 0 || e1 <= 0) continue;
    const entry = {
      pairIdx: sIdx,
      id: pairs[sIdx].id,
      midpoint: pairs[sIdx].midpoint,
      wavelengthIndices: pairs[sIdx].wavelengthIndices,
      energies: [e0, e1],
    };
    allFiniteShorts.push(entry);
    if (qcStatus[sIdx] === "good") goodShorts.push(entry);
    else if (qcStatus[sIdx] === "unchecked") anyUncheckedShort = true;
  }

  let candidatePool = requireGoodShortChannels ? goodShorts : allFiniteShorts;
  if (requireGoodShortChannels && goodShorts.length === 0 && allFiniteShorts.length > 0) {
    candidatePool = allFiniteShorts;
    warnings.push(
      anyUncheckedShort
        ? "SCI could not be computed; fell back to finite non-flat same-wavelength short channels for regression."
        : "All short-separation channels failed SCI QC; fell back to finite same-wavelength short channels for regression."
    );
  }
  if (candidatePool.length === 0) {
    warnings.push("No usable positive-energy short-separation channels available; short-channel regression skipped.");
    return {
      odPairs: outOd,
      isShort,
      shortChannelUsed,
      regressionAlpha,
      scrApplied: false,
      shortPairCount: shortIndices.length,
      longPairCount: longIndices.length,
      warnings,
    };
  }

  let regressedCount = 0;
  for (const lIdx of longIndices) {
    if (channelZero[lIdx]) continue;
    const lp = pairs[lIdx];
    const usedIds = [null, null];
    const alphas = [null, null];

    for (let w = 0; w < 2; w += 1) {
      const targetWlIdx = lp.wavelengthIndices[w];
      let best = null;
      let bestSlot = -1;
      let bestDist = Infinity;
      for (const cand of candidatePool) {
        const slot = cand.wavelengthIndices.indexOf(targetWlIdx);
        if (slot < 0) continue;
        const d = dist3(lp.midpoint, cand.midpoint);
        if (d < bestDist) {
          bestDist = d;
          best = cand;
          bestSlot = slot;
        }
      }
      if (!best) continue;
      const aL = odPairs[lIdx][w];
      const aS = odPairs[best.pairIdx][bestSlot];
      const denom = best.energies[bestSlot];
      if (denom <= 0) continue;
      const alpha = dot(aS, aL) / denom;
      if (!Number.isFinite(alpha)) continue;
      const dest = outOd[lIdx][w];
      for (let t = 0; t < aL.length; t += 1) {
        dest[t] = aL[t] - alpha * aS[t];
      }
      usedIds[w] = best.id;
      alphas[w] = alpha;
    }

    if (usedIds[0] || usedIds[1]) {
      shortChannelUsed[lIdx] = usedIds[0] === usedIds[1] ? usedIds[0] : `${usedIds[0] ?? "none"}/${usedIds[1] ?? "none"}`;
      regressionAlpha[lIdx] = alphas;
      regressedCount += 1;
    }
  }

  return {
    odPairs: outOd,
    isShort,
    shortChannelUsed,
    regressionAlpha,
    scrApplied: regressedCount > 0,
    shortPairCount: shortIndices.length,
    longPairCount: longIndices.length,
    regressedLongCount: regressedCount,
    warnings,
  };
}
