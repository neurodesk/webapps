#!/usr/bin/env node
/**
 * Quantitative parity verification of the TypeScript NOMIS engine against the official
 * Neurodesk reference container (`vnmd/nomis_20220225:20261012`).
 *
 * Compares all 1,342 NOMIS measures across DK, DKT, and Destrieux atlases, all 5 container
 * covariate variants (full, age, sex, base, ignoreetiv), both official NOMIS Example subjects
 * (24157-m204-nis19-10672 & 24157-m204-nis20-10672), and FreeSurfer 6.0 `bert`.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { buildModelMeasureIndex, runNomis } from "../src/nomis-engine.ts";
import { parseDelimitedTable, parseNomisInputs, type NamedFileBytes } from "../src/parsers.ts";
import type { AtlasChoice, ModelVersion, NomisModelAsset } from "../src/types.ts";

const TMP = process.env.TMPDIR || "/storage/tmp";
const NOMIS_CONTAINER_ROOT =
  "/cvmfs/neurodesk.ardc.edu.au/containers/nomis_20220225_20261012/nomis_20220225_20261012.simg/opt/nomis";
const FS6_SUBJECTS_DIR =
  "/cvmfs/neurodesk.ardc.edu.au/containers/freesurfer_6.0.0_20261016/freesurfer_6.0.0_20261016.simg/opt/freesurfer-6.0.0/subjects";

function collectDirFiles(rootDir: string, prefix = ""): NamedFileBytes[] {
  const out: NamedFileBytes[] = [];
  for (const name of readdirSync(rootDir)) {
    const full = join(rootDir, name);
    const st = statSync(full);
    const rel = prefix ? `${prefix}/${name}` : name;
    if (st.isDirectory()) {
      out.push(...collectDirFiles(full, rel));
    } else if (
      name.endsWith(".stats") ||
      name.endsWith(".txt") ||
      name === "brain.mgz" ||
      name === "aparc+aseg.mgz" ||
      name === "aparc.DKTatlas+aseg.mgz" ||
      name === "aparc.a2009s+aseg.mgz" ||
      rel.endsWith("orig/001.mgz")
    ) {
      out.push({ name, relativePath: rel, bytes: new Uint8Array(readFileSync(full)) });
    }
  }
  return out;
}

function pearsonR(xs: number[], ys: number[]): number {
  const n = xs.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i++) {
    const a = xs[i] - mx;
    const b = ys[i] - my;
    num += a * b;
    dx += a * a;
    dy += b * b;
  }
  return num / Math.sqrt(dx * dy);
}

function compareAgainstRef(
  label: string,
  refDir: string,
  result: ReturnType<typeof runNomis>,
): { count: number; maxAbsDiff: number; rmse: number; r: number; coveredMeasures: Set<string> } {
  const tsValues: number[] = [];
  const refValues: number[] = [];
  const coveredMeasures = new Set<string>();
  let maxAbsDiff = 0;
  let worstKey = "";
  let sqErrSum = 0;

  const refZDir = join(refDir, "normative_z_scores");
  const csvFiles = readdirSync(refZDir).filter((f) => f.endsWith(".csv") && !f.startsWith("pred_"));

  for (const csvFile of csvFiles.sort()) {
    const text = readFileSync(join(refZDir, csvFile), "utf8");
    const { headers, rows } = parseDelimitedTable(text);
    for (const row of rows) {
      const sid = row["id"] ?? row[headers[0]];
      const subj = result.subjects.find((s) => s.id === sid);
      assert.ok(subj, `${label}: missing subject ${sid}`);
      for (const col of headers.slice(1)) {
        const refVal = Number(row[col]);
        if (!Number.isFinite(refVal)) continue;
        const m = subj.measures.find((item) => item.atlas === csvFile && item.measure === col);
        assert.ok(m, `${label}: missing measure ${csvFile}::${col} for ${sid}`);
        const diff = Math.abs(m.zScore - refVal);
        if (diff > maxAbsDiff) {
          maxAbsDiff = diff;
          worstKey = `${sid}/${csvFile}/${col} (ts=${m.zScore}, ref=${refVal})`;
        }
        sqErrSum += diff * diff;
        tsValues.push(m.zScore);
        refValues.push(refVal);
        coveredMeasures.add(`${csvFile}::${col}`);
      }
    }
  }

  const rmse = Math.sqrt(sqErrSum / tsValues.length);
  const r = pearsonR(tsValues, refValues);
  console.log(
    `[PARITY] ${label.padEnd(28)} n=${String(tsValues.length).padStart(4)}  unique=${String(coveredMeasures.size).padStart(4)}  maxAbsDiff=${maxAbsDiff.toExponential(3)}  RMSE=${rmse.toExponential(3)}  r=${r.toFixed(15)}`,
  );
  if (maxAbsDiff > 1e-10) {
    console.error(`  WORST: ${worstKey}`);
  }
  assert.ok(tsValues.length > 0, `${label}: expected >0 compared values`);
  assert.ok(maxAbsDiff < 1e-11, `${label}: maxAbsDiff ${maxAbsDiff} exceeded 1e-11 (${worstKey})`);
  assert.ok(rmse < 1e-12, `${label}: RMSE ${rmse} exceeded 1e-12`);
  assert.ok(r > 0.999999999999, `${label}: Pearson r ${r} below threshold`);
  return { count: tsValues.length, maxAbsDiff, rmse, r, coveredMeasures };
}

const modelJsonPath = join(TMP, "nomis-models", "nomis-models-v1.json");
const models = JSON.parse(readFileSync(modelJsonPath, "utf8")) as NomisModelAsset;
const index = buildModelMeasureIndex(models);

// 1. Official NOMIS Example (2 subjects) across ALL 3 atlases (DK, DKT, Destrieux) -> ALL 1,342 measures!
const exampleFsDir = join(NOMIS_CONTAINER_ROOT, "Example", "freesurfer_dir");
const exampleFiles = [
  ...collectDirFiles(exampleFsDir),
  {
    name: "csv_example_ageandsex.csv",
    relativePath: "csv_example_ageandsex.csv",
    bytes: new Uint8Array(readFileSync(join(NOMIS_CONTAINER_ROOT, "Example", "csv_example_ageandsex.csv"))),
  },
];
const exampleSubjects = parseNomisInputs(exampleFiles, index);
assert.equal(exampleSubjects.length, 2);

const allCovered = new Set<string>();
for (const atlas of ["DK", "DKT", "Destrieux"] as AtlasChoice[]) {
  const res = runNomis(exampleSubjects, models, {
    atlas,
    modelVersion: "full",
    outlierThreshold: 1.96,
  });
  const stats = compareAgainstRef(`Example full (${atlas})`, join(TMP, "nomis-ref-test", `full_${atlas}`), res);
  for (const k of stats.coveredMeasures) allCovered.add(k);
}
console.log(`[PARITY] Total unique NOMIS measures verified across DK+DKT+Destrieux: ${allCovered.size} / ${models.measure_count}`);
assert.equal(allCovered.size, models.measure_count, "All 1,342 NOMIS measures must be verified!");

// 2. All 4 additional container covariate variants on Example (DK)
for (const [dirName, version] of [
  ["age", "age"],
  ["sex", "sex"],
  ["base", "base"],
  ["noetiv", "age_sex_iq"],
] as Array<[string, ModelVersion]>) {
  const res = runNomis(exampleSubjects, models, {
    atlas: "DK",
    modelVersion: version,
    outlierThreshold: 1.96,
  });
  compareAgainstRef(`Example variant (${version})`, join(TMP, "nomis-ref-variants", dirName), res);
}

// 3. FreeSurfer 6.0 `bert` subject (DK)
const bertDir = join(FS6_SUBJECTS_DIR, "bert");
const bertFiles = [
  ...collectDirFiles(bertDir, "bert"),
  {
    name: "bert.csv",
    relativePath: "bert.csv",
    bytes: new TextEncoder().encode("id,age,sex\nbert,35,M\n"),
  },
];
const bertSubjects = parseNomisInputs(bertFiles, index);
assert.equal(bertSubjects.length, 1);
const bertRes = runNomis(bertSubjects, models, {
  atlas: "DK",
  modelVersion: "full",
  outlierThreshold: 1.96,
});
compareAgainstRef("FreeSurfer 6.0 bert (DK)", join(TMP, "nomis-ref-bert", "out"), bertRes);

// 4. Staged ZIP & Tabular CSV example parity against container Example/full_DK
const zipPath = join(TMP, "nomis-hf-stage", "examples", "24157-m204-nis19-10672_fs6.zip");
const zipSubjects = parseNomisInputs(
  [{ name: "24157-m204-nis19-10672_fs6.zip", relativePath: "24157-m204-nis19-10672_fs6.zip", bytes: new Uint8Array(readFileSync(zipPath)) }],
  index,
);
assert.equal(zipSubjects.length, 1);
const zipRes = runNomis(zipSubjects, models, { atlas: "DK", modelVersion: "full", outlierThreshold: 1.96 });
// Compare single subject from ZIP against full_DK reference
const refAseg = parseDelimitedTable(readFileSync(join(TMP, "nomis-ref-test", "full_DK", "normative_z_scores", "aseg.csv"), "utf8"));
const refRow = refAseg.rows.find((r) => r.id === "24157-m204-nis19-10672")!;
let zipMaxDiff = 0;
for (const col of refAseg.headers.slice(1)) {
  const m = zipRes.subjects[0].measures.find((x) => x.atlas === "aseg.csv" && x.measure === col)!;
  zipMaxDiff = Math.max(zipMaxDiff, Math.abs(m.zScore - Number(refRow[col])));
}
console.log(`[PARITY] Pinned ZIP example (aseg)   maxAbsDiff=${zipMaxDiff.toExponential(3)}`);
assert.ok(zipMaxDiff < 1e-12);

const csvPath = join(TMP, "nomis-hf-stage", "examples", "nomis_two_subjects_cohort.csv");
const csvSubjects = parseNomisInputs(
  [{ name: "nomis_two_subjects_cohort.csv", relativePath: "nomis_two_subjects_cohort.csv", bytes: new Uint8Array(readFileSync(csvPath)) }],
  index,
);
const csvRes = runNomis(csvSubjects, models, { atlas: "DK", modelVersion: "full", outlierThreshold: 1.96 });
compareAgainstRef("Pinned CSV cohort (DK)", join(TMP, "nomis-ref-test", "full_DK"), csvRes);

console.log("ALL REAL-DATA CONTAINER PARITY CHECKS PASSED!");
