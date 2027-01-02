// Version-lock check: every file in the app, Rust/WASM engine, package metadata, UI text and
// registry entry must agree on the pinned histo2mri and cleanslide versions, and every place that
// names the remote container (Run on compute server) on its version, image and digest. Fails
// before merge if a version bump updates one place and misses another.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { HmmWasm } from "@neurodesk/histo2mri";
import { compileHmmModuleNode } from "@neurodesk/histo2mri/node";
import { createComputeClient } from "@neurodesk/webapp-components/compute";
import { CLEANSLIDE_VERSION, REFERENCE_VERSION, cleanslideRecord } from "../src/browser-run.js";
import { HISTO2MRI_IMAGE, HISTO2MRI_VERSION } from "../src/remote-spec.js";
import { startReferenceServer } from "../../../test-utils/compute-reference-server.mjs";

const REPO = new URL("../../../", import.meta.url);
const readText = (relPath) => readFileSync(new URL(relPath, REPO), "utf8");

function extractVersions(text, tool) {
  const re = new RegExp(`\\b${tool}(?:\\]\\([^)]*\\))?\\s+v?(\\d+\\.\\d+\\.\\d+)\\b`, "gi");
  return [...text.matchAll(re)].map((m) => m[1]);
}

function appInfoBlock(yml, appId) {
  const lines = yml.split(/\r?\n/);
  const start = lines.findIndex((line) => line === `  ${appId}:`);
  assert.ok(start >= 0, `registry/app-information.yml is missing entry for ${appId}`);
  const out = [lines[start]];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^ {2}[a-z0-9-]+:$/.test(lines[i])) break;
    out.push(lines[i]);
  }
  return out.join("\n");
}

test("the engine's reference version, the remote container and the D1 parity fixtures pin one histo2mri release", () => {
  assert.equal(REFERENCE_VERSION, HISTO2MRI_VERSION, "apps/histo2mri/src/browser-run.js REFERENCE_VERSION disagrees with remote-spec.js HISTO2MRI_VERSION");

  // The container fixtures the CI parity job gates the engine against (histo2mri-native.yml).
  const parity = JSON.parse(readText("packages/histo2mri/scripts/parity-manifest.json"));
  assert.equal(parity.histo2mriVersion, REFERENCE_VERSION, "packages/histo2mri/scripts/parity-manifest.json histo2mriVersion");
  assert.equal(parity.cleanslideVersion, CLEANSLIDE_VERSION, "packages/histo2mri/scripts/parity-manifest.json cleanslideVersion");
  // Parity fixtures record the digest that generated them (checked by fetch-parity-fixtures.mjs
  // against the HF manifest), so a container rebuild of the same release keeps the fixture pin.
  assert.match(
    parity.containerImage,
    new RegExp(`^vnmd/histo2mri_${REFERENCE_VERSION.replaceAll(".", "\\.")}@sha256:[0-9a-f]{64}$`),
    "packages/histo2mri/scripts/parity-manifest.json containerImage",
  );
  assert.match(parity.manifest.path, new RegExp(`^parity/v${REFERENCE_VERSION.replaceAll(".", "\\.")}/manifest\\.json$`), "parity-manifest.json fixture manifest is not the pinned release's");
});

test("pinned histo2mri and cleanslide versions are semver and emitted by browser-run", () => {
  assert.match(REFERENCE_VERSION, /^\d+\.\d+\.\d+$/);
  assert.match(CLEANSLIDE_VERSION, /^\d+\.\d+\.\d+$/);
  const record = cleanslideRecord({ cleanslide: { backgroundThreshold: "auto" }, pixelSizeUm: [4, 4] }, null, 1);
  assert.equal(record.version, CLEANSLIDE_VERSION);
});

test("Rust core source and compiled WASM module match REFERENCE_VERSION", async () => {
  const rustCore = readText("exes/histo2mri/core/src/lib.rs");
  const match = rustCore.match(/pub const REFERENCE_VERSION:\s*&str\s*=\s*"(\d+\.\d+\.\d+)"/);
  assert.ok(match, "REFERENCE_VERSION constant missing in exes/histo2mri/core/src/lib.rs");
  assert.equal(match[1], REFERENCE_VERSION, "exes/histo2mri/core/src/lib.rs disagrees with REFERENCE_VERSION");

  const wasm = await HmmWasm.instantiate(await compileHmmModuleNode());
  wasm.call("hmm_version");
  const reported = wasm.outJson();
  assert.equal(
    reported.reference,
    REFERENCE_VERSION,
    "compiled packages/histo2mri/wasm/histo2mri.wasm disagrees with REFERENCE_VERSION (rebuild WASM)",
  );
});

