import test from "node:test";
import assert from "node:assert/strict";
import { analyzeBamCoverage, buildBamAndBaiBytes } from "@neurodesk/genomics-core/indexed";
import {
  buildCoverageCsv,
  buildCoverageProvenanceSummary,
  buildCoverageReportSpec,
  formatCoverageDoneMessage,
  formatCoverageHeadline,
} from "../src/summary.js";

test("coverage-qc summary, headline, report table and CSV reflect non-20x targetDepth", async () => {
  const reads = [];
  // 12x depth on [100, 200), 4x depth on [200, 300), 0x elsewhere on 400 bp contig
  for (let i = 0; i < 12; i++) {
    reads.push({ name: `hi_${i}`, refId: 0, pos: 100, mapq: 60, flag: 0, cigar: [[0, 100]] });
  }
  for (let i = 0; i < 4; i++) {
    reads.push({ name: `lo_${i}`, refId: 0, pos: 200, mapq: 60, flag: 0, cigar: [[0, 100]] });
  }
  const { bamBytes } = buildBamAndBaiBytes([{ name: "chr1", length: 400 }], reads);

  const cov4 = await analyzeBamCoverage(bamBytes, { targetDepth: 4 });
  const spec4 = buildCoverageReportSpec(cov4);
  assert.equal(spec4.targetDepth, 4);
  assert.equal(spec4.targetBreadth, 50);
  assert.equal(spec4.cards[3].label, "Breadth ≥4×");
  assert.equal(spec4.cards[3].value, "50.0%");
  assert.equal(spec4.tableHeaders[8], "≥4× (%)");
  assert.equal(spec4.tableRows[0][8], "50.0");
  assert.match(formatCoverageHeadline(cov4), /≥4× 50\.0%/);
  assert.match(formatCoverageDoneMessage(cov4), /≥4× 50\.0%/);

  const csvLines = buildCoverageCsv(cov4).trim().split("\n");
  assert.match(csvLines[0], /,breadthTarget$/);
  assert.equal(csvLines[1].split(",").at(-1), "50.00");

  const prov4 = buildCoverageProvenanceSummary(cov4);
  assert.equal(prov4.targetDepth, 4);
  assert.equal(prov4.breadthTarget, 50);
  assert.equal(prov4.breadth20x, 0);

  const cov10 = await analyzeBamCoverage(bamBytes, { targetDepth: 10 });
  const spec10 = buildCoverageReportSpec(cov10);
  assert.equal(spec10.cards[3].label, "Breadth ≥10×");
  assert.equal(spec10.cards[3].value, "25.0%");
  assert.match(formatCoverageHeadline(cov10), /≥10× 25\.0%/);
});
