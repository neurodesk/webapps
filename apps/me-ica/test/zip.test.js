import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { zipStore } from "../src/zip.js";

test("unzip recovers the original bytes and a fixed timestamp for every entry", (t) => {
  const files = [{ name: "a.txt", bytes: new TextEncoder().encode("hello") }, { name: "sub/b.bin", bytes: Uint8Array.of(0, 255, 7) }];
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "zip-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "out.zip"), zipStore(files));
  execFileSync("unzip", ["-q", "out.zip", "-d", "x"], { cwd: dir });
  assert.equal(readFileSync(join(dir, "x/a.txt"), "utf8"), "hello");
  assert.deepEqual([...readFileSync(join(dir, "x/sub/b.bin"))], [0, 255, 7]);
  for (const { name } of files) {
    assert.deepEqual(statSync(join(dir, "x", name)).mtime, new Date(1980, 0, 1));
  }
});
