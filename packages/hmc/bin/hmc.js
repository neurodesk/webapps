#!/usr/bin/env node
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { correctFiles, prepareModels, checkInstallation } from "../src/node.js";
import metadata from "../package.json" with { type: "json" };

const HELP = `hmc DWI.nii.gz [DWI.bval DWI.bvec] OUTPUT [options]

  --bval FILE         Explicit bval file (default: sibling .bval beside DWI when omitted)
  --bvec FILE         Explicit bvec file (default: sibling .bvec beside DWI when omitted)
  --method gp|trivial  Estimator (default: gp)
  --mask FILE         Brain mask on the DWI grid (default: MindGrab CPU mean-b0)
  --sidecar FILE      Input JSON metadata to preserve
  --seed INTEGER      Registration and visit-order seed (default: 1234)
  --workers INTEGER   Concurrent registration workers (default: 2)
  --report FILE       Write a JSON run report for automation / scanner hosts
  --version           Print package version
  --help              Print this help

hmc self-check         Verify the bundled registration resampler
hmc download-models    Initialize the bundled CPU mask runtime

Validated scope and known differences: packages/hmc/README.md.
`;

try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    bval: { type: "string" }, bvec: { type: "string" },
    method: { type: "string", default: "gp" }, mask: { type: "string" }, sidecar: { type: "string" },
    seed: { type: "string", default: "1234" }, workers: { type: "string", default: "2" },
    help: { type: "boolean" }, version: { type: "boolean" },
    "cache-dir": { type: "string" }, report: { type: "string" },
  } });
  if (values["cache-dir"] && positionals[0] !== "download-models") throw new Error("--cache-dir applies to download-models only.");
  if (values.help) process.stdout.write(HELP);
  else if (values.version) console.log(metadata.version);
  else if (positionals.length === 1 && positionals[0] === "self-check") console.log(JSON.stringify(await checkInstallation()));
  else if (positionals.length === 1 && positionals[0] === "download-models") {
    await prepareModels();
    console.log("Pinned MindGrab CPU runtime ready; models are bundled.");
  }
  else {
    let dwi;
    let bval;
    let bvec;
    let output;
    if (positionals.length === 4) {
      [dwi, bval, bvec, output] = positionals;
    } else if (positionals.length === 2) {
      [dwi, output] = positionals;
      const stem = dwi.replace(/\.nii(\.gz)?$/i, "");
      bval = values.bval ?? `${stem}.bval`;
      bvec = values.bvec ?? `${stem}.bvec`;
    } else {
      throw new Error(HELP);
    }
    const controller = new AbortController();
    const cancel = () => controller.abort();
    process.once("SIGINT", cancel);
    process.once("SIGTERM", cancel);
    try {
      const result = await correctFiles({ dwi, bval, bvec, output, maskFile: values.mask, sidecarFile: values.sidecar,
        method: values.method, seed: Number(values.seed), workers: Number(values.workers), signal: controller.signal,
        onProgress: ({ stage, done, total }) => console.error(`${stage}: ${done}/${total}`),
      });
      if (values.report) {
        const roleFor = (name) => {
          if (name.endsWith(".nii.gz") || name.endsWith(".nii")) return "image";
          if (name.endsWith(".bval")) return "bval";
          if (name.endsWith(".bvec")) return "bvec";
          if (name.endsWith(".json")) return "sidecar";
          if (name.endsWith(".tsv")) return "motion";
          if (name.endsWith(".zip")) return "transforms";
          return null;
        };
        const outputs = Object.keys(result.files)
          .map((name) => ({ role: roleFor(name), path: resolve(join(result.output, name)) }))
          .filter((entry) => entry.role);
        await writeFile(resolve(values.report), `${JSON.stringify({
          schemaVersion: 1,
          app: "hmc",
          operation: "correct",
          ok: true,
          outputs,
          metrics: { method: values.method },
          warnings: [],
        }, null, 2)}\n`, "utf8");
      }
      console.log(result.output);
    } finally {
      process.removeListener("SIGINT", cancel);
      process.removeListener("SIGTERM", cancel);
    }
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = error.name === "AbortError" ? 130 : 1;
}
