/**
 * Longitudinal target-lesion tracking and threshold-derived imaging response
 * classification (mask-only, unconfirmed without clinical/steroid status).
 *
 * Implements:
 * - Deterministic baseline partitioning into selected targets (up to maxTargets)
 *   and separately tracked baseline non-targets (so persistent or slightly
 *   shifted non-targets are never misclassified as new lesions).
 * - Overlap-first follow-up association with exact maximum-cardinality,
 *   minimum-total-distance bipartite centroid fallback for both targets and
 *   baseline non-targets.
 * - RECIST 1.1 §4.3.2 split-lesion summation and coalesced-lesion single counting.
 * - Threshold-derived imaging categories:
 *   1. 1D Longest Diameter (-30% PR vs baseline; +20% AND +5 mm PD vs nadir;
 *      derived from RECIST 1.1 / RANO-BM).
 *   2. 2D Bidimensional Product (-50% PR vs baseline; +25% PD vs nadir;
 *      derived from RANO 2.0 glioma criteria).
 *   3. 3D Volumetric Spherical Equivalent (-65% PR vs baseline; +40% PD vs nadir;
 *      derived from RANO 2.0 Table 1 on tracked targets, with total compartment
 *      volume reported alongside).
 * - Complete-disappearance guard for CR (zero total target-label voxels & zero
 *   new lesions; target disappearance with persistent non-target disease is
 *   downgraded to PR per RECIST 1.1 overall response).
 * - Separate tracking of true disappearance vs zero diameter/product on residual
 *   voxels, with consistent measurability floor on reappearance after CR.
 * - bestResponseBeforePd stopping at first PD (per RECIST 1.1).
 */

import { extractComponents3D, measureComponentMorphometry } from './lesions.js';

const THRESH_EPS = 1e-12;
const RESPONSE_RANK = { CR: 4, PR: 3, SD: 2, PD: 1, NE: 0 };

function compareComponentsDeterministic(a, b) {
  if (Math.abs(b.morph.recistL - a.morph.recistL) > 1e-12) {
    return b.morph.recistL - a.morph.recistL;
  }
  if (b.comp.voxelCount !== a.comp.voxelCount) {
    return b.comp.voxelCount - a.comp.voxelCount;
  }
  for (let d = 0; d < 3; d += 1) {
    const diff = a.comp.centroidMm[d] - b.comp.centroidMm[d];
    if (Math.abs(diff) > 1e-12) return diff;
  }
  return 0;
}

