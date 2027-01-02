#!/usr/bin/env node
import { resolve } from "node:path";
import { buildParseArgsOptions, formatOptionsHelp, runCli } from "@neurodesk/node-drivers/cli";
import {
  assertNonEmptyString,
  checkInstallation,
  convertFiles,
  OPTIONS,
  rejectDisallowedFlags,
} from "../src/node.js";

const HELP = `Usage: omezarr-convert INPUT [INPUT2 ...] OUTPUT_DIR [options]
       omezarr-convert self-check [--cache-dir DIR]

Convert microscopy TIFF, OME-TIFF, PNG/JPEG sequences or NIfTI (.nii, .nii.gz)
to multiscale OME-Zarr (OME-NGFF 0.5 or 0.4), using the exact same readers and
writer as the OME-Zarr Converter web app.

Options:
${formatOptionsHelp(OPTIONS, { stringPlaceholder: "N" })}
  -h, --help
      Show this help

Writes <stem>.ozx (NGFF 0.5) or <stem>.ome.zarr.zip (NGFF 0.4), or a
<stem>.ome.zarr/ directory with --format dir, plus <stem>_summary.json into
OUTPUT_DIR, which must be new or empty unless --overwrite is passed.`;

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
    console.log(`0 model files: omezarr-convert has no external models to install in ${resolve(cacheDir ?? ".")}`);
  },
  async onRun({ values, positionals }) {
    if (values["cache-dir"] !== undefined) {
      throw new Error("--cache-dir only applies to self-check or download-models.");
    }
    if (positionals.length < 2) {
      throw new Error("Give one or more input files (or a directory) and an output directory. Use --help for options.");
    }
    const outputDir = positionals.at(-1);
    const inputs = positionals.slice(0, -1);
    const result = await convertFiles({
      inputs,
      outputDir,
      options: values,
    });
    process.stderr.write(
      `NGFF ${result.summary.ngffVersion} (${result.summary.method}) finished in ${result.seconds.toFixed(2)} s · ${result.summary.levels.length} levels, ${result.summary.chunksWritten} chunks\n`,
    );
    console.log(result.primaryOutput);
  },
});
