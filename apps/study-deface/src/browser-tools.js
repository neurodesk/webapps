// Browser tools for the pipeline in @neurodesk/study-deface: dcm2niix per series and the
// Deface pipeline on niimath and MindGrab. The package decides what is saved; this module
// only turns one planned series into images and one image into a defaced image.
//
// Privacy: source files reach dcm2niix under neutral names and its log is never forwarded.
// A failure's reason goes to `report`, whose owner redacts it before it is shown or logged.
// A sidecar that does not parse is reported by a fixed message: a parser's own message quotes the text.
import { fetchModel } from "@neurodesk/webapp-components/worker";
import { runAbortable } from "@neurodesk/webapp-components/automation";
import { runDcm2niix } from "@neurodesk/runtime-support/dcm2niix-client";
import { deface, METHODS, TEMPLATE_NAMES } from "@neurodesk/deface";
import { createNiimathCommand, mindgrab } from "@neurodesk/deface/browser";
import { TEMPLATE_ASSETS } from "@neurodesk/deface/templates";

const CONVERT_TIMEOUT_MS = 10 * 60 * 1000;
// `-ba n` keeps every identifier in the sidecar so the ledger can learn it; the package scrubs
// the sidecar afterwards. `-f series` makes dcm2niix's own suffixes (_e2, _ph) recognisable.
const CONVERT_ARGS = ["-ba", "n", "-f", "series"];

function templateAsset(name) {
  const asset = TEMPLATE_ASSETS.find(item => item.filename === name);
  if (!asset) throw new Error(`${name} is not pinned in @neurodesk/deface`);
  return asset;
}

async function fetchTemplate(name) {
  const { url, sha256, bytes } = templateAsset(name);
  return new Uint8Array(await fetchModel({ url, integrity: { sha256, bytes } }, {
    cache: "neurodesk-templates",
    requestFailureMessage: `Could not download ${name}.`,
  }));
}

async function sourceFiles(series) {
  const files = await Promise.all(series.files.map(entry => entry.file()));
  // A neutral name per slice: dcm2niix names and logs by input path, and a path can name a patient.
  return files.map((file, index) => new File([file], `i${String(index).padStart(6, "0")}.dcm`));
}

async function readSidecar(file) {
  if (!file) return {};
  const text = await file.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Sidecar JSON could not be parsed.");
  }
}

function groupOutputs(outputs) {
  const byName = new Map(outputs.map(file => [file.name, file]));
  const volumes = [];
  for (const file of outputs) {
    const match = /^series(.*?)\.nii(?:\.gz)?$/.exec(file.name);
    if (!match) continue;
    const stem = `series${match[1]}`;
    volumes.push({
      suffix: match[1],
      image: file,
      json: byName.get(`${stem}.json`),
      bval: byName.get(`${stem}.bval`),
      bvec: byName.get(`${stem}.bvec`),
    });
  }
  return volumes;
}

/**
 * @param {{ assetBase: string, onStage?: (item: object, stage: string) => void, report?: (message: string) => void }} options
 * `report` receives failure reasons as thrown: redact them before logging.
 */
export function createBrowserTools({ assetBase, onStage = () => {}, report = () => {} }) {
  const niimath = createNiimathCommand();
  let templates = null;

  function loadTemplates() {
    templates ??= Promise.all([fetchTemplate(TEMPLATE_NAMES.template), fetchTemplate(TEMPLATE_NAMES.mask)])
      .then(([template, mask]) => ({ template, mask }))
      .catch(error => {
        // A failed download must not poison the next series or the next run.
        templates = null;
        throw error;
      });
    return templates;
  }

  /** The NIfTI images dcm2niix makes of one planned series, sidecars unscrubbed. */
  async function convert(item, { signal } = {}) {
    onStage(item, "Converting");
    const files = await sourceFiles(item.series);
    signal?.throwIfAborted();
    const outputs = await runDcm2niix(files, {
      signal,
      niftiOnly: false,
      args: CONVERT_ARGS,
      timeoutMs: CONVERT_TIMEOUT_MS,
    });
    const volumes = [];
    for (const volume of groupOutputs(outputs)) {
      signal?.throwIfAborted();
      volumes.push({
        suffix: volume.suffix,
        nifti: new Uint8Array(await volume.image.arrayBuffer()),
        json: await readSidecar(volume.json),
        ...(volume.bval && { bval: await volume.bval.text() }),
        ...(volume.bvec && { bvec: await volume.bvec.text() }),
      });
    }
    if (!volumes.length) throw new Error("dcm2niix produced no image for this series.");
    return volumes;
  }

  /** One image through the Deface pipeline. Cancelling ends the niimath worker and MindGrab's. */
  async function defaceImage({ input, method, item, signal }) {
    onStage(item, "Defacing");
    const references = METHODS[method]?.engine === "allineate"
      ? await runAbortable(signal, loadTemplates, () => {})
      : undefined;
    try {
      return await runAbortable(
        signal,
        () => deface({
          input,
          method,
          templates: references,
          niimath,
          mindgrab,
          mindgrabOptions: { assetPath: assetBase, signal },
          onProgress: () => signal?.throwIfAborted(),
        }),
        () => niimath.dispose(),
      );
    } catch (error) {
      // A failed or out-of-memory run can leave the niimath heap corrupt; the next series starts a new worker.
      niimath.dispose();
      throw error;
    }
  }

  /** Tools that report a failure's reason to the technical log; the pipeline itself records only the status. */
  function reporting(tool, stage) {
    return async (...args) => {
      try {
        return await tool(...args);
      } catch (error) {
        if (error?.name !== "AbortError") report(`${stage} failed: ${error?.message ?? "unknown error"}`);
        throw error;
      }
    };
  }

  return {
    convert: reporting(convert, "Conversion"),
    deface: reporting(defaceImage, "Defacing"),
    /** The converted image matching the viewed output suffix, for the side-by-side check. */
    async original(item, signal, targetPath = "") {
      const series = item.series;
      if (series.kind === "nifti") return series.files[0].file();
      const volumes = await convert(item, { signal });
      const echo = /_echo-([1-9]\d*)(?:_|\.)/.exec(targetPath)?.[1];
      const phase = /_part-phase(?:_|\.)/.test(targetPath);
      const expected = `${echo ? `_e${echo}` : ""}${phase ? "_ph" : ""}`;
      const match = volumes.find(volume => volume.suffix === expected) ?? (volumes.length === 1 ? volumes[0] : null);
      return match ? new File([match.nifti], "original.nii") : null;
    },
    dispose: () => niimath.dispose(),
  };
}
