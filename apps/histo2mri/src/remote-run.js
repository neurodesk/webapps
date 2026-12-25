// Run on compute server: the same section sent to a neurodesk-compute server the user connects
// to (docs/architecture/remote-compute-protocol.md, "Job specification: histo2mri"), which runs
// `histo2mri register` (optionally preparing the raw MRI first with --preprocess-mri) or
// `histo2mri preprocess-mri` in the pinned Neurodesk container (src/remote-spec.js). All server traffic
// goes through @neurodesk/webapp-components/compute; this module writes no protocol requests of
// its own. DOM-free (test/remote-run.test.js).
//
// Pixel size and mounting come from the validated form only (spec.js); nothing is defaulted.
import { ComputeError } from "@neurodesk/webapp-components/compute";
import { parseBackgroundThreshold, parsePixelSize, parseRansacSampleSize, parseRotation, validate } from "./spec.js";
import { HISTO2MRI_IMAGE, HISTO2MRI_VERSION, PREPARED_MRI_OUTPUTS, isTiff, validateHisto2mriSpec } from "./remote-spec.js";

export const REMOTE_TOOL = "histo2mri";
export const REMOTE_COMMAND = "register";
export const PREPROCESS_COMMAND = "preprocess-mri";
/** The prepared MRI's outputs, downloaded with the result whatever their size. */
export const PREPARED_OUTPUT_NAMES = Object.freeze(PREPARED_MRI_OUTPUTS.map((output) => output.name));
/** Said when no connected server can prepare the raw MRI. */
export const PREPROCESS_UNAVAILABLE = "Connect a compute server with histo2mri preprocess-mri, or use Export CLI.";
/** Optional outputs at most this size are downloaded with the result; larger ones on request. */
export const EAGER_DOWNLOAD_BYTES = 32 * 2 ** 20;
/** How long a cancelled job may take to stop before the page lets go of it. */
export const CANCEL_GRACE_MS = 15000;
const TIFF = /\.tiff?$/i;

/** The histo2mri tool a connected server advertises with `command` (default `register`), or null. */
export function remoteTool(serverInfo, command = REMOTE_COMMAND) {
  const tool = serverInfo?.tools?.find((item) => item.id === REMOTE_TOOL);
  return tool && Array.isArray(tool.commands) && tool.commands.includes(command) ? tool : null;
}

/** The histo2mri tool when it can also prepare a raw MRI (`preprocess-mri`), or null. */
export function preprocessTool(serverInfo) {
  return remoteTool(serverInfo, REMOTE_COMMAND) && remoteTool(serverInfo, PREPROCESS_COMMAND);
}

/**
 * Whether the standalone Preprocess MRI can run: a raw MRI is loaded and a connected server
 * advertises histo2mri `preprocess-mri`.
 * @param {{ name: string, size?: number } | null} mri the raw MRI
 * @param {object | null} serverInfo
 */
export function preprocessReadiness(mri, serverInfo) {
  if (!mri) return { ready: false, reason: "Load the raw MRI (NIfTI) first." };
  if (!/\.nii(\.gz)?$/i.test(mri.name)) return { ready: false, reason: "Use a NIfTI MRI (.nii or .nii.gz)." };
  if (!serverInfo || !preprocessTool(serverInfo)) return { ready: false, reason: PREPROCESS_UNAVAILABLE };
  const limit = serverInfo.limits?.maxUploadBytes;
  if (limit && (mri.size ?? 0) > limit) return { ready: false, reason: `The MRI (${mib(mri.size)}) exceeds the server's ${mib(limit)} upload limit.` };
  return { ready: true, reason: null };
}

/**
 * The protocol spec for the form's case. The form's flip "" (no flip) travels as "none"; the
 * background threshold is sent only with --cleanslide, as an integer or "auto". Throws when the
 * form does not validate.
 * @param {object} form spec.js validate() input
 */
export function remoteSpec(form) {
  const { errors } = validate(form);
  const first = Object.values(errors)[0];
  if (first) throw new Error(first);
  const values = parsePixelSize(form.pixelSize.text).values;
  const options = {
    orientation: form.orientation,
    pixelSizeUm: values.length === 1 ? values[0] : values,
    rotation: parseRotation(form.rotation).value,
    flip: form.flip === "" ? "none" : form.flip,
    cleanslide: Boolean(form.cleanslide),
    preprocessMri: Boolean(form.preprocessMri),
    profile: form.profile,
    ransacSampleSize: parseRansacSampleSize(form.ransacSampleSize).value,
  };
  if (form.cleanslide) {
    const threshold = parseBackgroundThreshold(form.threshold).value;
    options.backgroundThreshold = threshold === "auto" ? "auto" : Number(threshold);
  }
  return { tool: REMOTE_TOOL, command: REMOTE_COMMAND, options };
}

