#!/usr/bin/env node
import { resolve } from "node:path";
import { buildParseArgsOptions, formatOptionsHelp, runCli } from "@neurodesk/node-drivers/cli";
import {
  assertNonEmptyString,
  checkInstallation,
  deconvolveFile,
  OPTIONS,
  rejectDisallowedFlags,
} from "../src/node.js";

const HELP = `Usage: deconvolution INPUT OUTPUT_DIR [options]
       deconvolution self-check [--cache-dir DIR]

Widefield and confocal 3D microscopy deconvolution (Richardson-Lucy and RL-TV)
with a theoretical Gibson-Lanni or measured PSF, using the exact same Rust/WASM
core as the Deconvolution web app.

Options:
${formatOptionsHelp(OPTIONS, { stringPlaceholder: "PATH" })}
  -h, --help
      Show this help

Writes <stem>_deconvolved.tif, <stem>_deconvolved.nii.gz, <stem>_psf.tif and
<stem>_provenance.json into OUTPUT_DIR, which must be new or empty unless
--overwrite is passed.`;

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
    console.log(`0 model files: deconvolution has no external models to install in ${resolve(cacheDir ?? ".")}`);
  },
  async onRun({ values, positionals }) {
    if (values["cache-dir"] !== undefined) {
      throw new Error("--cache-dir only applies to self-check or download-models.");
    }
    if (positionals.length !== 2) {
      throw new Error("Give one input stack (TIFF or NIfTI) and an output directory. Use --help for options.");
    }
    const [inputPath, outputDir] = positionals;
    let lastStage = "";
    const result = await deconvolveFile({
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
      `${result.provenance.method} finished in ${result.seconds.toFixed(2)} s · PSF ${result.psfDims.slice().reverse().join(" × ")}\n`,
    );
    console.log(result.primaryOutput);
  },
});
