/**
 * Dedicated Web Worker for PhantomKit imaging, ANTs WASM rigid registration,
 * inverse-affine vial atlas propagation, nearest-neighbor contrast regridding,
 * and per-vial ROI statistics. Raw NIfTI volumes stay in this worker and never
 * cross into Pyodide.
 */
import { createRegistration, inflateNifti } from '@neurodesk/registration';
import {
  buildMriRigidArgs,
  buildPetMovingMask,
  buildPetRigidArgs,
  combineVialMasks,
  decodeNifti,
  extract3dVolume,
  extractVialStats,
  getPhantomSpec,
  getVialFormulations,
  gzipBytes,
  padSingleSliceVolume,
  regridLabelsNearest,
  writeUint8Nifti,
} from '@neurodesk/phantomkit';

let registrationPromise = null;
const assetCache = new Map();

function postLog(message, level = 'info') {
  self.postMessage({ type: 'log', message, level });
}

function postProgress(fraction, message) {
  self.postMessage({ type: 'progress', fraction, message });
}

async function loadRegistrationKernel(baseUrl) {
  if (!registrationPromise) {
    registrationPromise = (async () => {
      const moduleUrl = new URL('registration/syncro-registration.mjs', baseUrl).href;
      const wasmUrl = new URL('registration/syncro-registration.wasm', baseUrl).href;
      const [mod, wasmResp] = await Promise.all([import(/* @vite-ignore */ moduleUrl), fetch(wasmUrl)]);
      if (!wasmResp.ok) {
        throw new Error(`Could not load ANTs WebAssembly kernel (HTTP ${wasmResp.status}).`);
      }
      const wasmBinary = new Uint8Array(await wasmResp.arrayBuffer());
      return createRegistration({
        createModule: mod.default,
        wasmBinary,
        onLog: (line) => {
          if (/Stage|Level|Elapsed|Total elapsed|Error|Exception|mask/i.test(line)) {
            postLog(`[ANTs] ${line}`);
          }
        },
      });
    })();
  }
  return registrationPromise;
}

async function fetchPinnedBytes(url, label) {
  if (assetCache.has(url)) {
    return assetCache.get(url);
  }
  const resp = await fetch(url);
  if (!resp.ok) {
    throw new Error(`Failed to fetch ${label} (HTTP ${resp.status}).`);
  }
  const bytes = new Uint8Array(await resp.arrayBuffer());
  assetCache.set(url, bytes);
  return bytes;
}

async function fetchPhantomTemplateBundle(spec) {
  postProgress(0.1, `Downloading ${spec.id} phantom template and vial atlas…`);
  const templateBytes = await fetchPinnedBytes(spec.templateUrl, `${spec.id} template`);
  const maskBytes = spec.maskUrl ? await fetchPinnedBytes(spec.maskUrl, `${spec.id} foreground mask`) : null;

  // Fetch all pairwise-disjoint individual vial masks in bounded parallel batches.
  const entries = new Array(spec.vialAssets.length);
  let nextIdx = 0;
  let completed = 0;
  const workerCount = 6;
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < spec.vialAssets.length) {
        const idx = nextIdx;
        nextIdx += 1;
        const asset = spec.vialAssets[idx];
        const bytes = await fetchPinnedBytes(asset.url, `${spec.id} vial ${asset.vial}`);
        entries[idx] = { vial: asset.vial, bytes };
        completed += 1;
        postProgress(0.1 + 0.15 * (completed / spec.vialAssets.length), `Loaded ${completed}/${spec.vialAssets.length} ${spec.id} vial masks…`);
      }
    }),
  );

  const combined = await combineVialMasks(entries);
  postLog(`Combined ${spec.vialAssets.length} disjoint ${spec.id} vial masks (${combined.header.dims.slice(0, 3).join('×')}).`);
  return { templateBytes, maskBytes, combined };
}

