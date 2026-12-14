#!/usr/bin/env node
import { parseArgs } from "node:util";
import { rejectDisallowedOptions, rejectEmptyStringOptions } from "@neurodesk/genomics-core/cli-io";
import { checkInstallation, runExpressionDe } from "../src/node.js";

const HELP = `Usage: expression-de COUNTS DESIGN OUTPUT_DIR [options]
       expression-de self-check [--cache-dir DIR]

Normalize a raw RNA-seq count matrix (TSV/CSV) against a sample design table
using DESeq2-style median-of-ratios or CPM, then run limma-style empirical
Bayes moderated two-group t-tests with Benjamini-Hochberg FDR, matching
Expression DE.

Options:
  --norm median-of-ratios|cpm
      Library normalization method. Default median-of-ratios.
  --fdr N
      Adjusted p-value (FDR) cutoff (0.0001..0.5). Default 0.05.
  --lfc N
      Absolute log2 fold-change threshold (0..10). Default 1.0.
  --min-count N
      Minimum total raw counts across contrast samples (integer 0..1000000). Default 10.
  --group-col COL
      Design table column containing condition labels (auto-detected if omitted).
  --control GRP
      Control/reference condition name (auto-detected if omitted).
  --treated GRP
      Treated/comparison condition name (auto-detected if omitted).
  --offline
      Run strictly offline (expression-de uses no network resources).
  -h, --help
      Show this help.`;

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      "cache-dir": { type: "string" },
      norm: { type: "string" },
      fdr: { type: "string" },
      lfc: { type: "string" },
      "min-count": { type: "string" },
      "group-col": { type: "string" },
      control: { type: "string" },
      treated: { type: "string" },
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
      if (positionals.length !== 3) {
        throw new Error("Provide COUNTS, DESIGN, and a new OUTPUT_DIR. Use --help for options.");
      }
      const [countsPath, designPath, outputDir] = positionals;
      const result = await runExpressionDe({
        countsPath,
        designPath,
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
