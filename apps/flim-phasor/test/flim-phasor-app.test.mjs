import test from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { writeTiffStack, readTiffStack } from "@neurodesk/webapp-components/file-io/tiff";
import {
  decodePrimaryFlimFile,
  decodeReferenceFlimFile,
  encodeFloat32MapTiff,
  encodePhasorStackTiff,
  encodeCursorMaskTiff,
} from "../src/io.js";

test("App I/O decodes single-channel TCSPC TIFF (including OME SizeZ decay axis) and rejects multi-channel / 4D hyperstacks", async () => {
  // Valid 8-bin single-channel OME-TIFF storing decay along SizeZ (matching real Imspector Embryo.tif)
  const data = new Uint16Array(8 * 4);
  for (let k = 0; k < 8; k++) {
    data[k * 4] = 10 + k;
    data[k * 4 + 1] = 20 + k;
    data[k * 4 + 2] = 30 + k;
    data[k * 4 + 3] = 40 + k;
  }
  const omeDesc =
    '<?xml version="1.0" encoding="UTF-8"?><OME xmlns="http://www.openmicroscopy.org/Schemas/OME/2008-02"><Image ID="Image:0"><Pixels ID="Pixels:0" DimensionOrder="XYZTC" PixelType="uint16" SizeX="2" SizeY="2" SizeZ="8" SizeT="1" SizeC="1"/></Image></OME>';
  const validTiff = writeTiffStack({ width: 2, height: 2, data, description: omeDesc });
  const decoded = await decodePrimaryFlimFile("sample.ome.tif", validTiff.buffer.slice(validTiff.byteOffset, validTiff.byteOffset + validTiff.byteLength));
  assert.equal(decoded.kind, "tcspc");
  assert.equal(decoded.bins, 8);
  assert.equal(decoded.width, 2);
  assert.equal(decoded.height, 2);

  // Reject multi-channel ImageJ hyperstack
  const ijMultiC = writeTiffStack({
    width: 2,
    height: 2,
    data,
    description: "ImageJ=1.54f\nimages=8\nchannels=2\nframes=4\nhyperstack=true\n",
  });
  await assert.rejects(
    () => decodePrimaryFlimFile("multic.tif", ijMultiC.buffer.slice(ijMultiC.byteOffset, ijMultiC.byteOffset + ijMultiC.byteLength)),
    /multi-channel ImageJ hyperstack/i,
  );

  // Reject 4D ImageJ hyperstack (slices > 1 and frames > 1)
  const ij4d = writeTiffStack({
    width: 2,
    height: 2,
    data,
    description: "ImageJ=1.54f\nimages=8\nchannels=1\nslices=2\nframes=4\nhyperstack=true\n",
  });
  await assert.rejects(
    () => decodePrimaryFlimFile("stack4d.tif", ij4d.buffer.slice(ij4d.byteOffset, ij4d.byteOffset + ij4d.byteLength)),
    /both Z \(2\) and T \(4\)/i,
  );

  // Reject multi-channel OME-TIFF (both double-quoted and single-quoted XML attributes)
  const omeMultiC = writeTiffStack({
    width: 2,
    height: 2,
    data,
    description: omeDesc.replace('SizeC="1"', 'SizeC="2"'),
  });
  await assert.rejects(
    () => decodePrimaryFlimFile("ome_mc.ome.tif", omeMultiC.buffer.slice(omeMultiC.byteOffset, omeMultiC.byteOffset + omeMultiC.byteLength)),
    /multi-channel OME-TIFF/i,
  );

  const omeSingleQuotedMultiC = writeTiffStack({
    width: 2,
    height: 2,
    data,
    description: omeDesc.replaceAll('"', "'").replace("SizeC='1'", "SizeC='2'"),
  });
  await assert.rejects(
    () =>
      decodePrimaryFlimFile(
        "ome_sq_mc.ome.tif",
        omeSingleQuotedMultiC.buffer.slice(
          omeSingleQuotedMultiC.byteOffset,
          omeSingleQuotedMultiC.byteOffset + omeSingleQuotedMultiC.byteLength,
        ),
      ),
    /multi-channel OME-TIFF/i,
  );
});

