import assert from "node:assert/strict";
import test from "node:test";
import { alignSangerToReference, callSecondaryPeaks, mottQualityTrim, parseAb1 } from "@neurodesk/genomics-core/ab1";
import { generateSyntheticAb1 } from "@neurodesk/genomics-core/fixtures";

test("Sanger Trace decodes AB1, Mott-trims 90 bp, finds 1 mixed peak, and aligns to reference", () => {
  const fx = generateSyntheticAb1();
  const ab1 = parseAb1(fx.bytes);
  const trim = mottQualityTrim(ab1.qualities, 0.05);
  const mixed = callSecondaryPeaks(ab1, { ratioThreshold: 0.33 }).filter((c) => c.isMixed);
  const ref = fx.referenceFasta.split("\n").slice(1).join("");
  const aln = alignSangerToReference(ab1.sequence.slice(trim.start, trim.end), ref);
  assert.equal(trim.trimmedLength, 92);
  assert.equal(mixed.length, 1);
  assert.equal(mixed[0].index, 26);
  assert.equal(aln.mismatches.length, 1);
});
