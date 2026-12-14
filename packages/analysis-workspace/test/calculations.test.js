import { test } from "node:test";
import assert from "node:assert/strict";
import { table, csv, parseTable, ordered, withTableHandoff } from "../src/tables.js";
import { moments, correlation, quantile } from "../src/statistics.js";
import { requireGrid, checkLabels, voxelSize, volume, series } from "../src/volume.js";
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
