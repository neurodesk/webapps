import { test } from "node:test";
import assert from "node:assert/strict";
import {
  dicomFile,
  dicomSeries,
  explicit,
  implicit,
  item,
  uint16,
  undefinedSequence,
} from "../../../test-utils/dicom-fixture.mjs";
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

function withNestedReferencedImageSequence({ seriesNumber, seriesUid, rows, cols, description = "shared_desc" }) {
  const purposeCodeSequence = explicit(0x0040, 0xa170, "SQ", undefinedSequence([
    item(Buffer.concat([
      explicit(0x0008, 0x0100, "SH", "121311"),
      explicit(0x0008, 0x0102, "SH", "DCM"),
      explicit(0x0008, 0x0104, "LO", "Localizer"),
    ]), true),
    item(Buffer.concat([
      explicit(0x0008, 0x0100, "SH", "121320"),
    ]), false),
  ]));
  // Include raw delimiter bytes inside a defined-length OB element to ensure values are skipped by length.
  const delimiterPayload = Buffer.from([0xfe, 0xff, 0xdd, 0xe0, 0, 0, 0, 0, 0xfe, 0xff, 0x0d, 0xe0, 0, 0, 0, 0]);
  const referencedImageSequence = explicit(0x0008, 0x1140, "SQ", undefinedSequence([
    item(Buffer.concat([
      explicit(0x0008, 0x1150, "UI", "1.2.840.10008.5.1.4.1.1.4"),
      explicit(0x0008, 0x1155, "UI", `${seriesUid}.ref.1`),
      explicit(0x0009, 0x1001, "OB", delimiterPayload),
      purposeCodeSequence,
    ]), true),
  ]));
  return dicomFile("1.2.840.10008.1.2.1", [
    explicit(0x0008, 0x0060, "CS", "MR"),
    explicit(0x0008, 0x103e, "LO", description),
    referencedImageSequence,
    explicit(0x0020, 0x000e, "UI", seriesUid),
    explicit(0x0020, 0x0011, "IS", String(seriesNumber)),
    explicit(0x0028, 0x0010, "US", uint16(rows)),
    explicit(0x0028, 0x0011, "US", uint16(cols)),
  ]);
}

test("parseDicomSummaryHeader and summarizeDicomFiles keep series separate past nested undefined-length ReferencedImageSequence", async () => {
  const sliceA = withNestedReferencedImageSequence({
    seriesNumber: 4,
    seriesUid: "1.2.826.0.1.3680043.10.543.100.4",
    rows: 256,
    cols: 192,
  });
  const sliceB = withNestedReferencedImageSequence({
    seriesNumber: 9,
    seriesUid: "1.2.826.0.1.3680043.10.543.100.9",
    rows: 128,
    cols: 96,
  });

  const parsedA = parseDicomSummaryHeader(sliceA);
  assert.equal(parsedA.seriesUid, "1.2.826.0.1.3680043.10.543.100.4");
  assert.equal(parsedA.seriesNumber, 4);
  assert.equal(parsedA.rows, 256);
  assert.equal(parsedA.cols, 192);

  const summary = await summarizeDicomFiles([
    new File([sliceB], "series9_1.dcm"),
    new File([sliceA], "series4_1.dcm"),
  ]);
  assert.equal(summary.dicomFiles, 2);
  assert.equal(summary.series.length, 2);
  assert.deepEqual(
    summary.series.map(({ seriesNumber, description, modality, rows, cols, count }) => ({
      seriesNumber,
      description,
      modality,
      rows,
      cols,
      count,
    })),
    [
      { seriesNumber: 4, description: "shared_desc", modality: "MR", rows: 256, cols: 192, count: 1 },
      { seriesNumber: 9, description: "shared_desc", modality: "MR", rows: 128, cols: 96, count: 1 },
    ],
  );
});

test("parseDicomSummaryHeader skips nested undefined-length Implicit VR sequences and handles truncated sequences safely", () => {
  const undefImplicitTag = (group, element, body) => {
    const head = Buffer.alloc(8);
    head.writeUInt16LE(group, 0);
    head.writeUInt16LE(element, 2);
    head.writeUInt32LE(0xffffffff, 4);
    return Buffer.concat([head, body]);
  };
  const nestedSeq = undefImplicitTag(0x0040, 0xa170, undefinedSequence([
    item(implicit(0x0008, 0x0100, "121311"), true),
  ]));
  const outerSeq = undefImplicitTag(0x0008, 0x1140, undefinedSequence([
    item(Buffer.concat([implicit(0x0008, 0x1150, "1.2.840.10008.5.1.4.1.1.4\0"), nestedSeq]), true),
  ]));
  const implicitDicom = dicomFile("1.2.840.10008.1.2", [
    implicit(0x0008, 0x0060, "MR"),
    outerSeq,
    implicit(0x0020, 0x000e, "1.2.3.4.5\0"),
    implicit(0x0020, 0x0011, "7 "),
    implicit(0x0028, 0x0010, uint16(64)),
    implicit(0x0028, 0x0011, uint16(80)),
  ]);
  const parsed = parseDicomSummaryHeader(implicitDicom);
  assert.equal(parsed.modality, "MR");
  assert.equal(parsed.seriesUid, "1.2.3.4.5");
  assert.equal(parsed.seriesNumber, 7);
  assert.equal(parsed.rows, 64);
  assert.equal(parsed.cols, 80);

  // Truncated inside the undefined-length sequence: never throws, returns partial metadata cleanly.
  const truncated = parseDicomSummaryHeader(implicitDicom.subarray(0, implicitDicom.length - 40));
  assert.ok(truncated);
  assert.equal(truncated.modality, "MR");
});
