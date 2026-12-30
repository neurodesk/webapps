// Web Worker executing the Rapidtide hemodynamic lag-mapping and sLFO denoising pipeline.
import {
  decodeNiftiBuffer,
  readNiftiFrames,
  parseNiftiHeader,
  extractNiftiHeader,
  createFloat32Nifti,
  createUint8Nifti,
  createNiftiFromData,
} from "@neurodesk/webapp-components/file-io";
import { runRapidtide } from "./engine/pipeline.js";

function readHeaderTrSec(header) {
  const rawTr = header.pixDims?.[4];
  if (!Number.isFinite(rawTr) || rawTr <= 0) return null;
  const timeCode = (header.xyztUnits ?? 0) & 0x38;
  if (timeCode === 8) return rawTr;
  if (timeCode === 16) return rawTr / 1000;
  if (timeCode === 24) return rawTr / 1e6;
  if (timeCode === 0 && rawTr <= 30) return rawTr;
  return null;
}

self.onmessage = async (event) => {
  const { id, boldBuffer, maskBuffer, options } = event.data;
  try {
    self.postMessage({ id, type: "progress", fraction: 0.01, message: "Decoding 4D BOLD NIfTI…" });
    const rawBoldBytes = await decodeNiftiBuffer(boldBuffer, { maxBytes: 1024 * 1024 * 1024 });
    const header = parseNiftiHeader(rawBoldBytes);
    const sourceHeader = extractNiftiHeader(rawBoldBytes);
    const [ndim, nx, ny, nz, ntRaw] = header.dims;
    const nt = ndim >= 4 ? ntRaw : 1;
    if (ndim < 4 || nt < 16) {
      throw new Error(`Expected a 4D BOLD NIfTI with at least 16 volumes (got dim[0]=${ndim}, nt=${nt}).`);
    }

    const { data: boldData } = readNiftiFrames(rawBoldBytes, Float32Array);
    const dims = [nx, ny, nz, nt];
    const pixDims = [
      header.pixDims[1] > 0 ? header.pixDims[1] : 1,
      header.pixDims[2] > 0 ? header.pixDims[2] : 1,
      header.pixDims[3] > 0 ? header.pixDims[3] : 1,
    ];

    let userMask = null;
    if (maskBuffer) {
      self.postMessage({ id, type: "progress", fraction: 0.03, message: "Decoding optional brain mask…" });
      const rawMaskBytes = await decodeNiftiBuffer(maskBuffer, { maxBytes: 256 * 1024 * 1024 });
      const maskHeader = parseNiftiHeader(rawMaskBytes);
      if (
        maskHeader.dims[1] !== nx ||
        maskHeader.dims[2] !== ny ||
        maskHeader.dims[3] !== nz
      ) {
        throw new Error(
          `Brain mask dimensions (${maskHeader.dims.slice(1, 4).join("×")}) do not match BOLD (${nx}×${ny}×${nz}).`,
        );
      }
      const { data: maskData } = readNiftiFrames(rawMaskBytes, Float32Array);
      userMask = maskData.subarray(0, nx * ny * nz);
    }

    const trSec = Number(options.trSec) > 0 ? Number(options.trSec) : readHeaderTrSec(header) ?? 2.0;

    const result = runRapidtide(
      boldData,
      dims,
      pixDims,
      { ...options, trSec, userMask },
      ({ fraction, message }) => {
        self.postMessage({ id, type: "progress", fraction, message });
      },
    );

    self.postMessage({ id, type: "progress", fraction: 0.97, message: "Encoding output NIfTI volumes…" });

    const dims3D = [nx, ny, nz];
    const meanBoldNii = createFloat32Nifti(result.maps.meanBold, sourceHeader, dims3D);
    const maxTimeNii = createFloat32Nifti(result.maps.maxTime, sourceHeader, dims3D);
    const maxCorrNii = createFloat32Nifti(result.maps.maxCorr, sourceHeader, dims3D);
    const maxWidthNii = createFloat32Nifti(result.maps.maxWidth, sourceHeader, dims3D);
    const r2Nii = createFloat32Nifti(result.maps.r2, sourceHeader, dims3D);
    const fitMaskNii = createUint8Nifti(result.maps.fitMask, sourceHeader, dims3D);
    const denoisedNii = result.denoisedBold
      ? createNiftiFromData(result.denoisedBold, sourceHeader, { dims: [nx, ny, nz, nt] })
      : null;

    const niftiBuffers = {
      meanBold: meanBoldNii,
      maxTime: maxTimeNii,
      maxCorr: maxCorrNii,
      maxWidth: maxWidthNii,
      r2: r2Nii,
      fitMask: fitMaskNii,
      denoisedBold: denoisedNii,
    };

    const transfers = Object.values(niftiBuffers).filter(Boolean);

    self.postMessage(
      {
        id,
        type: "result",
        niftiBuffers,
        diagnostics: result.diagnostics,
        summary: result.summary,
      },
      transfers,
    );
  } catch (error) {
    self.postMessage({
      id,
      type: "error",
      message: error instanceof Error ? error.message : String(error),
    });
  }
};