test("App I/O decodes UTF-16 LE BOM reference CSV and rejects BOM-less UTF-16 with clear encoding error", async () => {
  const csvStr = "bin,counts\n0,5\n1,120\n2,80\n3,40\n4,15\n5,5\n";
  const le = new Uint8Array(2 + csvStr.length * 2);
  le[0] = 0xff;
  le[1] = 0xfe;
  for (let i = 0; i < csvStr.length; i++) {
    le[2 + i * 2] = csvStr.charCodeAt(i) & 0xff;
    le[3 + i * 2] = csvStr.charCodeAt(i) >> 8;
  }
  const refUtf16 = await decodeReferenceFlimFile("irf_utf16.csv", le.buffer);
  assert.equal(refUtf16.bins, 6);
  assert.equal(refUtf16.decay[1], 120);

  const noBom = le.subarray(2);
  await assert.rejects(
    () => decodeReferenceFlimFile("irf_nobom.csv", noBom.buffer.slice(noBom.byteOffset, noBom.byteOffset + noBom.byteLength)),
    /UTF-16 without a byte-order mark/i,
  );
});

test("App I/O decodes SimFCS .ref/.r64, CSV/TIFF IRF references, and round-trips float32/uint8 export TIFFs", async () => {
  // SimFCS .r64 round-trip
  const dim = 4;
  const nPix = dim * dim;
  const raw = new Float32Array(5 * nPix);
  for (let p = 0; p < nPix; p++) {
    raw[p] = 500;
    raw[nPix + p] = 30;
    raw[2 * nPix + p] = 0.8;
  }
  const refBytes = new Uint8Array(raw.buffer.slice(0));
  const payload = new Uint8Array(4 + refBytes.byteLength);
  new DataView(payload.buffer).setInt32(0, dim, true);
  payload.set(refBytes, 4);
  const r64 = deflateSync(payload);
  const decR64 = await decodePrimaryFlimFile("cells.r64", r64.buffer.slice(r64.byteOffset, r64.byteOffset + r64.byteLength));
  assert.equal(decR64.kind, "simfcs");
  assert.equal(decR64.width, 4);
  assert.equal(decR64.hasHarmonic1, true);
  assert.equal(decR64.hasHarmonic2, false);

  // CSV IRF reference decoding
  const csvBytes = new TextEncoder().encode("bin,counts\n0,5\n1,120\n2,80\n3,40\n4,15\n5,5\n");
  const refCsv = await decodeReferenceFlimFile("irf.csv", csvBytes.buffer);
  assert.equal(refCsv.bins, 6);
  assert.equal(refCsv.decay[1], 120);

  // Float32 lifetime TIFF with NaN + 3-page phasor TIFF + uint8 cursor mask TIFF round-trip
  const tauBytes = encodeFloat32MapTiff(Float64Array.from([1.25, Number.NaN, 2.5, 0.75]), 2, 2, "tau_phi");
  const tauRead = await readTiffStack(tauBytes.buffer.slice(tauBytes.byteOffset, tauBytes.byteOffset + tauBytes.byteLength));
  assert.equal(tauRead.pages, 1);
  assert.ok(Math.abs(tauRead.data[0] - 1.25) < 1e-6);
  assert.equal(Number.isNaN(tauRead.data[1]), true);

  const gsBytes = encodePhasorStackTiff(
    Float64Array.from([100, 200, 300, 400]),
    Float64Array.from([0.7, 0.6, 0.5, 0.4]),
    Float64Array.from([0.3, 0.35, 0.4, 0.3]),
    2,
    2,
    "phasor_gs",
  );
  const gsRead = await readTiffStack(gsBytes.buffer.slice(gsBytes.byteOffset, gsBytes.byteOffset + gsBytes.byteLength));
  assert.equal(gsRead.pages, 3);
  assert.ok(Math.abs(gsRead.data[4] - 0.7) < 1e-6);

  const maskBytes = encodeCursorMaskTiff(Uint8Array.from([0, 1, 2, 3]), 2, 2, "cursors");
  const maskRead = await readTiffStack(maskBytes.buffer.slice(maskBytes.byteOffset, maskBytes.byteOffset + maskBytes.byteLength));
  assert.deepEqual(Array.from(maskRead.data), [0, 1, 2, 3]);
});
