#!/usr/bin/env node
import { parseArgs } from "node:util";
import { rejectDisallowedOptions, rejectEmptyStringOptions } from "@neurodesk/genomics-core/cli-io";
import { checkInstallation, runIntervalTools } from "../src/node.js";

const HELP = `Usage: interval-tools TRACK_A [TRACK_B | GENOME_SIZES] OUTPUT_DIR [options]
       interval-tools self-check [--cache-dir DIR]

Perform bedtools-compatible genomic interval algebra (intersect, merge,
subtract, complement, jaccard) on BED/GFF3/GTF files (BED, per-chromosome CSV,
and JSON summary outputs).

For --op complement, an optional second positional .genome, .sizes, or .fai
file supplies full chromosome lengths; without it, complement uses observed
feature spans (0 to max end per contig).

Options:
  --op intersect|merge|subtract|complement|jaccard
      Interval operation to run. Default intersect.
  --strand-specific
      Require matching strand when comparing or merging intervals.
  --merge-distance N
      Maximum gap in bp to bridge during merge (integer 0..100000000). Default 0.
  --min-overlap N
      Minimum overlap in bp for intersect (integer 1..100000000). Default 1.
  --offline
      Run strictly offline (interval-tools uses no network resources).
  -h, --help
      Show this help.`;

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      "cache-dir": { type: "string" },
      op: { type: "string" },
      "strand-specific": { type: "boolean" },
      "merge-distance": { type: "string" },
      "min-overlap": { type: "string" },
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
      if (positionals.length < 2 || positionals.length > 3) {
        throw new Error("Provide Track A (and optional Track B / genome sizes file) plus a new output directory. Use --help for options.");
      }
      const outputDir = positionals.at(-1);
      const trackA = positionals[0];
      const trackB = positionals.length === 3 ? positionals[1] : null;
      const result = await runIntervalTools({
        trackA,
        trackB,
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
