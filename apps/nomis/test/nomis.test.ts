import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { gzipSync, zipSync } from "fflate";
import {
  computeAsegCnr,
  computeCorticalCnr,
  decompressMgz,
  parseMghHeader,
  parseMghVolume,
  readMgzVoxelVolume,
} from "../src/mgz.ts";
import {
  buildModelMeasureIndex,
  normalCdf,
  runNomis,
  serializeDelimitedReport,
  serializeJsonReport,
} from "../src/nomis-engine.ts";
import {
  isRelevantNomisFile,
  parseAsegStats,
  parseCorticalStats,
  parseDelimitedTable,
  parseNomisInputs,
  parseSubfieldVolumesTxt,
  parseWmparcStats,
} from "../src/parsers.ts";
import {
  renderAsymmetryScatter,
  renderDistributionPlot,
  renderTopDeviationsPlot,
} from "../src/plots.ts";
import type { ModelVersion, NomisModelAsset, ParsedSubjectInput } from "../src/types.ts";

interface ReferenceFixture {
  subjectId: string;
  age: number;
  sex: "F" | "M";
  voxel: number;
  etiv: number;
  surfaceholes: number;
  raw: Record<string, Record<string, number>>;
  cnr: Record<string, Record<string, number>>;
  model: NomisModelAsset;
  golden: Record<string, Record<string, Record<string, number>>>;
}

const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/reference-subset.json", import.meta.url), "utf8"),
) as ReferenceFixture;

function buildSyntheticMgh(
  dims: [number, number, number],
  zooms: [number, number, number],
  dtype: 0 | 1 | 3 | 4,
  values: number[],
): Uint8Array {
  const elemSize = dtype === 0 ? 1 : dtype === 4 ? 2 : 4;
  const buf = new ArrayBuffer(284 + values.length * elemSize);
  const view = new DataView(buf);
  view.setInt32(0, 1, false);
  view.setInt32(4, dims[0], false);
  view.setInt32(8, dims[1], false);
  view.setInt32(12, dims[2], false);
  view.setInt32(16, 1, false);
  view.setInt32(20, dtype, false);
  view.setInt16(28, 1, false);
  view.setFloat32(30, zooms[0], false);
  view.setFloat32(34, zooms[1], false);
  view.setFloat32(38, zooms[2], false);
  let off = 284;
  for (const v of values) {
    if (dtype === 0) view.setUint8(off, v);
    else if (dtype === 4) view.setInt16(off, v, false);
    else if (dtype === 1) view.setInt32(off, v, false);
    else view.setFloat32(off, v, false);
    off += elemSize;
  }
  return new Uint8Array(buf);
}

test("MGZ header, voxel volume, 3D dimension guard, bounded gunzip, and regional CNR match exact sample-SD definition", () => {
  const zooms: [number, number, number] = [0.8, 1.0, 1.25];
  const brainValues = [100, 102, 104, 106, 70, 72, 74, 76, 60, 62, 64, 66];
  const parcValues = [2, 2, 41, 41, 1001, 1001, 1001, 1001, 17, 17, 17, 17];
  const brainMgz = gzipSync(buildSyntheticMgh([2, 2, 3], zooms, 0, brainValues));
  const parcMgz = gzipSync(buildSyntheticMgh([2, 2, 3], zooms, 1, parcValues));
  const transposedParcMgz = gzipSync(buildSyntheticMgh([3, 2, 2], zooms, 1, parcValues));

  const header = parseMghHeader(brainMgz);
  assert.deepEqual([header.width, header.height, header.depth], [2, 2, 3]);
  assert.ok(Math.abs(readMgzVoxelVolume(brainMgz) - 1.0) < 1e-6);

  const brainVol = parseMghVolume(brainMgz);
  const parcVol = parseMghVolume(parcMgz);
  const transposedVol = parseMghVolume(transposedParcMgz);

  // Transposed 3D shapes with identical total voxel counts must be rejected
  assert.throws(() => computeAsegCnr(brainVol, transposedVol), /dimension mismatch/i);

  const asegCnr = computeAsegCnr(brainVol, parcVol);
  const dkCnr = computeCorticalCnr(brainVol, parcVol, "DK");
  const wmVar = 20 / 3;
  assert.ok(Math.abs(asegCnr["left-hippocampus_cnr"] - (63 - 103) ** 2 / (2 * wmVar)) < 1e-12);
  assert.ok(Math.abs(dkCnr.lh["bankssts_cnr"] - (73 - 103) ** 2 / (2 * wmVar)) < 1e-12);

  // Bounded decompression rejects streams exceeding maxBytes before allocating unbounded buffers
  assert.throws(() => decompressMgz(brainMgz, 128), /exceeds maximum allowed size/i);
  assert.throws(() => parseMghHeader(brainMgz.subarray(0, brainMgz.length - 6)), /truncated|damaged/i);
});

test("FreeSurfer stats parsers extract aseg, composite CC/ventricles, cortical, wmparc, subfields, and version warnings", () => {
  const asegText = [
    "# Title Segmentation Statistics",
    "# generating_program freesurfer-linux-centos7_x86_64-7.4.1-20230613",
    "# subjectname sub-01",
    "# Measure BrainSeg, BrainSegVol, Brain Segmentation Volume, 1176161.0, mm^3",
    "# Measure EstimatedTotalIntraCranialVol, eTIV, Estimated Total Intracranial Volume, 1571062.275911, mm^3",
    "# Measure SurfaceHoles, SurfaceHoles, Total number of defect holes, 34, unitless",
    " 1 17 4183 4183.0 Left-Hippocampus 70.1 5.2 50 90 40",
    " 2 14 500 500.0 3rd-Ventricle 25.0 3.0 10 40 30",
    " 3 15 800 800.0 4th-Ventricle 25.0 3.0 10 40 30",
    " 4 5 200 200.0 Left-Inf-Lat-Vent 25.0 3.0 10 40 30",
    " 5 4 3825.8 3825.8 Left-Lateral-Ventricle 25.0 3.0 10 40 30",
    " 6 44 250 250.0 Right-Inf-Lat-Vent 25.0 3.0 10 40 30",
    " 7 43 3602.9 3602.9 Right-Lateral-Ventricle 25.0 3.0 10 40 30",
    " 8 251 800 800.0 CC_Posterior 100 5 80 120 40",
    " 9 252 400 400.0 CC_Mid_Posterior 100 5 80 120 40",
    " 10 253 500 500.0 CC_Central 100 5 80 120 40",
    " 11 254 600 600.0 CC_Mid_Anterior 100 5 80 120 40",
    " 12 255 1031.7 1031.7 CC_Anterior 100 5 80 120 40",
  ].join("\n");

  const aseg = parseAsegStats(asegText);
  assert.equal(aseg.subjectName, "sub-01");
  assert.match(aseg.warning ?? "", /FreeSurfer 7\.4/);
  assert.equal(aseg.bigRegions["etiv"], 1571062.275911);
  assert.equal(aseg.bigRegions["surfaceholes"], 34);
  assert.equal(aseg.aseg["left-hippocampus"], 4183);
  assert.ok(Math.abs(aseg.aseg["cc"] - 3331.7) < 1e-9);
  assert.ok(Math.abs(aseg.aseg["ventricles"] - 9178.7) < 1e-9);

  const aparcText = [
    "# Measure Cortex, WhiteSurfArea, White Surface Total Area, 82500.5, mm^2",
    "# Measure Cortex, MeanThickness, Mean Thickness, 2.52917, mm",
    "bankssts 1200 950 2300 2.524 0.45 0.12 0.02 10 1.2",
    "entorhinal 500 410 1953 3.410 0.55 0.11 0.03 8 0.9",
  ].join("\n");
  const dk = parseCorticalStats(aparcText, false);
  assert.equal(dk.measures["bankssts_thickavg"], 2.524);
  assert.equal(dk.measures["entorhinal_grayvol"], 1953);
  assert.equal(dk.headerSummary["meanthickness"], 2.52917);

  const pial = parseCorticalStats(aparcText, true);
  assert.equal(pial.measures["bankssts_surfarea"], 950);
  assert.equal(pial.measures["bankssts_thickavg"], undefined);

  const wm = parseWmparcStats(
    " 1 3001 2500 2500.0 wm-lh-bankssts 95 5 80 110 30\n 2 17 4000 4000.0 Left-Hippocampus 70 4 55 85 30\n",
  );
  assert.equal(wm["wm-lh-bankssts"], 2500);
  assert.equal(wm["left-hippocampus"], undefined);

  const sub = parseSubfieldVolumesTxt("CA1 678.156837\nsubicular 412.5\n");
  assert.equal(sub["ca1"], 678.156837);
});

