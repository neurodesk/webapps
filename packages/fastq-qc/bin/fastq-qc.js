#!/usr/bin/env node
import { parseArgs } from "node:util";
import { rejectDisallowedOptions, rejectEmptyStringOptions } from "@neurodesk/genomics-core/cli-io";
import { checkInstallation, runFastqQc } from "../src/node.js";

const HELP = `Usage: fastq-qc READS OUTPUT_DIR [options]
       fastq-qc self-check [--cache-dir DIR]

Stream a FASTQ (.fastq, .fq, .fastq.gz, .fq.gz) file and compute per-base Phred
quality, base composition, GC distribution, read lengths, duplication, and
adapter content, matching the FASTQ QC web app.

Options:
  --max-reads N
      Maximum reads to scan (integer 1..10000000). Default 250000.
  --phred auto|33|64
      Phred quality offset (auto, 33, or 64). Default auto.
  --offline
      Run strictly offline (fastq-qc uses no network resources).
  -h, --help
      Show this help.`;

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      "cache-dir": { type: "string" },
      "max-reads": { type: "string" },
      phred: { type: "string" },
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
      if (positionals.length !== 2) {
        throw new Error("Provide one FASTQ input file and a new output directory. Use --help for options.");
      }
      const [inputPath, outputDir] = positionals;
      const result = await runFastqQc({
        input: inputPath,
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