test("UI About text and result.js error message match pinned versions", () => {
  const html = readText("apps/histo2mri/index.html");
  const aboutMatch = html.match(/<template id="aboutContent">([\s\S]*?)<\/template>/);
  assert.ok(aboutMatch, "aboutContent template missing in apps/histo2mri/index.html");
  const about = aboutMatch[1];

  // Versions are pinned in registry/app-information.yml (rendered under "Under the hood");
  // if About prose mentions a version, it must still match the pinned release.
  for (const v of extractVersions(about, "histo2mri")) {
    assert.equal(v, REFERENCE_VERSION, `apps/histo2mri/index.html lists histo2mri ${v}, expected ${REFERENCE_VERSION}`);
  }
  for (const v of extractVersions(about, "cleanslide")) {
    assert.equal(v, CLEANSLIDE_VERSION, `apps/histo2mri/index.html lists cleanslide ${v}, expected ${CLEANSLIDE_VERSION}`);
  }

  const resultSrc = readText("apps/histo2mri/src/result.js");
  const resultVersions = extractVersions(resultSrc, "histo2mri");
  assert.ok(resultVersions.length > 0, "apps/histo2mri/src/result.js has no histo2mri version");
  for (const v of resultVersions) {
    assert.equal(v, REFERENCE_VERSION, `apps/histo2mri/src/result.js lists histo2mri ${v}, expected ${REFERENCE_VERSION}`);
  }
});

test("registry/app-information.yml matches pinned histo2mri and cleanslide versions", () => {
  const block = appInfoBlock(readText("registry/app-information.yml"), "histo2mri");

  const histoVersions = extractVersions(block, "histo2mri");
  assert.ok(histoVersions.length > 0, "registry/app-information.yml histo2mri block has no histo2mri version");
  for (const v of histoVersions) {
    assert.equal(v, REFERENCE_VERSION, `registry/app-information.yml lists histo2mri ${v}, expected ${REFERENCE_VERSION}`);
  }

  const cleanVersions = extractVersions(block, "cleanslide");
  assert.ok(cleanVersions.length > 0, "registry/app-information.yml histo2mri block has no cleanslide version");
  for (const v of cleanVersions) {
    assert.equal(v, CLEANSLIDE_VERSION, `registry/app-information.yml lists cleanslide ${v}, expected ${CLEANSLIDE_VERSION}`);
  }

  const histoCite = block.match(/title:\s*histo2mri\s*\n\s*reference:.*Version\s+(\d+\.\d+\.\d+)/);
  assert.ok(histoCite, "histo2mri citation version missing in registry/app-information.yml");
  assert.equal(histoCite[1], REFERENCE_VERSION, `histo2mri citation in registry/app-information.yml has Version ${histoCite[1]}, expected ${REFERENCE_VERSION}`);

  const cleanCite = block.match(/title:\s*cleanslide\s*\n\s*reference:.*Version\s+(\d+\.\d+\.\d+)/);
  assert.ok(cleanCite, "cleanslide citation version missing in registry/app-information.yml");
  assert.equal(cleanCite[1], CLEANSLIDE_VERSION, `cleanslide citation in registry/app-information.yml has Version ${cleanCite[1]}, expected ${CLEANSLIDE_VERSION}`);
});

test("package.json and READMEs match REFERENCE_VERSION", () => {
  const pkg = JSON.parse(readText("packages/histo2mri/package.json"));
  const descMatch = pkg.description.match(/histo2mri\s*\(v(\d+\.\d+\.\d+)\)/);
  assert.ok(descMatch, "packages/histo2mri/package.json description missing histo2mri (vX.Y.Z)");
  assert.equal(descMatch[1], REFERENCE_VERSION, "packages/histo2mri/package.json description disagrees with REFERENCE_VERSION");

  for (const relPath of ["packages/histo2mri/README.md", "exes/histo2mri/README.md"]) {
    const versions = extractVersions(readText(relPath), "histo2mri");
    assert.ok(versions.length > 0, `${relPath} has no histo2mri version`);
    for (const v of versions) {
      assert.equal(v, REFERENCE_VERSION, `${relPath} lists histo2mri ${v}, expected ${REFERENCE_VERSION}`);
    }
  }
});

