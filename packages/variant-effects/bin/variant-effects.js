#!/usr/bin/env node
import { parseArgs } from "node:util";
import { rejectDisallowedOptions, rejectEmptyStringOptions } from "@neurodesk/genomics-core/cli-io";
import { checkInstallation, runVariantEffects } from "../src/node.js";

const HELP = `Usage: variant-effects ANNOTATED_VCF OUTPUT_DIR [options]
       variant-effects self-check [--cache-dir DIR]

Parse Ensembl VEP (CSQ) and SnpEff (ANN) INFO annotations from a .vcf or
.vcf.gz file and summarize Sequence Ontology consequences, impact tiers, and
affected genes (CSV and JSON outputs; research use only).

Options:
  --impact ALL|HIGH_MODERATE|HIGH|MODERATE|LOW|MODIFIER
      Impact filter tier. Default ALL.
  --gene QUERY
      Case-insensitive gene symbol substring filter.
  --all-transcripts
      Emit all matching transcript annotations instead of picking the single
      worst matching consequence per VCF record.
  --pass-only
      Keep only FILTER=PASS records, matching the Variant Effects web app.
  --include-unfiltered
      With --pass-only, also keep unfiltered records with FILTER='.'.
  --offline
      Run strictly offline (variant-effects uses no network resources).
  -h, --help
      Show this help.`;

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      "cache-dir": { type: "string" },
      impact: { type: "string" },
      gene: { type: "string" },
      "all-transcripts": { type: "boolean" },
      "pass-only": { type: "boolean" },
      "include-unfiltered": { type: "boolean" },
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
        throw new Error("Provide one annotated VCF file and a new output directory. Use --help for options.");
      }
      const [inputPath, outputDir] = positionals;
      const result = await runVariantEffects({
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
