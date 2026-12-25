import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { crc32, gunzipSync } from "node:zlib";
import { expect } from "@playwright/test";
import release from "../../../models/simcortex.manifest.json" with { type: "json" };
import { selectExample } from "../../../test-utils/load-example.mjs";
import examples from "../examples.json" with { type: "json" };

// Provisional budget based on a 1032-second CPU reconstruction.
const RECONSTRUCTION_TIMEOUT_MS = 40 * 60 * 1000;

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

function readStoredArchive(bytes) {
  const end = bytes.length - 22;
  assert.equal(bytes.readUInt32LE(end), 0x06054b50);
  const count = bytes.readUInt16LE(end + 10);
  const start = bytes.readUInt32LE(end + 16);
  assert.equal(start + bytes.readUInt32LE(end + 12), end);
  const members = new Map();
  let directory = start;
  for (let i = 0; i < count; i++) {
    assert.equal(bytes.readUInt32LE(directory), 0x02014b50);
    assert.equal(bytes.readUInt16LE(directory + 10), 0, "Expected a stored ZIP member");
    const length = bytes.readUInt32LE(directory + 24);
    const nameLength = bytes.readUInt16LE(directory + 28);
    const name = bytes.toString("utf8", directory + 46, directory + 46 + nameLength);
    const local = bytes.readUInt32LE(directory + 42);
    const offset = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    assert.equal(bytes.readUInt32LE(local), 0x04034b50);
    assert.equal(bytes.toString("utf8", local + 30, local + 30 + nameLength), name);
    assert.ok(offset + length <= start, `Truncated ZIP member ${name}`);
    const data = bytes.subarray(offset, offset + length);
    const crc = crc32(data);
    assert.equal(crc, bytes.readUInt32LE(directory + 16), `Central CRC for ${name}`);
    assert.equal(crc, bytes.readUInt32LE(local + 14), `Local CRC for ${name}`);
    assert.ok(!members.has(name), `Duplicate ZIP member ${name}`);
    members.set(name, data);
    directory += 46 + nameLength + bytes.readUInt16LE(directory + 30) + bytes.readUInt16LE(directory + 32);
  }
  assert.equal(directory, end);
  return members;
}

function parseMatrix(bytes) {
  const values = Buffer.from(bytes).toString("utf8").trim().split(/\s+/).map(Number);
  assert.equal(values.length, 16, "Expected a 4x4 transform matrix");
  assert.ok(values.every(Number.isFinite), "Transform matrix contains non-finite values");
  return values;
}

function parseBinaryPlyVertices(bytes) {
  const buf = Buffer.from(bytes);
  const marker = Buffer.from("end_header\n");
  const idx = buf.indexOf(marker);
  assert.ok(idx > 0, "PLY file lacks end_header");
  const header = buf.subarray(0, idx).toString("utf8");
  const nvMatch = /^element vertex (\d+)$/m.exec(header);
  const nfMatch = /^element face (\d+)$/m.exec(header);
  assert.ok(nvMatch && nfMatch, "PLY header missing vertex/face counts");
  const nv = Number(nvMatch[1]);
  const nf = Number(nfMatch[1]);
  const offset = idx + marker.length;
  assert.equal(offset + nv * 12 + nf * 13, buf.length, "PLY payload size mismatch");
  const dv = new DataView(buf.buffer, buf.byteOffset + offset, buf.length - offset);
  const verts = new Float32Array(nv * 3);
  for (let i = 0; i < verts.length; i++) {
    verts[i] = dv.getFloat32(i * 4, true);
    assert.ok(Number.isFinite(verts[i]), "Non-finite PLY vertex");
  }
  for (let offset = nv * 12; offset < dv.byteLength; offset += 13) {
    assert.equal(dv.getUint8(offset), 3, "Expected a triangle");
    for (let i = 0; i < 3; i++) {
      const index = dv.getInt32(offset + 1 + 4 * i, true);
      assert.ok(index >= 0 && index < nv, "PLY face index out of range");
    }
  }
  return { nv, nf, verts };
}

function checkMniNiftiHeader(gzippedBytes, label) {
  const raw = gunzipSync(gzippedBytes);
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  assert.equal(dv.getInt32(0, true), 348, `${label} is not NIfTI-1`);
  assert.deepEqual([dv.getInt16(42, true), dv.getInt16(44, true), dv.getInt16(46, true)], [182, 218, 182], `${label} dims mismatch`);
  assert.equal(dv.getInt16(252, true), 4, `${label} qform_code should be MNI_152 (4)`);
  assert.equal(dv.getInt16(254, true), 4, `${label} sform_code should be MNI_152 (4)`);
  return { raw, dv };
}

