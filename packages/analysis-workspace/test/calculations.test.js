import { test } from "node:test";
import assert from "node:assert/strict";
import { table, csv, parseTable, ordered, withTableHandoff } from "../src/tables.js";
import { moments, correlation, quantile } from "../src/statistics.js";
import { requireGrid, checkLabels, voxelSize, volume, series, volumeWarnings, stripUnitlessWarningFileNames } from "../src/volume.js";
import { writeNiftiVolume } from "@neurodesk/webapp-components/file-io/nifti-volume";
import { regionsOf, shape } from "../src/regions.js";
import { processFiles } from "../src/worker.js";

test("measurement transfers keep raw labels and respect receiver limits without changing downloads", async () => {
  const metrics = table("Summary", ["label", "value"], [["@prior", 7]]);
  const file = new File([csv(metrics)], "metrics.csv", { type: "text/csv" });
  const row = withTableHandoff({ file, table: metrics });
  assert.equal(await row.file.text(), "label,value\n'@prior,7\n");
  assert.equal(await row.handoffFile.text(), "label,value\n@prior,7\n");
  assert.equal(row.handoffFile.name, file.name);
  assert.equal(row.canOpenIn("table-profile"), true);
  assert.equal(row.canOpenIn("histogram"), false);
  const allowed = (count, size, target = "table-profile", width = 1) =>
    withTableHandoff({
      table: { rows: { length: count }, columns: { length: width } },
      file: { size },
    }).canOpenIn(target);
  assert.equal(allowed(0, 10), false);
  assert.equal(allowed(2, 10, "histogram"), true);
  assert.equal(allowed(100000, 16 * 1024 * 1024), true);
  assert.equal(allowed(100001, 10), false);
  assert.equal(allowed(2, 16 * 1024 * 1024 + 1), false);
  assert.equal(allowed(2, 2048, "table-profile", 257), false);
  assert.equal(allowed(10000, 2000000, "table-profile", 100), true);
  assert.equal(allowed(10001, 2000200, "table-profile", 100), false);
  assert.equal(allowed(2, 16000000, "cohort-explorer"), true);
  assert.equal(allowed(2, 16000001, "cohort-explorer"), false);
});

test("CSV, quoted cells, carriage returns, tabs and missing values", () => {
  const report = table(
    "metrics",
    ["id", "description", "mean"],
    [
      ["A", 'two "values",\nplain', -2.5],
      ["=input", "x", null],
    ]
  );
  assert.deepEqual(parseTable(csv(report)), [
    { id: "A", description: 'two "values",\nplain', mean: "-2.5" },
    { id: "'=input", description: "x", mean: "" },
  ]);
  assert.deepEqual(parseTable("a\tb\r\n1\t2"), [{ a: "1", b: "2" }]);
  for (const malformed of ["a,a\n1,2", "a,b\n1", 'a\n"unfinished'])
    assert.throws(() => parseTable(malformed));
  assert.deepEqual(
    ordered([{ name: "frame11" }, { name: "frame2" }]).map((f) => f.name),
    ["frame2", "frame11"]
  );
  assert.throws(() => ordered([{ name: "a" }, { name: "a" }]));
});

test("zero variance, anticorrelation and interpolated quantiles are well defined", () => {
  assert.equal(correlation([1, 1], [3, 4]), null);
  assert.equal(correlation([3, 2, 1], [2, 4, 6]), -1);
  assert.equal(quantile([2, 4, 6, 12], 0.75), 7.5);
  assert.equal(moments([2, 4]).sd, 1);
  assert.throws(() => moments([]));
});

test("region intensity statistics skip NaN without shrinking the label", () => {
  const grid = {
    affine: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]],
    data: [2, NaN, 6, 10],
  };
  const mask = { data: [1, 1, 1, 2] };
  const [first, second] = regionsOf(grid, mask);
  assert.deepEqual([first.mean, first.sd, first.min, first.max], [4, 2, 2, 6]);
  assert.deepEqual([first.n, first.nanCount, first.indices.length, first.mm3], [2, 1, 3, 3]);
  assert.deepEqual([second.mean, second.nanCount], [10, 0]);
  const [valid, empty] = regionsOf({ ...grid, data: [2, 4, 6, NaN] }, mask);
  assert.equal(valid.mean, 4);
  assert.deepEqual([empty.n, empty.nanCount, empty.mm3], [0, 1, 1]);
  assert.deepEqual([empty.mean, empty.sd, empty.sampleSd, empty.min, empty.max], [null, null, null, null, null]);
});

