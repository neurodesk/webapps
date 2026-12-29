import { test } from "node:test";
import assert from "node:assert/strict";
import { writeNiftiVolume } from "@neurodesk/webapp-components/file-io/nifti-volume";
import { readNiftiFrames } from "@neurodesk/webapp-components/file-io";
import { describeSplitVolumes, niftiStem, stackMultiContrastVolumes } from "../src/dicom-stack.js";

function makeEcho(name, value, sidecarObj, dims = [3, 3, 2], affineOffset = 0) {
  const data = new Float32Array(dims[0] * dims[1] * dims[2]).fill(value);
  const bytes = writeNiftiVolume(
    {
      dims,
      affine: [
        [1, 0, 0, affineOffset],
        [0, 1, 0, 0],
        [0, 0, 1, 0],
        [0, 0, 0, 1],
      ],
      data,
    },
    name
  );
  const nifti = new File([bytes], name + ".nii", { type: "application/octet-stream" });
  const json = sidecarObj
    ? new File([JSON.stringify(sidecarObj)], name + ".json", { type: "application/json" })
    : null;
  return { nifti, json };
}

test("stackMultiContrastVolumes stacks multi-echo 3D NIfTIs in ascending EchoTime order", async () => {
  const e2 = makeEcho("mese_e2", 50, { SeriesNumber: 5, EchoTime: 0.026 });
  const e1 = makeEcho("mese_e1", 100, { SeriesNumber: 5, EchoTime: 0.013 });
  const e3 = makeEcho("mese_e3", 25, { SeriesNumber: 5, EchoTime: 0.039 });
  const sidecars = new Map([e1, e2, e3].map(({ json }) => [niftiStem(json.name), json]));

  const stacked = await stackMultiContrastVolumes([e2.nifti, e3.nifti, e1.nifti], sidecars, {
    role: "echoes",
    description: "4D multi-echo spin echo",
  });
  assert.equal(stacked.key, "EchoTime");
  assert.equal(stacked.count, 3);
  assert.deepEqual(stacked.values, [13, 26, 39]);
  assert.equal(stacked.echoSpacingMs, 13);

  const decoded = readNiftiFrames(await stacked.file.arrayBuffer(), Float32Array);
  assert.deepEqual(decoded.dims, [3, 3, 2]);
  assert.equal(decoded.frames, 3);
  const plane = 18;
  assert.equal(decoded.data[0], 100);
  assert.equal(decoded.data[plane], 50);
  assert.equal(decoded.data[2 * plane], 25);
});

