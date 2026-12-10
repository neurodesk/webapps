// Sequential batch execution, per-job error isolation, cancellation/resume, streaming ZIP
// assembly, and optional File System Access folder output sink for SamSrf.
import { Zip, ZipDeflate, unzipSync, zipSync } from "fflate";
import { buildSeedMatrix, fineParamNames, modelFileName, PROVENANCE_FORMAT } from "@neurodesk/samsrf";
import { isSubjectHrf, isVertexHrf } from "@neurodesk/samsrf/inputs";
import { sha256 } from "@neurodesk/webapp-components/file-io/hash";

export const BATCH_SUMMARY_FILE = "batch_summary.json";

/** Rejects any output filename that contains path separators, null bytes, or traversal segments. */
export function assertSafeOutputFilename(name) {
  if (typeof name !== "string" || !name || name === "." || name === ".." || /[\\/\0]/.test(name) || name.startsWith(".")) {
    throw new Error(`Unsafe output filename "${name}"; remove path separators from model.Name.`);
  }
  return name;
}

/** Structured JSON summary written alongside batch outputs (and inside batch ZIPs). */
export function buildBatchSummary({
  appVersion,
  analysis,
  model,
  normalise,
  average,
  sessionMode,
  runFilter,
  jobs,
  startedAt,
  finishedAt,
  cancelled = false,
}) {
  return {
    schemaVersion: 1,
    app: "samsrf",
    version: appVersion,
    analysis,
    model: structuredClone(model),
    options: {
      normalise: Boolean(normalise),
      combine: average ? "average" : "concatenate",
      sessionMode: sessionMode ?? "per-session",
      runFilter: runFilter ?? "",
    },
    startedAt,
    finishedAt,
    cancelled: Boolean(cancelled),
    counts: {
      total: jobs.length,
      completed: jobs.filter((job) => job.status === "done" || job.status === "saved").length,
      failed: jobs.filter((job) => job.status === "failed").length,
      cancelled: jobs.filter((job) => job.status === "cancelled").length,
      blocked: jobs.filter((job) => job.status === "blocked").length,
      queued: jobs.filter((job) => job.status === "queued").length,
    },
    jobs: jobs.map((job) => ({
      id: job.id,
      participant: job.participant,
      sessions: [...(job.sessions ?? [])],
      origin: job.origin,
      status: job.status,
      seconds: job.seconds ?? null,
      outName: job.outName ?? null,
      error: job.error ?? (job.problems?.length ? job.problems.join("; ") : null),
      runConfig: job.runConfig ? structuredClone(job.runConfig) : null,
      inputPaths: job.inputPaths ?? {},
      sources: job.sources ?? {},
      renamed: job.renamed ?? [],
      outputs: job.outputs ?? [],
      losslessSha256: job.losslessSha256 ?? null,
    })),
  };
}

