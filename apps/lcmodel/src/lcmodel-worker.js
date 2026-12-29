// FID-A preprocessing and LCModel run synchronously inside the WebAssembly
// module, so they live in this worker; the page stays responsive and Cancel
// terminates the worker. Loaded datasets stay in the module between messages.
import wasmUrl from "@neurodesk/lcmodel/wasm?url";
import { loadLcmodel } from "@neurodesk/lcmodel";
import { lcmodelError } from "@neurodesk/lcmodel/lcmodel-io";
import { fetchModel } from "@neurodesk/webapp-components/worker";

let module = null;
let reportProgress = () => {};

async function lcmodel() {
  module ??= loadLcmodel(fetch(wasmUrl), { onProgress: (text, fraction) => reportProgress(text, fraction) });
  return module;
}

// make_basis.py writes 2 E13.5 fields per complex point. The largest library set
// has 20 metabolites × 8192 points (~4.2 MiB with headers). Allow room for growth.
const MAX_BASIS_BYTES = 8 * 1024 * 1024;

export async function gunzipText(bytes) {
  let size = 0;
  const limit = new TransformStream({
    transform(chunk, controller) {
      size += chunk.byteLength;
      if (size > MAX_BASIS_BYTES) throw new Error("The basis set exceeds 8 MiB unpacked. Choose another basis set.");
      controller.enqueue(chunk);
    },
  });
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")).pipeThrough(limit);
    return await new Response(stream).text();
  } catch (error) {
    if (size > MAX_BASIS_BYTES) throw error;
    throw new Error("Could not unpack the basis set. Download it again or choose another basis set.", { cause: error });
  }
}

/** A library basis set: download (checksummed, cached), inflate to text. */
async function basisText({ url, bytes, sha256, label }) {
  const data = await fetchModel({ url, integrity: { bytes, sha256 } }, {
    onProgress: ({ fraction }) => reportProgress(`Downloading the ${label} basis set`, 0.05 + 0.25 * (fraction ?? 0)),
  });
  return gunzipText(data);
}

self.onmessage = async ({ data: job }) => {
  reportProgress = (text, fraction) => self.postMessage({ id: job.id, type: "progress", text, fraction });
  try {
    const lcm = await lcmodel();
    let result;
    if (job.type === "load") {
      lcm.reset();
      for (const file of job.files) lcm.addFile(file.name, new Uint8Array(file.bytes));
      result = lcm.load(job.options);
    } else if (job.type === "process") {
      result = lcm.process(job.dataset, job.options);
      if (result.error) throw new Error(result.error);
    } else if (job.type === "processFmrs") {
      result = lcm.processFmrs(job.dataset, job.options);
      if (result.error) throw new Error(result.error);
    } else if (job.type === "fit") {
      const files = { ...job.files };
      if (job.basis.library) files[job.basis.name] = await basisText(job.basis.library);
      else files[job.basis.name] = job.basis.text;
      reportProgress("Fitting with LCModel", 0.35);
      result = lcm.run({ control: job.control, files, fdate: job.fdate });
      if (result.error) throw new Error(lcmodelError(result.error, result.outputs));
    } else if (job.type === "fitTimeDomain") {
      const basis = job.basis.library ? await basisText(job.basis.library) : job.basis.text;
      reportProgress("Fitting in time domain (QUEST)", 0.35);
      result = lcm.fitTimeDomain({ ...job.request, basis });
      if (result.error) throw new Error(result.error);
    } else if (job.type === "jackknifeTransients") {
      result = lcm.jackknifeTransients(job.dataset, job.options, job.groups ?? 8);
      if (result.error) throw new Error(result.error);
    } else if (job.type === "prepareMrsi") {
      result = lcm.prepareMrsi(job.grid ?? 0, job.options ?? {});
      if (result.error) throw new Error(result.error);
    } else if (job.type === "packMrsiVoxel") {
      result = lcm.packMrsiVoxel(job.grid ?? 0, job.x, job.y, job.z, { includeSpectrum: Boolean(job.includeSpectrum) });
      if (result.error) throw new Error(result.error);
    } else if (job.type === "mrsiVoxelSpectrum") {
      result = lcm.mrsiVoxelSpectrum(job.grid ?? 0, job.x, job.y, job.z);
      if (result.error) throw new Error(result.error);
    } else if (job.type === "initQuestBasis") {
      const basis = job.basis.library ? await basisText(job.basis.library) : job.basis.text;
      result = lcm.initQuestBasis({ ...job.request, basis });
      if (result.error) throw new Error(result.error);
    } else if (job.type === "fitTimeDomainPrepared") {
      result = lcm.fitTimeDomainPrepared(job.request);
      if (result.error) throw new Error(result.error);
    } else {
      throw new Error(`Unknown job ${job.type}`);
    }
    self.postMessage({ id: job.id, type: "done", result });
  } catch (error) {
    // A RuntimeError is a WebAssembly trap: the page starts a fresh worker.
    self.postMessage({ id: job.id, type: "error", message: error?.message ?? String(error), name: error?.name });
  }
};