function dist3(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function resolvePdReason(targetPd, hasNewLesion, hasNonTargetPd) {
  const count = (targetPd ? 1 : 0) + (hasNewLesion ? 1 : 0) + (hasNonTargetPd ? 1 : 0);
  if (count === 0) return null;
  if (count > 1) return 'both';
  if (hasNewLesion) return 'new_lesion';
  if (hasNonTargetPd) return 'non_target_progression';
  return 'target_increase';
}

function computeBestBeforePd(categories) {
  let best = null;
  for (let i = 1; i < categories.length; i += 1) {
    const cat = categories[i];
    if (cat === 'NE' || cat === 'Baseline') continue;
    if (best === null || RESPONSE_RANK[cat] > RESPONSE_RANK[best]) {
      best = cat;
    }
    if (cat === 'PD') {
      break;
    }
  }
  return best ?? 'NE';
}

/**
 * Exact maximum-cardinality, minimum-total-distance 1-to-1 bipartite matching
 * between unmatched baseline entities and unassigned follow-up components
 * within each entity's physical distance gate.
 *
 * For small N (targets <= 5, typical non-targets <= 12) exact branch-and-bound
 * guarantees that competing targets never steal each other's only feasible match.
 * Falls back to sorted greedy assignment if entity count exceeds 12.
 */
function matchEntitiesByCentroid(entities, unassignedComps, comps) {
  if (entities.length === 0 || unassignedComps.length === 0) return [];

  const adj = entities.map((ent) => {
    const maxDist = Math.max(ent.baselineMorph.recistL, 15.0);
    const edges = [];
    for (let ui = 0; ui < unassignedComps.length; ui += 1) {
      const ci = unassignedComps[ui];
      const d = dist3(ent.lastCentroidMm, comps[ci].comp.centroidMm);
      if (d <= maxDist + THRESH_EPS) {
        edges.push({ ci, d });
      }
    }
    edges.sort((a, b) => (Math.abs(a.d - b.d) > 1e-12 ? a.d - b.d : a.ci - b.ci));
    return edges;
  });

  if (entities.length > 12) {
    const pairs = [];
    for (let ei = 0; ei < entities.length; ei += 1) {
      for (const e of adj[ei]) pairs.push({ ei, ci: e.ci, d: e.d, id: entities[ei].id });
    }
    pairs.sort((a, b) => {
      if (Math.abs(a.d - b.d) > 1e-12) return a.d - b.d;
      if (a.id !== b.id) return a.id - b.id;
      return a.ci - b.ci;
    });
    const usedE = new Set();
    const usedC = new Set();
    const out = [];
    for (const p of pairs) {
      if (usedE.has(p.ei) || usedC.has(p.ci)) continue;
      usedE.add(p.ei);
      usedC.add(p.ci);
      out.push({ entity: entities[p.ei], ci: p.ci, dist: p.d });
    }
    return out;
  }

  let bestCount = 0;
  let bestDist = Infinity;
  let bestAssign = [];
  const usedC = new Set();
  const current = [];

  function dfs(ei, matchedCount, totalDist) {
    const remaining = entities.length - ei;
    if (matchedCount + remaining < bestCount) return;
    if (matchedCount + remaining === bestCount && totalDist >= bestDist - 1e-12) return;

    if (ei === entities.length) {
      if (
        matchedCount > bestCount ||
        (matchedCount === bestCount && totalDist < bestDist - 1e-12)
      ) {
        bestCount = matchedCount;
        bestDist = totalDist;
        bestAssign = current.slice();
      }
      return;
    }

    const edges = adj[ei];
    for (let k = 0; k < edges.length; k += 1) {
      const { ci, d } = edges[k];
      if (usedC.has(ci)) continue;
      usedC.add(ci);
      current.push({ entity: entities[ei], ci, dist: d });
      dfs(ei + 1, matchedCount + 1, totalDist + d);
      current.pop();
      usedC.delete(ci);
    }
    // Also consider leaving entity ei unmatched
    dfs(ei + 1, matchedCount, totalDist);
  }

  dfs(0, 0, 0);
  return bestAssign;
}

/**
 * Evaluate longitudinal target tracking and threshold-derived imaging categories.
 */
export function trackLesionsAndResponse(targetMasks, timepointsDays, geom, options = {}) {
  const minMeasurableMm = Number.isFinite(options.minMeasurableMm)
    ? Math.max(0, Number(options.minMeasurableMm))
    : 10;
  const maxTargets = Number.isFinite(options.maxTargets)
    ? Math.max(1, Math.min(5, Math.trunc(Number(options.maxTargets))))
    : 5;

  const isClinicalThreshold = minMeasurableMm >= 10;
  const effMinMm = isClinicalThreshold
    ? Math.max(minMeasurableMm, 2 * geom.sliceSeparationMm)
    : minMeasurableMm;

  const warnings = [];
  if (!isClinicalThreshold) {
    warnings.push(
      `Custom measurability threshold (${minMeasurableMm} mm) is below the clinical 10 mm standard (preclinical/small-lesion mode).`,
    );
  }
  if (geom.thickSliceWarning) {
    warnings.push(
      `Grid spacing exceeds 5 mm (slice separation ${geom.sliceSeparationMm.toFixed(2)} mm; in-plane ${geom.inPlaneSpacingsMm.map((v) => v.toFixed(2)).join(' x ')} mm), which exceeds RECIST 1.1 / RANO 2.0 acquisition recommendations.`,
    );
  }
  if (geom.obliqueTie) {
    warnings.push(
      'Affine slice normals are nearly equidistant from world Z (oblique 45-degree tie); axial slice axis chosen deterministically.',
    );
  }

  const T = targetMasks.length;
  const [nx, ny, nz] = geom.shape;
  const totalVoxels = nx * ny * nz;

  const frames = targetMasks.map((mask) => {
    const comps = extractComponents3D(mask, geom).map((comp) => ({
      comp,
      morph: measureComponentMorphometry(comp, geom),
    }));
    comps.sort(compareComponentsDeterministic);
    let totalMaskVoxels = 0;
    for (let i = 0; i < comps.length; i += 1) {
      totalMaskVoxels += comps[i].comp.voxelCount;
    }
    return {
      comps,
      totalMaskVoxels,
      totalMaskVolumeMl: totalMaskVoxels * geom.voxelVolumeMl,
    };
  });

  // Baseline partitioning: targets (measurable up to maxTargets) vs baseline non-targets
  const baseComps = frames[0].comps;
  const baselineTargets = [];
  const baselineNonTargets = [];

  for (let i = 0; i < baseComps.length; i += 1) {
    const entry = baseComps[i];
    const m = entry.morph;
    const is1dMeas = m.recistL >= effMinMm - THRESH_EPS;
    const is2dMeas =
      m.ranoL >= effMinMm - THRESH_EPS &&
      m.ranoW >= effMinMm - THRESH_EPS &&
      (!isClinicalThreshold || m.nSlices >= 2);
    const is3dMeas =
      m.extents3dMm[0] >= effMinMm - THRESH_EPS &&
      m.extents3dMm[1] >= effMinMm - THRESH_EPS &&
      m.extents3dMm[2] >= effMinMm - THRESH_EPS;

    if (is1dMeas && baselineTargets.length < maxTargets) {
      baselineTargets.push({
        id: baselineTargets.length + 1,
        baselineComp: entry.comp,
        baselineMorph: m,
        is1dMeasurable: is1dMeas,
        is2dMeasurable: is2dMeas,
        is3dMeasurable: is3dMeas,
        lastCentroidMm: [...entry.comp.centroidMm],
      });
    } else {
      baselineNonTargets.push({
        id: baselineNonTargets.length + 1,
        baselineComp: entry.comp,
        baselineMorph: m,
        is1dMeasurable: is1dMeas,
        lastCentroidMm: [...entry.comp.centroidMm],
        nadirL: m.recistL,
        nadirRanoProduct: m.ranoProduct,
        nadirVolMl: entry.comp.volumeMl,
        nadirDisappeared: false,
        reason: is1dMeas ? 'exceeds_max_targets' : 'below_measurability_threshold',
      });
    }
  }

  // Baseline ownership map: >0 => target id, <0 => non-target id
  const ownerMap = new Int32Array(totalVoxels);
  for (let i = 0; i < baselineTargets.length; i += 1) {
    const tId = baselineTargets[i].id;
    const vox = baselineTargets[i].baselineComp.voxelIndices;
    for (let k = 0; k < vox.length; k += 1) ownerMap[vox[k]] = tId;
  }
  for (let i = 0; i < baselineNonTargets.length; i += 1) {
    const ntCode = -baselineNonTargets[i].id;
    const vox = baselineNonTargets[i].baselineComp.voxelIndices;
    for (let k = 0; k < vox.length; k += 1) ownerMap[vox[k]] = ntCode;
  }

  const baseline1dMeasurable = baselineTargets.length > 0;
  const baseline2dTargets = baselineTargets.filter((t) => t.is2dMeasurable);
  const baseline2dMeasurable = baseline2dTargets.length > 0;
  const baseline2dIdSet = new Set(baseline2dTargets.map((t) => t.id));
  const baseline3dTargets = baselineTargets.filter((t) => t.is3dMeasurable);
  const baseline3dMeasurable = baseline3dTargets.length > 0;
  const baselineHasAnyVolume = frames[0].totalMaskVoxels > 0;

  if (baselineTargets.some((t) => t.baselineMorph.recistHollowCenter || t.baselineMorph.ranoHollowCenter)) {
    warnings.push(
      'One or more target lesions have a hollow/ring cross-section (longest diameter midpoint outside the enhancing label); 2D diameters measure the outer enhancing envelope across the central cavity.',
    );
  }

  // Running nadirs & true disappearance flags (separate from zero diameter on 1-voxel specks!)
  let nadir1d = Infinity;
  let nadir1dIdx = 0;
  let nadir1dDisappeared = false;
  let nadir2d = Infinity;
  let nadir2dIdx = 0;
  let nadir2dDisappeared = false;
  let nadir3dTarget = Infinity;
  let nadir3dTargetIdx = 0;
  let nadir3dTargetDisappeared = false;
  let nadir3dTotal = Infinity;
  let nadir3dTotalIdx = 0;
  let nadir3dTotalDisappeared = false;
  let nadirNtTotalVolMl = baselineNonTargets.reduce((s, b) => s + b.baselineComp.volumeMl, 0);
  let nadirNtTotalDisappeared = false;

  let base1dSum = 0;
  let base2dSum = 0;
  let base3dTargetVol = 0;
  const base3dTotalVol = frames[0].totalMaskVolumeMl;

  let warnedSubThresholdNew = false;
  let warnedCrDowngrade = false;

  const visits = [];
  const visitMetricsHistory = [];

  for (let tIdx = 0; tIdx < T; tIdx += 1) {
    const frame = frames[tIdx];
    const comps = frame.comps;

    const compAssignment = comps.map(() => ({
      kind: 'unassigned', // 'target' | 'nontarget' | 'new' | 'unassigned'
      targetIds: [],
      nonTargetId: null,
      nonTargetIds: [],
      overlapsTargetIds: [],
      overlapsNonTargetIds: [],
    }));

    const targetMatchedComps = new Map();
    for (let i = 0; i < baselineTargets.length; i += 1) {
      targetMatchedComps.set(baselineTargets[i].id, []);
    }
    const nonTargetMatchedComps = new Map();
    for (let i = 0; i < baselineNonTargets.length; i += 1) {
      nonTargetMatchedComps.set(baselineNonTargets[i].id, []);
    }
    const coveredNonTargetIds = new Set();
    const targetMergedNonTargetIds = new Set();

    if (tIdx === 0) {
      for (let ci = 0; ci < comps.length; ci += 1) {
        const firstVox = comps[ci].comp.voxelIndices[0];
        const code = ownerMap[firstVox];
        if (code > 0) {
          compAssignment[ci].kind = 'target';
          compAssignment[ci].targetIds = [code];
          compAssignment[ci].overlapsTargetIds = [code];
          targetMatchedComps.get(code).push(ci);
        } else if (code < 0) {
          const ntId = -code;
          compAssignment[ci].kind = 'nontarget';
          compAssignment[ci].nonTargetId = ntId;
          compAssignment[ci].nonTargetIds = [ntId];
          compAssignment[ci].overlapsNonTargetIds = [ntId];
          nonTargetMatchedComps.get(ntId).push(ci);
          coveredNonTargetIds.add(ntId);
        }
      }
    } else {
      // Pass 1: 3D voxel overlap against baseline targets & baseline non-targets
      for (let ci = 0; ci < comps.length; ci += 1) {
        const vox = comps[ci].comp.voxelIndices;
        const targetOverlaps = new Map();
        const nonTargetOverlaps = new Map();
        for (let k = 0; k < vox.length; k += 1) {
          const code = ownerMap[vox[k]];
          if (code > 0) {
            targetOverlaps.set(code, (targetOverlaps.get(code) ?? 0) + 1);
          } else if (code < 0) {
            const ntId = -code;
            nonTargetOverlaps.set(ntId, (nonTargetOverlaps.get(ntId) ?? 0) + 1);
          }
        }

        const allOverlappedNts = [...nonTargetOverlaps.keys()].sort((a, b) => a - b);
        compAssignment[ci].overlapsNonTargetIds = allOverlappedNts;
        for (let ni = 0; ni < allOverlappedNts.length; ni += 1) {
          coveredNonTargetIds.add(allOverlappedNts[ni]);
        }

        let bestTargetId = null;
        let bestTargetOv = 0;
        for (const [tid, ov] of targetOverlaps.entries()) {
          if (ov > bestTargetOv || (ov === bestTargetOv && (bestTargetId === null || tid < bestTargetId))) {
            bestTargetOv = ov;
            bestTargetId = tid;
          }
        }

        let bestNtId = null;
        let bestNtOv = 0;
        for (const [ntId, ov] of nonTargetOverlaps.entries()) {
          if (ov > bestNtOv || (ov === bestNtOv && (bestNtId === null || ntId < bestNtId))) {
            bestNtOv = ov;
            bestNtId = ntId;
          }
        }

        if (bestTargetOv > 0) {
          const allOverlappedTargets = [...targetOverlaps.keys()].sort((a, b) => a - b);
          compAssignment[ci].kind = 'target';
          compAssignment[ci].targetIds = allOverlappedTargets;
          compAssignment[ci].overlapsTargetIds = allOverlappedTargets;
          for (let ti = 0; ti < allOverlappedTargets.length; ti += 1) {
            targetMatchedComps.get(allOverlappedTargets[ti]).push(ci);
          }
          for (let ni = 0; ni < allOverlappedNts.length; ni += 1) {
            targetMergedNonTargetIds.add(allOverlappedNts[ni]);
          }
        } else if (bestNtOv > 0) {
          compAssignment[ci].kind = 'nontarget';
          compAssignment[ci].nonTargetId = bestNtId;
          compAssignment[ci].nonTargetIds = allOverlappedNts;
          for (let ni = 0; ni < allOverlappedNts.length; ni += 1) {
            nonTargetMatchedComps.get(allOverlappedNts[ni]).push(ci);
          }
        }
      }

      // Pass 2: Optimal maximum-cardinality minimum-distance bipartite matching for unmatched targets
      const unmatchedTargets = baselineTargets.filter(
        (bt) => targetMatchedComps.get(bt.id).length === 0,
      );
      let unassignedComps = [];
      for (let ci = 0; ci < comps.length; ci += 1) {
        if (compAssignment[ci].kind === 'unassigned') unassignedComps.push(ci);
      }
      const targetCentroidMatches = matchEntitiesByCentroid(unmatchedTargets, unassignedComps, comps);
      for (const m of targetCentroidMatches) {
        compAssignment[m.ci].kind = 'target';
        compAssignment[m.ci].targetIds = [m.entity.id];
        targetMatchedComps.get(m.entity.id).push(m.ci);
      }

      // Pass 3: Optimal bipartite motion fallback for unmatched baseline non-targets
      const unmatchedNonTargets = baselineNonTargets.filter(
        (bnt) => !coveredNonTargetIds.has(bnt.id),
      );
      unassignedComps = [];
      for (let ci = 0; ci < comps.length; ci += 1) {
        if (compAssignment[ci].kind === 'unassigned') unassignedComps.push(ci);
      }
      const ntCentroidMatches = matchEntitiesByCentroid(unmatchedNonTargets, unassignedComps, comps);
      for (const m of ntCentroidMatches) {
        compAssignment[m.ci].kind = 'nontarget';
        compAssignment[m.ci].nonTargetId = m.entity.id;
        compAssignment[m.ci].nonTargetIds = [m.entity.id];
        nonTargetMatchedComps.get(m.entity.id).push(m.ci);
        coveredNonTargetIds.add(m.entity.id);
      }
    }

    // Group baseline non-targets connected via shared 'nontarget' components, update centroids/nadirs,
    // and evaluate non-target progression per RECIST 1.1 §4.3.4 (Eisenhauer et al. 2009):
    // - single non-target diameter = largest single fragment (never sum of fragments);
    // - coalesced component covering multiple baseline non-targets compared against their summed length & volume;
    // - disappeared only when no component at all covers its baseline voxels;
    // - non-measurable-only disease: automatic PD requires measurable size, >= +20% & >= +5 mm, AND total NT vol >= +73%;
    // - mixed measurable + non-measurable disease: automatic PD additionally requires overall tumour burden vol >= +73%
    //   (substantial overall worsening); otherwise warn for reader decision;
    // - substantial volume-only (e.g. through-plane) non-target growth warns for reader decision without auto-PD.
    const ntById = new Map(baselineNonTargets.map((bnt) => [bnt.id, bnt]));
    const visitedNtIds = new Set();
    const nonTargetDiameterGrowthEntries = [];
    const nonTargetVolumeOnlyGrowthEntries = [];
    const matchedNtCompSet = new Set();
    const visitNtGroups = [];

    for (let nti = 0; nti < baselineNonTargets.length; nti += 1) {
      const startBnt = baselineNonTargets[nti];
      if (visitedNtIds.has(startBnt.id)) continue;

      const startMatched = nonTargetMatchedComps.get(startBnt.id);
      if (startMatched.length === 0) {
        visitedNtIds.add(startBnt.id);
        if (tIdx > 0 && !coveredNonTargetIds.has(startBnt.id)) {
          startBnt.nadirDisappeared = true;
          startBnt.nadirL = 0;
          startBnt.nadirRanoProduct = 0;
          startBnt.nadirVolMl = 0;
        }
        continue;
      }

      // BFS to find all baseline non-targets & 'nontarget' components connected in this visit
      const groupNtIds = [];
      const groupCompIds = new Set();
      const queue = [startBnt.id];
      visitedNtIds.add(startBnt.id);
      while (queue.length > 0) {
        const curId = queue.shift();
        groupNtIds.push(curId);
        const cis = nonTargetMatchedComps.get(curId);
        for (let k = 0; k < cis.length; k += 1) {
          const ci = cis[k];
          if (groupCompIds.has(ci)) continue;
          groupCompIds.add(ci);
          matchedNtCompSet.add(ci);
          const linkedNts = compAssignment[ci].nonTargetIds;
          for (let j = 0; j < linkedNts.length; j += 1) {
            const otherId = linkedNts[j];
            if (!visitedNtIds.has(otherId)) {
              visitedNtIds.add(otherId);
              queue.push(otherId);
            }
          }
        }
      }

      const groupNts = groupNtIds.map((id) => ntById.get(id));
      const groupComps = [...groupCompIds];
      let ntMaxL = 0;
      let ntMaxRanoP = 0;
      let ntVolMl = 0;
      let voxSum = 0;
      let cx = 0;
      let cy = 0;
      let cz = 0;
      for (let k = 0; k < groupComps.length; k += 1) {
        const entry = comps[groupComps[k]];
        const w = entry.comp.voxelCount;
        voxSum += w;
        cx += entry.comp.centroidMm[0] * w;
        cy += entry.comp.centroidMm[1] * w;
        cz += entry.comp.centroidMm[2] * w;
        if (entry.morph.recistL > ntMaxL) ntMaxL = entry.morph.recistL;
        if (entry.morph.ranoProduct > ntMaxRanoP) ntMaxRanoP = entry.morph.ranoProduct;
        ntVolMl += entry.comp.volumeMl;
      }
      if (groupNts.length === 1 && voxSum > 0) {
        groupNts[0].lastCentroidMm = [cx / voxSum, cy / voxSum, cz / voxSum];
      }
      visitNtGroups.push({
        ntIds: new Set(groupNtIds),
        recistL: ntMaxL,
        ranoProduct: ntMaxRanoP,
        volumeMl: ntVolMl,
      });

      if (tIdx > 0) {
        const refNadirL = groupNts.reduce((s, b) => s + b.nadirL, 0);
        const refNadirVolMl = groupNts.reduce((s, b) => s + b.nadirVolMl, 0);
        const refBaseL = groupNts.reduce((s, b) => s + b.baselineMorph.recistL, 0);
        const allDisappeared = groupNts.every((b) => b.nadirDisappeared);
        const isMeasurableNow = ntMaxL >= effMinMm - THRESH_EPS;
        const grewFromNadir =
          (refNadirL > 0 &&
            (ntMaxL - refNadirL) / refNadirL >= 0.2 - THRESH_EPS &&
            ntMaxL - refNadirL >= 5.0 - THRESH_EPS) ||
          (refNadirL === 0 && !allDisappeared && ntMaxL >= 5.0 - THRESH_EPS) ||
          (allDisappeared && isMeasurableNow);
        const mergedVolGrew = groupNts.length === 1 || ntVolMl > refNadirVolMl + THRESH_EPS;
        if (isMeasurableNow && grewFromNadir && mergedVolGrew) {
          nonTargetDiameterGrowthEntries.push({
            nonTargetId: groupNts[0].id,
            nonTargetIds: groupNtIds,
            baselineL: refBaseL,
            nadirL: refNadirL,
            currentL: ntMaxL,
            volumeMl: ntVolMl,
          });
        } else if (
          refNadirVolMl > 0 &&
          (ntVolMl - refNadirVolMl) / refNadirVolMl >= 0.73 - THRESH_EPS &&
          ntVolMl - refNadirVolMl >= 0.2 - THRESH_EPS
        ) {
          nonTargetVolumeOnlyGrowthEntries.push({
            nonTargetId: groupNts[0].id,
            nonTargetIds: groupNtIds,
            nadirVolMl: refNadirVolMl,
            volumeMl: ntVolMl,
            pctRise: ((ntVolMl - refNadirVolMl) / refNadirVolMl) * 100,
          });
        }
        // Only update individual nadirs when a non-target is tracked individually (not coalesced or target-merged)
        if (groupNts.length === 1 && !targetMergedNonTargetIds.has(groupNts[0].id)) {
          if (ntMaxL < groupNts[0].nadirL) {
            groupNts[0].nadirL = ntMaxL;
          }
          if (ntMaxRanoP < groupNts[0].nadirRanoProduct) {
            groupNts[0].nadirRanoProduct = ntMaxRanoP;
          }
          if (ntVolMl < groupNts[0].nadirVolMl) {
            groupNts[0].nadirVolMl = ntVolMl;
          }
        }
      }
    }

    let totalBaselineNtVolMl = 0;
    for (const ci of matchedNtCompSet) {
      totalBaselineNtVolMl += comps[ci].comp.volumeMl;
    }
    const nonTargetProgressionEntries = [];
    const nonTargetBorderlineEntries = [];
    if (tIdx > 0 && baselineNonTargets.length > 0) {
      const totalNtVolRose73 =
        (nadirNtTotalVolMl > 0 &&
          (totalBaselineNtVolMl - nadirNtTotalVolMl) / nadirNtTotalVolMl >= 0.73 - THRESH_EPS) ||
        (nadirNtTotalDisappeared && totalBaselineNtVolMl > 0);
      const overallBurdenRose73 =
        (nadir3dTotal > 0 &&
          (frame.totalMaskVolumeMl - nadir3dTotal) / nadir3dTotal >= 0.73 - THRESH_EPS) ||
        (nadir3dTotalDisappeared && frame.totalMaskVolumeMl > 0);
      const qualifiesAutomaticNtPd = baseline1dMeasurable
        ? totalNtVolRose73 && overallBurdenRose73
        : totalNtVolRose73;
      if (nonTargetDiameterGrowthEntries.length > 0) {
        if (qualifiesAutomaticNtPd) {
          nonTargetProgressionEntries.push(...nonTargetDiameterGrowthEntries);
        } else {
          nonTargetBorderlineEntries.push(...nonTargetDiameterGrowthEntries);
        }
      }
      if (targetMergedNonTargetIds.size === 0) {
        if (totalBaselineNtVolMl === 0) {
          nadirNtTotalDisappeared = true;
        }
        if (totalBaselineNtVolMl < nadirNtTotalVolMl) {
          nadirNtTotalVolMl = totalBaselineNtVolMl;
        }
      }
    }

    // Aggregate unique tracked-target components (coalesced counted ONCE; split summed per RECIST 1.1 §4.3.2)
    const counted1dCompIndices = new Set();
    const counted2dCompIndices = new Set();
    const perTarget = [];
    let splitEventCount = 0;
    let singleSliceFragmentCount = 0;
    let coalesceEventCount = 0;

    for (let ti = 0; ti < baselineTargets.length; ti += 1) {
      const bt = baselineTargets[ti];
      const matchedCis = targetMatchedComps.get(bt.id);
      if (matchedCis.length > 1) {
        splitEventCount += 1;
        for (let k = 0; k < matchedCis.length; k += 1) {
          if (comps[matchedCis[k]].morph.isSingleSlice) singleSliceFragmentCount += 1;
        }
      }

      let tVox = 0;
      let tVolMl = 0;
      let tL = 0;
      let tP = 0;
      let tRanoL = 0;
      let tRanoW = 0;
      let coalesced = false;
      let weightedCX = 0;
      let weightedCY = 0;
      let weightedCZ = 0;

      for (let k = 0; k < matchedCis.length; k += 1) {
        const ci = matchedCis[k];
        const entry = comps[ci];
        counted1dCompIndices.add(ci);
        if (baseline2dIdSet.has(bt.id)) counted2dCompIndices.add(ci);
        if (compAssignment[ci].targetIds.length > 1 || compAssignment[ci].overlapsNonTargetIds.length > 0) {
          coalesced = true;
        }

        tVox += entry.comp.voxelCount;
        tVolMl += entry.comp.volumeMl;
        tL += entry.morph.recistL;
        tP += entry.morph.ranoProduct;
        if (entry.morph.ranoProduct > tRanoL * tRanoW) {
          tRanoL = entry.morph.ranoL;
          tRanoW = entry.morph.ranoW;
        }
        weightedCX += entry.comp.centroidMm[0] * entry.comp.voxelCount;
        weightedCY += entry.comp.centroidMm[1] * entry.comp.voxelCount;
        weightedCZ += entry.comp.centroidMm[2] * entry.comp.voxelCount;
      }

      if (tVox > 0) {
        bt.lastCentroidMm = [weightedCX / tVox, weightedCY / tVox, weightedCZ / tVox];
      }

      perTarget.push({
        targetId: bt.id,
        status: tVox === 0 ? 'resolved' : matchedCis.length > 1 ? 'split' : coalesced ? 'coalesced' : 'tracked',
        matchedComponentCount: matchedCis.length,
        coalesced,
        voxelCount: tVox,
        volumeMl: tVolMl,
        recistL: tL,
        ranoL: matchedCis.length === 1 ? comps[matchedCis[0]].morph.ranoL : tRanoL,
        ranoW: matchedCis.length === 1 ? comps[matchedCis[0]].morph.ranoW : tRanoW,
        ranoProduct: tP,
        recistSlice: matchedCis.length === 1 ? comps[matchedCis[0]].morph.recistSlice : null,
        ranoSlice: matchedCis.length === 1 ? comps[matchedCis[0]].morph.ranoSlice : null,
      });
    }

    let sum1dMm = 0;
    let trackedTargetVoxels = 0;
    let trackedTargetVolumeMl = 0;
    let maxTracked1dMm = 0;
    const mergedNt1dIds = new Set();
    for (const ci of counted1dCompIndices) {
      if (compAssignment[ci].targetIds.length > 1 || compAssignment[ci].overlapsNonTargetIds.length > 0) {
        coalesceEventCount += 1;
      }
      for (const ntId of compAssignment[ci].overlapsNonTargetIds) mergedNt1dIds.add(ntId);
      sum1dMm += comps[ci].morph.recistL;
      maxTracked1dMm = Math.max(maxTracked1dMm, comps[ci].morph.recistL);
      trackedTargetVoxels += comps[ci].comp.voxelCount;
      trackedTargetVolumeMl += comps[ci].comp.volumeMl;
    }

    let sum2dMm2 = 0;
    let tracked2dVoxels = 0;
    let tracked2dVolumeMl = 0;
    let hasMeasurable2dReappearance = false;
    const mergedNt2dIds = new Set();
    for (const ci of counted2dCompIndices) {
      const m = comps[ci].morph;
      for (const ntId of compAssignment[ci].overlapsNonTargetIds) mergedNt2dIds.add(ntId);
      sum2dMm2 += m.ranoProduct;
      tracked2dVoxels += comps[ci].comp.voxelCount;
      tracked2dVolumeMl += comps[ci].comp.volumeMl;
      if (m.ranoL >= effMinMm - THRESH_EPS && m.ranoW >= effMinMm - THRESH_EPS) {
        hasMeasurable2dReappearance = true;
      }
    }
    const skipped2dNadirVisits = new Set();
    const computeCommonVisitNadir = (mergedSet, targetField, ntField, historyMergedKey, skippedSet = null) => {
      let minCombined = Infinity;
      for (let v = 0; v < visitMetricsHistory.length; v += 1) {
        const hist = visitMetricsHistory[v];
        const alreadyInTarget = hist[historyMergedKey];
        let incomparable = false;
        for (const ntId of mergedSet) {
          // If this non-target was absorbed into a target outside historyMergedKey (e.g. a 1D-only
          // target during 2D evaluation), it is absent from both hist[targetField] and hist.ntGroups.
          if (hist.mergedNt1dIds.has(ntId) && !alreadyInTarget.has(ntId)) {
            incomparable = true;
            break;
          }
        }
        if (incomparable) {
          skippedSet?.add(v + 1);
          continue;
        }
        let combined = hist[targetField];
        for (let gi = 0; gi < hist.ntGroups.length; gi += 1) {
          const g = hist.ntGroups[gi];
          let overlaps = false;
          for (const ntId of mergedSet) {
            if (!alreadyInTarget.has(ntId) && g.ntIds.has(ntId)) {
              overlaps = true;
              break;
            }
          }
          if (overlaps) combined += g[ntField];
        }
        if (combined < minCombined) minCombined = combined;
      }
      return minCombined;
    };
    const effNadir1dMerged =
      mergedNt1dIds.size > 0
        ? computeCommonVisitNadir(mergedNt1dIds, 'sum1dMm', 'recistL', 'mergedNt1dIds')
        : nadir1d;
    const effNadir3dTargetMerged =
      mergedNt1dIds.size > 0
        ? computeCommonVisitNadir(mergedNt1dIds, 'trackedTargetVolumeMl', 'volumeMl', 'mergedNt1dIds')
        : nadir3dTarget;
    const effNadir2dMerged =
      mergedNt2dIds.size > 0
        ? computeCommonVisitNadir(mergedNt2dIds, 'sum2dMm2', 'ranoProduct', 'mergedNt2dIds', skipped2dNadirVisits)
        : nadir2d;
    const effNadir2dVolMerged =
      mergedNt2dIds.size > 0
        ? computeCommonVisitNadir(
            mergedNt2dIds,
            'tracked2dVolumeMl',
            'volumeMl',
            'mergedNt2dIds',
            skipped2dNadirVisits,
          )
        : null;

    // Baseline non-targets, sub-threshold unassigned components, and new measurable lesions
    let nonTargetCount = 0;
    let nonTargetVolumeMl = 0;
    let subThresholdUnassignedCount = 0;
    const newLesionEntries = [];

    for (let ci = 0; ci < comps.length; ci += 1) {
      if (compAssignment[ci].kind === 'nontarget') {
        nonTargetCount += 1;
        nonTargetVolumeMl += comps[ci].comp.volumeMl;
      } else if (compAssignment[ci].kind === 'unassigned') {
        if (tIdx > 0 && comps[ci].morph.recistL >= effMinMm - THRESH_EPS) {
          compAssignment[ci].kind = 'new';
          newLesionEntries.push({
            voxelCount: comps[ci].comp.voxelCount,
            volumeMl: comps[ci].comp.volumeMl,
            recistL: comps[ci].morph.recistL,
            ranoProduct: comps[ci].morph.ranoProduct,
            centroidMm: comps[ci].comp.centroidMm,
          });
        } else {
          if (tIdx > 0) subThresholdUnassignedCount += 1;
          nonTargetCount += 1;
          nonTargetVolumeMl += comps[ci].comp.volumeMl;
        }
      }
    }

    if (subThresholdUnassignedCount > 0 && !warnedSubThresholdNew) {
      warnedSubThresholdNew = true;
      warnings.push(
        `One or more unassigned follow-up components were smaller than the ${effMinMm.toFixed(1)} mm measurability floor and were not classified as measurable new-lesion PD.`,
      );
    }

    if (splitEventCount > 0) {
      warnings.push(
        `Visit ${tIdx + 1} (day ${timepointsDays[tIdx]}): ${splitEventCount} target lesion(s) fragmented into multiple 3D components (summed per RECIST 1.1 §4.3.2${singleSliceFragmentCount > 0 ? `, including ${singleSliceFragmentCount} single-slice fragment(s)` : ''}).`,
      );
    }

    if (tIdx > 0 && targetMergedNonTargetIds.size > 0) {
      warnings.push(
        `Visit ${tIdx + 1} (day ${timepointsDays[tIdx]}): Target lesion(s) coalesced with ${targetMergedNonTargetIds.size} baseline non-target lesion(s); target progression was evaluated against their combined nadir.`,
      );
    }
    if (tIdx > 0 && skipped2dNadirVisits.size > 0) {
      const skippedList = [...skipped2dNadirVisits].sort((a, b) => a - b).join(', ');
      warnings.push(
        `Visit ${tIdx + 1} (day ${timepointsDays[tIdx]}): Skipped prior visit ${skippedList} in the 2D combined-nadir comparison because coalesced non-target lesion(s) were merged with a 1D-only target at that visit.`,
      );
    }

    if (nonTargetProgressionEntries.length > 0) {
      const maxCur = nonTargetProgressionEntries.reduce((m, e) => Math.max(m, e.currentL), 0);
      const burdenClause = baseline1dMeasurable
        ? 'with both total non-target and overall tumour burden volume >= +73% vs nadir (substantial overall worsening per RECIST 1.1 §4.3.4)'
        : 'with total non-target volume >= +73% vs nadir (comparable to the RECIST 1.1 §4.3.4 volume-increase comparison for non-measurable disease)';
      warnings.push(
        `Visit ${tIdx + 1} (day ${timepointsDays[tIdx]}): ${nonTargetProgressionEntries.length} baseline non-target lesion(s) progressed to measurable size (up to ${maxCur.toFixed(1)} mm, >= +20% and +5 mm vs nadir) ${burdenClause}; classified as unequivocal non-target PD.`,
      );
    }
    if (nonTargetBorderlineEntries.length > 0) {
      for (let bi = 0; bi < nonTargetBorderlineEntries.length; bi += 1) {
        const e = nonTargetBorderlineEntries[bi];
        warnings.push(
          `Visit ${tIdx + 1} (day ${timepointsDays[tIdx]}): Non-target lesion grew from ${e.nadirL.toFixed(1)} to ${e.currentL.toFixed(1)} mm; RECIST 1.1 needs unequivocal progression, a reader must decide.`,
        );
      }
    }
    if (nonTargetVolumeOnlyGrowthEntries.length > 0) {
      for (let vi = 0; vi < nonTargetVolumeOnlyGrowthEntries.length; vi += 1) {
        const e = nonTargetVolumeOnlyGrowthEntries[vi];
        warnings.push(
          `Visit ${tIdx + 1} (day ${timepointsDays[tIdx]}): Non-target lesion volume grew from ${e.nadirVolMl.toFixed(2)} to ${e.volumeMl.toFixed(2)} mL (+${e.pctRise.toFixed(0)}%) without meeting the in-plane diameter threshold; RECIST 1.1 needs unequivocal progression, a reader must decide.`,
        );
      }
    }

    // Step 4: Response categories (threshold-derived, mask-only, unconfirmed)
    let recistCategory = 'Baseline';
    let rano2dCategory = 'Baseline';
    let volTargetCategory = 'Baseline';
    let volTotalCategory = 'Baseline';
    let pctChange1dBase = 0;
    let pctChange1dNadir = 0;
    let absChange1dNadir = 0;
    let pctChange2dBase = 0;
    let pctChange2dNadir = 0;
    let pctChangeVolTargetBase = 0;
    let pctChangeVolTargetNadir = 0;
    let pctChangeVolTotalBase = 0;
    let pctChangeVolTotalNadir = 0;
    let pdReason1d = null;
    let pdReason2d = null;
    let pdReasonVol = null;

    if (tIdx === 0) {
      base1dSum = sum1dMm;
      base2dSum = sum2dMm2;
      base3dTargetVol = trackedTargetVolumeMl;
      nadir1d = sum1dMm;
      nadir1dIdx = 0;
      nadir2d = sum2dMm2;
      nadir2dIdx = 0;
      nadir3dTarget = trackedTargetVolumeMl;
      nadir3dTargetIdx = 0;
      nadir3dTotal = frame.totalMaskVolumeMl;
      nadir3dTotalIdx = 0;
      if (!baseline1dMeasurable) recistCategory = 'NE';
      if (!baseline2dMeasurable) rano2dCategory = 'NE';
      if (!baseline1dMeasurable) volTargetCategory = 'NE';
      if (!baselineHasAnyVolume) volTotalCategory = 'NE';
    } else {
      const hasNewLesion = newLesionEntries.length > 0;
      const hasNonTargetPd = nonTargetProgressionEntries.length > 0;
      const allDiseaseCleared = frame.totalMaskVoxels === 0 && !hasNewLesion;

      // 1D Diameter (RECIST 1.1 / RANO-BM derived)
      if (!baseline1dMeasurable) {
        if (hasNewLesion || hasNonTargetPd) {
          recistCategory = 'PD';
          pdReason1d = resolvePdReason(false, hasNewLesion, hasNonTargetPd);
        } else {
          recistCategory = 'NE';
        }
      } else {
        pctChange1dBase = base1dSum > 0 ? ((sum1dMm - base1dSum) / base1dSum) * 100 : 0;
        pctChange1dNadir = nadir1d > 0 ? ((sum1dMm - nadir1d) / nadir1d) * 100 : sum1dMm > 0 ? Infinity : 0;
        absChange1dNadir = sum1dMm - nadir1d;
        // Reappearance after true CR requires measurable size (>= effMinMm); residual 0-mm speck never flips PR->PD
        const hasMergedNt1d = mergedNt1dIds.size > 0;
        const effNadir1d = hasMergedNt1d ? effNadir1dMerged : nadir1d;
        const targetPd =
          (effNadir1d > 0 &&
            (sum1dMm - effNadir1d) / effNadir1d >= 0.2 - THRESH_EPS &&
            sum1dMm - effNadir1d >= 5.0 - THRESH_EPS) ||
          (effNadir1d === 0 && !nadir1dDisappeared && sum1dMm >= 5.0 - THRESH_EPS) ||
          (nadir1dDisappeared && maxTracked1dMm >= effMinMm - THRESH_EPS);
        if (targetPd || hasNewLesion || hasNonTargetPd) {
          recistCategory = 'PD';
          pdReason1d = resolvePdReason(targetPd, hasNewLesion, hasNonTargetPd);
        } else if (allDiseaseCleared) {
          recistCategory = 'CR';
        } else if (trackedTargetVoxels === 0) {
          // Targets resolved while non-target/residual target-label disease remains => PR (non-CR/non-PD)
          recistCategory = 'PR';
          if (!warnedCrDowngrade) {
            warnedCrDowngrade = true;
            warnings.push(
              'Tracked target lesion(s) disappeared while non-target or sub-threshold target-label voxels persisted; downgraded from CR to PR per RECIST 1.1 overall-response rules.',
            );
          }
        } else if (base1dSum > 0 && (sum1dMm - base1dSum) / base1dSum <= -0.3 + THRESH_EPS) {
          recistCategory = 'PR';
        } else {
          recistCategory = 'SD';
        }
        if (trackedTargetVoxels === 0) {
          nadir1dDisappeared = true;
        }
        if (!hasMergedNt1d && sum1dMm < nadir1d) {
          nadir1d = sum1dMm;
          nadir1dIdx = tIdx;
        }
      }

      // 2D Bidimensional Product (RANO 2.0 glioma-derived)
      if (!baseline2dMeasurable) {
        if (hasNewLesion || hasNonTargetPd) {
          rano2dCategory = 'PD';
          pdReason2d = resolvePdReason(false, hasNewLesion, hasNonTargetPd);
        } else {
          rano2dCategory = 'NE';
        }
      } else {
        pctChange2dBase = base2dSum > 0 ? ((sum2dMm2 - base2dSum) / base2dSum) * 100 : 0;
        pctChange2dNadir = nadir2d > 0 ? ((sum2dMm2 - nadir2d) / nadir2d) * 100 : sum2dMm2 > 0 ? Infinity : 0;
        const hasMergedNt2d = mergedNt2dIds.size > 0;
        const effNadir2d = hasMergedNt2d ? effNadir2dMerged : nadir2d;
        const effNadir2dVol = hasMergedNt2d ? effNadir2dVolMerged : null;
        const merged2dVolConfirmed =
          !hasMergedNt2d ||
          (effNadir2dVol > 0 && (tracked2dVolumeMl - effNadir2dVol) / effNadir2dVol >= 0.25 - THRESH_EPS);
        const targetPd =
          (effNadir2d > 0 && (sum2dMm2 - effNadir2d) / effNadir2d >= 0.25 - THRESH_EPS && merged2dVolConfirmed) ||
          (effNadir2d === 0 && !nadir2dDisappeared && hasMeasurable2dReappearance) ||
          (nadir2dDisappeared && hasMeasurable2dReappearance);
        if (targetPd || hasNewLesion || hasNonTargetPd) {
          rano2dCategory = 'PD';
          pdReason2d = resolvePdReason(targetPd, hasNewLesion, hasNonTargetPd);
        } else if (allDiseaseCleared) {
          rano2dCategory = 'CR';
        } else if (tracked2dVoxels === 0) {
          rano2dCategory = 'PR';
          if (!warnedCrDowngrade) {
            warnedCrDowngrade = true;
            warnings.push(
              'Tracked target lesion(s) disappeared while non-target or sub-threshold target-label voxels persisted; downgraded from CR to PR per RECIST 1.1 overall-response rules.',
            );
          }
        } else if (base2dSum > 0 && (sum2dMm2 - base2dSum) / base2dSum <= -0.5 + THRESH_EPS) {
          rano2dCategory = 'PR';
        } else {
          rano2dCategory = 'SD';
        }
        if (tracked2dVoxels === 0) {
          nadir2dDisappeared = true;
        }
        if (!hasMergedNt2d && sum2dMm2 < nadir2d) {
          nadir2d = sum2dMm2;
          nadir2dIdx = tIdx;
        }
      }

      // 3D Volumetric Equivalent (tracked target volume)
      if (!baseline1dMeasurable) {
        if (hasNewLesion || hasNonTargetPd) {
          volTargetCategory = 'PD';
          pdReasonVol = resolvePdReason(false, hasNewLesion, hasNonTargetPd);
        } else {
          volTargetCategory = 'NE';
        }
      } else {
        pctChangeVolTargetBase =
          base3dTargetVol > 0
            ? ((trackedTargetVolumeMl - base3dTargetVol) / base3dTargetVol) * 100
            : 0;
        pctChangeVolTargetNadir =
          nadir3dTarget > 0
            ? ((trackedTargetVolumeMl - nadir3dTarget) / nadir3dTarget) * 100
            : trackedTargetVolumeMl > 0
              ? Infinity
              : 0;
        const hasMergedNtVol = mergedNt1dIds.size > 0;
        const effNadir3dTarget = hasMergedNtVol ? effNadir3dTargetMerged : nadir3dTarget;
        const targetPd =
          (effNadir3dTarget > 0 &&
            (trackedTargetVolumeMl - effNadir3dTarget) / effNadir3dTarget >= 0.4 - THRESH_EPS) ||
          (nadir3dTargetDisappeared && maxTracked1dMm >= effMinMm - THRESH_EPS);
        if (targetPd || hasNewLesion || hasNonTargetPd) {
          volTargetCategory = 'PD';
          pdReasonVol = resolvePdReason(targetPd, hasNewLesion, hasNonTargetPd);
        } else if (allDiseaseCleared) {
          volTargetCategory = 'CR';
        } else if (trackedTargetVoxels === 0) {
          volTargetCategory = 'PR';
        } else if (
          base3dTargetVol > 0 &&
          (trackedTargetVolumeMl - base3dTargetVol) / base3dTargetVol <= -0.65 + THRESH_EPS
        ) {
          volTargetCategory = 'PR';
        } else {
          volTargetCategory = 'SD';
        }
        if (trackedTargetVoxels === 0) {
          nadir3dTargetDisappeared = true;
        }
        if (!hasMergedNtVol && trackedTargetVolumeMl < nadir3dTarget) {
          nadir3dTarget = trackedTargetVolumeMl;
          nadir3dTargetIdx = tIdx;
        }
      }

      // 3D Volumetric Equivalent (total target-label compartment volume)
      if (!baselineHasAnyVolume) {
        if (hasNewLesion || hasNonTargetPd) {
          volTotalCategory = 'PD';
        } else {
          volTotalCategory = 'NE';
        }
      } else {
        const vTot = frame.totalMaskVolumeMl;
        const maxAnyL = comps.reduce((m, e) => Math.max(m, e.morph.recistL), 0);
        pctChangeVolTotalBase =
          base3dTotalVol > 0 ? ((vTot - base3dTotalVol) / base3dTotalVol) * 100 : 0;
        pctChangeVolTotalNadir =
          nadir3dTotal > 0 ? ((vTot - nadir3dTotal) / nadir3dTotal) * 100 : vTot > 0 ? Infinity : 0;
        const totPd =
          (nadir3dTotal > 0 && (vTot - nadir3dTotal) / nadir3dTotal >= 0.4 - THRESH_EPS) ||
          (nadir3dTotalDisappeared && maxAnyL >= effMinMm - THRESH_EPS);
        if (totPd || hasNewLesion || hasNonTargetPd) {
          volTotalCategory = 'PD';
        } else if (allDiseaseCleared) {
          volTotalCategory = 'CR';
        } else if (base3dTotalVol > 0 && (vTot - base3dTotalVol) / base3dTotalVol <= -0.65 + THRESH_EPS) {
          volTotalCategory = 'PR';
        } else {
          volTotalCategory = 'SD';
        }
        if (frame.totalMaskVoxels === 0) {
          nadir3dTotalDisappeared = true;
        }
        if (vTot < nadir3dTotal) {
          nadir3dTotal = vTot;
          nadir3dTotalIdx = tIdx;
        }
      }
    }

    visitMetricsHistory.push({
      sum1dMm,
      sum2dMm2,
      trackedTargetVolumeMl,
      tracked2dVolumeMl,
      mergedNt1dIds: new Set(mergedNt1dIds),
      mergedNt2dIds: new Set(mergedNt2dIds),
      ntGroups: visitNtGroups,
    });

    visits.push({
      visitIndex: tIdx,
      day: timepointsDays[tIdx],
      totalComponentCount: comps.length,
      totalMaskVoxels: frame.totalMaskVoxels,
      totalMaskVolumeMl: frame.totalMaskVolumeMl,
      trackedTargetVoxels,
      trackedTargetVolumeMl,
      sum1dMm,
      sum2dMm2,
      pctChange1dBase,
      pctChange1dNadir,
      absChange1dNadir,
      pctChange2dBase,
      pctChange2dNadir,
      pctChangeVolTargetBase,
      pctChangeVolTargetNadir,
      pctChangeVolTotalBase,
      pctChangeVolTotalNadir,
      recistCategory,
      rano2dCategory,
      volTargetCategory,
      volTotalCategory,
      pdReason1d,
      pdReason2d,
      pdReasonVol,
      splitEventCount,
      singleSliceFragmentCount,
      coalesceEventCount,
      nonTargetCount,
      nonTargetVolumeMl,
      nonTargetProgression: {
        count: nonTargetProgressionEntries.length,
        items: nonTargetProgressionEntries,
      },
      newLesions: {
        count: newLesionEntries.length,
        totalVolumeMl: newLesionEntries.reduce((s, e) => s + e.volumeMl, 0),
        maxDiameterMm: newLesionEntries.reduce((m, e) => Math.max(m, e.recistL), 0),
        items: newLesionEntries,
      },
      perTarget,
    });
  }

  const recistCats = visits.map((v) => v.recistCategory);
  const rano2dCats = visits.map((v) => v.rano2dCategory);
  const volTargetCats = visits.map((v) => v.volTargetCategory);
  const volTotalCats = visits.map((v) => v.volTotalCategory);

  if (!baseline1dMeasurable) {
    const anyFollowupPd = recistCats.slice(1).includes('PD');
    warnings.push(
      anyFollowupPd
        ? `No baseline component reached the ${effMinMm.toFixed(1)} mm measurability threshold; follow-up visits without new measurable lesions or non-target progression are Not Evaluable (NE).`
        : `No baseline component reached the ${effMinMm.toFixed(1)} mm measurability threshold; target-lesion 1D/2D response categories are Not Evaluable (NE).`,
    );
  }

  return {
    settings: {
      minMeasurableMm,
      effectiveMinMeasurableMm: effMinMm,
      isClinicalThreshold,
      maxTargets,
    },
    baselineMeasurable: {
      recist1d: baseline1dMeasurable,
      rano2d: baseline2dMeasurable,
      rano3dOrthogonal: baseline3dMeasurable,
      anyVolume: baselineHasAnyVolume,
    },
    baselineTargets: baselineTargets.map((bt) => ({
      targetId: bt.id,
      voxelCount: bt.baselineComp.voxelCount,
      volumeMl: bt.baselineComp.volumeMl,
      centroidMm: bt.baselineComp.centroidMm,
      nSlices: bt.baselineMorph.nSlices,
      recistL: bt.baselineMorph.recistL,
      recistSlice: bt.baselineMorph.recistSlice,
      ranoL: bt.baselineMorph.ranoL,
      ranoW: bt.baselineMorph.ranoW,
      ranoProduct: bt.baselineMorph.ranoProduct,
      ranoSlice: bt.baselineMorph.ranoSlice,
      extents3dMm: bt.baselineMorph.extents3dMm,
      is1dMeasurable: bt.is1dMeasurable,
      is2dMeasurable: bt.is2dMeasurable,
      is3dMeasurable: bt.is3dMeasurable,
    })),
    baselineNonTargetCount: baselineNonTargets.length,
    summary: {
      recist1d: {
        bestResponseBeforePd: computeBestBeforePd(recistCats),
        finalResponse: recistCats[T - 1],
        nadirMm: baseline1dMeasurable ? nadir1d : null,
        nadirDay: baseline1dMeasurable ? timepointsDays[nadir1dIdx] : null,
      },
      rano2d: {
        bestResponseBeforePd: computeBestBeforePd(rano2dCats),
        finalResponse: rano2dCats[T - 1],
        nadirMm2: baseline2dMeasurable ? nadir2d : null,
        nadirDay: baseline2dMeasurable ? timepointsDays[nadir2dIdx] : null,
      },
      volumetricTarget: {
        bestResponseBeforePd: computeBestBeforePd(volTargetCats),
        finalResponse: volTargetCats[T - 1],
        nadirMl: baseline1dMeasurable ? nadir3dTarget : null,
        nadirDay: baseline1dMeasurable ? timepointsDays[nadir3dTargetIdx] : null,
      },
      volumetricTotal: {
        bestResponseBeforePd: computeBestBeforePd(volTotalCats),
        finalResponse: volTotalCats[T - 1],
        nadirMl: baselineHasAnyVolume ? nadir3dTotal : null,
        nadirDay: baselineHasAnyVolume ? timepointsDays[nadir3dTotalIdx] : null,
      },
    },
    visits,
    warnings,
    disclaimer:
      'Mask-only threshold-derived imaging categories (unconfirmed without clinical status, corticosteroid dose, or >=4-week confirmation scan). 1D thresholds follow RECIST 1.1 / RANO-BM (-30% / +20% & +5 mm); 2D and 3D thresholds follow RANO 2.0 glioma equivalents (-50% / +25% and -65% / +40%). 2D diameters measure physical voxel-center outer-envelope span (~1 in-plane voxel shorter than edge-to-edge).',
  };
}