test("stackMultiContrastVolumes selects magnitude or phase when explicit and refuses ambiguous mixed series", async () => {
  const m1 = makeEcho("gre_e1", 90, { SeriesNumber: 7, EchoTime: 0.004, ImageType: ["ORIGINAL", "PRIMARY", "M"] });
  const p1 = makeEcho("gre_e1_ph", -1, { SeriesNumber: 7, EchoTime: 0.004, ImageType: ["ORIGINAL", "PRIMARY", "P"] });
  const m2 = makeEcho("gre_e2", 45, { SeriesNumber: 7, EchoTime: 0.008, ImageType: ["ORIGINAL", "PRIMARY", "M"] });
  const p2 = makeEcho("gre_e2_ph", -2, { SeriesNumber: 7, EchoTime: 0.008, ImageType: ["ORIGINAL", "PRIMARY", "P"] });
  const sidecars = new Map([m1, p1, m2, p2].map(({ json }) => [niftiStem(json.name), json]));

  const mag = await stackMultiContrastVolumes([m2.nifti, p2.nifti, m1.nifti, p1.nifti], sidecars, {
    role: "image",
    description: "4D multi-echo GRE magnitude NIfTI volume",
  });
  assert.deepEqual(mag.values, [4, 8]);
  assert.equal(mag.count, 2);

  const phase = await stackMultiContrastVolumes([m2.nifti, p2.nifti, m1.nifti, p1.nifti], sidecars, {
    role: "phase",
    description: "4D multi-echo phase NIfTI",
  });
  assert.deepEqual(phase.values, [4, 8]);
  assert.equal(phase.count, 2);

  // Ambiguous field (like b1-b0-mapping primary) must refuse mixed magnitude + phase.
  await assert.rejects(
    stackMultiContrastVolumes([m2.nifti, p2.nifti, m1.nifti, p1.nifti], sidecars, {
      role: "primary",
      description: "Primary scan (AFI TR1/4D, DAM alpha/4D, or B0 phase/phasediff)",
    }),
    /mixes magnitude and phase/
  );

  // Mixed magnitude and phase at distinct echo times must never be stacked on any field.
  const distinctSidecars = new Map([m1, p2].map(({ json }) => [niftiStem(json.name), json]));
  await assert.rejects(
    stackMultiContrastVolumes([m1.nifti, p2.nifti], distinctSidecars, { role: "primary", description: "4D GRE" }),
    /mixes magnitude and phase/
  );
  await assert.rejects(
    stackMultiContrastVolumes([m1.nifti, p2.nifti], distinctSidecars, { role: "magnitude", description: "4D magnitude" }),
    /gre_e2_ph\.nii.*phase/
  );
  await assert.rejects(
    stackMultiContrastVolumes([m1.nifti, p2.nifti], distinctSidecars, { role: "phase", description: "4D phase" }),
    /gre_e1\.nii.*magnitude/
  );

  // Single-kind fields must refuse volumes of the other kind, naming file and kind.
  const magOnlySidecars = new Map([m1, m2].map(({ json }) => [niftiStem(json.name), json]));
  await assert.rejects(
    stackMultiContrastVolumes([m1.nifti, m2.nifti], magOnlySidecars, { role: "phase", description: "4D phase" }),
    /gre_e1\.nii.*magnitude/
  );
  const phaseOnlySidecars = new Map([p1, p2].map(({ json }) => [niftiStem(json.name), json]));
  await assert.rejects(
    stackMultiContrastVolumes([p1.nifti, p2.nifti], phaseOnlySidecars, { role: "magnitude", description: "4D magnitude" }),
    /gre_e1_ph\.nii.*phase/
  );

  // Headers without image type keep stacking with a note.
  const u1 = makeEcho("unk_e1", 10, { SeriesNumber: 8, EchoTime: 0.005 });
  const u2 = makeEcho("unk_e2", 20, { SeriesNumber: 8, EchoTime: 0.01 });
  const unkSidecars = new Map([u1, u2].map(({ json }) => [niftiStem(json.name), json]));
  const unkStacked = await stackMultiContrastVolumes([u1.nifti, u2.nifti], unkSidecars, {
    role: "phase",
    description: "4D phase",
  });
  assert.equal(unkStacked.count, 2);
  assert.match(unkStacked.note, /not declared/i);

  // Plain NIfTI files without sidecars must not say "DICOM series".
  await assert.rejects(
    stackMultiContrastVolumes([m1.nifti, m2.nifti], new Map(), { role: "echoes" }),
    /NIfTI volumes without timing sidecars/
  );

  const otherSeries = makeEcho("other_e1", 10, { SeriesNumber: 9, EchoTime: 0.01 });
  const mixedSidecars = new Map([m1, otherSeries].map(({ json }) => [niftiStem(json.name), json]));
  await assert.rejects(
    stackMultiContrastVolumes([m1.nifti, otherSeries.nifti], mixedSidecars),
    /Multiple DICOM series/
  );

  const shifted = makeEcho("gre_shift", 45, { SeriesNumber: 7, EchoTime: 0.008 }, [3, 3, 2], 5);
  const shiftedSidecars = new Map([m1, shifted].map(({ json }) => [niftiStem(json.name), json]));
  await assert.rejects(
    stackMultiContrastVolumes([m1.nifti, shifted.nifti], shiftedSidecars),
    /different grids/
  );

  const split = await describeSplitVolumes([m1.nifti, m2.nifti], sidecars);
  assert.deepEqual(split, { count: 2, isMultiEcho: true, isMixedMagnitudePhase: false });
});