test("an unfinished units warning cannot leak a filename into the run record", () => {
  const [safe] = volumeWarnings({ assumedUnitsMm: true });
  const [named] = volumeWarnings({ assumedUnitsMm: true, fileName: "private.nii" });
  const message = "Start. " + named + " Next. " + named.slice(0, -1);
  assert.equal(stripUnitlessWarningFileNames(message), "Start. " + safe + " Next. " + safe);
  assert.equal(stripUnitlessWarningFileNames("Other warning"), "Other warning");
});

test("the affine supplies face area and volume, and shifted grids are rejected", () => {
  const grid = {
    affine: [
      [2, 0, 0, 2],
      [0, -3, 0, 0],
      [0, 0, 4, 0],
      [0, 0, 0, 1],
    ],
    dims: [2, 1, 1],
    data: [1, 1],
  };
  assert.equal(voxelSize(grid), 24);
  const [r] = regionsOf(grid, grid);
  assert.equal(r.mm3, 48);
  assert.deepEqual(shape(grid, r), { area: 80, peak: 12 });
  const moved = structuredClone(grid);
  moved.affine[0][3] = 3;
  assert.throws(() => requireGrid(grid, moved), /grids differ/);
  for (const invalid of [-1, NaN, 65536, 0.5]) assert.throws(() => checkLabels([invalid]));
});

test("invalid parameter values and missing required outputs cannot succeed", async () => {
  const contract = {
    operations: {
      analyze: {
        inputs: {},
        parameters: { bins: { type: "integer", minimum: 1, maximum: 3, default: 2 } },
        artifacts: { metrics: { minimum: 1 }, provenance: { mediaType: "application/json" } },
      },
    },
  };
  const run = (settings) =>
    processFiles({ id: "test" }, contract, async () => ({ tables: {} }), {}, settings);
  for (const bins of [NaN, 4, 0.3, "2"]) await assert.rejects(run({ bins }), /Check/);
  await assert.rejects(run({}), /Missing output metrics/);
});

test("the 512 MiB budget applies across roles before hashing or reading any file", async () => {
  const input = { minimum: 1, maximum: 1 };
  const analyze = { inputs: { image: input, labels: input }, parameters: {} };
  const file = (size) => ({ size, arrayBuffer: () => assert.fail("Read an oversized study") });
  const inputs = { image: [file(256 * 1024 * 1024)], labels: [file(256 * 1024 * 1024 + 1)] };
  await assert.rejects(processFiles({}, { operations: { analyze } }, null, inputs, {}), /512 MiB/);
});

test("oversized NIfTI dimensions are rejected before allocating or reading missing samples", async () => {
  const affine = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
  const bytes = writeNiftiVolume({ data: new Uint8Array(8), dims: [2, 2, 2], affine });
  const header = new DataView(bytes);
  // Leave the payload tiny, changing only the NIfTI-1 dimensions.
  const file = (dims) => {
    [dims.length, ...dims].forEach((n, i) => header.setInt16(40 + i * 2, n, true));
    return new File([bytes], "scan.nii");
  };
  await assert.rejects(volume(file([512, 512, 257])), /voxel limit/);
  await assert.rejects(series(file([256, 256, 128, 17])), /128 million samples/);
});