self.onmessage = async (event) => {
  const { id, type, payload } = event.data || {};
  if (type !== 'run') {
    return;
  }

  try {
    const {
      baseUrl,
      phantomId,
      registrationMode,
      registrationPreset,
      petMaskThreshold,
      series,
      referenceIndex,
    } = payload;

    const spec = getPhantomSpec(phantomId);
    const formulations = getVialFormulations(spec.id);
    const bundle = await fetchPhantomTemplateBundle(spec);

    const refItem = series[referenceIndex] || series[0];
    if (!refItem) {
      throw new Error('No reference image provided.');
    }

    const refDecoded = await decodeNifti(refItem.bytes);
    const ref3dBytes = extract3dVolume(refDecoded, 0);
    const refPadded = padSingleSliceVolume(await decodeNifti(ref3dBytes));
    const movingForReg = refPadded.niftiBytes;
    if (refPadded.padded) {
      postLog(`Padded single-slice reference ${refItem.name} to 3 slices for 3D registration.`);
    }

    let warpedReferenceGz = null;
    let subjectVialAtlasDecoded;
    let subjectVialAtlasGz;
    let affineMatBytes = null;

    if (registrationMode === 'rigid') {
      postProgress(0.3, `Loading ANTs 2.6.2 WebAssembly kernel…`);
      const reg = await loadRegistrationKernel(baseUrl);
      const fixedNii = await inflateNifti(bundle.templateBytes);

      let regResult;
      if (spec.modality === 'pet') {
        postProgress(0.38, 'Building PET foreground mask and running masked rigid MI registration…');
        const petPrep = buildPetMovingMask(await decodeNifti(movingForReg), Number(petMaskThreshold) || 0.15);
        postLog(`PET moving foreground mask: ${petPrep.maskVoxels} voxels above ${(Number(petMaskThreshold) || 0.15) * 100}% of max (${petPrep.maxVal.toPrecision(4)}).`);
        const fixedMaskNii = await inflateNifti(bundle.maskBytes);
        const maskDir = `/pet-masks-${id}`;
        reg.FS.mkdirTree(maskDir);
        const fixedMaskPath = `${maskDir}/fixed_mask.nii`;
        const movingMaskPath = `${maskDir}/moving_mask.nii`;
        const normMovingPath = `${maskDir}/moving_norm.nii`;
        reg.FS.writeFile(fixedMaskPath, fixedMaskNii);
        reg.FS.writeFile(movingMaskPath, petPrep.maskNifti);
        reg.FS.writeFile(normMovingPath, petPrep.normalisedNifti);
        try {
          regResult = reg.registerWithArgs({
            fixed: fixedNii,
            moving: movingForReg,
            transformNames: ['0GenericAffine.mat'],
            buildArgs: (fixedPath, movingPath, prefix, outPath) =>
              buildPetRigidArgs({
                fixedPath,
                movingPath,
                normalisedMovingPath: normMovingPath,
                fixedMaskPath,
                movingMaskPath,
                prefix,
                outPath,
                preset: registrationPreset,
                seed: 42,
              }),
          });
        } finally {
          for (const p of [fixedMaskPath, movingMaskPath, normMovingPath]) {
            try { reg.FS.unlink(p); } catch { /* ignore */ }
          }
          try { reg.FS.rmdir(maskDir); } catch { /* ignore */ }
        }
      } else {
        postProgress(0.38, `Running ANTs rigid registration to ${spec.id} template…`);
        regResult = reg.registerWithArgs({
          fixed: fixedNii,
          moving: movingForReg,
          transformNames: ['0GenericAffine.mat'],
          buildArgs: (fixedPath, movingPath, prefix, outPath) =>
            buildMriRigidArgs({
              fixedPath,
              movingPath,
              prefix,
              outPath,
              preset: registrationPreset,
              seed: 42,
            }),
        });
      }

      affineMatBytes = regResult.transforms['0GenericAffine.mat'];
      if (!affineMatBytes || !affineMatBytes.length) {
        throw new Error('ANTs rigid registration did not produce 0GenericAffine.mat.');
      }
      warpedReferenceGz = await gzipBytes(regResult.warped);
      postLog(`Rigid registration complete (0GenericAffine.mat: ${affineMatBytes.length} bytes).`);

      postProgress(0.68, 'Propagating labeled vial atlas to scanner space (inverse affine)…');
      const warpedAtlasGz = reg.applyTransforms({
        fixed: ref3dBytes,
        moving: bundle.combined.niftiBytes,
        transforms: [{ name: '0GenericAffine.mat', bytes: affineMatBytes, invert: true }],
        interpolation: 'nearest',
        fill: 0,
      });
      subjectVialAtlasDecoded = await decodeNifti(warpedAtlasGz);
      // Normalize to crisp uint8 NIfTI with exact cal_max = vial count for NiiVue label colormap.
      const cleanLabels = new Uint8Array(subjectVialAtlasDecoded.data.length);
      for (let i = 0; i < cleanLabels.length; i += 1) {
        cleanLabels[i] = Math.max(0, Math.min(spec.vials.length, Math.round(subjectVialAtlasDecoded.data[i])));
      }
      subjectVialAtlasGz = await gzipBytes(writeUint8Nifti(subjectVialAtlasDecoded, cleanLabels, spec.vials.length));
      subjectVialAtlasDecoded = { ...subjectVialAtlasDecoded, data: Float32Array.from(cleanLabels) };
    } else {
      postProgress(0.55, 'Skipping registration; regridding template vial atlas onto reference grid…');
      const templateAtlasDecoded = await decodeNifti(bundle.combined.niftiBytes);
      const regridded = regridLabelsNearest(templateAtlasDecoded, refDecoded);
      subjectVialAtlasGz = await gzipBytes(writeUint8Nifti(refDecoded, regridded, spec.vials.length));
      subjectVialAtlasDecoded = {
        ...refDecoded,
        dims: [refDecoded.dims[0], refDecoded.dims[1], refDecoded.dims[2], 1],
        data: Float32Array.from(regridded),
      };
    }

    postProgress(0.76, `Extracting per-vial ROI statistics across ${series.length} series…`);
    const seriesStats = [];
    const coverageWarnings = [];
    for (let sIdx = 0; sIdx < series.length; sIdx += 1) {
      const item = series[sIdx];
      const decoded = sIdx === referenceIndex ? refDecoded : await decodeNifti(item.bytes);
      const labelsOnContrast = regridLabelsNearest(subjectVialAtlasDecoded, decoded);
      const nVols = Math.max(1, decoded.dims[3] || 1);
      for (let volIdx = 0; volIdx < nVols; volIdx += 1) {
        const rows = extractVialStats(decoded, labelsOnContrast, spec.vials, { volumeIndex: volIdx }).map((row) => ({
          ...row,
          formulation: formulations.get(row.vial.toUpperCase()) || '',
        }));
        seriesStats.push({
          id: item.id,
          name: item.name,
          role: item.role,
          ambiguous: Boolean(item.ambiguous),
          paramMs: item.paramMs,
          volumeIndex: volIdx,
          totalVolumes: nVols,
          rows,
        });
        if (sIdx === referenceIndex && volIdx === 0) {
          const nonNoise = rows.filter((r) => r.vial.toLowerCase() !== 'noise');
          const measured = nonNoise.filter((r) => r.count > 0);
          if (measured.length === 0) {
            throw new Error(
              `Zero ${spec.id} phantom vials overlapped the reference scan (${item.name}). Check the selected phantom model or enable rigid registration.`,
            );
          }
          const emptyVials = nonNoise.filter((r) => r.count === 0).map((r) => r.vial);
          if (emptyVials.length > 0) {
            coverageWarnings.push(
              `${emptyVials.length} vial(s) had zero overlap on ${item.name} (${emptyVials.join(', ')}); inspect the vial overlay in the viewer.`,
            );
          }
        }
      }
      postProgress(0.76 + 0.16 * ((sIdx + 1) / series.length), `Measured ${item.name}…`);
    }

    const transfers = [subjectVialAtlasGz.buffer];
    if (warpedReferenceGz) transfers.push(warpedReferenceGz.buffer);
    if (affineMatBytes) transfers.push(affineMatBytes.buffer);

    self.postMessage(
      {
        type: 'result',
        id,
        result: {
          phantom: spec.id,
          subjectVialAtlasGz,
          warpedReferenceGz,
          affineMatBytes,
          seriesStats,
          coverageWarnings,
        },
      },
      transfers,
    );
  } catch (error) {
    const message =
      typeof error === 'number'
        ? 'ANTs registration failed internally (WASM C++ exception). Check phantom selection, image dimensions, and overlap in the processing log.'
        : error?.message || String(error);
    self.postMessage({
      type: 'error',
      id,
      error: message,
    });
  }
};
