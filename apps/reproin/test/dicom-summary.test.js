import { test } from "node:test";
import assert from "node:assert/strict";
import { dicomSeries } from "../../../test-utils/dicom-fixture.mjs";
import { parseDicomSummaryHeader, summarizeDicomFiles } from "../src/dicom-summary.js";

test("parseDicomSummaryHeader reads modality, series metadata and matrix from DICOM files", () => {
  const [slice] = dicomSeries({ series: 5, slices: 2 });
  const parsed = parseDicomSummaryHeader(slice.buffer);
  assert.ok(parsed);
  assert.equal(parsed.dicom, true);
  assert.equal(parsed.modality, "MR");
  assert.equal(parsed.seriesNumber, 5);
  assert.equal(parsed.seriesDescription, "test_scan_5");
  assert.equal(parsed.rows, 16);
  assert.equal(parsed.cols, 16);
  assert.ok(parsed.seriesUid.length > 0);
});

test("summarizeDicomFiles groups multi-series sessions by SeriesNumber and handles non-DICOM inputs safely", async () => {
  const seriesA = dicomSeries({ series: 10, slices: 3 }).map(({ name, buffer }) => new File([buffer], name));
  const seriesB = dicomSeries({ series: 2, slices: 2 }).map(({ name, buffer }) => new File([buffer], name));
  const placeholder = new File(["dicom"], "slice.dcm", { type: "application/dicom" });

  const summary = await summarizeDicomFiles([...seriesA, placeholder, ...seriesB]);
  assert.equal(summary.totalFiles, 6);
  assert.equal(summary.dicomFiles, 5);
  assert.equal(summary.unparsedFiles, 1);
  assert.equal(summary.series.length, 3);
  assert.deepEqual(
    summary.series.map(({ dicom, seriesNumber, description, count, rows, cols }) => ({
      dicom,
      seriesNumber,
      description,
      count,
      rows,
      cols,
    })),
    [
      { dicom: true, seriesNumber: 2, description: "test_scan_2", count: 2, rows: 16, cols: 16 },
      { dicom: true, seriesNumber: 10, description: "test_scan_10", count: 3, rows: 16, cols: 16 },
      { dicom: false, seriesNumber: null, description: "Selected files", count: 1, rows: null, cols: null },
    ],
  );
});
