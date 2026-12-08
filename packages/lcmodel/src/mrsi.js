// Pure multi-voxel MRSI / CSI fitting orchestration and map aggregation.
// Zero third-party dependencies so it stays usable everywhere (browser, worker, Node).

import { basisFor, checkBasis, CUSTOM } from "./pipeline.js";
import { FILES, buildControl, parseCoord, parseTable, presentRows } from "./lcmodel-io.js";
import { computeErrorBudget } from "./error-budget.js";

export const MRSI_VOXEL_STATUS = Object.freeze({
  masked: "masked",
  fitted: "fitted",
  failed: "failed",
});

export function sanitizeMetaboliteSlug(name) {
  return String(name)
    .replace(/\+/g, "_plus_")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "") || "metabolite";
}

function medianAndIqr(values) {
  if (!values.length) return { median: null, iqr: null, count: 0 };
  const s = [...values].sort((a, b) => a - b);
  const q = (p) => {
    const pos = p * (s.length - 1);
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (pos - lo);
  };
  return {
    median: Number(q(0.5).toPrecision(5)),
    iqr: Number((q(0.75) - q(0.25)).toPrecision(5)),
    count: s.length,
  };
}

/**
 * Assemble 3D flat Float32Array maps (Fortran order: x + nx*(y + ny*z)) and
 * summary statistics across all fitted voxels in an MRSI grid.
 */
export function aggregateMrsiMaps(dims, voxels, mask) {
  const [nx, ny, nz] = dims;
  const total = nx * ny * nz;
  const statusMap = new Float32Array(total); // 0=masked, 1=fitted, 2=failed
  const snrMap = new Float32Array(total).fill(NaN);
  const fwhmMap = new Float32Array(total).fill(NaN);
  const shiftMap = new Float32Array(total).fill(NaN);
  const rawSnrMap = new Float32Array(total);
  const lipidMap = new Float32Array(total);
  for (let i = 0; i < total; i += 1) {
    rawSnrMap[i] = mask?.snr?.[i] ?? 0;
    lipidMap[i] = mask?.lipidRatio?.[i] ?? 0;
  }

  const metNames = new Set();
  const metMeta = new Map();
  let unit = "a.u.";
  let ratioTo = null;
  let waterScaled = false;
  let fittedCount = 0;
  let failedCount = 0;

  for (const v of voxels) {
    const idx = v.index;
    if (v.status === MRSI_VOXEL_STATUS.fitted && v.fit) {
      statusMap[idx] = 1;
      fittedCount += 1;
      unit = v.fit.unit ?? unit;
      ratioTo = v.fit.ratioTo ?? ratioTo;
      waterScaled = waterScaled || Boolean(v.fit.water);
      const s = v.fit.coord?.summary ?? {};
      if (Number.isFinite(s.snr)) snrMap[idx] = s.snr;
      if (Number.isFinite(s.fwhmPpm)) fwhmMap[idx] = s.fwhmPpm;
      if (Number.isFinite(s.shiftPpm)) shiftMap[idx] = s.shiftPpm;
      for (const r of v.fit.rows ?? []) {
        metNames.add(r.name);
        if (!metMeta.has(r.name)) metMeta.set(r.name, { combination: Boolean(r.combination) });
      }
    } else if (v.status === MRSI_VOXEL_STATUS.failed) {
      statusMap[idx] = 2;
      failedCount += 1;
    }
  }

  const orderedNames = [...metNames].sort((a, b) => {
    const ca = metMeta.get(a)?.combination ? 1 : 0;
    const cb = metMeta.get(b)?.combination ? 1 : 0;
    return (cb - ca) || a.localeCompare(b);
  });

  const maps = {};
  const metaboliteSummaries = [];
  for (const name of orderedNames) {
    const conc = new Float32Array(total).fill(NaN);
    const ratio = new Float32Array(total).fill(NaN);
    const sd = new Float32Array(total).fill(NaN);
    const totalSd = new Float32Array(total).fill(NaN);
    const goodConcs = [];
    const goodRatios = [];
    const goodSds = [];
    for (const v of voxels) {
      if (v.status !== MRSI_VOXEL_STATUS.fitted || !v.fit) continue;
      const row = v.fit.rows?.find((r) => r.name === name);
      if (!row) continue;
      conc[v.index] = row.concentration;
      sd[v.index] = row.sdPercent;
      if (row.ratio != null && Number.isFinite(row.ratio)) ratio[v.index] = row.ratio;
      const bud = v.fit.errorBudget?.metabolites?.find((m) => m.name === name);
      if (bud?.totalSdPercent != null) totalSd[v.index] = bud.totalSdPercent;
      if (row.sdPercent <= 20 && row.concentration > 0) {
        goodConcs.push(row.concentration);
        if (row.ratio != null && Number.isFinite(row.ratio)) goodRatios.push(row.ratio);
        goodSds.push(row.sdPercent);
      }
    }
    maps[name] = { concentration: conc, ratio, sdPercent: sd, totalSdPercent: totalSd };
    const concStats = medianAndIqr(goodConcs);
    const ratioStats = medianAndIqr(goodRatios);
    const sdStats = medianAndIqr(goodSds);
    metaboliteSummaries.push({
      name,
      slug: sanitizeMetaboliteSlug(name),
      combination: Boolean(metMeta.get(name)?.combination),
      reliableVoxels: goodConcs.length,
      medianConcentration: concStats.median,
      iqrConcentration: concStats.iqr,
      medianRatio: ratioStats.median,
      iqrRatio: ratioStats.iqr,
      medianSdPercent: sdStats.median,
    });
  }

  return {
    unit,
    ratioTo,
    waterScaled,
    fittedCount,
    failedCount,
    maskedCount: total - fittedCount - failedCount,
    metabolites: orderedNames,
    metaboliteSummaries,
    maps,
    qcMaps: {
      status: statusMap,
      snr: snrMap,
      fwhmPpm: fwhmMap,
      shiftPpm: shiftMap,
      rawSnr: rawSnrMap,
      lipidRatio: lipidMap,
    },
  };
}