/** The multipart part names the form's case sends: no brain mask when the MRI is prepared. */
export function remoteParts(form) {
  const parts = form.preprocessMri ? ["mri", "histo"] : ["mri", "mri_mask", "histo"];
  if (!form.cleanslide) parts.push("histo_mask");
  return parts;
}

/** The `preprocess-mri` job spec: no options, the raw MRI is the only part. */
export function preprocessSpec() {
  return { tool: REMOTE_TOOL, command: PREPROCESS_COMMAND, options: {} };
}

function mib(bytes) {
  return `${Math.round(bytes / 2 ** 20)} MiB`;
}

/**
 * Whether the form's case can run on the connected server.
 * @param {object} form spec.js validate() input (file names only)
 * @param {object | null} serverInfo the connected server's /info, or null when not connected
 * @param {Record<string, { name?: string, size?: number, head?: Uint8Array }>} [files] by part name:
 *   sizes are checked against the server's upload limit and heads against TIFF magic
 * @returns {{ ready: boolean, reason: string | null, blocker: boolean, spec: object | null }}
 *   `blocker` marks a reason only the compute server route has (the form itself is valid).
 */
export function remoteRunReadiness(form, serverInfo, files = {}) {
  const { errors } = validate(form);
  const first = Object.values(errors)[0];
  if (first) return { ready: false, blocker: false, reason: first, spec: null };
  const parts = remoteParts(form);
  if (!TIFF.test(form.histology.name) || (!form.cleanslide && !TIFF.test(form.tissueMask.name))) {
    return { ready: false, blocker: true, reason: "The compute server reads TIFF slides and masks; export the CLI for others.", spec: null };
  }
  if (!serverInfo) return { ready: false, blocker: true, reason: "Connect to a compute server first.", spec: null };
  if (!remoteTool(serverInfo)) return { ready: false, blocker: true, reason: "This server offers no histo2mri register tool.", spec: null };
  if (form.preprocessMri && !preprocessTool(serverInfo)) {
    return { ready: false, blocker: true, reason: "This server's histo2mri cannot preprocess the MRI; load a brain mask or use Export CLI.", spec: null };
  }
  const limit = serverInfo.limits?.maxUploadBytes;
  const total = parts.reduce((sum, part) => sum + (files[part]?.size ?? 0), 0);
  if (limit && total > limit) {
    return { ready: false, blocker: true, reason: `The inputs (${mib(total)}) exceed the server's ${mib(limit)} upload limit.`, spec: null };
  }
  const heads = {};
  for (const part of parts) if (files[part]?.head) heads[part] = files[part].head;
  let spec;
  try {
    spec = remoteSpec(form);
    validateHisto2mriSpec(spec, parts, Object.keys(heads).length ? heads : null);
  } catch (error) {
    return { ready: false, blocker: true, reason: `Compute server: ${error.message}`, spec: null };
  }
  return { ready: true, blocker: false, reason: null, spec };
}

const cancelled = () => new DOMException("Remote run cancelled", "AbortError");
const PARTS_ALWAYS = new Set(PREPARED_OUTPUT_NAMES);

/** The output names histo2mri's job lists, as files named after the section. */
export function remoteFileName(sectionId, output) {
  const safe = String(sectionId || "section").replace(/[^\w.-]+/g, "_");
  return output === "log.txt" ? `${safe}_remote_log.txt` : `${safe}_${output}`;
}

/**
 * The remote engine: `prepare` checks the case and its bytes, `start` uploads, follows and
 * downloads one job, `cancel` stops it (the upload is aborted; a submitted job is cancelled on
 * the server and followed until it stops). Progress arrives as `{ stage, fraction, message }`
 * with `stage` one of upload, queued, running, download.
 * @param {{ client: import("@neurodesk/webapp-components/compute").ComputeClient, toolInfo?: object,
 *   cancelGraceMs?: number, eagerDownloadBytes?: number }} options
 */
