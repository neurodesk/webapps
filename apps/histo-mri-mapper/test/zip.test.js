// The store-only ZIP behind "Download all outputs" (src/zip.js): parsed back here byte by byte,
// checked against zlib's CRC-32, and, where they are installed, against Python's zipfile and unzip.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import zlib from "node:zlib";
import { buildZip, crc32, zipNames } from "../src/zip.js";

const DATE = new Date(2026, 11, 15, 13, 45, 30);

function readZip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const end = bytes.length - 22;
  assert.equal(view.getUint32(end, true), 0x06054b50);
  const count = view.getUint16(end + 10, true);
  const size = view.getUint32(end + 12, true);
  let at = view.getUint32(end + 16, true);
  assert.equal(at + size, end, "central directory ends at the EOCD");
  const entries = [];
  for (let i = 0; i < count; i++) {
    assert.equal(view.getUint32(at, true), 0x02014b50);
    const flags = view.getUint16(at + 8, true);
    const method = view.getUint16(at + 10, true);
    const crc = view.getUint32(at + 16, true);
    const compressed = view.getUint32(at + 20, true);
    const length = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const offset = view.getUint32(at + 42, true);
    const name = decoder.decode(bytes.subarray(at + 46, at + 46 + nameLength));
    at += 46 + nameLength;
    // The local header agrees with the central one.
    assert.equal(view.getUint32(offset, true), 0x04034b50);
    assert.equal(view.getUint16(offset + 6, true), flags);
    assert.equal(view.getUint32(offset + 14, true), crc);
    assert.equal(view.getUint32(offset + 18, true), compressed);
    assert.equal(view.getUint32(offset + 22, true), length);
    const localName = view.getUint16(offset + 26, true);
    const extra = view.getUint16(offset + 28, true);
    const start = offset + 30 + localName + extra;
    entries.push({ name, flags, method, crc, length, compressed, time: view.getUint16(offset + 10, true), day: view.getUint16(offset + 12, true), data: bytes.subarray(start, start + compressed) });
  }
  return entries;
}

function sample() {
  const binary = new Uint8Array(70000);
  for (let i = 0; i < binary.length; i++) binary[i] = (i * 2654435761) >>> 24;
  return [
    { name: "section_transform_grid.npz", data: new Blob([binary]) },
    { name: "Ünïcode µm – 切片.json", data: new TextEncoder().encode('{"PixelSize": [1.5, 1.5]}\n') },
    { name: "empty.txt", data: new Uint8Array(0) },
    { name: "every-byte.bin", data: Uint8Array.from({ length: 256 }, (_, i) => i).buffer },
  ];
}

test("crc32 matches zlib and the check value", () => {
  assert.equal(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
  assert.equal(crc32(new Uint8Array(0)), 0);
  const bytes = Uint8Array.from({ length: 5000 }, (_, i) => (i * 31) & 0xff);
  assert.equal(crc32(bytes), zlib.crc32(bytes));
  // Continued in chunks, as buildZip reads a Blob.
  assert.equal(crc32(bytes.subarray(1234), crc32(bytes.subarray(0, 1234))), zlib.crc32(bytes));
});

test("buildZip stores every entry, in order, with exact CRC-32, sizes and UTF-8 names", async () => {
  const input = sample();
  const blob = await buildZip(input, { date: DATE });
  assert.equal(blob.type, "application/zip");
  const entries = readZip(new Uint8Array(await blob.arrayBuffer()));
  assert.deepEqual(entries.map((e) => e.name), input.map((e) => e.name));
  for (const [i, entry] of entries.entries()) {
    const expected = new Uint8Array(await new Blob([input[i].data]).arrayBuffer());
    assert.equal(entry.flags, 0x0800);
    assert.equal(entry.method, 0);
    assert.equal(entry.length, expected.length);
    assert.equal(entry.compressed, expected.length);
    assert.equal(entry.crc, zlib.crc32(expected));
    assert.deepEqual(entry.data, expected);
    assert.equal(entry.day, ((2026 - 1980) << 9) | (12 << 5) | 15);
    assert.equal(entry.time, (13 << 11) | (45 << 5) | 15);
  }
});

test("buildZip of no entries is the 22-byte empty archive", async () => {
  const bytes = new Uint8Array(await (await buildZip([])).arrayBuffer());
  assert.equal(bytes.length, 22);
  assert.equal(readZip(bytes).length, 0);
});

test("buildZip reports progress and stops on abort", async () => {
  const seen = [];
  await buildZip(sample(), { onProgress: (f) => seen.push(f) });
  assert.equal(seen[0], 0);
  assert.equal(seen.at(-1), 1);
  assert.ok(seen.every((f, i) => i === 0 || f >= seen[i - 1]));
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(buildZip(sample(), { signal: controller.signal }), { name: "AbortError" });
});

test("zipNames makes names flat, safe and unique", () => {
  assert.deepEqual(
    zipNames(["a.tif", "A.tif", "a.tif", "../x/y.npz", "s.nii.gz", "s.nii.gz", "", ".hidden", "c:d\u0001.txt"]),
    ["a.tif", "A_2.tif", "a_3.tif", "_x_y.npz", "s.nii.gz", "s_2.nii.gz", "file", "hidden", "c_d_.txt"],
  );
});

test("buildZip deduplicates repeated names", async () => {
  const entries = readZip(new Uint8Array(await (await buildZip([{ name: "x.txt", data: new Uint8Array([1]) }, { name: "x.txt", data: new Uint8Array([2]) }])).arrayBuffer()));
  assert.deepEqual(entries.map((e) => e.name), ["x.txt", "x_2.txt"]);
});

function has(command, args) {
  try {
    execFileSync(command, args, { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

test("Python zipfile and unzip accept the archive", async (t) => {
  const python = has("python3", ["--version"]);
  const unzip = has("unzip", ["-v"]);
  if (!python && !unzip) return t.skip("neither python3 nor unzip is installed");
  const dir = mkdtempSync(join(tmpdir(), "histo-mri-mapper-zip-"));
  try {
    const path = join(dir, "outputs.zip");
    writeFileSync(path, new Uint8Array(await (await buildZip(sample())).arrayBuffer()));
    if (python) {
      const script = "import sys, zipfile\nz = zipfile.ZipFile(sys.argv[1])\nassert z.testzip() is None\nprint('\\n'.join(i.filename + ' ' + str(i.file_size) for i in z.infolist()))";
      const out = execFileSync("python3", ["-I", "-c", script, path], { encoding: "utf8" }).trim().split("\n");
      assert.deepEqual(out, ["section_transform_grid.npz 70000", "Ünïcode µm – 切片.json 26", "empty.txt 0", "every-byte.bin 256"]);
    }
    if (unzip) execFileSync("unzip", ["-tq", path], { stdio: "pipe" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