test("volume and series assume mm when xyzt_units=0, opt into single-slice and NaN voxel counting, refuse NaN/single-slice by default, and propagate unitless warnings through processFiles", async () => {
  const affine = [[2, 0, 0, 0], [0, 2, 0, 0], [0, 0, 3, 0], [0, 0, 0, 1]];
  const singleSlice = writeNiftiVolume({ data: new Float32Array([Number.NaN, 10, 20, 30]), dims: [2, 2, 1], affine });
  new Uint8Array(singleSlice)[123] = 0; // xyzt_units = 0 (nibabel/MATLAB default)

  // Default volume() refuses single-slice and NaN, naming the file.
  await assert.rejects(volume(new File([singleSlice], "one_slice.nii")), /one_slice\.nii.*Unsupported image dimensions/i);
  const cubeNaN = writeNiftiVolume({ data: new Float32Array([Number.NaN, 1, 2, 3, 4, 5, 6, 7]), dims: [2, 2, 2], affine });
  await assert.rejects(volume(new File([cubeNaN], "nan_cube.nii")), /nan_cube\.nii.*non-finite/i);

  // Opting into allowSingleSlice and allowNaN reads the single-slice volume and warns.
  const vol = await volume(new File([singleSlice], "nibabel_1sl.nii"), null, { allowSingleSlice: true, allowNaN: true });
  assert.deepEqual(vol.dims, [2, 2, 1]);
  assert.equal(voxelSize(vol), 12);
  assert.equal(vol.assumedUnitsMm, true);
  assert.equal(vol.nanCount, 1);
  const warns = volumeWarnings([vol, vol]);
  assert.ok(warns.some((w) => /xyzt_units=0.*millimetres/i.test(w)));
  // Two volumes with NaN at the same voxel count as 1 unique NaN voxel, not 2.
  assert.ok(warns.some((w) => /Excluded 1 NaN voxel\./.test(w)));

  // 2D dim[0]=2 NIfTI is read as one slice when opted in.
  const twoD = new Uint8Array(singleSlice).slice();
  const dv2d = new DataView(twoD.buffer);
  dv2d.setInt16(40, 2, true);
  dv2d.setInt16(46, 0, true);
  const vol2d = await volume(new File([twoD], "b1_2d.nii"), null, { allowSingleSlice: true, allowNaN: true });
  assert.deepEqual(vol2d.dims, [2, 2, 1]);

  // Invalid spatial unit code (4) is still refused and names the file.
  const badUnit = new Uint8Array(singleSlice).slice();
  badUnit[123] = 4;
  await assert.rejects(
    volume(new File([badUnit], "bad_unit.nii"), null, { allowSingleSlice: true, allowNaN: true }),
    /bad_unit\.nii.*spatial units/i
  );

  // 4D series refuses NaN by default, counts unique NaN voxels (not samples) when opted in, and still refuses Infinity.
  const buf4d = new ArrayBuffer(352 + 2 * 2 * 1 * 2 * 4);
  new Uint8Array(buf4d).set(new Uint8Array(singleSlice, 0, 352));
  const dv4d = new DataView(buf4d);
  dv4d.setInt16(40, 4, true);
  dv4d.setInt16(48, 2, true);
  const samples = [Number.NaN, 100, 80, 60, Number.NaN, 50, 40, 30];
  samples.forEach((v, i) => dv4d.setFloat32(352 + i * 4, v, true));
  await assert.rejects(series(new File([buf4d], "t2_default.nii")), /t2_default\.nii.*non-finite/i);
  const ser = await series(new File([buf4d], "t2_nan_u0.nii"), { allowNaN: true });
  assert.deepEqual(ser.dims, [2, 2, 1]);
  assert.equal(ser.frames, 2);
  assert.equal(ser.nanCount, 1);
  assert.equal(ser.assumedUnitsMm, true);

  dv4d.setFloat32(352 + 4, Infinity, true);
  await assert.rejects(series(new File([buf4d], "inf_series.nii"), { allowNaN: true }), /inf_series\.nii.*infinite/i);

  // processFiles appends the assumed-millimetres note on the page without leaking filenames into the run record,
  // and concurrent calls do not cross-contaminate unit warnings.
  const cleanUnitless = writeNiftiVolume({ data: new Float32Array(8).fill(5), dims: [2, 2, 2], affine });
  new Uint8Array(cleanUnitless)[123] = 0;
  const cleanMm = writeNiftiVolume({ data: new Float32Array(8).fill(5), dims: [2, 2, 2], affine });
  new Uint8Array(cleanMm)[123] = 2; // mm
  const contract = {
    operations: {
      analyze: {
        description: "Test analysis",
        inputs: { image: { description: "Image", minimum: 1, maximum: 1 } },
        parameters: {},
        artifacts: {
          metrics: { mediaType: "text/csv", minimum: 1 },
          provenance: { mediaType: "application/json", minimum: 1 },
        },
      },
    },
  };
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const runUnitless = processFiles(
    { id: "roi-test", version: "0.1.0" },
    contract,
    async (inputs) => {
      const v = await volume(inputs.image[0]);
      await firstGate;
      const warnings = volumeWarnings([v]);
      return {
        tables: { metrics: { title: "Metrics", columns: ["v"], rows: [[1]] } },
        note: ["Base note.", ...warnings].join(" "),
        details: { warnings },
      };
    },
    { image: [new File([cleanUnitless], "patient_secret_u0.nii")] },
    {}
  );
  const runMm = processFiles(
    { id: "roi-test", version: "0.1.0" },
    contract,
    async (inputs) => {
      await volume(inputs.image[0]);
      releaseFirst();
      return { tables: { metrics: { title: "Metrics", columns: ["v"], rows: [[1]] } }, note: "Clean mm." };
    },
    { image: [new File([cleanMm], "clean_mm.nii")] },
    {}
  );
  const [outUnitless, outMm] = await Promise.all([runUnitless, runMm]);
  assert.match(outUnitless.note, /Base note\. Spatial units unspecified \(xyzt_units=0\) in patient_secret_u0\.nii; assumed millimetres\./);
  const provenanceJson = await outUnitless.results.provenance.file.text();
  assert.ok(!provenanceJson.includes("patient_secret_u0.nii"), "run record must not contain input filenames");
  assert.equal(outUnitless.provenance.note, "Base note. Spatial units unspecified (xyzt_units=0); assumed millimetres.");
  assert.deepEqual(outUnitless.provenance.warnings, ["Spatial units unspecified (xyzt_units=0); assumed millimetres."]);
  assert.equal(outMm.note, "Clean mm.");
  assert.equal(outMm.provenance.warnings, undefined);

  // Apps that do not call volumeWarnings() themselves still get the page note and filename-free provenance warning.
  const outImplicit = await processFiles(
    { id: "radiomics-test", version: "0.1.0" },
    contract,
    async (inputs) => {
      await volume(inputs.image[0]);
      return { tables: { metrics: { title: "Metrics", columns: ["v"], rows: [[1]] } }, note: "Done." };
    },
    { image: [new File([cleanUnitless], "implicit_u0.nii")] },
    {}
  );
  assert.match(outImplicit.note, /Done\. Spatial units unspecified \(xyzt_units=0\) in implicit_u0\.nii; assumed millimetres\./);
  assert.ok(!(await outImplicit.results.provenance.file.text()).includes("implicit_u0.nii"));
  assert.deepEqual(outImplicit.provenance.warnings, ["Spatial units unspecified (xyzt_units=0); assumed millimetres."]);
});

test("processFiles defines non-enumerable inputs.userOrderedRoles before calling analyze", async () => {
  const contract = {
    operations: {
      analyze: {
        description: "Ordered visits",
        inputs: { tables: { description: "Tables", minimum: 1, maximum: 4 } },
        parameters: {},
        artifacts: {
          metrics: { mediaType: "text/csv", minimum: 1 },
          provenance: { mediaType: "application/json", minimum: 1 },
        },
      },
    },
  };
  let seenOrderedRoles = null;
  let seenEnumerableKeys = null;
  await processFiles(
    { id: "order-test", version: "0.1.0" },
    contract,
    async (inputs) => {
      seenOrderedRoles = inputs.userOrderedRoles;
      seenEnumerableKeys = Object.keys(inputs);
      return { tables: { metrics: { title: "Metrics", columns: ["v"], rows: [[1]] } } };
    },
    { tables: [new File(["a\n1\n"], "v2.csv"), new File(["a\n2\n"], "v1.csv")] },
    {},
    { userOrderedRoles: ["tables"] }
  );
  assert.deepEqual(seenOrderedRoles, ["tables"]);
  assert.deepEqual(seenEnumerableKeys, ["tables"]);
});