export async function loadCatalogueMRI(page) {
  await selectExample(page, examples[0].id);
  await expect(page.locator("#fileInfo")).toHaveText(examples[0].files[0].name);
  await expect(page.locator("#runButton")).toBeEnabled();
}

export async function verifyReleasedReconstruction(page, download) {
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Reconstruction ready", { timeout: RECONSTRUCTION_TIMEOUT_MS });

  // The archive is the Output section's "Download all results" button; the other files sit in
  // the collapsed "Individual files" disclosure, which must be open before its rows are clicked.
  const archive = await download("#downloadAll");
  const files = page.locator("#outputFiles");
  if (!await files.evaluate(details => details.open)) await files.locator("> summary").click();
  const members = readStoredArchive(archive.bytes);
  const downloadMember = async selector => {
    const result = await download(selector);
    const member = members.get(result.filename);
    assert.ok(member?.equals(result.bytes), `Individual download differs from ZIP member ${result.filename}`);
    return result;
  };
  // Numerical checks on MNI outputs, segmentation classes, transforms, and native-space surface alignment.
  const t1Mni = await downloadMember('#resultList [data-stage="t1w_mni"] .nd-download-btn');
  const { dv: t1Header } = checkMniNiftiHeader(t1Mni.bytes, "t1w_mni");
  const native = await downloadMember('#resultList [data-stage="t1w_native"] .nd-download-btn');
  assert.equal(sha256(native.bytes), examples[0].files[0].sha256, "Native input differs from the pinned public example");
  const ribbon = await downloadMember('#resultList [data-stage="ribbon_prob"] .nd-download-btn');
  const { raw: ribbonRaw, dv: ribbonHeader } = checkMniNiftiHeader(ribbon.bytes, "ribbon_prob");
  const offset = ribbonHeader.getFloat32(108, true);
  assert.equal(ribbonHeader.getInt16(70, true), 16, "Soft ribbon should be float32");
  assert.equal(ribbonRaw.length, offset + 4 * 182 * 218 * 182);
  assert.deepEqual(
    Array.from({ length: 12 }, (_, i) => ribbonHeader.getFloat32(280 + i * 4, true)),
    Array.from({ length: 12 }, (_, i) => t1Header.getFloat32(280 + i * 4, true)),
  );
  let ribbonMin = Infinity;
  let ribbonMax = -Infinity;
  for (let i = offset; i < ribbonRaw.length; i += 4) {
    const value = ribbonHeader.getFloat32(i, true);
    assert.ok(Number.isFinite(value) && value > 0 && value < 1, "Invalid soft ribbon value");
    ribbonMin = Math.min(ribbonMin, value);
    ribbonMax = Math.max(ribbonMax, value);
  }
  assert.ok(ribbonMin < 0.01 && ribbonMax > 0.5, "Soft ribbon lacks expected dynamic range");

  const seg9File = await downloadMember('#resultList [data-stage="seg9"] .nd-download-btn');
  const { raw: seg9Raw, dv: seg9Dv } = checkMniNiftiHeader(seg9File.bytes, "seg9");
  assert.equal(seg9Dv.getInt16(70, true), 2, "seg9 should be uint8");
  const seg9Offset = Math.max(352, Math.round(seg9Dv.getFloat32(108, true)));
  const counts = new Uint32Array(9);
  for (let i = seg9Offset; i < seg9Offset + 182 * 218 * 182; i++) {
    const label = seg9Raw[i];
    assert.ok(label <= 8, `Unexpected seg9 label ${label}`);
    counts[label]++;
  }
  for (let cls = 1; cls <= 8; cls++) {
    assert.ok(counts[cls] > 500, `seg9 class ${cls} unexpectedly small (${counts[cls]} voxels)`);
  }
  const brainVoxels = counts.slice(1).reduce((sum, v) => sum + v, 0);
  assert.ok(brainVoxels > 500_000 && brainVoxels < 2_500_000, `Implausible brain volume (${brainVoxels} mm^3)`);
  const ribbonRatio = counts[3] / counts[4];
  assert.ok(ribbonRatio > 0.6 && ribbonRatio < 1.6, `Left/right cortical ribbon ratio out of range (${ribbonRatio})`);

  const mniToNative = parseMatrix((await downloadMember('#resultList [data-stage="xfm_mni_to_native"] .nd-download-btn')).bytes);
  const nativeToMni = parseMatrix((await downloadMember('#resultList [data-stage="xfm_native_to_mni"] .nd-download-btn')).bytes);
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) sum += mniToNative[4 * r + k] * nativeToMni[4 * k + c];
      const expected = r === c ? 1 : 0;
      assert.ok(Math.abs(sum - expected) < 1e-4, `Transform inverse mismatch at (${r},${c}): ${sum}`);
    }
  }

  for (const hemi of ["lh", "rh"]) {
    for (const surface of ["white", "pial"]) {
      const mniPly = parseBinaryPlyVertices((await downloadMember(`#resultList [data-stage="${hemi}_${surface}_mni"] .nd-download-btn`)).bytes);
      const nativePly = parseBinaryPlyVertices((await downloadMember(`#resultList [data-stage="${hemi}_${surface}_native"] .nd-download-btn`)).bytes);
      assert.ok(mniPly.nv > 10_000 && mniPly.nf > 20_000, `${hemi}_${surface}_mni mesh unexpectedly small (${mniPly.nv} verts)`);
      assert.equal(nativePly.nv, mniPly.nv, `${hemi}_${surface} vertex count differs between spaces`);
      assert.equal(nativePly.nf, mniPly.nf, `${hemi}_${surface} face count differs between spaces`);
      let sumX = 0;
      let maxTransformErr = 0;
      for (let i = 0; i < mniPly.verts.length; i += 3) {
        const x = mniPly.verts[i];
        const y = mniPly.verts[i + 1];
        const z = mniPly.verts[i + 2];
        assert.ok(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z), `${hemi}_${surface}_mni has non-finite vertex`);
        assert.ok(x >= -95 && x <= 95 && y >= -130 && y <= 95 && z >= -78 && z <= 115, `${hemi}_${surface}_mni vertex out of MNI bounds`);
        sumX += x;
        const ex = mniToNative[0] * x + mniToNative[1] * y + mniToNative[2] * z + mniToNative[3];
        const ey = mniToNative[4] * x + mniToNative[5] * y + mniToNative[6] * z + mniToNative[7];
        const ez = mniToNative[8] * x + mniToNative[9] * y + mniToNative[10] * z + mniToNative[11];
        const err = Math.hypot(nativePly.verts[i] - ex, nativePly.verts[i + 1] - ey, nativePly.verts[i + 2] - ez);
        if (err > maxTransformErr) maxTransformErr = err;
      }
      const meanX = sumX / mniPly.nv;
      if (hemi === "lh") assert.ok(meanX < -10, `lh_${surface}_mni mean X should be negative (${meanX})`);
      else assert.ok(meanX > 10, `rh_${surface}_mni mean X should be positive (${meanX})`);
      assert.ok(maxTransformErr < 0.05, `${hemi}_${surface} native transform error too large (${maxTransformErr} mm)`);
    }
  }

  const record = await downloadMember('#resultList [data-stage="provenance"] .nd-download-btn');
  const provenance = JSON.parse(record.bytes);
  assert.deepEqual([...members.keys()].sort(), [...Object.keys(provenance.checksums), record.filename, "README.txt"].sort());
  for (const [name, hash] of Object.entries(provenance.checksums)) {
    assert.equal(sha256(members.get(name)), hash, `Provenance checksum for ${name}`);
  }
  assert.ok(["webgpu", "cpu-pool", "cpu"].includes(provenance.compute_backend_kind), "Missing actual reconstruction backend");
  assert.equal(provenance.synthetic, false);
  assert.equal(provenance.surface_kind, "deformed");
  assert.equal(provenance.source_webapp.commit, release.source_commit);
  const deformationSeconds = provenance.stage_seconds.deform;
  assert.ok(Number.isFinite(deformationSeconds) && deformationSeconds > 0);
  const pins = Object.values(provenance.assets_sha256);
  for (const asset of release.assets.filter(asset => /^(models|templates)\//.test(asset.filename))) {
    assert.ok(pins.includes(asset.sha256), `Provenance lacks ${asset.filename}`);
    if (asset.sha256_uncompressed) assert.ok(pins.includes(asset.sha256_uncompressed));
  }
  for (const checkpoint of Object.values(release.provenance.source_checkpoints)) {
    assert.ok(pins.includes(checkpoint.sha256), `Provenance lacks ${checkpoint.file}`);
  }
  return { filename: archive.filename, bytes: archive.bytes.length, backend: provenance.compute_backend_kind, deformationSeconds, brainVoxels };
}
