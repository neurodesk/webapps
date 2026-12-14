#!/usr/bin/env node
import { parseArgs } from "node:util";
import { rejectDisallowedOptions, rejectEmptyStringOptions } from "@neurodesk/genomics-core/cli-io";
import { checkInstallation, runVcfInspect } from "../src/node.js";

const HELP = `Usage: vcf-inspect VARIANTS OUTPUT_DIR [options]
       vcf-inspect self-check [--cache-dir DIR]

Stream a VCF (.vcf, .vcf.gz) file, filter variants, and compute Ts/Tv ratio,
allele type counts, and sample summaries (JSON, filtered VCF, and TSV outputs).
Defaults match the VCF Inspector web app (PASS-only filtering enabled by default).

Options:
  --pass-only
      Keep only FILTER=PASS records (default behavior; cannot combine with --all).
  --all
      Include all FILTER statuses (disables default PASS-only filtering).
  --include-unfiltered
      With PASS-only filtering, also keep records with FILTER='.'.
  --min-qual N
      Minimum QUAL score (>= 0; 0 disables the filter, matching the web app).
  --min-depth N
      Minimum INFO/DP or FORMAT/DP depth (>= 0; 0 disables the filter).
  --chrom CHROM
      Restrict to a single chromosome/contig name.
  --max-records N
      Maximum VCF records to scan (integer 1..5000000). Default 500000.
  --offline
      Run strictly offline (vcf-inspect uses no network resources).
  -h, --help
      Show this help.`;

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      "cache-dir": { type: "string" },
      "pass-only": { type: "boolean" },
      all: { type: "boolean" },
      "include-unfiltered": { type: "boolean" },
      "min-qual": { type: "string" },
      "min-depth": { type: "string" },
      chrom: { type: "string" },
      "max-records": { type: "string" },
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
        throw new Error("Provide one VCF input file and a new output directory. Use --help for options.");
      }
      const [inputPath, outputDir] = positionals;
      const result = await runVcfInspect({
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
