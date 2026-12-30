// Web Worker executing the Rapidtide hemodynamic lag-mapping and sLFO denoising pipeline.
import {
  decodeNiftiBuffer,
  readNiftiFrames,
  parseNiftiHeader,
  extractNiftiHeader,
  createFloat32Nifti,
  createUint8Nifti,
  createNiftiFromData,
  sameNiftiGrid,
} from "@neurodesk/webapp-components/file-io";
import { runRapidtide } from "./engine/pipeline.js";

const MAX_BOLD_BYTES = 1024 * 1024 * 1024;
const MAX_MASK_BYTES = 256 * 1024 * 1024;
const MAX_BOLD_SAMPLES = 120_000_000;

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

function spatialUnitScaleMm(xyztUnits) {
  const spaceCode = (xyztUnits ?? 0) & 0x07;
  if (spaceCode === 1) return 1000; // meters -> mm
  if (spaceCode === 3) return 0.001; // microns -> mm
  return 1; // mm (2) or unspecified (0)
}

function patchHeaderTrSec(niftiBuffer, trSec) {
  const view = new DataView(niftiBuffer);
  const littleEndian = view.getInt32(0, true) === 348;
  // pixdim[4] is at byte offset 76 + 4*4 = 92; xyzt_units is uint8 at byte 123
  view.setFloat32(92, trSec, littleEndian);
  const spaceBits = view.getUint8(123) & 0x07;
  view.setUint8(123, spaceBits | 8); // 8 = NIFTI_UNITS_SEC
  return niftiBuffer;
}

self.onmessage = async (event) => {
  const { id, boldBuffer, maskBuffer, options } = event.data;
  try {
    self.postMessage({ id, type: "progress", fraction: 0.01, message: "Decoding 4D BOLD NIfTI…" });
    const rawBoldBytes = await decodeNiftiBuffer(boldBuffer, { maxOutputBytes: MAX_BOLD_BYTES });
    const header = parseNiftiHeader(rawBoldBytes);
    const sourceHeader = extractNiftiHeader(rawBoldBytes);
    const [ndim, nx, ny, nz, ntRaw] = header.dims;
    const nt = ndim >= 4 ? ntRaw : 1;
    if (ndim < 4 || nt < 16) {
      throw new Error(`Expected a 4D BOLD NIfTI with at least 16 volumes (got dim[0]=${ndim}, nt=${nt}).`);
    }
    const totalSamples = nx * ny * nz * nt;
    if (totalSamples > MAX_BOLD_SAMPLES) {
      throw new Error(
        `4D BOLD volume (${nx}×${ny}×${nz}×${nt} = ${(totalSamples / 1e6).toFixed(1)}M samples) exceeds the browser memory limit (${MAX_BOLD_SAMPLES / 1e6}M samples).`,
      );
    }

    const { data: boldData } = readNiftiFrames(rawBoldBytes, Float32Array);
    const dims = [nx, ny, nz, nt];
    const mmScale = spatialUnitScaleMm(header.xyztUnits);
    const pixDims = [
      (header.pixDims[1] > 0 ? header.pixDims[1] : 1) * mmScale,
      (header.pixDims[2] > 0 ? header.pixDims[2] : 1) * mmScale,
      (header.pixDims[3] > 0 ? header.pixDims[3] : 1) * mmScale,
    ];

    let userMask = null;
    if (maskBuffer) {
      self.postMessage({ id, type: "progress", fraction: 0.03, message: "Validating optional brain mask…" });
      const rawMaskBytes = await decodeNiftiBuffer(maskBuffer, { maxOutputBytes: MAX_MASK_BYTES });
      const maskHeader = parseNiftiHeader(rawMaskBytes);
      const maskNdim = maskHeader.dims[0];
      const maskFrames = maskNdim >= 4 ? maskHeader.dims[4] || 1 : 1;
      if (maskNdim < 3 || maskNdim > 4 || maskFrames !== 1) {
        throw new Error(
          `Brain mask must be a single 3D volume (got ${maskHeader.dims.slice(1, maskNdim + 1).join("×")}).`,
        );
      }
      if (!sameNiftiGrid(rawBoldBytes, rawMaskBytes)) {
        throw new Error(
          `Brain mask grid or orientation/affine does not match the 4D BOLD image (${nx}×${ny}×${nz}).`,
        );
      }
      const { data: maskData } = readNiftiFrames(rawMaskBytes, Float32Array);
      userMask = maskData.subarray(0, nx * ny * nz);
    }

    const trSec = Number(options.trSec) > 0 ? Number(options.trSec) : readHeaderTrSec(header);
    if (!Number.isFinite(trSec) || trSec <= 0) {
      throw new Error("Repetition time TR is missing from the NIfTI header; enter TR in seconds.");
    }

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
      ? patchHeaderTrSec(
          createNiftiFromData(result.denoisedBold, sourceHeader, { dims: [nx, ny, nz, nt] }),
          trSec,
        )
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