test("NOMIS regression engine reproduces reference container Z-scores to <1e-12 across all 5 container variants", () => {
  const subject: ParsedSubjectInput = {
    id: fixture.subjectId,
    sourceType: "freesurfer",
    covariates: {
      age: fixture.age,
      sex: fixture.sex,
      etiv: fixture.etiv,
      surfaceHoles: fixture.surfaceholes,
      eulerNumber: null,
      voxelSize: fixture.voxel,
      manufacturer: null,
      fieldStrength: null,
    },
    atlasMeasures: fixture.raw,
    cnrTables: fixture.cnr,
    cnrSource: "csv",
    voxelSource: "csv",
    surfaceHolesSource: "aseg",
    etivSource: "aseg",
    detectedAtlases: ["DK"],
    filesLoaded: ["fixture"],
    warnings: [],
  };

  for (const version of ["full", "age", "sex", "base", "age_sex_iq"] as ModelVersion[]) {
    const res = runNomis([subject], fixture.model, {
      atlas: "DK",
      modelVersion: version,
      outlierThreshold: 1.96,
    });
    assert.equal(res.subjects.length, 1);
    const subjRes = res.subjects[0];
    assert.equal(subjRes.measures.length, 14);

    let maxDiff = 0;
    for (const [atlas, expectedMap] of Object.entries(fixture.golden[version])) {
      for (const [measure, expectedZ] of Object.entries(expectedMap)) {
        const hit = subjRes.measures.find((m) => m.atlas === atlas && m.measure === measure);
        assert.ok(hit, `${version}: missing ${atlas}/${measure}`);
        maxDiff = Math.max(maxDiff, Math.abs(hit.zScore - expectedZ));
      }
    }
    assert.ok(maxDiff < 1e-12, `${version}: maxDiff=${maxDiff} exceeded 1e-12`);
  }

  // Fallback voxelSize never overrides a real input voxel size (B1 / M1 regression)
  const withSmallVoxel: ParsedSubjectInput = {
    ...subject,
    covariates: { ...subject.covariates, voxelSize: 0.512 },
    voxelSource: "mgz",
  };
  const fallbackRun = runNomis([withSmallVoxel], fixture.model, {
    atlas: "DK",
    modelVersion: "full",
    outlierThreshold: 1.96,
    voxelSizeOverride: null,
    voxelSizeFallback: 1.0,
  });
  assert.equal(fallbackRun.subjects[0].covariatesUsed.voxelSize, 0.512);
  assert.equal(fallbackRun.subjects[0].covariatesUsed.voxelSource, "mgz");

  // Negative overrides are rejected (M2 regression)
  assert.throws(
    () =>
      runNomis([subject], fixture.model, {
        atlas: "DK",
        modelVersion: "full",
        outlierThreshold: 1.96,
        etivOverride: -5,
      }),
    /eTIV override must be positive/i,
  );
  assert.throws(
    () =>
      runNomis([subject], fixture.model, {
        atlas: "DK",
        modelVersion: "full",
        outlierThreshold: 1.96,
        surfaceHolesOverride: -3,
      }),
    /SurfaceHoles override must be positive/i,
  );

  // Formula neutralization protects CSV/TSV exports while preserving negative numbers (M7 regression)
  const formulaSubject: ParsedSubjectInput = {
    ...subject,
    id: '=HYPERLINK("https://evil.test","click")',
  };
  const formulaRes = runNomis([formulaSubject], fixture.model, {
    atlas: "DK",
    modelVersion: "full",
    outlierThreshold: 1.96,
  });
  const csv = serializeDelimitedReport(formulaRes, ",");
  const tsv = serializeDelimitedReport(formulaRes, "\t");
  const json = JSON.parse(serializeJsonReport(formulaRes));
  assert.match(csv, /\n"'=HYPERLINK/);
  assert.match(csv, /,-1\.870150,/); // negative numeric Z-score NOT prefixed with apostrophe
  assert.equal(parseDelimitedTable(csv).rows.length, 14);
  assert.equal(parseDelimitedTable(tsv).rows.length, 14);
  assert.equal(json.subjects[0].measures.length, 14);

  // Centiles, asymmetry, and SVG plots
  const fullRes = runNomis([subject], fixture.model, {
    atlas: "DK",
    modelVersion: "full",
    outlierThreshold: 1.96,
  });
  const s = fullRes.subjects[0];
  assert.equal(s.asymmetry.length, 5);
  assert.equal(s.outliers.length, 2);
  assert.ok(Math.abs(normalCdf(0) - 0.5) < 1e-7);
  assert.ok(Math.abs(normalCdf(1.95996398454) - 0.975) < 1e-6);
  assert.match(renderDistributionPlot(s.measures, 1.96), /<svg[\s\S]*nomis-ref-curve/);
  assert.match(renderTopDeviationsPlot(s.measures, 1.96), /<svg[\s\S]*entorhinal_grayvol/);
  assert.match(renderAsymmetryScatter(s.asymmetry, 1.96), /<svg[\s\S]*Left hemisphere Z-score/);
});

test("Missing cortical CNR does not fall back to totalgrayvol_cnr and case-folds DKT CNR keys (B2 regression)", () => {
  const onlyAsegCnr: ParsedSubjectInput = {
    id: fixture.subjectId,
    sourceType: "freesurfer",
    covariates: {
      age: fixture.age,
      sex: fixture.sex,
      etiv: fixture.etiv,
      surfaceHoles: fixture.surfaceholes,
      eulerNumber: null,
      voxelSize: fixture.voxel,
      manufacturer: null,
      fieldStrength: null,
    },
    atlasMeasures: fixture.raw,
    // Supply ONLY aseg CNR (no lh.aparc / rh.aparc cortical CNR)
    cnrTables: { aseg: fixture.cnr.aseg },
    cnrSource: "csv",
    voxelSource: "csv",
    surfaceHolesSource: "aseg",
    etivSource: "aseg",
    detectedAtlases: ["DK"],
    filesLoaded: ["fixture"],
    warnings: [],
  };

  const res = runNomis([onlyAsegCnr], fixture.model, {
    atlas: "DK",
    modelVersion: "full",
    outlierThreshold: 1.96,
  });
  const subj = res.subjects[0];
  const banks = subj.measures.find((m) => m.atlas === "lh.aparc.csv" && m.measure === "bankssts_thickavg")!;
  // Must use model.mc (normative_mean), NOT aseg totalgrayvol_cnr!
  assert.equal(banks.cnrSource, "normative_mean");
  assert.equal(banks.cnrValue, fixture.model.atlases["lh.aparc.csv"]["bankssts_thickavg"].mc);
  assert.equal(subj.covariatesUsed.cnrSource, "partial_csv");
  assert.ok(subj.warnings.some((w) => w.includes("cortical CNR for DK")));

  // DKT CNR CSV key case-folding (lh.aparc.DKTatlas.csv -> lh.aparc.dktatlas) AND partial cortical-only CNR warning
  const dktModel: NomisModelAsset = {
    ...fixture.model,
    atlases: {
      ...fixture.model.atlases,
      "lh.aparc.DKTatlas.csv": {
        entorhinal_thickavg: {
          mc: 7.503145709332927,
          mse: 0.08618239154307251,
          ni: 3.3904383706877677,
          nf: [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12],
          nc: [
            -0.0020651028852203355, -0.10251309196477579, -0.025958165080215586,
            0.009415866590791721, -0.0010821307203529894, -0.017622960116458523,
            0.0022184015635194764, 1.1037542107368338e-7, -3.7844014910239573e-13,
            6.176078096983045e-8, -6.100031022733715e-9, 0.011066493910736488,
          ],
          mi: 0.020031895940300762,
          mf: [0, 1, 2, 4, 3],
          mcof: [
            0.0011017396613426462, -0.0001150573512984561, -0.0000022154512131712673,
            -0.0006955674707545516, 0.04474687188743473,
          ],
        },
      },
    },
  };
  const dktIndex = buildModelMeasureIndex(dktModel);
  const enc = new TextEncoder();
  const dktParsed = parseNomisInputs(
    [
      {
        name: "aseg.stats",
        relativePath: "s1/stats/aseg.stats",
        bytes: enc.encode(
          "# Measure EstimatedTotalIntraCranialVol, eTIV, eTIV, 1500000, mm^3\n" +
            "# Measure SurfaceHoles, SurfaceHoles, holes, 30, unitless\n" +
            " 1 17 4000 4000.0 Left-Hippocampus 70 5 50 90 40\n",
        ),
      },
      {
        name: "lh.aparc.DKTatlas.stats",
        relativePath: "s1/stats/lh.aparc.DKTatlas.stats",
        bytes: enc.encode("entorhinal 500 410 1953 3.410 0.55 0.11 0.03 8 0.9\n"),
      },
      {
        name: "lh.aparc.DKTatlas.csv",
        relativePath: "lh.aparc.DKTatlas.csv",
        bytes: enc.encode("subject_id,entorhinal_cnr,cuneus_cnr,insula_cnr\ns1,2.0,4.0,5.0\n"),
      },
      {
        name: "subjects.csv",
        relativePath: "subjects.csv",
        bytes: enc.encode("SubjectID,age,sex\ns1,55,F\n"),
      },
    ],
    dktIndex,
  );
  const dktRun = runNomis(dktParsed, dktModel, {
    atlas: "DKT",
    modelVersion: "full",
    outlierThreshold: 1.96,
  });
  const dktSubj = dktRun.subjects[0];
  const dktEnto = dktSubj.measures.find(
    (m) => m.atlas === "lh.aparc.DKTatlas.csv" && m.measure === "entorhinal_thickavg",
  )!;
  const dktHippo = dktSubj.measures.find(
    (m) => m.atlas === "aseg.csv" && m.measure === "left-hippocampus",
  )!;
  assert.equal(dktEnto.cnrSource, "csv");
  assert.equal(dktEnto.cnrValue, 2.0);
  // Compare against a run without DKT CNR to ensure Z-score actually changed (catches case-folding regression)
  const dktNoCnr = runNomis(
    [{ ...dktParsed[0], cnrTables: {}, cnrSource: "normative_mean" }],
    dktModel,
    { atlas: "DKT", modelVersion: "full", outlierThreshold: 1.96 },
  );
  const dktEntoMeanCnr = dktNoCnr.subjects[0].measures.find(
    (m) => m.atlas === "lh.aparc.DKTatlas.csv" && m.measure === "entorhinal_thickavg",
  )!;
  assert.ok(Math.abs(dktEnto.zScore - dktEntoMeanCnr.zScore) > 0.5);
  // Cortical-only CNR CSV leaves aseg at normative_mean with an explicit warning
  assert.equal(dktHippo.cnrSource, "normative_mean");
  assert.equal(dktSubj.covariatesUsed.cnrSource, "partial_csv");
  assert.ok(dktSubj.warnings.some((w) => w.includes("whole-brain/subcortical (aseg) CNR")));
});

test("Repeated IDs stay distinct, wrapper MRI folders and twin ZIPs never collide, and nested covariates match (R2 High #3/#4 & Medium #1/#4 regression)", () => {
  const index = buildModelMeasureIndex(fixture.model);
  const enc = new TextEncoder();
  const makeAseg = (vol: number, id?: string) =>
    `${id ? `# subjectname ${id}\n` : ""}# Measure eTIV, eTIV, eTIV, 1500000, mm^3\n# Measure SurfaceHoles, SurfaceHoles, h, 30, unitless\n 1 17 ${vol} ${vol}.0 Left-Hippocampus 70 5 50 90 40\n`;

  // 1. Repeated IDs within ONE morphometry table must NOT merge into one subject
  const repeatedParsed = parseNomisInputs(
    [
      {
        name: "sessions.csv",
        relativePath: "sessions.csv",
        bytes: enc.encode(
          "participant_id,session,age,sex,etiv,surfaceholes,voxel,left-hippocampus\n" +
            "sub-01,1,50,F,1500000,30,1,4000\n" +
            "sub-01,2,70,F,1500000,30,1,2500\n",
        ),
      },
    ],
    index,
  );
  const uniqueControl = parseNomisInputs(
    [
      {
        name: "unique.csv",
        relativePath: "unique.csv",
        bytes: enc.encode(
          "participant_id,session,age,sex,etiv,surfaceholes,voxel,left-hippocampus\n" +
            "sub-01a,1,50,F,1500000,30,1,4000\n" +
            "sub-01b,2,70,F,1500000,30,1,2500\n",
        ),
      },
    ],
    index,
  );
  const repRun = runNomis(repeatedParsed, fixture.model, {
    atlas: "DK",
    modelVersion: "full",
    outlierThreshold: 1.96,
  });
  const ctrlRun = runNomis(uniqueControl, fixture.model, {
    atlas: "DK",
    modelVersion: "full",
    outlierThreshold: 1.96,
  });
  assert.equal(repRun.subjects.length, 2);
  assert.deepEqual(
    repRun.subjects.map((s) => s.id),
    ["sub-01#1", "sub-01#2"],
  );
  assert.ok(repRun.subjects[0].warnings.some((w) => w.includes("appeared multiple times")));
  assert.ok(Math.abs(repRun.subjects[0].measures[0].zScore - ctrlRun.subjects[0].measures[0].zScore) < 1e-12);
  assert.ok(Math.abs(repRun.subjects[1].measures[0].zScore - ctrlRun.subjects[1].measures[0].zScore) < 1e-12);

  // Duplicate IDs in a covariates-only table keep the first row and warn
  const dupCov = parseNomisInputs(
    [
      { name: "aseg.stats", relativePath: "sub-01/stats/aseg.stats", bytes: enc.encode(makeAseg(4000)) },
      {
        name: "participants.tsv",
        relativePath: "participants.tsv",
        bytes: enc.encode("participant_id\tsession\tage\tsex\nsub-01\t1\t50\tF\nsub-01\t2\t70\tF\n"),
      },
    ],
    index,
  );
  assert.equal(dupCov.length, 1);
  assert.equal(dupCov[0].covariates.age, 50);
  assert.ok(dupCov[0].warnings.some((w) => w.includes("Duplicate subject ID")));

  // 2. Parent wrapper folders named MRI or mri must NOT collapse child subjects
  const mriWrapper = parseNomisInputs(
    [
      { name: "aseg.stats", relativePath: "study/MRI/s1/stats/aseg.stats", bytes: enc.encode(makeAseg(4000)) },
      { name: "aseg.stats", relativePath: "study/MRI/s2/stats/aseg.stats", bytes: enc.encode(makeAseg(2500)) },
    ],
    index,
  );
  assert.deepEqual(
    mriWrapper.map((s) => s.id).sort(),
    ["s1", "s2"],
  );
  assert.equal(mriWrapper.find((s) => s.id === "s1")!.atlasMeasures["aseg.csv"]["left-hippocampus"], 4000);
  assert.equal(mriWrapper.find((s) => s.id === "s2")!.atlasMeasures["aseg.csv"]["left-hippocampus"], 2500);

  // 3. Two ZIPs with identical inner folder name OR stats/ at root remain distinct subjects
  const twoZipsSameInner = parseNomisInputs(
    [
      {
        name: "alice.zip",
        relativePath: "alice.zip",
        bytes: zipSync({ "fs/stats/aseg.stats": enc.encode(makeAseg(1000, "alice")) }),
      },
      {
        name: "bob.zip",
        relativePath: "bob.zip",
        bytes: zipSync({ "fs/stats/aseg.stats": enc.encode(makeAseg(9000, "bob")) }),
      },
    ],
    index,
  );
  assert.deepEqual(
    twoZipsSameInner.map((s) => s.id).sort(),
    ["alice/fs", "bob/fs"],
  );

  const twoZipsRootStats = parseNomisInputs(
    [
      {
        name: "alice.zip",
        relativePath: "alice.zip",
        bytes: zipSync({
          "stats/aseg.stats": enc.encode(makeAseg(1000, "alice")),
          "mri/lh.hippoSfVolumes-T1.v10.txt": enc.encode("CA1 600\n"),
        }),
      },
      {
        name: "bob.zip",
        relativePath: "bob.zip",
        bytes: zipSync({
          "stats/aseg.stats": enc.encode(makeAseg(9000, "bob")),
          "mri/lh.hippoSfVolumes-T1.v10.txt": enc.encode("CA1 999\n"),
        }),
      },
    ],
    index,
  );
  assert.deepEqual(
    twoZipsRootStats.map((s) => s.id).sort(),
    ["alice", "bob"],
  );
  assert.equal(twoZipsRootStats.find((s) => s.id === "alice")!.atlasMeasures["lhpcsub.csv"]["ca1"], 600);
  assert.equal(twoZipsRootStats.find((s) => s.id === "bob")!.atlasMeasures["lhpcsub.csv"]["ca1"], 999);

  // 4. Nested group/session folders match covariates CSV on unique path segment, and lh_euler/rh_euler work in covariates CSV
  const nestedMatched = parseNomisInputs(
    [
      { name: "aseg.stats", relativePath: "fs/sub-01/ses-01/stats/aseg.stats", bytes: enc.encode(makeAseg(4000)) },
      { name: "aseg.stats", relativePath: "fs/sub-02/ses-01/stats/aseg.stats", bytes: enc.encode(makeAseg(3000)) },
      {
        name: "participants.csv",
        relativePath: "participants.csv",
        bytes: enc.encode("SubjectID,age,sex,lh_euler,rh_euler\nsub-01,30,F,-30,-34\nsub-02,80,M,-20,-24\n"),
      },
    ],
    index,
  );
  assert.equal(nestedMatched.length, 2);
  const sub1 = nestedMatched.find((s) => s.id === "sub-01/ses-01")!;
  const sub2 = nestedMatched.find((s) => s.id === "sub-02/ses-01")!;
  assert.equal(sub1.covariates.age, 30);
  assert.equal(sub1.covariates.sex, "F");
  assert.equal(sub2.covariates.age, 80);
  assert.equal(sub2.covariates.sex, "M");

  // Two tables without ID columns never auto-join by row number
  const idLess = parseNomisInputs(
    [
      { name: "a.csv", relativePath: "a.csv", bytes: enc.encode("age,sex,left-hippocampus\n30,F,4000\n") },
      { name: "b.csv", relativePath: "b.csv", bytes: enc.encode("age,sex,right-hippocampus\n80,M,2000\n") },
    ],
    index,
  );
  assert.equal(idLess.length, 2);
  assert.deepEqual(
    idLess.map((s) => s.id).sort(),
    ["a_row_1", "b_row_1"],
  );
});

test("Same-named ZIPs, mixed ZIP+folder, collision guard, header normalization, multi-file covariates, BIDS sessions, and semicolon CNR (R3 H1/M1/M2/L1-L4 regression)", () => {
  const index = buildModelMeasureIndex(fixture.model);
  const enc = new TextEncoder();
  const makeAseg = (vol: number, id?: string) =>
    `${id ? `# subjectname ${id}\n` : ""}# Measure eTIV, eTIV, eTIV, 1500000, mm^3\n# Measure SurfaceHoles, SurfaceHoles, h, 30, unitless\n 1 17 ${vol} ${vol}.0 Left-Hippocampus 70 5 50 90 40\n`;

  // H1 Route 1: two ZIPs with identical filename ("fs.zip") in different folders stay distinct
  const sameNamedZips = parseNomisInputs(
    [
      {
        name: "fs.zip",
        relativePath: "study/sub-01/fs.zip",
        bytes: zipSync({ "stats/aseg.stats": enc.encode(makeAseg(1000)) }),
      },
      {
        name: "fs.zip",
        relativePath: "study/sub-02/fs.zip",
        bytes: zipSync({ "stats/aseg.stats": enc.encode(makeAseg(9000)) }),
      },
    ],
    index,
  );
  assert.equal(sameNamedZips.length, 2);
  assert.deepEqual(
    sameNamedZips.map((s) => s.id).sort(),
    ["sub-01/fs", "sub-02/fs"],
  );
  assert.equal(sameNamedZips.find((s) => s.id === "sub-01/fs")!.atlasMeasures["aseg.csv"]["left-hippocampus"], 1000);
  assert.equal(sameNamedZips.find((s) => s.id === "sub-02/fs")!.atlasMeasures["aseg.csv"]["left-hippocampus"], 9000);

  // H1 Route 2: a ZIP containing fs/stats/... next to a loose fs/stats/... folder stay distinct
  const zipAndLoose = parseNomisInputs(
    [
      {
        name: "s1.zip",
        relativePath: "s1.zip",
        bytes: zipSync({ "fs/stats/aseg.stats": enc.encode(makeAseg(1000)) }),
      },
      {
        name: "aseg.stats",
        relativePath: "fs/stats/aseg.stats",
        bytes: enc.encode(makeAseg(9000)),
      },
    ],
    index,
  );
  assert.equal(zipAndLoose.length, 2);
  assert.deepEqual(
    zipAndLoose.map((s) => s.id).sort(),
    ["fs", "s1/fs"],
  );

  // H1 Collision guard: duplicate FreeSurfer file slot assigned to the same subject throws instead of silently overwriting
  assert.throws(
    () =>
      parseNomisInputs(
        [
          { name: "aseg.stats", relativePath: "aseg.stats", bytes: enc.encode(makeAseg(1000, "alice")) },
          { name: "aseg.stats", relativePath: "copy/aseg.stats", bytes: enc.encode(makeAseg(9000, "alice")) },
        ],
        index,
      ),
    /duplicate FreeSurfer file "aseg\.stats"/i,
  );

  // M1: Space/hyphen/variant ID headers ("Subject ID", "subject-id", "participant", "Subjects", "MRI_ID") all work
  for (const header of ["Subject ID", "subject-id", "participant", "Subjects", "MRI_ID"]) {
    const res = parseNomisInputs(
      [
        { name: "aseg.stats", relativePath: "s1/stats/aseg.stats", bytes: enc.encode(makeAseg(4000)) },
        { name: "cov.csv", relativePath: "cov.csv", bytes: enc.encode(`${header},age,sex\ns1,62,M\n`) },
      ],
      index,
    );
    assert.equal(res.length, 1, `header "${header}" should not create phantom subject`);
    assert.equal(res[0].covariates.age, 62, `header "${header}" should match age`);
    assert.equal(res[0].covariates.sex, "M", `header "${header}" should match sex`);
  }

  // M1: Truly unrecognized covariates file emits a warning naming the ignored file
  const ignoredCov = parseNomisInputs(
    [
      { name: "aseg.stats", relativePath: "s1/stats/aseg.stats", bytes: enc.encode(makeAseg(4000)) },
      { name: "mystery_cov.csv", relativePath: "mystery_cov.csv", bytes: enc.encode("MysteryKey,age,sex\ns1,62,M\n") },
    ],
    index,
  );
  assert.equal(ignoredCov.length, 1);
  assert.ok(ignoredCov[0].warnings.some((w) => w.includes("mystery_cov.csv") && w.includes("no recognized subject ID")));

  // M2: Multiple covariates files merge field-by-field and warn on disagreements
  const mergedCov = parseNomisInputs(
    [
      { name: "aseg.stats", relativePath: "s1/stats/aseg.stats", bytes: enc.encode(makeAseg(4000)) },
      { name: "ages.csv", relativePath: "ages.csv", bytes: enc.encode("id,age\ns1,52\n") },
      { name: "sex.csv", relativePath: "sex.csv", bytes: enc.encode("id,sex\ns1,F\n") },
      { name: "ages_conflict.csv", relativePath: "ages_conflict.csv", bytes: enc.encode("id,age\ns1,77\n") },
    ],
    index,
  );
  assert.equal(mergedCov[0].covariates.age, 52);
  assert.equal(mergedCov[0].covariates.sex, "F");
  assert.ok(mergedCov[0].warnings.some((w) => w.includes("Conflicting age") && w.includes("ages_conflict.csv")));

  // L1: Single-subject BIDS retains sub-01/ses-01 AND multi-session cohort matches participants.tsv
  const singleBids = parseNomisInputs(
    [
      { name: "aseg.stats", relativePath: "bids/sub-01/ses-01/stats/aseg.stats", bytes: enc.encode(makeAseg(4000)) },
      { name: "participants.tsv", relativePath: "participants.tsv", bytes: enc.encode("participant_id\tage\tsex\nsub-01\t48\tF\n") },
    ],
    index,
  );
  assert.equal(singleBids[0].id, "sub-01/ses-01");
  assert.equal(singleBids[0].covariates.age, 48);

  const multiSessionBids = parseNomisInputs(
    [
      { name: "aseg.stats", relativePath: "bids/sub-01/ses-01/stats/aseg.stats", bytes: enc.encode(makeAseg(4000)) },
      { name: "aseg.stats", relativePath: "bids/sub-01/ses-02/stats/aseg.stats", bytes: enc.encode(makeAseg(3900)) },
      { name: "aseg.stats", relativePath: "bids/sub-02/ses-01/stats/aseg.stats", bytes: enc.encode(makeAseg(3500)) },
      {
        name: "participants.tsv",
        relativePath: "participants.tsv",
        bytes: enc.encode("participant_id\tage\tsex\nsub-01\t48\tF\nsub-02\t64\tM\n"),
      },
    ],
    index,
  );
  assert.equal(multiSessionBids.length, 3);
  assert.equal(multiSessionBids.find((s) => s.id === "sub-01/ses-01")!.covariates.age, 48);
  assert.equal(multiSessionBids.find((s) => s.id === "sub-01/ses-02")!.covariates.age, 48);
  assert.equal(multiSessionBids.find((s) => s.id === "sub-02/ses-01")!.covariates.age, 64);

  // L2: One ZIP per subject with matching inner folder avoids doubled IDs (s1/s1 -> s1) and enables longitudinal lookup
  const base001 = gzipSync(buildSyntheticMgh([2, 2, 2], [0.8, 0.8, 0.8], 0, [1, 2, 3, 4, 5, 6, 7, 8]));
  const longZips = parseNomisInputs(
    [
      {
        name: "s1_tp1.zip",
        relativePath: "s1_tp1.zip",
        bytes: zipSync({
          "s1_tp1/stats/aseg.stats": enc.encode(makeAseg(4100)),
          "s1_tp1/mri/orig/001.mgz": base001,
        }),
      },
      {
        name: "s1_tp1.long.s1_base.zip",
        relativePath: "s1_tp1.long.s1_base.zip",
        bytes: zipSync({
          "s1_tp1.long.s1_base/stats/aseg.stats": enc.encode(
            "# Measure eTIV, eTIV, eTIV, 1500000, mm^3\n 1 17 4050 4050.0 Left-Hippocampus 70 5 50 90 40\n",
          ),
        }),
      },
    ],
    index,
  );
  const longSubj = longZips.find((s) => s.id === "s1_tp1.long.s1_base");
  assert.ok(longSubj, "longitudinal ZIP subject ID should not be doubled");
  assert.equal(longSubj.covariates.surfaceHoles, 30);
  assert.ok(Math.abs((longSubj.covariates.voxelSize ?? 0) - 0.512) < 1e-5);

  // L3: Semicolon CNR table with decimal commas parses numeric CNR values cleanly
  const euroCnr = parseNomisInputs(
    [
      { name: "aseg.stats", relativePath: "s1/stats/aseg.stats", bytes: enc.encode(makeAseg(4000)) },
      {
        name: "aseg.csv",
        relativePath: "aseg.csv",
        bytes: enc.encode("id;totalgrayvol_cnr;cortexvol_cnr;left-hippocampus_cnr\ns1;4,65;7,12;5,88\n"),
      },
    ],
    index,
  );
  assert.equal(euroCnr[0].cnrTables["aseg"]?.["totalgrayvol_cnr"], 4.65);

  // L4: Repeated IDs in a morphometry table still pick up separate covariates (with warning)
  const repWithCov = parseNomisInputs(
    [
      {
        name: "sessions.csv",
        relativePath: "sessions.csv",
        bytes: enc.encode("id,age,left-hippocampus\ns1,50,4000\ns1,70,2500\n"),
      },
      {
        name: "demographics.csv",
        relativePath: "demographics.csv",
        bytes: enc.encode("id,sex\ns1,F\n"),
      },
    ],
    index,
  );
  assert.equal(repWithCov.length, 2);
  assert.equal(repWithCov[0].covariates.age, 50);
  assert.equal(repWithCov[0].covariates.sex, "F");
  assert.equal(repWithCov[1].covariates.age, 70);
  assert.equal(repWithCov[1].covariates.sex, "F");
  assert.ok(repWithCov[0].warnings.some((w) => w.includes('Covariates row "s1" was applied to repeated record')));
});

test("Cross-file subject merge rejects conflicting measures or CNR, warns on covariate conflicts, and allows identical overlaps (R4 H1/L1/L5 regression)", () => {
  const index = buildModelMeasureIndex(fixture.model);
  const enc = new TextEncoder();
  const makeAseg = (vol: number) =>
    `# Measure eTIV, eTIV, eTIV, 1500000, mm^3\n# Measure SurfaceHoles, SurfaceHoles, h, 30, unitless\n 1 17 ${vol} ${vol}.0 Left-Hippocampus 70 5 50 90 40\n`;

  // Two-wave tables sharing subject ID "s1" with disagreeing left-hippocampus must error instead of mixing age=50 + vol=2500
  assert.throws(
    () =>
      parseNomisInputs(
        [
          {
            name: "aseg.csv",
            relativePath: "wave1/aseg.csv",
            bytes: enc.encode("id,age,sex,etiv,left-hippocampus\ns1,50,F,1500000,4000\n"),
          },
          {
            name: "aseg.csv",
            relativePath: "wave2/aseg.csv",
            bytes: enc.encode("id,age,sex,etiv,left-hippocampus\ns1,70,F,1500000,2500\n"),
          },
        ],
        index,
      ),
    /Conflicting value for subject "s1"[\s\S]*wave1\/aseg\.csv[\s\S]*wave2\/aseg\.csv/i,
  );

  // A table disagreeing with a FreeSurfer folder for the same subject must also error
  assert.throws(
    () =>
      parseNomisInputs(
        [
          { name: "aseg.stats", relativePath: "s1/stats/aseg.stats", bytes: enc.encode(makeAseg(4000)) },
          {
            name: "override.csv",
            relativePath: "override.csv",
            bytes: enc.encode("id,age,sex,left-hippocampus\ns1,60,M,1111\n"),
          },
        ],
        index,
      ),
    /Conflicting value for subject "s1"[\s\S]*left-hippocampus/i,
  );

  // Conflicting CNR CSV tables for the same subject must error naming both files rather than silently overwrite
  assert.throws(
    () =>
      parseNomisInputs(
        [
          { name: "aseg.stats", relativePath: "s1/stats/aseg.stats", bytes: enc.encode(makeAseg(4000)) },
          {
            name: "aseg.csv",
            relativePath: "wave1/aseg.csv",
            bytes: enc.encode("id,totalgrayvol_cnr,cortexvol_cnr,left-hippocampus_cnr\ns1,4.0,7.0,5.0\n"),
          },
          {
            name: "aseg.csv",
            relativePath: "wave2/aseg.csv",
            bytes: enc.encode("id,totalgrayvol_cnr,cortexvol_cnr,left-hippocampus_cnr\ns1,2.0,7.0,5.0\n"),
          },
        ],
        index,
      ),
    /Conflicting CNR value for subject "s1"[\s\S]*wave1\/aseg\.csv[\s\S]*wave2\/aseg\.csv/i,
  );

  // Two morphometry tables with conflicting embedded CNR columns must also error in mergeParsedSubject (R5 L1)
  assert.throws(
    () =>
      parseNomisInputs(
        [
          {
            name: "part1.csv",
            relativePath: "part1.csv",
            bytes: enc.encode("id,left-hippocampus,cnr.aseg:totalgrayvol_cnr\ns1,4000,4.2\n"),
          },
          {
            name: "part2.csv",
            relativePath: "part2.csv",
            bytes: enc.encode("id,right-hippocampus,cnr.aseg:totalgrayvol_cnr\ns1,4200,2.1\n"),
          },
        ],
        index,
      ),
    /Conflicting CNR value for subject "s1"[\s\S]*part1\.csv[\s\S]*part2\.csv/i,
  );

  // Duplicate rows in one CNR CSV keep the first row and emit a warning (R5 L2)
  const dupCnr = parseNomisInputs(
    [
      { name: "aseg.stats", relativePath: "s1/stats/aseg.stats", bytes: enc.encode(makeAseg(4000)) },
      {
        name: "aseg.csv",
        relativePath: "aseg.csv",
        bytes: enc.encode(
          "id,totalgrayvol_cnr,cortexvol_cnr,left-hippocampus_cnr\ns1,4.5,7.0,5.5\ns1,1.2,7.0,5.5\n",
        ),
      },
    ],
    index,
  );
  assert.equal(dupCnr[0].cnrTables["aseg"]?.["totalgrayvol_cnr"], 4.5);
  assert.ok(dupCnr[0].warnings.some((w) => w.includes('Duplicate subject ID "s1" in CNR file')));

  // Hemisphere MeanThickness/WhiteSurfArea summaries resolve by atlas precedence (DKT > Destrieux > DK),
  // ignore BA_exvivo/pial headers, and still throw when two tables of the SAME atlas disagree (R5 H1)
  const dkThickFile = {
    name: "lh.aparc.thickness.tsv",
    relativePath: "tables/lh.aparc.thickness.tsv",
    bytes: enc.encode(
      "lh.aparc.thickness\tlh_bankssts_thickness\tlh_MeanThickness_thickness\ns1\t2.524\t2.53991\n",
    ),
  };
  const dktThickFile = {
    name: "lh.aparc.DKTatlas.thickness.tsv",
    relativePath: "tables/lh.aparc.DKTatlas.thickness.tsv",
    bytes: enc.encode(
      "lh.aparc.DKTatlas.thickness\tlh_entorhinal_thickness\tlh_MeanThickness_thickness\ns1\t3.410\t2.5399\n",
    ),
  };
  const dktFirst = parseNomisInputs([dktThickFile, dkThickFile], index);
  const dkFirst = parseNomisInputs([dkThickFile, dktThickFile], index);
  assert.equal(dktFirst[0].atlasMeasures["aseg_bigregions.csv"]["left_meanthickness"], 2.5399);
  assert.equal(dkFirst[0].atlasMeasures["aseg_bigregions.csv"]["left_meanthickness"], 2.5399);

  // DK area + BA_exvivo area loads cleanly and ignores BA_exvivo's different WhiteSurfArea; pial thickness ignored too
  const dkAreaAndBa = parseNomisInputs(
    [
      {
        name: "lh.aparc.area.tsv",
        relativePath: "tables/lh.aparc.area.tsv",
        bytes: enc.encode("lh.aparc.area\tlh_bankssts_area\tlh_WhiteSurfArea_area\ns1\t1019\t84599\n"),
      },
      {
        name: "lh.BA_exvivo.area.tsv",
        relativePath: "tables/lh.BA_exvivo.area.tsv",
        bytes: enc.encode("lh.BA_exvivo.area\tlh_BA1_exvivo_area\tlh_WhiteSurfArea_area\ns1\t594\t89514.7\n"),
      },
      {
        name: "lh.aparc.pial.thickness.tsv",
        relativePath: "tables/lh.aparc.pial.thickness.tsv",
        bytes: enc.encode("lh.aparc.pial.thickness\tlh_bankssts_thickness\tlh_MeanThickness_thickness\ns1\t2.5\t0\n"),
      },
    ],
    index,
  );
  assert.equal(dkAreaAndBa[0].atlasMeasures["aseg_bigregions.csv"]["left_whitesurfarea"], 84599);
  assert.equal(dkAreaAndBa[0].atlasMeasures["aseg_bigregions.csv"]["left_meanthickness"], undefined);

  // DKT FreeSurfer folder + DK table keeps the folder's DKT MeanThickness
  const dktFolderPlusDkTable = parseNomisInputs(
    [
      { name: "aseg.stats", relativePath: "s1/stats/aseg.stats", bytes: enc.encode(makeAseg(4000)) },
      {
        name: "lh.aparc.DKTatlas.stats",
        relativePath: "s1/stats/lh.aparc.DKTatlas.stats",
        bytes: enc.encode(
          "# Measure Cortex, WhiteSurfArea, White Surface Total Area, 84609.5, mm^2\n" +
            "# Measure Cortex, MeanThickness, Mean Thickness, 2.5399, mm\n" +
            "entorhinal 500 410 1953 3.410 0.55 0.11 0.03 8 0.9\n",
        ),
      },
      dkThickFile,
    ],
    index,
  );
  assert.equal(dktFolderPlusDkTable[0].atlasMeasures["aseg_bigregions.csv"]["left_meanthickness"], 2.5399);

  // Two DKT tables that disagree on lh_MeanThickness_thickness STILL throw
  assert.throws(
    () =>
      parseNomisInputs(
        [
          {
            name: "lh.aparc.DKTatlas.thickness.tsv",
            relativePath: "wave1/lh.aparc.DKTatlas.thickness.tsv",
            bytes: enc.encode(
              "lh.aparc.DKTatlas.thickness\tlh_entorhinal_thickness\tlh_MeanThickness_thickness\ns1\t3.410\t2.5399\n",
            ),
          },
          {
            name: "lh.aparc.DKTatlas.thickness.tsv",
            relativePath: "wave2/lh.aparc.DKTatlas.thickness.tsv",
            bytes: enc.encode(
              "lh.aparc.DKTatlas.thickness\tlh_cuneus_thickness\tlh_MeanThickness_thickness\ns1\t1.837\t2.1000\n",
            ),
          },
        ],
        index,
      ),
    /Conflicting value for subject "s1"[\s\S]*left_meanthickness/i,
  );

  // Cross-atlas summaries differing by >1% (different scans) or conflicting explicit CSV throw (R6 M1)
  assert.throws(
    () =>
      parseNomisInputs(
        [
          dkThickFile,
          {
            name: "lh.aparc.DKTatlas.thickness.tsv",
            relativePath: "wave2/lh.aparc.DKTatlas.thickness.tsv",
            bytes: enc.encode(
              "lh.aparc.DKTatlas.thickness\tlh_entorhinal_thickness\tlh_MeanThickness_thickness\ns1\t3.1\t1.9000\n",
            ),
          },
        ],
        index,
      ),
    /Conflicting value for subject "s1"[\s\S]*left_meanthickness/i,
  );
  assert.throws(
    () =>
      parseNomisInputs(
        [
          { name: "aseg.stats", relativePath: "s1/stats/aseg.stats", bytes: enc.encode(makeAseg(4000)) },
          {
            name: "lh.aparc.DKTatlas.stats",
            relativePath: "s1/stats/lh.aparc.DKTatlas.stats",
            bytes: enc.encode(
              "# Measure Cortex, MeanThickness, Mean Thickness, 2.5399, mm\n" +
                "entorhinal 500 410 1953 3.410 0.55 0.11 0.03 8 0.9\n",
            ),
          },
          {
            name: "override.csv",
            relativePath: "override.csv",
            bytes: enc.encode("id,left_meanthickness\ns1,2.3\n"),
          },
        ],
        index,
      ),
    /Conflicting value for subject "s1"[\s\S]*left_meanthickness/i,
  );

  // Destrieux outranks DK in both file orders (R6 L1)
  const destrieuxThickFile = {
    name: "lh.aparc.a2009s.thickness.tsv",
    relativePath: "tables/lh.aparc.a2009s.thickness.tsv",
    bytes: enc.encode(
      "lh.aparc.a2009s.thickness\tlh_G_cuneus_thickness\tlh_MeanThickness_thickness\ns1\t1.9\t2.5399\n",
    ),
  };
  assert.equal(
    parseNomisInputs([dkThickFile, destrieuxThickFile], index)[0].atlasMeasures["aseg_bigregions.csv"][
      "left_meanthickness"
    ],
    2.5399,
  );
  assert.equal(
    parseNomisInputs([destrieuxThickFile, dkThickFile], index)[0].atlasMeasures["aseg_bigregions.csv"][
      "left_meanthickness"
    ],
    2.5399,
  );

  // Identical overlapping measures across complementary tables succeed cleanly, and disagreeing covariates warn
  const joinedIdentical = parseNomisInputs(
    [
      {
        name: "aseg.tsv",
        relativePath: "aseg.tsv",
        bytes: enc.encode("Measure:volume\tLeft-Hippocampus\teTIV\tage\tsex\ns1\t4000\t1500000\t50\tF\n"),
      },
      {
        name: "lh.aparc.thickness.tsv",
        relativePath: "lh.aparc.thickness.tsv",
        bytes: enc.encode("lh.aparc.thickness\tlh_bankssts_thickness\teTIV\tage\tsex\ns1\t2.524\t1500000\t55\tM\n"),
      },
    ],
    index,
  );
  assert.equal(joinedIdentical.length, 1);
  assert.equal(joinedIdentical[0].atlasMeasures["aseg.csv"]["left-hippocampus"], 4000);
  assert.equal(joinedIdentical[0].atlasMeasures["lh.aparc.csv"]["bankssts_thickavg"], 2.524);
  assert.equal(joinedIdentical[0].covariates.age, 50);
  assert.equal(joinedIdentical[0].covariates.sex, "F");
  assert.ok(joinedIdentical[0].warnings.some((w) => w.includes("Conflicting age")));
  assert.ok(joinedIdentical[0].warnings.some((w) => w.includes("Conflicting sex")));

  // L1: Scan-specific CNR table with only "sub-01" is NOT silently reused across multiple sessions
  const multiSessionCnr = parseNomisInputs(
    [
      { name: "aseg.stats", relativePath: "bids/sub-01/ses-01/stats/aseg.stats", bytes: enc.encode(makeAseg(4000)) },
      { name: "aseg.stats", relativePath: "bids/sub-01/ses-02/stats/aseg.stats", bytes: enc.encode(makeAseg(3900)) },
      {
        name: "aseg.csv",
        relativePath: "aseg.csv",
        bytes: enc.encode("id,totalgrayvol_cnr,cortexvol_cnr,left-hippocampus_cnr\nsub-01,4.5,7.0,5.5\n"),
      },
    ],
    index,
  );
  assert.equal(multiSessionCnr.length, 2);
  assert.equal(multiSessionCnr[0].cnrTables["aseg"], undefined);
  assert.equal(multiSessionCnr[1].cnrTables["aseg"], undefined);

  // L5: Semicolon CNR CSV with decimal commas attached to a tabular subject
  const tabularEuroCnr = parseNomisInputs(
    [
      {
        name: "measures.csv",
        relativePath: "measures.csv",
        bytes: enc.encode("id,age,sex,left-hippocampus\ns1,50,F,4000\n"),
      },
      {
        name: "aseg.csv",
        relativePath: "aseg.csv",
        bytes: enc.encode("id;totalgrayvol_cnr;cortexvol_cnr;left-hippocampus_cnr\ns1;4,65;7,12;5,88\n"),
      },
    ],
    index,
  );
  assert.equal(tabularEuroCnr[0].cnrTables["aseg"]?.["totalgrayvol_cnr"], 4.65);
  assert.equal(tabularEuroCnr[0].cnrSource, "csv");
});

test("Subject grouping prevents BIDS session collisions and separates loose files with distinct subjectnames (B3 regression)", () => {
  const index = buildModelMeasureIndex(fixture.model);
  const enc = new TextEncoder();

  // Two subjects sharing a ses-01 directory name must remain distinct subjects
  const sessionParsed = parseNomisInputs(
    [
      {
        name: "aseg.stats",
        relativePath: "study/sub-01/ses-01/stats/aseg.stats",
        bytes: enc.encode(" 1 17 4000 4000.0 Left-Hippocampus 70 5 50 90 40\n"),
      },
      {
        name: "aseg.stats",
        relativePath: "study/sub-02/ses-01/stats/aseg.stats",
        bytes: enc.encode(" 1 17 3100 3100.0 Left-Hippocampus 70 5 50 90 40\n"),
      },
    ],
    index,
  );
  assert.equal(sessionParsed.length, 2);
  const ids = sessionParsed.map((s) => s.id).sort();
  assert.deepEqual(ids, ["sub-01/ses-01", "sub-02/ses-01"]);

  // Loose .stats files with different # subjectname headers must NOT merge
  const looseParsed = parseNomisInputs(
    [
      {
        name: "aseg.stats",
        relativePath: "aseg.stats",
        bytes: enc.encode("# subjectname alice\n 1 17 4100 4100.0 Left-Hippocampus 70 5 50 90 40\n"),
      },
      {
        name: "lh.aparc.stats",
        relativePath: "lh.aparc.stats",
        bytes: enc.encode("# subjectname bob\nbankssts 1200 950 2300 2.52 0.4 0.1 0.02 10 1\n"),
      },
    ],
    index,
  );
  assert.equal(looseParsed.length, 2);
  assert.deepEqual(looseParsed.map((s) => s.id).sort(), ["alice", "bob"]);
});

test("Longitudinal .long. subjects inherit orig/001.mgz voxel size and SurfaceHoles from base subject (H1 regression)", () => {
  const index = buildModelMeasureIndex(fixture.model);
  const enc = new TextEncoder();
  const base001 = gzipSync(buildSyntheticMgh([2, 2, 2], [0.8, 0.8, 0.8], 0, [1, 2, 3, 4, 5, 6, 7, 8]));

  const parsed = parseNomisInputs(
    [
      {
        name: "subjects.csv",
        relativePath: "subjects.csv",
        bytes: enc.encode("id,age,sex\nsub1_tp1.long.sub1_base,55,F\n"),
      },
      {
        name: "aseg.stats",
        relativePath: "sub1_tp1/stats/aseg.stats",
        bytes: enc.encode(
          "# Measure EstimatedTotalIntraCranialVol, eTIV, eTIV, 1500000, mm^3\n" +
            "# Measure SurfaceHoles, SurfaceHoles, holes, 42, unitless\n" +
            " 1 17 4100 4100.0 Left-Hippocampus 70 5 50 90 40\n",
        ),
      },
      {
        name: "001.mgz",
        relativePath: "sub1_tp1/mri/orig/001.mgz",
        bytes: base001,
      },
      {
        name: "aseg.stats",
        relativePath: "sub1_tp1.long.sub1_base/stats/aseg.stats",
        bytes: enc.encode(
          "# Measure EstimatedTotalIntraCranialVol, eTIV, eTIV, 1500000, mm^3\n" +
            " 1 17 4050 4050.0 Left-Hippocampus 70 5 50 90 40\n",
        ),
      },
    ],
    index,
  );
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].id, "sub1_tp1.long.sub1_base");
  assert.equal(parsed[0].covariates.surfaceHoles, 42);
  assert.ok(Math.abs((parsed[0].covariates.voxelSize ?? 0) - 0.512) < 1e-5);
  assert.equal(parsed[0].voxelSource, "mgz");
});

