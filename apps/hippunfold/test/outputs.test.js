import assert from "node:assert/strict";
import test from "node:test";
import { buildOutputs, formatVolumeSummary } from "../src/outputs.js";

test("buildOutputs produces BIDS-named files, artifacts, and a valid ZIP bundle", async () => {
  const dummy = new Uint8Array([1, 2, 3, 4]);
  const result = {
    subjectId: "sub-1425",
    modality: "T1w",
    density: "8k",
    volumesTsv: "hemi\tlabel\tname\tvoxels\tvolume_mm3\nL\t1\tSub\t100\t2.7\n",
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
        metrics: {
          thickness: dummy,
          curvature: dummy,
          gyrification: dummy,
          subfieldsLabel: dummy,
        },
        subfieldVolumes: [
          { label: 1, name: "Sub", voxels: 100, volume_mm3: 270.0 },
          { label: 2, name: "CA1", voxels: 200, volume_mm3: 540.0 },
        ],
      },
    },
  };

  const { entries, zipFile, artifacts } = buildOutputs(result);
  assert.ok(entries.subfields_L.file.name.includes("sub-1425_hemi-L_space-T1w"));
  assert.ok(entries.surf_unfold_L.file.name.includes("space-unfold_den-8k"));
  assert.equal(zipFile.name, "sub-1425_hippunfold.zip");
  assert.ok(zipFile.size > 100);
  assert.equal(artifacts.length, 5);
  assert.equal(formatVolumeSummary(result), "L: 810 mm³");
});