/**
 * Fit one packed MRSI voxel using either cached QUEST or LCModel on the given
 * worker/engine handle.
 */
async function fitSingleMrsiVoxel(worker, packed, { method, basisJob, range, settings, generated, fdate }) {
  const water = settings.scaleWater && Boolean(packed.h2o);
  if (method === "quest") {
    const q = settings.quest ?? {};
    const request = {
      raw: packed.raw,
      h2o: water ? packed.h2o : null,
      hzpppm: packed.hzpppm,
      deltat: packed.deltat,
      ppmStart: range[0],
      ppmEnd: range[1],
      scaleWater: water,
      ecc: settings.ecc,
      background: q.background ?? "subtract",
      truncationMs: q.truncationMs ?? 25,
      removeWater: q.removeWater ?? true,
      maxShiftPpm: q.maxShiftPpm ?? 0.05,
      maxDampHz: q.maxDampHz ?? 5,
    };
    const out = typeof worker.fitTimeDomainPrepared === "function"
      ? await worker.fitTimeDomainPrepared(request)
      : await worker.fitTimeDomain({ basis: basisJob, request });
    if (out?.error) throw new Error(out.error);
    const rows = presentRows(out.rows ?? []);
    const fit = {
      method: "quest",
      coord: out.coord,
      rows,
      ratioTo: out.ratioTo || null,
      unit: out.unit ?? (water ? "mM" : "a.u."),
      water: Boolean(out.waterScaled),
      eccApplied: Boolean(out.parameters?.eddyCurrentCorrection),
      range: out.range ?? range,
      questParameters: out.parameters,
    };
    if (settings.errorBudget && settings.errorBudget !== "off") {
      fit.errorBudget = computeErrorBudget({
        rows,
        unit: fit.unit,
        ratioTo: fit.ratioTo,
        waterScaled: fit.water,
        fitMethod: "quest",
        ecc: fit.eccApplied,
        metabRaw: packed.raw,
        waterRaw: water ? packed.h2o : null,
        deltat: packed.deltat,
        tier: "analytic",
        preprocessingAvailable: false,
        preprocessingReason: "MRSI voxels arrive pre-averaged in image space.",
      });
    }
    return fit;
  }

  const control = buildControl({
    nunfil: packed.nunfil,
    deltat: packed.deltat,
    hzpppm: packed.hzpppm,
    teMs: packed.teMs,
    water,
    ecc: settings.ecc,
    ppmStart: range[0],
    ppmEnd: range[1],
    title: `MRSI (${packed.coords.join(",")})`,
    sptype: "",
    coEditedMM: false,
    lineBroadening: settings.lineBroadening ?? "widened",
    simulateMacromolecules: settings.simulateMacromolecules ?? true,
    baselineStiffness: settings.baselineStiffness ?? null,
  });
  const files = { [FILES.raw]: packed.raw };
  if (water) files[FILES.h2o] = packed.h2o;
  const out = await worker.fit({ control, files, basis: basisJob, fdate });
  if (out?.error) throw new Error(out.error);
  const parsed = parseCoord(out.outputs[FILES.coord] ?? "");
  const tableText = out.outputs[FILES.table] ?? "";
  const table = parseTable(tableText);
  const rows = presentRows(table.rows.length ? table.rows : parsed.rows);
  if (out.stdErrors || out.concentrations) {
    for (const r of rows) {
      if (out.stdErrors && Number.isFinite(out.stdErrors[r.name])) r.stdError = out.stdErrors[r.name];
      if (out.concentrations && Number.isFinite(out.concentrations[r.name])) r.concentrationExact = out.concentrations[r.name];
    }
  }
  const fit = {
    method: "lcmodel",
    coord: parsed,
    rows,
    ratioTo: table.ratioTo ?? parsed.ratioTo,
    unit: water ? "mM" : "a.u.",
    water,
    eccApplied: Boolean(water && settings.ecc),
    range,
  };
  if (settings.errorBudget && settings.errorBudget !== "off") {
    fit.errorBudget = computeErrorBudget({
      rows,
      unit: fit.unit,
      ratioTo: fit.ratioTo,
      waterScaled: fit.water,
      fitMethod: "lcmodel",
      ecc: fit.eccApplied,
      metabRaw: packed.raw,
      waterRaw: water ? packed.h2o : null,
      deltat: packed.deltat,
      tier: "analytic",
      preprocessingAvailable: false,
      preprocessingReason: "MRSI voxels arrive pre-averaged in image space.",
    });
  }
  return fit;
}

