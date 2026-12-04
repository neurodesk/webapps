import test from "node:test";
import assert from "node:assert/strict";
import {
  APP,
  METHOD_LABELS,
  SETTINGS,
  formatNumericValue,
  maxIterationsForMethod,
  methodUsesIterations,
  outputFileName,
  petpvcSettings,
  provenance,
  stemName,
} from "../src/config.js";

test("petpvcSettings applies defaults and validates method, FWHM, and iteration ranges", () => {
  const defaults = petpvcSettings();
  assert.equal(defaults.method, "IY");
  assert.deepEqual(defaults.fwhmMm, [5, 5, 5]);
  assert.equal(defaults.iterations, 10);

  const rl = petpvcSettings({ method: "rl", fwhmX: 2.5, fwhmY: 3.0, fwhmZ: 4.0, iterations: 80 });
  assert.equal(rl.method, "RL");
  assert.deepEqual(rl.fwhmMm, [2.5, 3, 4]);
  assert.equal(rl.iterations, 80);

  // IY caps at 50 iterations while RL allows up to 100
  assert.throws(() => petpvcSettings({ method: "IY", iterations: 60 }), /from 1 to 50/);
  assert.throws(() => petpvcSettings({ method: "RL", iterations: 120 }), /from 1 to 100/);
  assert.throws(() => petpvcSettings({ method: "IY", iterations: 2.5 }), /whole number/);
  assert.throws(() => petpvcSettings({ method: "UNKNOWN" }), /Unsupported method/);
  assert.throws(() => petpvcSettings({ fwhmX: -1 }), /FWHM X must be a number/);
  assert.throws(() => petpvcSettings({ fwhmZ: 50 }), /FWHM Z must be a number/);

  // GTM and RBV ignore iteration values cleanly
  const gtm = petpvcSettings({ method: "GTM", fwhmX: 4, fwhmY: 4, fwhmZ: 4, iterations: 999 });
  assert.equal(gtm.method, "GTM");
  assert.equal(methodUsesIterations("GTM"), false);
  assert.equal(methodUsesIterations("RBV"), false);
  assert.equal(methodUsesIterations("IY"), true);
  assert.equal(methodUsesIterations("RL"), true);
  assert.equal(maxIterationsForMethod("IY"), 50);
  assert.equal(maxIterationsForMethod("RL"), 100);
  assert.equal(SETTINGS.method.default, "IY");
  assert.equal(APP.id, "petpvc");
  assert.equal(METHOD_LABELS.IY, "Iterative Yang (IY)");
});

test("output naming, numeric formatting, and native CLI provenance commands", () => {
  assert.equal(stemName("sub-01_pet.nii.gz"), "sub-01_pet");
  assert.equal(outputFileName("sub-01_pet.nii.gz", "pvc_iy"), "sub-01_pet_pvc_iy.nii.gz");
  assert.equal(outputFileName("sub-01_pet.nii", "gtm", ".tsv"), "sub-01_pet_gtm.tsv");

  assert.equal(formatNumericValue(null), "—");
  assert.equal(formatNumericValue(36182.2), "36,182.2");
  assert.equal(formatNumericValue(12.345), "12.35");
  assert.equal(formatNumericValue(0.5), "0.500");

  const prov3d = provenance({
    petName: "brain_pet.nii.gz",
    maskName: "brain_parc.nii.gz",
    maskKind: "discrete",
    settings: petpvcSettings({ method: "IY", fwhmX: 2.5, fwhmY: 2.5, fwhmZ: 2.5, iterations: 10 }),
  });
  assert.equal(prov3d.nativeCommands.length, 2);
  assert.match(prov3d.nativeCommands[0], /^pvc_make4d -i brain_parc\.nii\.gz -o brain_parc_4d\.nii\.gz$/);
  assert.match(prov3d.nativeCommands[1], /^petpvc -i brain_pet\.nii\.gz -m brain_parc_4d\.nii\.gz -o brain_pet_pvc_iy\.nii\.gz -p IY -x 2\.5 -y 2\.5 -z 2\.5 -n 10$/);

  const provRl = provenance({
    petName: "brain_pet.nii.gz",
    settings: petpvcSettings({ method: "RL", fwhmX: 4, fwhmY: 4, fwhmZ: 4, iterations: 15 }),
  });
  assert.equal(provRl.nativeCommands.length, 1);
  assert.equal(provRl.nativeCommand, "petpvc -i brain_pet.nii.gz -o brain_pet_pvc_rl.nii.gz -p RL -x 4 -y 4 -z 4 -k 15");
});
