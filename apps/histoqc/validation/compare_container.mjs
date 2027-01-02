#!/usr/bin/env node
// Reproducible real-data validation script comparing apps/histoqc/src/core against
// the reference Neurodesk HistoQC 2.0.0 container on CVMFS:
//   /cvmfs/neurodesk.ardc.edu.au/containers/histoqc_2.0.0_20261204/histoqc_2.0.0_20261204.simg
//
// Usage:
//   TMPDIR=/storage/tmp node apps/histoqc/validation/compare_container.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode } from "fast-png";
import { runHistoQc } from "../src/core/pipeline.js";
import { detectPenMarks } from "../src/core/artifacts.js";

const SIMG = "/cvmfs/neurodesk.ardc.edu.au/containers/histoqc_2.0.0_20261204/histoqc_2.0.0_20261204.simg";
if (!existsSync(SIMG)) {
  console.error(`Reference HistoQC container not found at ${SIMG}`);
  process.exit(1);
}

const workDir = join(process.env.TMPDIR || tmpdir(), "histoqc-parity-check");
mkdirSync(workDir, { recursive: true });

function loadMaskPng(path) {
  const png = decode(readFileSync(path));
  const out = new Uint8Array(png.width * png.height);
  for (let i = 0; i < out.length; i++) out[i] = png.data[i * png.channels] > 127 ? 1 : 0;
  return out;
}

function diceIoU(a, b) {
  let inter = 0;
  let sa = 0;
  let sb = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i] ? 1 : 0;
    const vb = b[i] ? 1 : 0;
    if (va && vb) inter++;
    sa += va;
    sb += vb;
  }
  const union = sa + sb - inter;
  return {
    sa,
    sb,
    dice: sa + sb === 0 ? 1 : (2 * inter) / (sa + sb),
    iou: union === 0 ? 1 : inter / union,
  };
}

// Prepare tiled TIFFs from HistoQC bundled real slides + NextBrain fixture crop
execFileSync("apptainer", [
  "exec",
  "--bind",
  `${workDir}:${workDir}`,
  "--bind",
  `${process.cwd()}:${process.cwd()}`,
  SIMG,
  "python3",
  "-c",
  `
import tifffile, numpy as np
from PIL import Image
base = '/opt/histoqc/lib/python3.10/site-packages/histoqc/data/pen/1k_version'
for name in ['pen_green', 'pen_red']:
    im = Image.open(f'{base}/{name}.png').convert('RGB')
    tifffile.imwrite(f'${workDir}/{name}_tiled.tif', np.asarray(im), tile=(256,256), photometric='rgb', compression='deflate')
    im.convert('RGBA').save(f'${workDir}/{name}_input.png')
    Image.open(f'{base}/{name}_mask.png').convert('L').save(f'${workDir}/{name}_gt_mask.png')

nb = Image.open('apps/histoqc/test/fixtures/he_parity_crop.png').convert('RGB')
tifffile.imwrite(f'${workDir}/nextbrain_crop_tiled.tif', np.asarray(nb), tile=(128,128), photometric='rgb', compression='deflate')
nb.convert('RGBA').save(f'${workDir}/nextbrain_crop_input.png')
`,
], { stdio: "inherit" });

const iniPath = join(workDir, "parity.ini");
writeFileSync(
  iniPath,
  `[pipeline]
steps= BasicModule.getBasicStats
    LightDarkModule.getIntensityThresholdPercent:tissue
    LightDarkModule.getIntensityThresholdPercent:darktissue
    BubbleRegionByRegion.detectSmoothness
    MorphologyModule.removeFatlikeTissue
    MorphologyModule.fillSmallHoles
    MorphologyModule.removeSmallObjects
    BlurDetectionModule.identifyBlurryRegions
    BasicModule.finalProcessingSpur
    BasicModule.finalProcessingArea
    BrightContrastModule.getContrast
    BrightContrastModule.getBrightnessGray
    BrightContrastModule.getBrightnessByChannelinColorSpace:RGB
    BrightContrastModule.getBrightnessByChannelinColorSpace:YUV
    DeconvolutionModule.separateStains
    SaveModule.saveFinalMask
    BasicModule.finalComputations

[BaseImage.BaseImage]
image_work_size = 1.25x
base_mag = 1.25
confirm_base_mag = False
mask_statistics = relative2mask

[LightDarkModule.getIntensityThresholdPercent:tissue]
name: bright
upper_threshold: .9
lower_std: 10

[LightDarkModule.getIntensityThresholdPercent:darktissue]
name: dark
upper_threshold: .15
invert: true

[BubbleRegionByRegion.detectSmoothness]
threshold: .01
kernel_size: 10
min_object_size: 500

[MorphologyModule.removeFatlikeTissue]
kernel_size: 10
max_keep_size: 1000
fat_cell_size: 64

[MorphologyModule.fillSmallHoles]
min_size: 1000

[MorphologyModule.removeSmallObjects]
min_size: 64

[BlurDetectionModule.identifyBlurryRegions]
image_work_size = 1.25x
blur_radius: 7
blur_threshold: .015

[BasicModule.finalProcessingSpur]
disk_radius: 5

[BasicModule.finalProcessingArea]
area_threshold: 1000

[BrightContrastModule.getContrast]
limit_to_mask: True

[BrightContrastModule.getBrightnessGray]
limit_to_mask: True

[BrightContrastModule.getBrightnessByChannelinColorSpace:RGB]
limit_to_mask: True

[BrightContrastModule.getBrightnessByChannelinColorSpace:YUV]
limit_to_mask: True
to_color_space: YUV

[DeconvolutionModule.separateStains]
stain: hed_from_rgb
use_mask: True

[SaveModule.saveFinalMask]
overlay: True

[BasicModule.finalComputations]
mask_statistics = absolute
`,
);

