import { test } from "node:test";
import assert from "node:assert/strict";
import { link } from "../src/analyze.js";

test("Cell Tracker · Track cells", async () => {
  const parent = { id: 1, x: 4, y: 6, area: 10, track: 9, path: 2 };
  const children = [
    { id: 2, x: 3, y: 6, area: 5 },
    { id: 3, x: 5, y: 6, area: 5 },
  ];
  let track = 9;
  link([parent], children, 2, () => ++track);
  assert.deepEqual(
    children.map((c) => [c.track, c.parent]),
    [
      [10, 9],
      [11, 9],
    ]
  );
  const next = [{ id: 21, x: 5, y: 7, area: 5 }];
  link(children, next, 1.5, () => ++track);
  assert.equal(next[0].track, 11);
  assert.equal(next[0].path, 1);
});
