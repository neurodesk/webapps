import { test } from "node:test";
import assert from "node:assert/strict";
import { cfProfileSvg, profileHeatmapSvg, scatterSvg, timecourseSvg } from "../src/charts.js";

test("SVG chart builders produce valid vocabulary markup with zero inline styles or hardcoded colours", () => {
  const svgs = [
    timecourseSvg({ times: [0, 1, 2, 3], observed: [0.1, 0.9, 0.2, -0.4], predicted: [0.0, 0.85, 0.25, -0.35], predictedLabel: "Predicted BOLD" }),
    profileHeatmapSvg({ grid: Float64Array.from({ length: 25 }, (_, i) => (i === 12 ? 1 : 0.2)), side: 5, extent: 9.5, peak: { x: 1, y: -1 } }),
    cfProfileSvg({ points: [{ x: 1, y: 1, r: 0.8 }, { x: -2, y: 0.5, r: 0.2 }], peakIndex: 0, extent: 10 }),
    scatterSvg({ points: [{ x: 1, y: 1.1, vertex: 0 }, { x: 2, y: 1.9, vertex: 1 }], xLabel: "A", yLabel: "B", identity: true, selectedVertex: 1 }),
  ];
  for (const svg of svgs) {
    assert.match(svg, /^<svg class="nd-chart"/);
    assert.match(svg, /role="img"/);
    assert.doesNotMatch(svg, /style=/i, "no inline styles");
    assert.doesNotMatch(svg, /#[0-9a-f]{3,8}\b|rgb\(|hsl\(/i, "no colour literals");
  }
  assert.match(svgs[0], /nd-chart-range/);
  assert.match(svgs[0], /nd-chart-median/);
  assert.match(svgs[3], /nd-chart-level/);
  assert.match(svgs[3], /nd-chart-marker/);

  // NaN gaps break the SVG path instead of bridging across missing samples.
  const gapped = timecourseSvg({ times: [0, 1, 2, 3, 4], observed: [1, 2, NaN, 3, 4], predicted: null });
  const pathMatch = gapped.match(/d="([^"]+)"/);
  assert.ok(pathMatch && (pathMatch[1].match(/M/g) ?? []).length === 2, `expected 2 path segments across NaN gap: ${pathMatch?.[1]}`);

  // Negative heatmap cells (e.g. Allow_Negative_Peaks or DoG surrounds) render with .nd-chart-note.
  const signed = profileHeatmapSvg({ grid: Float64Array.from([-1, -0.5, 0, 0.5]), side: 2, extent: 5 });
  assert.match(signed, /nd-chart-note/);
  assert.match(signed, /nd-chart-band-inner/);
});
