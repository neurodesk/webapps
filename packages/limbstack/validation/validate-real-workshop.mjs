import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  classifyStudy,
  formatMetricsTable,
  normalizeStem,
  parseBval,
  parseBvec,
  parseNiftiBuffer,
  runLimbStackPipeline,
} from "../src/index.js";

const dir = process.argv[2] || "/storage/tmp/neurodesk-workshop-perth/extracted/NeuroDesk-Workshop-Perth";

async function collectFiles(root) {
  const out = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const p = join(root, entry.name);
    if (entry.isDirectory()) out.push(...(await collectFiles(p)));
    else out.push(p);
  }
  return out;
}

const allPaths = (await collectFiles(dir)).filter((p) => /\.(nii\.gz|nii|json|bval|bvec)$/i.test(p));
const sidecars = new Map();
const bvals = new Map();
const bvecs = new Map();

for (const p of allPaths) {
  const stem = normalizeStem(p);
  if (p.endsWith(".json")) sidecars.set(stem, JSON.parse(await readFile(p, "utf8")));
  else if (p.endsWith(".bval")) bvals.set(stem, parseBval(await readFile(p, "utf8")));
  else if (p.endsWith(".bvec")) bvecs.set(stem, parseBvec(await readFile(p, "utf8")));
}

const items = [];
for (const p of allPaths) {
  if (!/\.nii(\.gz)?$/i.test(p)) continue;
  const stem = normalizeStem(p);
  items.push({
    name: p.split("/").pop(),
    volume: parseNiftiBuffer(await readFile(p)),
    sidecar: sidecars.get(stem) ?? null,
    bval: bvals.get(stem) ?? null,
    bvec: bvecs.get(stem) ?? null,
  });
}

const study = classifyStudy(items);
console.log("Classified study:", JSON.stringify({
  bodyPart: study.bodyPart,
  acqMatrix: study.acqMatrix,
  counts: study.counts,
  stacks: study.stacks.map((s) => ({
    index: s.index,
    zCenter: Math.round(s.zRange.centerZ),
    fse: s.fse?.base,
    ute: [s.ute.e1?.base, s.ute.e2?.base],
    dwi: [s.dwi.ap?.base, s.dwi.pa?.base],
    mask: s.bodyMask?.base,
  })),
}, null, 2));

const t0 = Date.now();
const out = await runLimbStackPipeline(study, {
  blendMode: "linear",
  scaleFseIntensity: true,
  scaleDtiIntensity: true,
  registrationMode: "none",
  degibbs: false,
  sdcAndEddy: false,
  jointApPaTensor: true,
  runTractography: false,
  onLog: (msg, ch) => console.log(`[${ch}] ${msg}`),
});

console.log(`\nCompleted core pipeline on REAL 4-stack workshop leg in ${((Date.now() - t0) / 1000).toFixed(2)} s:`);
console.log("  FSE native dims:   ", out.fseNative?.dims);
console.log("  FSE resampled dims:", out.fseResampled?.dims);
console.log("  UTE dES dims:      ", out.uteDes?.dims);
console.log("  DTI stitched dims: ", out.dtiStitched?.dims);
if (out.tensor) {
  let sumFa = 0, sumMd = 0, cnt = 0;
  for (let i = 0; i < out.tensor.validMask.length; i++) {
    if (out.tensor.validMask[i]) {
      sumFa += out.tensor.fa.data[i];
      sumMd += out.tensor.md.data[i];
      cnt++;
    }
  }
  console.log(`  Whole-limb DTI:    ${cnt} valid voxels, mean FA=${(sumFa / cnt).toFixed(3)}, mean MD=${((sumMd / cnt) * 1000).toFixed(3)} x10^-3 mm^2/s`);
}
if (out.metrics.length) {
  console.log("\n" + formatMetricsTable(out.metrics));
}
