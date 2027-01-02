// The Synb0-DisCo worker: runs packages/sdc's Synb0-DisCo pipeline off the page. ONNX Runtime Web
// runs here; N4, greedy, pepolar and MindGrab run in workers that this worker starts. The page
// cancels a run by terminating this worker, which ends them too.
//   in:  { urls, inputs }   the runtime's asset URLs and correctSynb0's inputs (with the assets)
//   out: { progress } while it runs, then { result } or { error }
import { B0_THRESHOLD, correctSynb0 } from "@neurodesk/sdc/synb0";
import { browserRuntime } from "@neurodesk/sdc/synb0/browser";
import { brainMask } from "@neurodesk/runtime-support/mindgrab";
import { createNiftiFromData, decodeNiftiBuffer, readNiftiFrames } from "@neurodesk/webapp-components/file-io";
import { parseBval } from "@neurodesk/webapp-components/file-io/gradients";
import { meanVolumes } from "@neurodesk/webapp-components/volume/mean";

async function run({ urls, inputs }) {
  const mindgrabLog = [];
  // MindGrab's CPU modules, as the SyN-SDC method and the command line use.
  const mindgrab = async (bytes, { signal }) => {
    const { mask, backend } = await brainMask(bytes, { assetPath: urls.mindgrab, backend: "cpu", signal });
    mindgrabLog.push(backend);
    return mask;
  };
  const runtime = browserRuntime({
    ...urls,
    ort: {
      ...urls.ort,
      onLog: (line) => self.postMessage({ progress: { stage: "log", line } }),
    },
    mindgrab,
  });
  const { threads } = await runtime.configureOrt();
  self.postMessage({ progress: { stage: "log", line: `ONNX Runtime Web on ${threads} thread(s)` } });
  const result = await correctSynb0({ ...inputs, runtime, onProgress: (event) => self.postMessage({ progress: event }) });

  // QC: the mean b0 before and after.
  const before = await decodeNiftiBuffer(result.intermediate.meanB0.slice().buffer);
  const corrected = readNiftiFrames(await decodeNiftiBuffer(result.files[result.names.image].slice().buffer));
  const voxels = corrected.dims[0] * corrected.dims[1] * corrected.dims[2];
  const b0 = parseBval(inputs.bval).flatMap((b, v) => (b < B0_THRESHOLD ? [v] : []));
  const after = createNiftiFromData(meanVolumes(corrected.data, voxels, b0), before, { dims: corrected.dims.slice(0, 3) });
  const qc = {
    ...result.qc,
    before: await runtime.gzip(new Uint8Array(before)),
    after: await runtime.gzip(new Uint8Array(after)),
    mindgrab: mindgrabLog,
  };
  const buffers = new Set([...Object.values(result.files), qc.before, qc.after].map((bytes) => bytes.buffer));
  self.postMessage({ result: { files: result.files, names: result.names, provenance: result.provenance, qc } }, [...buffers]);
}

// ONNX Runtime Web's bundle starts its threads from this script, named "em-pthread"; there its
// own message handler must stay.
if (!self.name?.startsWith("em-pthread")) {
  self.onmessage = async ({ data }) => {
    try {
      await run(data);
    } catch (error) {
      self.postMessage({ error: error?.message ?? String(error) });
    }
  };
}