export function createRemoteEngine({ client, toolInfo = null, cancelGraceMs = CANCEL_GRACE_MS, eagerDownloadBytes = EAGER_DOWNLOAD_BYTES }) {
  if (!client) throw new Error("Connect to a compute server first.");
  let active = null; // { transport: AbortController, id, phase, cancelling, confirmed }

  /**
   * The job to submit: the validated spec and the parts as Blobs, checked as the server checks
   * them (TIFF magic of the slide and mask). With `form.preprocessMri` the MRI is the raw T1w
   * and no brain mask is sent.
   * @param {object} form
   * @param {{ mri: Blob, mri_mask?: Blob, histo: Blob, histo_mask?: Blob }} files
   */
  async function prepare(form, files) {
    const spec = remoteSpec(form);
    const parts = {};
    for (const name of remoteParts(form)) {
      if (!files[name]) throw new Error(`part '${name}' is required`);
      parts[name] = files[name];
    }
    const heads = {};
    for (const name of ["histo", "histo_mask"]) {
      if (parts[name]) heads[name] = new Uint8Array(await parts[name].slice(0, 4).arrayBuffer());
    }
    for (const [name, head] of Object.entries(heads)) {
      if (!isTiff(head)) throw new Error(`${parts[name].name || name} is not a TIFF or BigTIFF file`);
    }
    validateHisto2mriSpec(spec, Object.keys(parts), heads);
    return { spec, parts };
  }

  /**
   * The `preprocess-mri` job: the raw MRI alone.
   * @param {Blob} mri
   */
  function preparePreprocess(mri) {
    if (!mri) throw new Error("part 'mri' is required");
    const spec = preprocessSpec();
    validateHisto2mriSpec(spec, ["mri"]);
    return { spec, parts: { mri } };
  }

  const fetchOutput = (id, output, signal) => client.output(id, output.name, { signal });

  /**
   * Upload, follow and collect one job.
   * @param {{ spec: object, parts: Record<string, Blob> }} job from prepare()
   * @param {{ sectionId?: string, signal?: AbortSignal, onProgress?: Function, onLog?: Function,
   *   onSubmitted?: Function }} [options]
   * @returns {Promise<{ job: object, grid: File | null, log: File, outputs: object[], simulated: boolean }>}
   *   `grid` is null for `preprocess-mri`. The prepared MRI's outputs are always downloaded.
   */
  async function start({ spec, parts }, { sectionId = "section", signal, onProgress = () => {}, onLog = () => {}, onSubmitted = () => {} } = {}) {
    const preprocessOnly = spec.command === PREPROCESS_COMMAND;
    const prepares = preprocessOnly || spec.options?.preprocessMri === true;
    if (active) throw new Error("A remote run is already active.");
    const run = { transport: new AbortController(), id: null, phase: "upload", cancelling: false, cancelRequested: false, onLog };
    active = run;
    const abort = () => void cancel();
    signal?.addEventListener("abort", abort, { once: true });
    const report = (stage, fraction, message) => onProgress({ stage, fraction, message });
    const host = new URL(client.baseUrl).host;
    let noInPlaneMatches = false;
    try {
      if (signal?.aborted) throw cancelled();
      if (toolInfo && ((toolInfo.version && toolInfo.version !== HISTO2MRI_VERSION) || (toolInfo.image && toolInfo.image !== HISTO2MRI_IMAGE))) {
        onLog(`Server advertises histo2mri ${toolInfo.version ?? "unknown"} (${toolInfo.image ?? "unknown"}), which differs from pinned ${HISTO2MRI_VERSION} (${HISTO2MRI_IMAGE}).`, "warning");
      }
      const count = Object.keys(parts).length;
      report("upload", 0, `Uploading ${count} files to ${host}…`);
      const submitted = await client.submit(spec, parts, { signal: run.transport.signal });
      run.id = submitted.id;
      run.phase = "queued";
      onSubmitted(submitted);
      onLog(`Job ${submitted.id} submitted to ${host}${toolInfo ? ` (${toolInfo.image})` : ""}`, "info");
      if (run.cancelling) {
        if (!run.cancelRequested) await requestCancel(run);
        if (run.transport.signal.aborted) throw cancelled();
      }
      report("queued", 0.02, submitted.position > 0 ? `Queued behind ${submitted.position} job${submitted.position === 1 ? "" : "s"}` : "Queued on the compute server");
      const done = await client.watch(submitted.id, {
        onStatus: (event) => {
          if (event.status === "queued") {
            report("queued", 0.02, event.position > 0 ? `Queued behind ${event.position} job${event.position === 1 ? "" : "s"}` : "Queued on the compute server");
          } else if (event.status === "running") {
            run.phase = "running";
            report("running", 0.03, `Running histo2mri${preprocessOnly ? " preprocess-mri" : ""} on the compute server`);
          }
        },
        onProgress: (event) => {
          run.phase = "running";
          const fraction = Math.max(0, Math.min(1, Number(event.fraction) || 0));
          report("running", 0.03 + 0.92 * fraction, `${event.stage || "Running"} (compute server)`);
        },
        onLog: (event) => {
          // histo2mri 0.2.0 logs the empty filter before its residual fit fails.
          if (/Init DDF - in-plane filter: kept 0\/\d+\b/.test(event.line)) noInPlaneMatches = true;
          onLog(event.line, event.level === "error" ? "error" : event.level === "warning" ? "warning" : "info");
        },
      }, { signal: run.transport.signal });
      if (run.cancelling || signal?.aborted) throw cancelled();
      run.phase = "download";
      const listed = new Map((done.outputs ?? []).map((output) => [output.name, output]));
      const required = [...(preprocessOnly ? [] : ["transform_grid.npz"]), ...(prepares ? PREPARED_OUTPUT_NAMES : []), "log.txt"];
      for (const name of required) {
        if (!listed.has(name)) throw new Error(`The job finished without ${name}.`);
      }
      let grid = null;
      if (!preprocessOnly) {
        report("download", 0.96, "Downloading the transform grid…");
        grid = new File([await fetchOutput(done.id, listed.get("transform_grid.npz"), run.transport.signal)], remoteFileName(sectionId, "transform_grid.npz"), { type: "application/octet-stream" });
      }
      const log = new File([await fetchOutput(done.id, listed.get("log.txt"), run.transport.signal)], remoteFileName(sectionId, "log.txt"), { type: "text/plain" });
      const outputs = [];
      for (const output of listed.values()) {
        if (output.name === "transform_grid.npz" || output.name === "log.txt") continue;
        const name = remoteFileName(sectionId, output.name);
        const entry = { name: output.name, fileName: name, bytes: output.bytes, contentType: output.contentType, file: null };
        // The prepared MRI is what the grid is on: it is needed to view the result.
        const always = prepares && PARTS_ALWAYS.has(output.name);
        if (always || (output.download !== false && output.bytes <= eagerDownloadBytes)) {
          report("download", 0.98, `Downloading ${output.name}…`);
          entry.file = new File([await fetchOutput(done.id, output, run.transport.signal)], name, { type: output.contentType || "application/octet-stream" });
        }
        outputs.push(entry);
      }
      report("download", 1, "Downloaded");
      return { job: done, grid, log, outputs, simulated: Boolean(done.simulated) };
    } catch (error) {
      if (run.cancelling || signal?.aborted) throw cancelled();
      if (error instanceof ComputeError && error.code === "cancelled") throw cancelled();
      if (error instanceof ComputeError && error.job?.error) {
        const message = noInPlaneMatches
          ? "Registration could not continue because no matches passed the in-plane filter."
          : error.job.error.message || error.message;
        const failure = new Error(message);
        failure.code = error.job.error.code;
        failure.job = error.job;
        throw failure;
      }
      throw error;
    } finally {
      clearTimeout(run.timer);
      signal?.removeEventListener("abort", abort);
      if (active === run) active = null;
    }
  }

  async function requestCancel(run) {
    if (run.cancelRequested) return;
    run.cancelRequested = true;
    const cancelAbort = new AbortController();
    // Bound cancellation before the network call so a stalled cancel request cannot hang the run,
    // using a dedicated AbortController so an already-aborted upload signal still cancels the job.
    run.timer ??= setTimeout(() => {
      run.onLog?.("Server cancellation timed out; releasing the local run.", "warning");
      cancelAbort.abort();
      run.transport.abort();
    }, cancelGraceMs);
    try {
      await client.cancel(run.id, { signal: cancelAbort.signal });
    } catch {
      if (!cancelAbort.signal.aborted) {
        run.onLog?.("Could not confirm server cancellation; releasing the local run.", "warning");
        run.transport.abort();
      }
    }
  }

  /** Stop the active run: abort the upload or the downloads, cancel a submitted job. */
  async function cancel() {
    const run = active;
    if (!run || run.cancelling) return;
    run.cancelling = true;
    if (!run.id || run.phase === "download") {
      run.transport.abort();
      return;
    }
    await requestCancel(run);
  }

  /** An output left on the server (above the eager limit), fetched when asked for. */
  async function download(jobId, output, { signal } = {}) {
    const blob = await fetchOutput(jobId, output, signal);
    return new File([blob], output.fileName, { type: output.contentType || "application/octet-stream" });
  }

  return {
    prepare,
    preparePreprocess,
    start,
    cancel,
    download,
    get active() {
      return Boolean(active);
    },
    get jobId() {
      return active?.id ?? null;
    },
    version: toolInfo?.version ?? HISTO2MRI_VERSION,
  };
}
