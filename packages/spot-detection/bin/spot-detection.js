#!/usr/bin/env node
import { resolve } from "node:path";
import { buildParseArgsOptions, formatOptionsHelp, runCli } from "@neurodesk/node-drivers/cli";
import {
  assertNonEmptyString,
  checkInstallation,
  detectSpotsFile,
  OPTIONS,
  rejectDisallowedFlags,
} from "../src/node.js";

const HELP = `Usage: spot-detection INPUT OUTPUT_DIR [options]
       spot-detection self-check [--cache-dir DIR]

Detect smFISH spots in a 2D image or 3D TIFF stack with Big-FISH's LoG
detector, automatic elbow threshold, Gaussian sub-pixel localization and
optional per-cell counting, using the exact same pipeline as the Spot
detection web app.

Options:
${formatOptionsHelp(OPTIONS, { stringPlaceholder: "PATH" })}
  -h, --help
      Show this help

Writes <stem>[_mip]_spots.csv, <stem>[_mip]_spots.nii.gz, optional
<stem>[_mip]_cell_counts.csv (with --labels) and <stem>[_mip]_provenance.json
into OUTPUT_DIR, which must be new or empty unless --overwrite is passed.`;

await runCli({
  options: buildParseArgsOptions(OPTIONS, { "cache-dir": { type: "string" } }),
  help: HELP,
  async onSelfCheck({ values, positionals }) {
    if (positionals.length !== 1) throw new Error("self-check does not accept positional arguments.");
    rejectDisallowedFlags(values, new Set(["cache-dir", "help"]), "self-check");
    const cacheDir = assertNonEmptyString(values["cache-dir"], "cache-dir");
    console.log(JSON.stringify(await checkInstallation({ cacheDir })));
  },
  async onDownloadModels({ values, positionals }) {
    if (positionals.length !== 1) throw new Error("download-models does not accept positional arguments.");
    rejectDisallowedFlags(values, new Set(["cache-dir", "offline", "help"]), "download-models");
    const cacheDir = assertNonEmptyString(values["cache-dir"], "cache-dir");
    console.log(`0 model files: spot-detection has no external models to install in ${resolve(cacheDir ?? ".")}`);
  },
  async onRun({ values, positionals }) {
    if (values["cache-dir"] !== undefined) {
      throw new Error("--cache-dir only applies to self-check or download-models.");
    }
    if (positionals.length !== 2) {
      throw new Error("Give one input TIFF image/stack and an output directory. Use --help for options.");
    }
    const [inputPath, outputDir] = positionals;
    let lastStage = "";
    const result = await detectSpotsFile({
      input: inputPath,
      outputDir,
      options: values,
      onProgress: (_fraction, stage) => {
        if (stage && stage !== lastStage) {
          lastStage = stage;
          process.stderr.write(`${stage}\n`);
        }
      },
    });
    process.stderr.write(
      `Detected ${result.spots} spots (threshold ${result.threshold}) in ${result.seconds.toFixed(2)} s\n`,
    );
    console.log(result.primaryOutput);
  },
});
