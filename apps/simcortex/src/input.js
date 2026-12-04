import { assertInputSize } from "@neurodesk/webapp-components/file-io";
import inputWorkerUrl from "./compute/worker/input.worker.ts?worker&url";
const volumeExtension = /\.(nii(?:\.gz)?|mgh|mgz)$/i;

export async function loadImage(selection, signal) {
  signal.throwIfAborted();
  const files = selection.filter(file => !/\.(json|bval|bvec)$/i.test(file.name));
  if (!files.length || files.some(file => !file.size)) throw new Error("Choose a nonempty T1-weighted MRI.");
  assertInputSize(files);
  const direct = files.filter(file => volumeExtension.test(file.name));
  if (direct.length && files.length !== 1) throw new Error("Choose one MRI volume or one DICOM series.");
  const images = direct.length ? direct : await convertDicom(files, signal);
  signal.throwIfAborted();
  if (images.length !== 1) throw new Error("Choose files from one T1-weighted DICOM series.");
  const [file] = images;
  assertInputSize([file]);
  const { dims, format, preview, previewDims, obliqueDegrees, resampled, previewError } = await inspectImage(file, signal);
  if ((format === "mgh") !== /\.(mgh|mgz)$/i.test(file.name)) {
    throw new Error("The MRI file extension does not match its volume format.");
  }
  return { file, dims, preview, previewDims, obliqueDegrees, resampled, previewError };
}

async function convertDicom(files, signal) {
  const { readImageFiles } = await import("@neurodesk/runtime-support/dcm2niix-client");
  signal.throwIfAborted();
  return readImageFiles(files, { signal });
}

function inspectImage(file, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const worker = new Worker(inputWorkerUrl, { type: "module" });
    const finish = (callback, value) => {
      worker.terminate();
      signal.removeEventListener("abort", abort);
      callback(value);
    };
    const abort = () => finish(reject, signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    worker.onmessage = ({ data }) => {
      if (data.error) finish(reject, new Error(data.error));
      else finish(resolve, data);
    };
    worker.onerror = event => finish(reject, new Error(event.message || "MRI validation worker failed."));
    worker.onmessageerror = () => finish(reject, new Error("Could not read the MRI validation response."));
    try {
      worker.postMessage(file);
    } catch (error) {
      finish(reject, error);
    }
  });
}
