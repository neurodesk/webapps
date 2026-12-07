import assert from "node:assert/strict";
import test from "node:test";
import { buildOutputs, formatVolumeSummary } from "../src/outputs.js";

test("buildOutputs produces BIDS-named files, dentate exports, artifacts, and a valid ZIP bundle", async () => {
  const dummy = new Uint8Array([1, 2, 3, 4]);
  const result = {
    subjectId: "sub-1425",
    modality: "T2w",
    density: "8k",
    volumesTsv: "subject\themi\tSub\tCA1\tCA2\tCA3\tCA4\tDG\tSRLM\tCyst\nsub-1425\tL\t270\t540\t0\t0\t0\t0\t0\t0\n",
    qcJson: "{\"pipeline_version\":\"2.4.1\"}\n",
    qc: { pipeline_version: "2.4.1" },
    hemispheres: {
      L: {
        subfieldsOrig: dummy,
        subfieldsCrop: dummy,
        surfaces: {
          innerOrig: dummy,
          midthicknessOrig: dummy,
          outerOrig: dummy,
          unfold: dummy,
        },
        dentate: {
          innerOrig: dummy,
          midthicknessOrig: dummy,
          outerOrig: dummy,
          unfoldedMidthickness: dummy,
          thickness: dummy,
          curvature: dummy,
          gyrification: dummy,
        },
        metrics: {
          thickness: dummy,
          curvature: dummy,
          gyrification: dummy,
          subfieldsLabel: dummy,
          coordsIO: dummy,
          coordsAP: dummy,
          coordsPD: dummy,
        },
        subfieldVolumes: [
          { label: 1, name: "Sub", voxels: 100, volume_mm3: 270.0 },
          { label: 2, name: "CA1", voxels: 200, volume_mm3: 540.0 },
        ],
      },
    },
  };

  const { entries, zipFile, artifacts } = buildOutputs(result);
  assert.ok(entries.subfields_L.file.name.includes("sub-1425_hemi-L_space-T2w"));
  assert.ok(entries.surf_unfold_L.file.name.includes("space-unfold_den-8k"));
  assert.ok(entries.dentate_mid_L.file.name.includes("space-T2w_den-native_label-dentate_midthickness"));
  assert.ok(entries.dentate_inner_L.file.name.includes("label-dentate_inner"));
  assert.ok(entries.dentate_outer_L.file.name.includes("label-dentate_outer"));
  assert.ok(entries.dentate_unfold_L.file.name.includes("space-unfold_den-native_label-dentate"));
  assert.equal(zipFile.name, "sub-1425_hippunfold.zip");
  assert.ok(zipFile.size > 100);
  assert.equal(artifacts.length, 7);
  assert.equal(formatVolumeSummary(result), "L: 810 mm³");
});
