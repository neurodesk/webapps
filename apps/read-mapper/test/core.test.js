import assert from "node:assert/strict";
import test from "node:test";
import { mapReadsToReference } from "@neurodesk/genomics-core/mapper";
import { generateSyntheticReadMapper } from "@neurodesk/genomics-core/fixtures-wave4";

test("Read Mapper core maps synthetic amplicon reads and exports valid BAM+BAI", async () => {
  const fx = generateSyntheticReadMapper();
  const res = await mapReadsToReference(fx.reference.text, fx.reads.text, { k: 11, w: 5 });
  assert.equal(res.totalReads, fx.truth.totalReads);
  assert.equal(res.mappedReads, fx.truth.expectedMapped);
  assert.equal(res.unmappedReads, fx.truth.expectedUnmapped);
  assert.ok(res.bamBytes.byteLength > 100);
  assert.ok(res.baiBytes.byteLength > 16);
});
