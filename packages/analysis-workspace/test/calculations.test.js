import { test } from "node:test";
import assert from "node:assert/strict";
import { table, csv, parseTable, ordered } from "../src/tables.js";
import { moments, correlation, quantile } from "../src/statistics.js";
import { requireGrid, checkLabels, voxelSize } from "../src/volume.js";
import { regionsOf, shape } from "../src/regions.js";
import { processFiles } from "../src/worker.js";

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
