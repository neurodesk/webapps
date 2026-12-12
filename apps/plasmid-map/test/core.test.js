import assert from "node:assert/strict";
import test from "node:test";
import { findOrfs, findRestrictionSites, parseSequenceRecord } from "@neurodesk/genomics-core/genbank";
import { generateSyntheticPlasmid } from "@neurodesk/genomics-core/fixtures";

test("Plasmid Map parses pSYN19, finds ORFs, and locates unique EcoRI/BamHI/HindIII cuts", () => {
  const fx = generateSyntheticPlasmid();
  const rec = parseSequenceRecord(fx.text);
  const orfs = findOrfs(rec.sequence, { minAminoAcids: 100, geneticCode: 11 });
  const sites = findRestrictionSites(rec.sequence, { circular: true, uniqueOnly: true });
  assert.equal(rec.length, 2400);
  assert.equal(rec.features.length, 3);
  assert.ok(orfs.length >= 2);
  assert.equal(sites.find((s) => s.enzyme === "EcoRI").cutPos, 202);
  assert.equal(sites.find((s) => s.enzyme === "BamHI").cutPos, 217);
  assert.equal(sites.find((s) => s.enzyme === "HindIII").cutPos, 247);
});
