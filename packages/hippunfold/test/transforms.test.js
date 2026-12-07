import assert from 'node:assert/strict';
import test from 'node:test';
import {
  composeCoronalObliqueTransforms,
  formatItkAffineText,
  formatRasAffine,
  lpsToRasAffine,
  mat4Apply,
  mat4Invert,
  mat4Mul,
  parseItkAffineText,
  parseRasAffine,
  rasToLpsAffine,
} from '../src/transforms.js';

// Exact reference matrices from upstream HippUnfold v2.4.1 on ds002168 sub-1425 T1w
const REF_T1_TO_CITI_RAS = `
0.9966917 0.004749492 0.01897532 -5.140131
-0.01049805 1.002312 -0.145247 43.27134
-0.02616127 0.1275101 0.9697629 10.41157
0 0 0 1
`;

const REF_COROBL_RIGID_ITK = `#Insight Transform File V1.0
#Transform 0
Transform: MatrixOffsetTransformBase_double_3_3
Parameters: 1 0 0 0 0.809017 -0.587785 0 0.587785 0.809017 -6.10623e-16 4.36795 -9.04318
FixedParameters: 0 0 0
`;

const EXPECTED_T1_TO_COROBL_ITK = Float64Array.from([
  0.9966917, -0.007310988696836, -0.01814303661566, 5.332473777899,
  -0.01049805, 0.896261455199, -0.4716366667210001, -40.20678606506,
  0.02616127, 0.4668542476048, 0.8595031961977999, 1.0848717966830002,
  0, 0, 0, 1,
]);

test('RAS to ITK LPS conversion and CoronalOblique composition match upstream v2.4.1', () => {
  const ras = parseRasAffine(REF_T1_TO_CITI_RAS);
  const composed = composeCoronalObliqueTransforms(ras, REF_COROBL_RIGID_ITK);

  for (let i = 0; i < 16; i++) {
    assert.ok(
      Math.abs(composed.modToCoroblItk[i] - EXPECTED_T1_TO_COROBL_ITK[i]) < 1e-4,
      `entry ${i}: got ${composed.modToCoroblItk[i]}, expected ${EXPECTED_T1_TO_COROBL_ITK[i]}`,
    );
  }

  // Round-trip ITK text & RAS text
  const reparsedItk = parseItkAffineText(formatItkAffineText(composed.modToCoroblItk));
  for (let i = 0; i < 16; i++) {
    assert.ok(Math.abs(reparsedItk[i] - composed.modToCoroblItk[i]) < 1e-9);
  }
  const reparsedRas = parseRasAffine(formatRasAffine(composed.modToCoroblRas));
  for (let i = 0; i < 16; i++) {
    assert.ok(Math.abs(reparsedRas[i] - composed.modToCoroblRas[i]) < 1e-7);
  }

  // Inverse check
  const prod = mat4Mul(composed.modToCoroblRas, composed.coroblToModRas);
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      const want = r === c ? 1 : 0;
      assert.ok(Math.abs(prod[r * 4 + c] - want) < 1e-9);
    }
  }
});

test('non-zero ITK FixedParameters center folds correctly into effective translation', () => {
  const itk = `#Insight Transform File V1.0
#Transform 0
Transform: AffineTransform_double_3_3
Parameters: 0 -1 0 1 0 0 0 0 1 1 2 3
FixedParameters: 10 20 30
`;
  const m = parseItkAffineText(itk);
  // Point at center (10,20,30) should map to (10+1, 20+2, 30+3) = (11,22,33)
  const out = mat4Apply(m, [10, 20, 30]);
  assert.ok(Math.abs(out[0] - 11) < 1e-9);
  assert.ok(Math.abs(out[1] - 22) < 1e-9);
  assert.ok(Math.abs(out[2] - 33) < 1e-9);

  // Involutory RAS<->LPS
  const back = lpsToRasAffine(rasToLpsAffine(m));
  for (let i = 0; i < 16; i++) {
    assert.ok(Math.abs(back[i] - m[i]) < 1e-12);
  }
  const inv = mat4Invert(m);
  const p0 = mat4Apply(inv, out);
  assert.ok(Math.abs(p0[0] - 10) < 1e-9 && Math.abs(p0[1] - 20) < 1e-9 && Math.abs(p0[2] - 30) < 1e-9);
});
