#!/usr/bin/env node
process.env.ORT_DISABLE_TELEMETRY = "1";
import { buildParseArgsOptions, formatOptionsHelp, runCli } from "@neurodesk/node-drivers/cli";
import {
  assertNonEmptyString,
  checkInstallation,
  downloadModels,
  OPTIONS,
  rejectDisallowedFlags,
  segmentFile,
} from "../src/node.js";

const HELP = `Usage: cellpose INPUT OUTPUT_DIR [options]
       cellpose download-models [--cache-dir DIR] [--offline]
       cellpose self-check [--cache-dir DIR]

Segment cells and nuclei in 2D images or 3D multi-page TIFF/OME-TIFF stacks
using pretrained Cellpose 3 models (cyto3 and nuclei) on CPU, using the exact
same flow dynamics and mask clustering as the Cellpose web app.

Options:
${formatOptionsHelp(OPTIONS, { stringPlaceholder: "DIR" })}
  -h, --help
      Show this help

Writes <stem>_cellpose_labels.tif, <stem>_cellpose_cells.csv and
<stem>_cellpose_provenance.json into OUTPUT_DIR, which must be new or empty
unless --overwrite is passed.`;

await runCli({
  options: buildParseArgsOptions(OPTIONS),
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
    const models = await downloadModels({
      ...(cacheDir ? { cacheDir } : {}),
      ...(values.offline !== undefined ? { offline: Boolean(values.offline) } : {}),
      onProgress: (message) => process.stderr.write(`${message}\n`),
    });
    console.log(`${models.count} model files verified in ${models.directory}`);
  },
  async onRun({ values, positionals }) {
    if (positionals.length !== 2) {
      throw new Error("Give one input image/stack (TIFF, OME-TIFF or PNG) and an output directory. Use --help for options.");
    }
    const [inputPath, outputDir] = positionals;
    let lastStage = "";
    const result = await segmentFile({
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
      `Cellpose ${result.provenance.model} finished in ${result.seconds.toFixed(2)} s · ${result.count} cells\n`,
    );
    console.log(result.primaryOutput);
  },
});
