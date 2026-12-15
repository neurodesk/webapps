#!/usr/bin/env node
import { parseArgs } from "node:util";
import { rejectDisallowedOptions, rejectEmptyStringOptions } from "@neurodesk/genomics-core/cli-io";
import { checkInstallation, runReadMapper } from "../src/node.js";

const HELP = `Usage: read-mapper READS [READS...] REFERENCE OUTPUT_DIR [options]
       read-mapper self-check [--cache-dir DIR]

Map FASTQ, FASTA, or Sanger AB1 reads to a small FASTA or GenBank reference
using canonical (k,w)-minimizer seeding and banded affine-gap alignment,
exporting coordinate-sorted BAM, BAI, and SAM, matching the Read Mapper web app.

Options:
  --k N
      Minimizer k-mer size (integer 7..15). Default 11.
  --w N
      Minimizer window size (integer 1..15). Default 5.
  --min-mapq N
      Minimum MAPQ to mark as mapped (integer 0..60). Default 0.
  --circular
      Enable circular origin-spanning reference alignment.
  --offline
      Run strictly offline (read-mapper uses no network resources).
  -h, --help
      Show this help.`;

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      "cache-dir": { type: "string" },
      k: { type: "string" },
      w: { type: "string" },
      "min-mapq": { type: "string" },
      circular: { type: "boolean" },
      offline: { type: "boolean" },
    },
  });

  if (values.help) {
    console.log(HELP);
  } else {
    rejectEmptyStringOptions(values);
    const [command] = positionals;
    if (command === "self-check") {
      if (positionals.length !== 1) throw new Error("self-check does not accept positional arguments.");
      rejectDisallowedOptions("self-check", values, ["cache-dir"]);
      console.log(JSON.stringify(await checkInstallation({ cacheDir: values["cache-dir"] })));
    } else {
      if (values["cache-dir"] !== undefined) {
        throw new Error("Option --cache-dir is only valid for self-check.");
      }
      if (positionals.length < 3) {
        throw new Error("Provide at least one READS file, a REFERENCE file, and a new OUTPUT_DIR. Use --help for options.");
      }
      const outputDir = positionals.at(-1);
      const referencePath = positionals.at(-2);
      const readPaths = positionals.slice(0, -2);
      const result = await runReadMapper({
        readPaths,
        referencePath,
        outputDir,
        options: values,
        onLog: (message) => process.stderr.write(`${message}\n`),
      });
      console.log(JSON.stringify(result));
    }
  }
} catch (error) {
  console.error(error?.message ?? String(error));
  process.exitCode = 1;
}
