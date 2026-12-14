#!/usr/bin/env node
import { parseArgs } from "node:util";
import { rejectDisallowedOptions, rejectEmptyStringOptions } from "@neurodesk/genomics-core/cli-io";
import { checkInstallation, runCoverageQc } from "../src/node.js";

const HELP = `Usage: coverage-qc ALIGNED.bam [ALIGNED.bam.bai] [TARGETS.bed] OUTPUT_DIR [options]
       coverage-qc self-check [--cache-dir DIR]

Compute BAM sequencing depth, breadth of coverage (1x/10x/20x/30x), MAPQ, and
optional BED/GFF3 target QC using random-access BAI indexing when provided,
matching the Coverage QC web app.

Options:
  --bai PATH
      Companion .bai index file (alternatively pass as a positional input).
  --targets PATH
      BED/GFF3/GTF target intervals file (alternatively pass as a positional input).
  --min-mapq N
      Minimum mapping quality filter (integer 0..60). Default 0.
  --target-depth N
      Reference depth threshold for breadthTarget reporting (integer 1..500). Default 20.
  --include-duplicates
      Include PCR/optical duplicate reads (0x400 flag). Excluded by default.
  --offline
      Run strictly offline (coverage-qc uses no network resources).
  -h, --help
      Show this help.`;

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      "cache-dir": { type: "string" },
      bai: { type: "string" },
      targets: { type: "string" },
      "min-mapq": { type: "string" },
      "target-depth": { type: "string" },
      "include-duplicates": { type: "boolean" },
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
      if (positionals.length < 2 || positionals.length > 4) {
        throw new Error("Provide a .bam file (with optional .bai and .bed files) and a new output directory. Use --help for options.");
      }
      const outputDir = positionals.at(-1);
      const inputs = positionals.slice(0, -1);
      const result = await runCoverageQc({
        inputs,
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
