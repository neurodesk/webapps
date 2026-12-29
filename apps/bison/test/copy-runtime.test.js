import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { KERNELS as BISON_KERNELS, stageKernelSources } from "../scripts/copy-runtime.mjs";
import { FILES as LST_AI_GREEDY_FILES } from "../../lst-ai/scripts/copy-runtime.mjs";

const PACKAGES_DIR = fileURLToPath(new URL("../../../packages/", import.meta.url));

function stripComments(source) {
  let out = "";
  let i = 0;
  let quote = null;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < source.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === "\"" || ch === "`") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < source.length && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
      i += 2;
      out += " ";
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function relativeSpecifiers(source) {
  const clean = stripComments(source);
  const found = new Set();
  for (const pattern of [
    /\bfrom\s*['"](\.[^'"]+)['"]/g,
    /\bimport\s*['"](\.[^'"]+)['"]/g,
    /\bimport\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g,
  ]) {
    for (const match of clean.matchAll(pattern)) found.add(match[1]);
  }
  return [...found];
}

async function missingStagedImports(packageName, folders) {
  const pkgRoot = path.join(PACKAGES_DIR, packageName);
  const staged = new Set();
  for (const [folder, files] of Object.entries(folders)) {
    for (const file of files) staged.add(path.posix.normalize(`${folder}/${file}`));
  }
  const queue = (folders.src || [])
    .filter((file) => /\.(m?js)$/.test(file))
    .map((file) => path.posix.normalize(`src/${file}`));
  const visited = new Set();
  const missing = [];

  while (queue.length) {
    const current = queue.pop();
    if (visited.has(current)) continue;
    visited.add(current);
    const absPath = path.join(pkgRoot, ...current.split("/"));
    const source = await readFile(absPath, "utf8");
    for (const spec of relativeSpecifiers(source)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(current), spec));
      await access(path.join(pkgRoot, ...target.split("/")));
      if (!staged.has(target)) {
        missing.push(`${packageName}: ${current} imports ${target}, which is missing from staged files`);
      } else if (/\.(m?js)$/.test(target) && target.startsWith("src/")) {
        queue.push(target);
      }
    }
  }
  return missing;
}

test("BISON copy-runtime stages every relative import reached from its staged kernel sources", async () => {
  const missing = [];
  for (const [pkg, folders] of Object.entries(BISON_KERNELS)) {
    missing.push(...(await missingStagedImports(pkg, folders)));
  }
  assert.deepEqual(missing, []);

  // Control: omitting nifti.js from ants-denoise must be caught immediately.
  const broken = {
    ...BISON_KERNELS["ants-denoise"],
    src: BISON_KERNELS["ants-denoise"].src.filter((file) => file !== "nifti.js"),
  };
  const brokenMissing = await missingStagedImports("ants-denoise", broken);
  assert.ok(
    brokenMissing.some((entry) => entry.includes("src/nifti.js")),
    `expected missing src/nifti.js report, got ${JSON.stringify(brokenMissing)}`,
  );
});

test("the staged BISON denoiser reads gzip outside the workspace", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "bison-denoise-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const src = pathToFileURL(dir + path.sep);
  await stageKernelSources("ants-denoise", src);
  const { inflateNifti } = await import(new URL("index.js", src));
  const bytes = new Uint8Array([1, 2, 3, 4]);
  assert.deepEqual(await inflateNifti(gzipSync(bytes)), bytes);
  await assert.rejects(inflateNifti(gzipSync(bytes).subarray(0, 6)), /truncated|damaged/i);
});

test("LST-AI copy-runtime stages every relative import reached from Greedy's staged sources", async () => {
  const missing = await missingStagedImports("greedy", LST_AI_GREEDY_FILES);
  assert.deepEqual(missing, []);
});
