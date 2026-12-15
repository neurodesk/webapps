#!/usr/bin/env node
import { parseArgs } from "node:util";
import { rejectDisallowedOptions, rejectEmptyStringOptions } from "@neurodesk/genomics-core/cli-io";
import { checkInstallation, runPlasmidVerify } from "../src/node.js";

const HELP = `Usage: plasmid-verify READS [READS...] REFERENCE OUTPUT_DIR [options]
       plasmid-verify self-check [--cache-dir DIR]

Verify a circular or linear plasmid construct against Sanger (.ab1) or
FASTQ/FASTA reads, calling consensus sequence and feature-annotated SNP/indel
discrepancies, matching the Plasmid Verify web app.

Options:
  --min-depth N
      Minimum depth required to call a covered position/discrepancy (integer 1..100). Default 3.
  --min-alt-fraction F
      Minimum alternate allele fraction to report a discrepancy (0.05..1.0). Default 0.25.
  --linear
      Treat the reference construct as linear instead of circular.
  --offline
      Run strictly offline (plasmid-verify uses no network resources).
  -h, --help
      Show this help.`;

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      "cache-dir": { type: "string" },
      "min-depth": { type: "string" },
      "min-alt-fraction": { type: "string" },
      linear: { type: "boolean" },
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
        throw new Error("Provide at least one READS file, a plasmid REFERENCE file, and a new OUTPUT_DIR. Use --help for options.");
      }
      const outputDir = positionals.at(-1);
      const referencePath = positionals.at(-2);
      const readPaths = positionals.slice(0, -2);
      const result = await runPlasmidVerify({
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