// The remote container: `vnmd/histo2mri_<version>@sha256:<digest>`, pinned in the app's job
// module, the registry, the Rust server, the reference server and the protocol document.
const IMAGE_REF = /vnmd\/histo2mri_(\d+\.\d+\.\d+)@(sha256:[0-9a-f]{64})/g;

function imageRefs(text) {
  return [...text.matchAll(IMAGE_REF)].map((m) => ({ ref: m[0], version: m[1], digest: m[2] }));
}

test("the remote container's version, image and digest agree in every file that pins them", async () => {
  const [, tagVersion, digest] = HISTO2MRI_IMAGE.match(/^vnmd\/histo2mri_(\d+\.\d+\.\d+)@(sha256:[0-9a-f]{64})$/) ?? [];
  assert.ok(digest, `apps/histo2mri/src/remote-spec.js HISTO2MRI_IMAGE ${HISTO2MRI_IMAGE} is not vnmd/histo2mri_X.Y.Z@sha256:<64 hex>`);
  assert.equal(tagVersion, HISTO2MRI_VERSION, "HISTO2MRI_IMAGE's tag disagrees with HISTO2MRI_VERSION in apps/histo2mri/src/remote-spec.js");

  const entry = JSON.parse(readText("registry/neurocontainers.json")).containers.histo2mri;
  assert.ok(entry, "registry/neurocontainers.json has no containers.histo2mri");
  assert.equal(entry.image, HISTO2MRI_IMAGE, "registry/neurocontainers.json containers.histo2mri.image");
  assert.equal(entry.version, HISTO2MRI_VERSION, "registry/neurocontainers.json containers.histo2mri.version");
  assert.equal(entry.digest, digest, "registry/neurocontainers.json containers.histo2mri.digest");

  const sharedSpec = JSON.parse(readText("apps/histo2mri/src/remote-spec.json"));
  assert.equal(sharedSpec.image, HISTO2MRI_IMAGE, "apps/histo2mri/src/remote-spec.json image");
  assert.equal(sharedSpec.version, HISTO2MRI_VERSION, "apps/histo2mri/src/remote-spec.json version");

  const rust = readText("exes/compute-server/src/tools/histo2mri/mod.rs");
  assert.ok(rust.includes('include!(concat!(env!("OUT_DIR"), "/histo2mri_spec.rs"));'), "exes/compute-server/src/tools/histo2mri/mod.rs must include generated histo2mri_spec.rs");
  assert.ok(rust.includes("remote-spec.json"), "exes/compute-server/src/tools/histo2mri/mod.rs must embed apps/histo2mri/src/remote-spec.json");
  assert.deepEqual(imageRefs(rust), [], "exes/compute-server/src/tools/histo2mri/mod.rs must not duplicate hardcoded container digests");

  // Each file names the one pinned image, and no other version or digest of it.
  for (const relPath of [
    "apps/histo2mri/src/remote-spec.json",
    "registry/neurocontainers.json",
    "docs/architecture/remote-compute-protocol.md",
    "exes/compute-server/README.md",
  ]) {
    const refs = imageRefs(readText(relPath));
    assert.ok(refs.length > 0, `${relPath} does not pin ${HISTO2MRI_IMAGE}`);
    for (const ref of refs) assert.equal(ref.ref, HISTO2MRI_IMAGE, `${relPath} pins ${ref.ref}, expected ${HISTO2MRI_IMAGE}`);
  }

  // The reference server takes the pin from remote-spec.js and advertises exactly it.
  const reference = readText("test-utils/compute-reference-server.mjs");
  assert.match(reference, /import \{[^}]*\bHISTO2MRI_IMAGE\b[^}]*\bHISTO2MRI_VERSION\b[^}]*\} from '\.\.\/apps\/histo2mri\/src\/remote-spec\.js'/);
  for (const ref of imageRefs(reference)) assert.equal(ref.ref, HISTO2MRI_IMAGE, `test-utils/compute-reference-server.mjs pins ${ref.ref}`);
  const server = await startReferenceServer({ token: "version-lock" });
  try {
    const client = createComputeClient({ baseUrl: server.origin });
    await client.pair("version-lock");
    const tool = (await client.info()).tools.find((item) => item.id === "histo2mri");
    assert.deepEqual([tool?.image, tool?.version], [HISTO2MRI_IMAGE, HISTO2MRI_VERSION], "test-utils/compute-reference-server.mjs advertises another histo2mri image");
  } finally {
    await server.close();
  }
});
