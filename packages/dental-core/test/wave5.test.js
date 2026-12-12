// Unit tests for Wave 5 synthetic phantoms (3D CBCT ceph, CBCT+IOS fusion, periapical CBCT,
// root resorption radiographs, frontal smile design photo, and SEDENTEXCT-style CBCT QA phantom).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeMeshBytes,
  decodeNiftiVolume,
  generateCbctIosFusePhantom,
  generateCbctQaPhantom,
  generateCeph3dPhantom,
  generatePeriapicalCbctPhantom,
  generateRootResorptionPhantom,
  generateSmileDesignPhantom,
} from '../src/index.js';

test('All six Wave 5 synthetic phantoms decode cleanly with valid headers and analytic ground truth', async () => {
  const c3d = await generateCeph3dPhantom();
  const c3dVol = await decodeNiftiVolume(c3d.niftiGzBytes);
  assert.deepEqual(c3dVol.dims, [96, 96, 96]);
  assert.ok(Math.abs(c3d.groundTruth.ramalDiffMm - 3.0) < 1e-6);

  const fuse = await generateCbctIosFusePhantom();
  const fuseVol = await decodeNiftiVolume(fuse.cbctNiftiGzBytes);
  assert.deepEqual(fuseVol.dims, [80, 64, 36]);
  const fuseMesh = decodeMeshBytes(fuse.iosStlBytes, fuse.iosFilename);
  assert.ok(fuseMesh.triangleCount > 1000);

  const pa = await generatePeriapicalCbctPhantom();
  const pa1 = await decodeNiftiVolume(pa.t1NiftiGzBytes);
  const pa2 = await decodeNiftiVolume(pa.t2NiftiGzBytes);
  assert.deepEqual(pa1.dims, [64, 64, 64]);
  assert.deepEqual(pa2.dims, [64, 64, 64]);
  assert.equal(pa.groundTruth.t1CbctpaiScore, 4);
  assert.equal(pa.groundTruth.t2CbctpaiScore, 3);

  const rr = generateRootResorptionPhantom();
  assert.equal(rr.t1PngBytes[0], 0x89);
  assert.equal(rr.t2PngBytes[0], 0x89);
  assert.equal(rr.groundTruth.tooth11ShorteningMm, 2.5);
  assert.equal(rr.groundTruth.tooth11MalmgrenGrade, 3);

  const sm = generateSmileDesignPhantom();
  assert.equal(sm.pngBytes[0], 0x89);
  assert.ok(sm.groundTruth.centralWhRatioPct > 80 && sm.groundTruth.centralWhRatioPct < 82);

  const qa = await generateCbctQaPhantom();
  const qaVol = await decodeNiftiVolume(qa.niftiGzBytes);
  assert.deepEqual(qaVol.dims, [80, 80, 48]);
  assert.ok(qa.groundTruth.analyticMtf50LpMm > 0.25 && qa.groundTruth.analyticMtf50LpMm < 0.35);
});
