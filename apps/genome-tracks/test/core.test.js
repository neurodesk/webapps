import assert from "node:assert/strict";
import test from "node:test";
import { parseBed, parseBedGraph, parseGff3 } from "@neurodesk/genomics-core/intervals";
import { generateSyntheticGenomeTracks } from "@neurodesk/genomics-core/fixtures-wave2";

test("Genome Tracks core parses synthetic GFF3, BED, and bedGraph tracks accurately", () => {
  const fx = generateSyntheticGenomeTracks();
  const gff = parseGff3(fx.gff3.text);
  const bed = parseBed(fx.bed.text);
  const bg = parseBedGraph(fx.bedgraph.text);
  assert.equal(gff.features.length, fx.truth.gffFeatures);
  assert.equal(bed.intervals.length, fx.truth.bedIntervals);
  assert.equal(bg.bins.length, fx.truth.bedGraphBins);
  assert.equal(bg.maxValue, fx.truth.maxSignal);
});