test("FreeSurfer aparcstats2table/asegstats2table joins, wide covariates, sex codes, decimal commas, and ZIP filtering (H2/H5/M4/M5/M6 regression)", () => {
  const index = buildModelMeasureIndex(fixture.model);
  const enc = new TextEncoder();

  // Separate lh.aparc.thickness, rh.aparc.thickness, asegstats2table, and a wide 20-column participants.tsv
  const lhTable = "lh.aparc.thickness\tlh_bankssts_thickness\tlh_MeanThickness_thickness\nsub-A\t2.524\t2.529\n";
  const rhTable = "rh.aparc.thickness\trh_bankssts_thickness\trh_MeanThickness_thickness\nsub-A\t2.698\t2.570\n";
  const asegTable = "Measure:volume\tLeft-Hippocampus\tEstimatedTotalIntraCranialVol\tSurfaceHoles\nsub-A\t4183\t1571062\t34\n";
  const wideHeaders = ["participant_id", "age", "sex", ...Array.from({ length: 18 }, (_, i) => `q_${i}`)].join("\t");
  const wideRow = ["sub-A", "46", "M", ...Array.from({ length: 18 }, () => "1")].join("\t");

  const joined = parseNomisInputs(
    [
      { name: "lh.aparc.thickness.tsv", relativePath: "lh.aparc.thickness.tsv", bytes: enc.encode(lhTable) },
      { name: "rh.aparc.thickness.tsv", relativePath: "rh.aparc.thickness.tsv", bytes: enc.encode(rhTable) },
      { name: "aseg_vols.tsv", relativePath: "aseg_vols.tsv", bytes: enc.encode(asegTable) },
      { name: "participants.tsv", relativePath: "participants.tsv", bytes: enc.encode(`${wideHeaders}\n${wideRow}\n`) },
    ],
    index,
  );
  assert.equal(joined.length, 1);
  assert.equal(joined[0].id, "sub-A");
  assert.equal(joined[0].covariates.age, 46);
  assert.equal(joined[0].covariates.sex, "M");
  assert.equal(joined[0].covariates.etiv, 1571062);
  assert.equal(joined[0].atlasMeasures["lh.aparc.csv"]["bankssts_thickavg"], 2.524);
  assert.equal(joined[0].atlasMeasures["rh.aparc.csv"]["bankssts_thickavg"], 2.698);
  assert.equal(joined[0].atlasMeasures["lh.aparc.DKTatlas.csv"], undefined);

  // Numeric sex code 0/1 must NOT silently map without warning (M5)
  const numericSex = parseNomisInputs(
    [
      {
        name: "numsex.csv",
        relativePath: "numsex.csv",
        bytes: enc.encode("id,age,sex,left-hippocampus\nsub-num,50,1,4000\n"),
      },
    ],
    index,
  );
  assert.equal(numericSex[0].covariates.sex, null);
  assert.ok(numericSex[0].warnings.some((w) => w.includes("unrecognized sex value")));

  // Semicolon CSV with European decimal commas (L3)
  const euroCsv = "id;age;sex;etiv;euler_number;lh_bankssts_thickness;left-hippocampus\nsub_eu;52,5;F;1480000,5;-64;2,51;4120,25\n";
  const euroParsed = parseNomisInputs(
    [{ name: "euro.csv", relativePath: "euro.csv", bytes: enc.encode(euroCsv) }],
    index,
  );
  assert.equal(euroParsed[0].covariates.age, 52.5);
  assert.equal(euroParsed[0].covariates.surfaceHoles, 34);
  assert.equal(euroParsed[0].atlasMeasures["lh.aparc.csv"]["bankssts_thickavg"], 2.51);
  assert.equal(euroParsed[0].atlasMeasures["aseg.csv"]["left-hippocampus"], 4120.25);

  // Pre-filter skips non-NOMIS FreeSurfer surf/label/mri files before reading or unzipping (H5)
  assert.equal(isRelevantNomisFile("bert/surf/lh.pial"), false);
  assert.equal(isRelevantNomisFile("bert/mri/T1.mgz"), false);
  assert.equal(isRelevantNomisFile("bert/mri/brain.mgz"), true);
  assert.equal(isRelevantNomisFile("bert/mri/orig/001.mgz"), true);
  assert.equal(isRelevantNomisFile("bert/stats/aseg.stats"), true);

  const zipBytes = zipSync({
    "subjects.csv": enc.encode("id,age,sex\nsubA,46,M\n"),
    "subA/surf/lh.pial": new Uint8Array(4096),
    "subA/stats/aseg.stats": enc.encode(
      "# Measure EstimatedTotalIntraCranialVol, eTIV, eTIV, 1571062.275911, mm^3\n" +
        "# Measure SurfaceHoles, SurfaceHoles, holes, 34, unitless\n" +
        " 1 17 4183 4183.0 Left-Hippocampus 70 5 50 90 40\n",
    ),
  });
  const fromZip = parseNomisInputs(
    [{ name: "subA.zip", relativePath: "subA.zip", bytes: zipBytes }],
    index,
  );
  assert.equal(fromZip.length, 1);
  assert.equal(fromZip[0].filesLoaded.includes("lh.pial"), false);
  assert.equal(fromZip[0].atlasMeasures["aseg.csv"]["left-hippocampus"], 4183);
});