/**
 * Fit an entire loaded MRSI grid (selected voxels from auto-mask or explicit
 * voxel coordinates), using a parallel worker pool when `pool` is provided or
 * falling back to `engine` sequentially.
 */
export async function fitMrsiGrid(engine, {
  grid,
  gridIndex = 0,
  choice,
  range = [4.0, 0.2],
  settings,
  bases,
  mrsiOptions = {},
  pool = null,
  generated = new Date(),
  signal,
  onProgress = () => {},
  onVoxelDone = () => {},
  log = () => {},
}) {
  if (!grid) throw new Error("No MRSI grid is loaded.");
  const header = grid.header ?? {};
  const matchHeader = {
    hzpppm: header.hzpppm,
    teMs: header.teMs,
    tmMs: header.tmMs ?? null,
    sequence: header.family || header.sequence,
  };
  checkBasis(matchHeader, choice, bases);
  const basis = await basisFor(choice, bases);
  const method = settings.fitMethod ?? "quest";
  const fdate = generated.toString();

  signal?.throwIfAborted();
  onProgress(0.02, "Computing MRSI voxel mask…");
  const prepared = await engine.prepareMrsi(gridIndex, {
    spatialHamming: Boolean(mrsiOptions.spatialHamming),
    useVoi: mrsiOptions.useVoi !== false,
    snrThreshold: mrsiOptions.snrThreshold > 0 ? mrsiOptions.snrThreshold : null,
    excludeLipids: Boolean(mrsiOptions.excludeLipids),
    maxLipidRatio: mrsiOptions.maxLipidRatio > 0 ? mrsiOptions.maxLipidRatio : 5.0,
  });
  const mask = prepared.mask;
  const dims = prepared.dims ?? grid.dims;
  const [nx, ny, nz] = dims;
  const total = nx * ny * nz;

  // Determine ordered list of voxel coordinates to fit.
  let targets = [];
  if (Array.isArray(mrsiOptions.voxels) && mrsiOptions.voxels.length) {
    for (const [x, y, z] of mrsiOptions.voxels) {
      if (x >= 0 && x < nx && y >= 0 && y < ny && z >= 0 && z < nz) {
        targets.push([x, y, z, x + nx * (y + ny * z)]);
      }
    }
  } else {
    for (let z = 0; z < nz; z += 1) {
      for (let y = 0; y < ny; y += 1) {
        for (let x = 0; x < nx; x += 1) {
          const idx = x + nx * (y + ny * z);
          if (mask.selected[idx]) targets.push([x, y, z, idx]);
        }
      }
    }
  }
  if (!targets.length) {
    throw new Error("The MRSI mask selected zero voxels; lower the SNR threshold or disable lipid exclusion.");
  }

  log(
    `MRSI ${grid.name}: ${nx}×${ny}×${nz} grid, fitting ${targets.length} of ${total} voxels with ${method === "quest" ? "QUEST" : "LCModel"} (${basis.info.id})`
      + (prepared.hammingApplied ? ", spatial Hamming enabled" : ""),
  );

  // Pack only the first target upfront to initialize the cached QUEST basis,
  // then pack every remaining voxel lazily inside the worker loop so large 3D
  // grids stay strictly bounded in memory.
  const firstTarget = targets[0];
  const firstPacked = await engine.packMrsiVoxel(gridIndex, firstTarget[0], firstTarget[1], firstTarget[2], { includeSpectrum: false });
  if (firstPacked?.error) throw new Error(firstPacked.error);

  const workers = Array.isArray(pool) && pool.length ? pool.slice() : [engine];
  const questInitPayload = method === "quest"
    ? {
        basis: basis.job,
        request: {
          nunfil: firstPacked.nunfil,
          deltat: firstPacked.deltat,
          hzpppm: firstPacked.hzpppm,
          ppmStart: range[0],
          ppmEnd: range[1],
          background: settings.quest?.background ?? "subtract",
          truncationMs: settings.quest?.truncationMs ?? 25,
        },
      }
    : null;
  if (questInitPayload) {
    onProgress(0.06, "Preparing QUEST basis for MRSI grid…");
    await Promise.all(workers.map(async (w) => {
      if (typeof w.initQuestBasis === "function") {
        const res = await w.initQuestBasis(questInitPayload);
        if (res?.error) throw new Error(res.error);
      }
    }));
  }

  // Build voxel records array indexed by Fortran voxel index 0..total-1.
  const voxels = new Array(total);
  for (let idx = 0; idx < total; idx += 1) {
    const x = idx % nx;
    const y = Math.floor(idx / nx) % ny;
    const z = Math.floor(idx / (nx * ny));
    voxels[idx] = {
      index: idx,
      coords: [x, y, z],
      status: MRSI_VOXEL_STATUS.masked,
      maskReason: mask.reasons?.[idx] ?? "masked",
      rawSnr: mask.snr?.[idx] ?? 0,
      lipidRatio: mask.lipidRatio?.[idx] ?? 0,
      inVoi: Boolean(mask.inVoi?.[idx]),
      centerMm: null,
      fit: null,
      error: null,
    };
  }

  // Serialize lazy packing on the primary engine so concurrent pool workers
  // never race on the primary WASM session.
  let packChain = Promise.resolve();
  const packVoxelLazy = (jobIdx) => {
    if (jobIdx === 0) return Promise.resolve(firstPacked);
    const [x, y, z] = targets[jobIdx];
    const next = packChain.then(() => engine.packMrsiVoxel(gridIndex, x, y, z, { includeSpectrum: false }));
    packChain = next.catch(() => {});
    return next;
  };

  const isWasmTrap = (err) => Boolean(err?.trap) || /unreachable|memory access out of bounds|RuntimeError/i.test(err?.message ?? "");
  const expectedWater = Boolean(settings.scaleWater && grid.waterMode === "grid");
  const keepAllCoords = targets.length <= 256;

  // Dynamic queue allows re-queuing a job once if a worker dies from a WASM trap.
  const queue = targets.map((_, i) => ({ jobIdx: i, retried: false }));
  let completed = 0;
  const totalJobs = targets.length;
  let activeWorkers = workers.length;

  const runWorker = async (worker) => {
    while (queue.length > 0) {
      signal?.throwIfAborted();
      const job = queue.shift();
      if (!job) break;
      const [x, y, z, targetIdx] = targets[job.jobIdx];
      const vox = voxels[targetIdx];
      let packed;
      try {
        packed = await packVoxelLazy(job.jobIdx);
        if (packed?.error) throw new Error(packed.error);
      } catch (err) {
        if (err?.name === "AbortError") throw err;
        vox.status = MRSI_VOXEL_STATUS.failed;
        vox.error = err?.message ?? String(err);
        completed += 1;
        onVoxelDone(vox, completed, totalJobs);
        onProgress(0.08 + 0.90 * (completed / totalJobs), `Fitting MRSI voxels (${completed} of ${totalJobs})…`);
        continue;
      }
      vox.centerMm = packed.centerMm;
      vox.voxelAffine = packed.voxelAffine;
      try {
        const fit = await fitSingleMrsiVoxel(worker, packed, {
          method,
          basisJob: basis.job,
          range,
          settings,
          generated,
          fdate,
        });
        // Enforce one consistent scale across water-scaled MRSI maps: never mix
        // an unscaled a.u. fallback voxel into an mM concentration map.
        if (expectedWater && !fit.water) {
          throw new Error("Water reference signal was unavailable or zero in this voxel; excluded from mM concentration map.");
        }
        if (!keepAllCoords && fit.coord) {
          fit.coord = {
            summary: fit.coord.summary,
            diagnostics: fit.coord.diagnostics,
          };
        }
        vox.status = MRSI_VOXEL_STATUS.fitted;
        vox.fit = fit;
        completed += 1;
        onVoxelDone(vox, completed, totalJobs);
        onProgress(
          0.08 + 0.90 * (completed / totalJobs),
          `Fitting MRSI voxels (${completed} of ${totalJobs})…`,
        );
      } catch (err) {
        if (err?.name === "AbortError") throw err;
        if (isWasmTrap(err)) {
          // Retire poisoned worker immediately so it cannot consume the remaining queue.
          activeWorkers -= 1;
          try { worker.terminate?.(); } catch (termErr) {
            log(`Worker cleanup error: ${termErr?.message ?? termErr}`, "warning");
          }
          if (!job.retried && activeWorkers > 0) {
            queue.push({ jobIdx: job.jobIdx, retried: true });
          } else {
            vox.status = MRSI_VOXEL_STATUS.failed;
            vox.error = err?.message ?? String(err);
            completed += 1;
            onVoxelDone(vox, completed, totalJobs);
          }
          log(`MRSI worker retired after WebAssembly trap on voxel (${x},${y},${z}): ${err?.message ?? err}`, "warning");
          return;
        }
        vox.status = MRSI_VOXEL_STATUS.failed;
        vox.error = err?.message ?? String(err);
        completed += 1;
        onVoxelDone(vox, completed, totalJobs);
        onProgress(
          0.08 + 0.90 * (completed / totalJobs),
          `Fitting MRSI voxels (${completed} of ${totalJobs})…`,
        );
      }
    }
  };

  await Promise.all(workers.map((w) => runWorker(w)));
  signal?.throwIfAborted();

  // If all pool workers died before the queue emptied, mark remaining targets failed.
  while (queue.length > 0) {
    const job = queue.shift();
    const vox = voxels[targets[job.jobIdx][3]];
    vox.status = MRSI_VOXEL_STATUS.failed;
    vox.error = "No healthy MRSI worker remained after WebAssembly trap.";
  }

  const summary = aggregateMrsiMaps(dims, voxels, mask);
  if (summary.fittedCount === 0) {
    const firstErr = voxels.find((v) => v.error)?.error ?? "unknown error";
    throw new Error(`All ${targets.length} selected MRSI voxels failed to fit (${firstErr}).`);
  }
  // Pick a representative high-SNR fitted voxel for initial inspection and report.
  const representative = voxels
    .filter((v) => v.status === MRSI_VOXEL_STATUS.fitted)
    .sort((a, b) => (b.fit?.coord?.summary?.snr ?? b.rawSnr ?? 0) - (a.fit?.coord?.summary?.snr ?? a.rawSnr ?? 0))[0] ?? null;

  // If heavy COORD curves were dropped for a large grid, refit the single
  // representative voxel once so the HTML report still has its full fit plot.
  if (representative && !representative.fit?.coord?.ppm?.length) {
    try {
      const [rx, ry, rz] = representative.coords;
      const repPacked = await engine.packMrsiVoxel(gridIndex, rx, ry, rz, { includeSpectrum: false });
      const repFit = await fitSingleMrsiVoxel(engine, repPacked, {
        method,
        basisJob: basis.job,
        range,
        settings,
        generated,
        fdate,
      });
      representative.fit.coord = repFit.coord;
    } catch (repErr) {
      log(`Representative voxel refit skipped: ${repErr?.message ?? repErr}`, "warning");
    }
  }

  log(
    `MRSI ${grid.name}: fitted ${summary.fittedCount}/${targets.length} voxels`
      + (summary.failedCount ? ` (${summary.failedCount} failed)` : "")
      + (representative ? `; best voxel (${representative.coords.join(",")}) SNR ${representative.fit.coord.summary.snr ?? "—"}` : ""),
  );

  return {
    kind: "mrsi",
    name: grid.name,
    path: grid.path ?? grid.name,
    format: grid.format,
    dims,
    header: grid.header,
    geometry: grid.geometry,
    hammingApplied: prepared.hammingApplied,
    mask,
    method,
    basis: basis.info,
    range,
    generated,
    voxels,
    representativeIndex: representative?.index ?? null,
    ...summary,
  };
}
