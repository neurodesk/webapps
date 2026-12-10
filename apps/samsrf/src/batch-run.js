// Sequential batch execution, per-job error isolation, cancellation/resume, streaming ZIP
// assembly, and optional File System Access folder output sink for SamSrf.
import { Zip, ZipDeflate, unzipSync, zipSync } from "fflate";

export const BATCH_SUMMARY_FILE = "batch_summary.json";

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

/**
 * In-memory compressed-per-job sink (works in every browser). Stores one compressed ZIP Blob per
 * finished job and assembles the combined `<jobId>/<file>` + `batch_summary.json` archive
 * incrementally with no nested ZIPs.
 */
export function createZipSink() {
  return {
    kind: "zip",
    async hasCompletedJob() {
      return false;
    },
    async saveJob(job, files) {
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
      return Object.entries(extracted).map(([name, data]) => makeFile(data, name));
    },
    async writeSummary() {
      // Summary is included dynamically when assembling the batch ZIP download.
    },
  };
}

/**
 * File System Access API sink (Chromium desktop). Streams each finished job directly to
 * `<dirHandle>/<jobId>/<file>`, writes `batch_summary.json` after each job, and releases
 * in-memory blobs immediately. Also skips already-saved `<jobId>/*_provenance.json` folders.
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
    async hasCompletedJob(jobId) {
      try {
        const sub = await rootDirHandle.getDirectoryHandle(jobId);
        for await (const [name, entry] of sub.entries()) {
          if (entry.kind === "file" && /_provenance\.json$/i.test(name)) return true;
        }
        return false;
      } catch {
        return false;
      }
    },
    async saveJob(job, files) {
      try {
        const sub = await rootDirHandle.getDirectoryHandle(job.id, { create: true });
        for (const file of files) {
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
      const sub = job.artifact?.dirHandle ?? await rootDirHandle.getDirectoryHandle(job.id);
      const out = [];
      for await (const [name, entry] of sub.entries()) {
        if (entry.kind !== "file") continue;
        const file = await entry.getFile();
        out.push(file);
      }
      if (!out.length) throw new Error(`Output folder for ${job.id} is empty.`);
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
 * decompressing one completed job at a time so peak memory stays bounded.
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
    const files = await readJobFiles(job);
    for (const file of files) {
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

    // Resume-safe skip if destination directory already holds a completed job provenance file.
    if (await sink.hasCompletedJob(job.id)) {
      job.status = "saved";
      job.error = null;
      completedInRun += 1;
      onLog?.(`Batch: skipped ${job.id} (already saved in destination folder)`, "info");
      onJob?.(job);
      onProgress?.(completedInRun / Math.max(1, total), `${indexLabel} · already saved`);
      continue;
    }

    job.status = "running";
    job.error = null;
    onJob?.(job);
    onProgress?.(completedInRun / Math.max(1, total), `${indexLabel} · starting…`);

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
      job.error = null;
      completedInRun += 1;
      onJob?.(job);
      onProgress?.(completedInRun / Math.max(1, total), `${indexLabel} · ${saved.status}`);
      await persistSummary(false);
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
      await persistSummary(false).catch(() => {});
    }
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