const outDir = join(workDir, "out");
mkdirSync(outDir, { recursive: true });
execFileSync("apptainer", [
  "exec",
  "--bind",
  `${workDir}:${workDir}`,
  SIMG,
  "histoqc",
  "-c",
  iniPath,
  "-o",
  outDir,
  "-n",
  "1",
  "-f",
  join(workDir, "pen_green_tiled.tif"),
  join(workDir, "pen_red_tiled.tif"),
  join(workDir, "nextbrain_crop_tiled.tif"),
], { stdio: "inherit" });

const tsvLines = readFileSync(join(outDir, "results.tsv"), "utf8").trim().split("\n");
const headers = tsvLines.find((l) => l.startsWith("#dataset:")).replace(/^#dataset:/, "").split("\t");
const refRows = {};
for (const line of tsvLines) {
  if (line.startsWith("#")) continue;
  const cols = line.split("\t");
  const row = {};
  headers.forEach((h, i) => { row[h] = cols[i]; });
  refRows[row.filename] = row;
}

const checkedMetrics = [
  "bright",
  "dark",
  "flat_areas",
  "fatlike_tissue_removed_percent",
  "small_tissue_filled_percent",
  "small_tissue_removed_percent",
  "blurry_removed_percent",
  "spur_pixels",
  "areaThresh",
  "tenenGrad_contrast",
  "michelson_contrast",
  "rms_contrast",
  "grayscale_brightness",
  "grayscale_brightness_std",
  "chan1_brightness",
  "chan2_brightness",
  "chan3_brightness",
  "chan1_brightness_YUV",
  "chan2_brightness_YUV",
  "chan3_brightness_YUV",
  "deconv_c0_mean",
  "deconv_c1_mean",
  "deconv_c2_mean",
  "pixels_to_use",
];

for (const name of ["pen_green", "pen_red", "nextbrain_crop"]) {
  const fn = `${name}_tiled.tif`;
  const img = decode(readFileSync(join(workDir, `${name}_input.png`)));
  const run = runHistoQc(img.data, img.width, img.height, {
    detectPen: false,
    detectFolds: false,
    detectSmoothness: true,
    removeFatlike: true,
    blurRadius: 7,
    blurThreshold: 0.015,
    spurDiskRadius: 5,
    finalAreaThreshold: 1000,
  });

  const refMask = loadMaskPng(join(outDir, fn, `${fn}_mask_use.png`));
  const ov = diceIoU(run.masks.usable, refMask);
  console.log(`[PARITY] ${fn}: usable Dice=${ov.dice.toFixed(6)} IoU=${ov.iou.toFixed(6)} (${ov.sa} vs ${ov.sb})`);
  assert.ok(ov.dice > 0.9999, `${fn} usable mask Dice expected > 0.9999, got ${ov.dice}`);

  const ref = refRows[fn];
  for (const key of checkedMetrics) {
    const r = Number(ref[key]);
    const w = Number(run.metrics[key]);
    const rel = Math.abs(r) > 1e-12 ? Math.abs(w - r) / Math.abs(r) : Math.abs(w - r);
    assert.ok(rel < 1e-6, `${fn} ${key} rel error ${rel} (web=${w}, ref=${r})`);
  }

  if (name === "pen_green" || name === "pen_red") {
    const gtPen = loadMaskPng(join(workDir, `${name}_gt_mask.png`));
    const allOn = new Uint8Array(img.width * img.height).fill(1);
    const pen = detectPenMarks(img.data, allOn, img.width, img.height, { minArea: 64, dilateSize: 3 });
    const penOv = diceIoU(pen.mask, gtPen);
    console.log(`[PEN GT] ${name}: Dice=${penOv.dice.toFixed(4)} IoU=${penOv.iou.toFixed(4)}`);
    assert.ok(penOv.dice >= 0.84, `${name} pen Dice expected >= 0.84, got ${penOv.dice}`);
  }
}

console.log("All HistoQC container parity checks passed.");
