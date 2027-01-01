/**
 * Dedicated Web Worker for heavy Siemens ECAT 7 header inspection, binary decoding,
 * NIfTI-1 calibration/encoding, gzip compression, and TAC summary so main-thread UI
 * stays responsive and Cancel (`×`) immediately terminates work.
 */

import {
  buildEcat7Sidecar,
  ecat7ToNiftiBytes,
  inspectEcat7Header,
  readEcat7,
} from "./core/ecat7.ts";
import { scrubNiftiBytes, summarizePetNifti } from "./core/nifti-stats.ts";

export type EcatWorkerRequest =
  | {
      mode: "inspect";
      bytes: Uint8Array;
    }
  | {
      mode?: "convert";
      bytes: Uint8Array;
      niftiFilename: string;
      overrides: Record<string, unknown>;
      omitIdentifiers: boolean;
    };

self.onmessage = (event: MessageEvent<EcatWorkerRequest>) => {
  try {
    const req = event.data;
    if (req.mode === "inspect") {
      const inspection = inspectEcat7Header(req.bytes);
      self.postMessage({ ok: true, inspection });
      return;
    }

    const { bytes, niftiFilename, overrides, omitIdentifiers } = req;
    const ecat = readEcat7(bytes);
    const converted = ecat7ToNiftiBytes(ecat, { compress: true });
    const niftiBytes = omitIdentifiers ? scrubNiftiBytes(converted.bytes) : converted.bytes;
    const sidecarRes = buildEcat7Sidecar(ecat, {
      niftiFilename,
      overrides,
      omitIdentifiers,
    });
    const niftiSummary = summarizePetNifti(niftiBytes, sidecarRes.sidecar);

    const transferable = niftiBytes.buffer.slice(
      niftiBytes.byteOffset,
      niftiBytes.byteOffset + niftiBytes.byteLength,
    );
    self.postMessage(
      {
        ok: true,
        niftiBytes: new Uint8Array(transferable),
        sidecar: sidecarRes.sidecar,
        validation: sidecarRes.validation,
        warnings: sidecarRes.warnings,
        niftiSummary,
      },
      { transfer: [transferable] },
    );
  } catch (err) {
    self.postMessage({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