function makeFile(bytes, name) {
  const type = name.endsWith(".json") ? "application/json" : "application/octet-stream";
  if (typeof File === "function") return new File([bytes], name, { type });
  return {
    name,
    size: bytes.byteLength,
    type,
    async arrayBuffer() {
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
    async text() {
      return new TextDecoder().decode(bytes);
    },
  };
}

function validateOutputFiles(files) {
  const seen = new Set();
  for (const file of files) {
    assertSafeOutputFilename(file.name);
    if (seen.has(file.name)) throw new Error(`Duplicate output filename "${file.name}".`);
    seen.add(file.name);
  }
}

/**
 * In-memory compressed-per-job sink (works in every browser). Stores one compressed ZIP Blob per
 * finished job and assembles the combined `<jobId>/<file>` + `batch_summary.json` archive
 * incrementally with no nested ZIPs.
 */
export function createZipSink() {
  return {
    kind: "zip",
    async inspectSavedJob() {
      return null;
    },
    async saveJob(job, files) {
      validateOutputFiles(files);
      const entries = {};
      for (const file of files) {
        entries[file.name] = new Uint8Array(await file.arrayBuffer());
      }
      const compressed = zipSync(entries, { level: 6 });
      const blob = new Blob([compressed], { type: "application/zip" });
      return {
        status: "done",
        artifact: { kind: "zip", blob, fileNames: files.map((file) => file.name) },
      };
    },
    async readJobFiles(job) {
      if (job.artifact?.kind !== "zip" || !job.artifact.blob) {
        throw new Error(`No saved files available for ${job.id}.`);
      }
      const bytes = new Uint8Array(await job.artifact.blob.arrayBuffer());
      const extracted = unzipSync(bytes);
      const allowed = job.artifact.fileNames ? new Set(job.artifact.fileNames) : null;
      return Object.entries(extracted)
        .filter(([name]) => !allowed || allowed.has(name))
        .map(([name, data]) => makeFile(data, assertSafeOutputFilename(name)));
    },
    async writeSummary() {
      // Summary is generated dynamically from the exported jobs when assembling the batch ZIP.
    },
  };
}

function normalizeInputRecordList(records) {
  if (!Array.isArray(records)) return null;
  return records
    .map((item) => {
      if (!item || typeof item !== "object" || typeof item.role !== "string" || typeof item.name !== "string") return null;
      const bytes = Number.isFinite(item.bytes) ? item.bytes : null;
      return `${item.role}\0${item.name}\0${bytes ?? ""}`;
    })
    .sort();
}

function sameInputRecords(provInputs, expectedInputs) {
  const actual = normalizeInputRecordList(provInputs);
  const expected = normalizeInputRecordList(expectedInputs);
  if (!actual || !expected || actual.length !== expected.length) return false;
  return actual.every((item, i) => item !== null && item === expected[i]);
}

/** Builds the expected `{ role, name, bytes }` provenance input list for a batch job. */
export function expectedJobInputRecords(jobInputs, analysis, jobModel) {
  if (!jobInputs) return [];
  const records = [];
  const addFile = (role, file) => {
    if (!file) return;
    records.push({ role, name: file.name, bytes: Number.isFinite(file.size) ? file.size : null });
  };
  for (const run of jobInputs.runs ?? []) addFile("run", run);
  for (const run of jobInputs.partner?.runs ?? []) addFile("run", run);
  addFile("roi", jobInputs.roi);
  if (jobInputs.partner?.runs?.length) addFile("roi", jobInputs.partner?.roi);
  if (analysis === "cf") {
    addFile("seed", jobInputs.seed);
    addFile("template", jobInputs.template);
    addFile("area", jobInputs.surfaces?.area);
    if (Number(jobModel?.Smoothing) > 0) addFile("white", jobInputs.surfaces?.white);
  } else {
    addFile("apertures", jobInputs.apertures);
    if (isVertexHrf(jobModel?.Hrf) && jobInputs.vertexHrf) {
      records.push({
        role: "vertexHrf",
        name: jobInputs.vertexHrf.label,
        bytes: jobInputs.vertexHrf.data?.byteLength ?? null,
      });
    } else if (isSubjectHrf(jobModel?.Hrf) && jobInputs.subjectHrf) {
      addFile("subjectHrf", jobInputs.subjectHrf);
    }
    if (analysis === "prf" && (jobInputs.seedSource || jobInputs.seedExtraMaps?.size)) {
      let seedBytes = null;
      if (jobInputs.seedSource?.maps || jobInputs.seedExtraMaps?.size) {
        try {
          seedBytes = buildSeedMatrix(jobModel, jobInputs.seedSource, jobInputs.seedMapping, {
            extraMaps: jobInputs.seedExtraMaps,
          }).data.byteLength;
        } catch {
          seedBytes = null;
        }
      }
      if (seedBytes === null) {
        const vertices = jobInputs.seedSource?.vertices ?? [...(jobInputs.seedExtraMaps?.values() ?? [])][0]?.vertices ?? null;
        const rows = (fineParamNames(jobModel)?.base?.length ?? 0) + 1;
        seedBytes = Number.isInteger(vertices) && vertices > 0 ? rows * vertices * 8 : null;
      }
      records.push({
        role: "seedMap",
        name: jobInputs.seedSource?.label ?? "seed_fine_fit",
        bytes: seedBytes,
      });
    }
  }
  return records;
}

/**
 * File System Access API sink (Chromium desktop). Streams each finished job directly to
 * `<dirHandle>/<jobId>/<file>`, writes `batch_summary.json` after each job, and releases
 * in-memory blobs immediately. Resumes safely only when `<jobId>/*_provenance.json` matches
 * the current analysis/model/options/inputs AND every manifest output file exists.
 */
export function createFolderSink(rootDirHandle) {
  const wrapSinkError = (action, error) => {
    const wrapped = new Error(`Could not ${action}: ${error.message}`, { cause: error });
    wrapped.fatalSinkError = true;
    return wrapped;
  };
  return {
    kind: "directory",
    handle: rootDirHandle,
    async inspectSavedJob(job, expectedSpec = null) {
      try {
        const sub = await rootDirHandle.getDirectoryHandle(job.id);
        const existingFiles = new Map();
        const provenanceNames = [];
        for await (const [name, entry] of sub.entries()) {
          if (entry.kind !== "file") continue;
          existingFiles.set(name, entry);
          if (/_provenance\.json$/i.test(name)) provenanceNames.push(name);
        }
        for (const provName of provenanceNames) {
          let prov;
          try {
            const file = await existingFiles.get(provName).getFile();
            prov = JSON.parse(await file.text());
          } catch {
            continue;
          }
          if (!prov || typeof prov !== "object") continue;
          if (prov.format !== PROVENANCE_FORMAT) continue;
          if (typeof prov.prefix !== "string" || !prov.prefix) continue;
          if (!Array.isArray(prov.outputs) || !prov.outputs.length) continue;
          if (typeof prov.lossless?.file !== "string" || !prov.lossless.file) continue;

          if (expectedSpec) {
            if (prov.analysis !== expectedSpec.analysis) continue;
            if (!expectedSpec.jobModel || JSON.stringify(prov.model) !== JSON.stringify(expectedSpec.jobModel)) continue;
            const expectedCombine = expectedSpec.average ? "average" : "concatenate";
            const expectedNormalise = expectedSpec.normalise ? "zscore" : "none";
            if (prov.options?.combine !== expectedCombine) continue;
            if (prov.options?.normalise !== expectedNormalise) continue;
            if (Array.isArray(expectedSpec.inputRecords)) {
              if (!sameInputRecords(prov.inputs, expectedSpec.inputRecords)) continue;
            }
            if (expectedSpec.seedFineFit !== undefined) {
              const expectedSeed = expectedSpec.seedFineFit;
              if (expectedSeed === null) {
                if (prov.seedFineFit) continue;
              } else {
                if (!prov.seedFineFit) continue;
                if ((prov.seedFineFit.source ?? null) !== (expectedSeed.source ?? null)) continue;
                if (JSON.stringify(prov.seedFineFit.mapping ?? null) !== JSON.stringify(expectedSeed.mapping ?? null)) continue;
              }
            }
          }

          const modelName = modelFileName(prov.prefix);
          const manifestFiles = [...new Set([...prov.outputs, prov.lossless.file, modelName, provName])];
          let allValidAndPresent = true;
          for (const fname of manifestFiles) {
            try {
              assertSafeOutputFilename(fname);
            } catch {
              allValidAndPresent = false;
              break;
            }
            if (!existingFiles.has(fname)) {
              allValidAndPresent = false;
              break;
            }
          }
          if (!allValidAndPresent) continue;

          if (typeof prov.lossless?.sha256 === "string" && prov.lossless.sha256 && globalThis.crypto?.subtle) {
            try {
              const losslessFile = await existingFiles.get(prov.lossless.file).getFile();
              const actualDigest = await sha256(new Uint8Array(await losslessFile.arrayBuffer()));
              if (actualDigest !== prov.lossless.sha256) continue;
            } catch {
              continue;
            }
          }

          return {
            dirHandle: sub,
            fileNames: manifestFiles,
            outName: prov.prefix,
            losslessSha256: prov.lossless?.sha256 ?? null,
            seconds: typeof prov.wallTimeSeconds === "number" ? prov.wallTimeSeconds : null,
            runConfig: {
              analysis: prov.analysis ?? expectedSpec?.analysis ?? null,
              model: prov.model ?? null,
              normalise: prov.options?.normalise ? prov.options.normalise !== "none" : null,
              average: prov.options?.combine ? prov.options.combine === "average" : null,
            },
          };
        }
        return null;
      } catch {
        return null;
      }
    },
    async saveJob(job, files) {
      validateOutputFiles(files);
      try {
        const sub = await rootDirHandle.getDirectoryHandle(job.id, { create: true });
        // Invalidate any prior provenance commit markers BEFORE overwriting any map/lossless files
        // so an interrupted overwrite can never be resumed as a complete, mixed-run output.
        const priorProvenance = [];
        for await (const [name, entry] of sub.entries()) {
          if (entry.kind === "file" && /_provenance\.json$/i.test(name)) priorProvenance.push(name);
        }
        for (const name of priorProvenance) {
          if (typeof sub.removeEntry === "function") {
            await sub.removeEntry(name);
          } else {
            const handle = await sub.getFileHandle(name, { create: true });
            const writable = await handle.createWritable();
            try {
              await writable.write(new Uint8Array(0));
              await writable.close();
            } catch (writeErr) {
              await writable.abort?.().catch(() => {});
              throw writeErr;
            }
          }
        }
        // Write all map, lossless, and model files first, and commit *_provenance.json last.
        const orderedFiles = [
          ...files.filter((file) => !/_provenance\.json$/i.test(file.name)),
          ...files.filter((file) => /_provenance\.json$/i.test(file.name)),
        ];
        for (const file of orderedFiles) {
          const handle = await sub.getFileHandle(file.name, { create: true });
          const writable = await handle.createWritable();
          try {
            const bytes = new Uint8Array(await file.arrayBuffer());
            await writable.write(bytes);
            await writable.close();
          } catch (writeErr) {
            await writable.abort?.().catch(() => {});
            throw writeErr;
          }
        }
        return {
          status: "saved",
          artifact: { kind: "directory", dirHandle: sub, fileNames: files.map((file) => file.name) },
        };
      } catch (error) {
        throw wrapSinkError(`write ${job.id} outputs`, error);
      }
    },
    async readJobFiles(job) {
      const fileNames = job.artifact?.fileNames;
      if (!Array.isArray(fileNames) || !fileNames.length) {
        throw new Error(`No validated output manifest available for ${job.id}.`);
      }
      const sub = job.artifact?.dirHandle ?? await rootDirHandle.getDirectoryHandle(job.id);
      const out = [];
      for (const name of fileNames) {
        assertSafeOutputFilename(name);
        const handle = await sub.getFileHandle(name);
        out.push(await handle.getFile());
      }
      return out;
    },
    async writeSummary(summaryText) {
      try {
        const handle = await rootDirHandle.getFileHandle(BATCH_SUMMARY_FILE, { create: true });
        const writable = await handle.createWritable();
        try {
          await writable.write(new TextEncoder().encode(summaryText));
          await writable.close();
        } catch (writeErr) {
          await writable.abort?.().catch(() => {});
          throw writeErr;
        }
      } catch (error) {
        throw wrapSinkError(`write ${BATCH_SUMMARY_FILE}`, error);
      }
    },
  };
}

/**
 * Incrementally streams a combined `<jobId>/<file>` + `batch_summary.json` ZIP Blob (no nested ZIPs),
 * validating every output filename and decompressing one completed job at a time.
 */
export async function assembleBatchZip(jobs, summaryText, readJobFiles) {
  const chunks = [];
  let streamError = null;
  const zip = new Zip((err, data) => {
    if (err) streamError = err;
    else if (data?.length) chunks.push(data);
  });

  const addEntry = (path, bytes) => {
    const entry = new ZipDeflate(path, { level: 6 });
    zip.add(entry);
    entry.push(bytes, true);
    if (streamError) throw streamError;
  };

  addEntry(BATCH_SUMMARY_FILE, new TextEncoder().encode(summaryText));

  for (const job of jobs) {
    if (job.status !== "done" && job.status !== "saved") continue;
    assertSafeOutputFilename(job.id);
    const files = await readJobFiles(job);
    for (const file of files) {
      assertSafeOutputFilename(file.name);
      const bytes = new Uint8Array(await file.arrayBuffer());
      addEntry(`${job.id}/${file.name}`, bytes);
    }
  }

  zip.end();
  if (streamError) throw streamError;
  return new Blob(chunks, { type: "application/zip" });
}

/**
 * Runs eligible batch jobs sequentially (`queued`, `cancelled`, or `failed`), isolating per-job
 * scientific failures, propagating AbortError cancellation cleanly, and writing summaries.
 */
export async function runBatch(jobs, {
  runJob,
  expectedSpecForJob = null,
  sink = createZipSink(),
  signal = null,
  onProgress = null,
  onJob = null,
  onLog = null,
  summaryMeta = {},
} = {}) {
  const startedAt = new Date().toISOString();
  const runnable = jobs.filter((job) => job.status === "queued" || job.status === "cancelled" || job.status === "failed");
  const total = runnable.length;
  let completedInRun = 0;
  let cancelled = false;
  let fatalError = null;

  const persistSummary = async (isCancelled = false) => {
    const summary = buildBatchSummary({
      ...summaryMeta,
      jobs,
      startedAt,
      finishedAt: new Date().toISOString(),
      cancelled: isCancelled,
    });
    const text = `${JSON.stringify(summary, null, 2)}\n`;
    await sink.writeSummary(text);
    return { summary, text };
  };

  for (let idx = 0; idx < runnable.length; idx += 1) {
    if (signal?.aborted) {
      cancelled = true;
      break;
    }
    const job = runnable[idx];
    const indexLabel = `${job.id} (${idx + 1} of ${total})`;

    // Resume-safe skip ONLY when existing destination provenance matches analysis/model/options/inputs
    // AND every manifest output file is present.
    const expectedSpec = expectedSpecForJob
      ? expectedSpecForJob(job)
      : {
        analysis: summaryMeta.analysis,
        jobModel: summaryMeta.model,
        normalise: summaryMeta.normalise,
        average: summaryMeta.average,
        inputRecords: expectedJobInputRecords(job.inputs, summaryMeta.analysis, summaryMeta.model),
      };
    const verifiedSaved = await sink.inspectSavedJob?.(job, expectedSpec);
    if (verifiedSaved) {
      job.status = "saved";
      job.artifact = { kind: "directory", dirHandle: verifiedSaved.dirHandle, fileNames: verifiedSaved.fileNames };
      job.outName = verifiedSaved.outName;
      job.outputs = [...verifiedSaved.fileNames];
      job.losslessSha256 = verifiedSaved.losslessSha256;
      job.seconds = verifiedSaved.seconds;
      job.runConfig = verifiedSaved.runConfig;
      job.error = null;
      completedInRun += 1;
      onLog?.(`Batch: skipped ${job.id} (verified existing outputs in destination folder)`, "info");
      onJob?.(job);
      onProgress?.(completedInRun / Math.max(1, total), `${indexLabel} · already saved`);
      continue;
    }

    job.status = "running";
    job.error = null;
    onJob?.(job);
    onProgress?.(completedInRun / Math.max(1, total), `${indexLabel} · starting…`);

    let jobSucceeded = false;
    try {
      const result = await runJob(job, {
        signal,
        onProgress: (fraction, message) => {
          const overall = (completedInRun + Math.max(0, Math.min(1, fraction))) / Math.max(1, total);
          onProgress?.(overall, `${indexLabel} · ${message}`);
        },
        onLog: (line) => onLog?.(`[${job.id}] ${line}`, "info"),
      });
      if (signal?.aborted) {
        job.status = "cancelled";
        job.error = null;
        cancelled = true;
        onJob?.(job);
        break;
      }
      const saved = await sink.saveJob(job, result.files);
      job.status = saved.status;
      job.artifact = saved.artifact;
      job.seconds = result.seconds ?? null;
      job.outName = result.outName ?? null;
      job.outputs = result.files.map((file) => file.name);
      job.losslessSha256 = result.lossless?.sha256 ?? null;
      job.runConfig = {
        analysis: summaryMeta.analysis ?? null,
        model: result.model ? structuredClone(result.model) : (summaryMeta.model ? structuredClone(summaryMeta.model) : null),
        normalise: Boolean(summaryMeta.normalise),
        average: Boolean(summaryMeta.average),
      };
      job.error = null;
      completedInRun += 1;
      jobSucceeded = true;
      onJob?.(job);
      onProgress?.(completedInRun / Math.max(1, total), `${indexLabel} · ${saved.status}`);
    } catch (error) {
      if (error?.name === "AbortError" || signal?.aborted) {
        job.status = "cancelled";
        job.error = null;
        cancelled = true;
        onJob?.(job);
        break;
      }
      job.status = "failed";
      job.error = error?.message || String(error);
      onLog?.(`[${job.id}] Failed: ${job.error}`, "error");
      onJob?.(job);
      if (error?.fatalSinkError) {
        fatalError = error;
        break;
      }
      completedInRun += 1;
      onProgress?.(completedInRun / Math.max(1, total), `${indexLabel} · failed`);
    }

    // Reconcile cancellation if the user cancelled during the final save write (preserving saved artifact).
    if (jobSucceeded && signal?.aborted) {
      cancelled = true;
    }

    // Persist summary outside the job try/catch so a summary write failure never marks an already-saved job failed.
    try {
      await persistSummary(cancelled);
    } catch (summaryErr) {
      if (summaryErr?.fatalSinkError) {
        fatalError = summaryErr;
        break;
      }
    }
    if (cancelled) break;
  }

  let finalSummary = null;
  try {
    finalSummary = await persistSummary(cancelled);
  } catch (error) {
    if (!fatalError) fatalError = error;
  }
  return {
    cancelled,
    fatalError,
    summary: finalSummary?.summary ?? buildBatchSummary({
      ...summaryMeta,
      jobs,
      startedAt,
      finishedAt: new Date().toISOString(),
      cancelled,
    }),
    summaryText: finalSummary?.text ?? null,
  };
}
