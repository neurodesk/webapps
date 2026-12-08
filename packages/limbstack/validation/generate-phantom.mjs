import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { writeNiftiBuffer } from "../src/nifti.js";
import { formatBval, formatBvec } from "../src/dti.js";

/**
 * Generate a compact, deterministic, asymmetric 3-stack synthetic lower-limb MRI dataset
 * exercising every geometry and scientific contract of the WuTsai limb protocol:
 *   - 3 overlapping FSE stacks (64x64x14, 1.5x1.5x5 mm, LAS, 3-slice overlap -> 36 stitched slices),
 *     scanner-interpolated 2x from AcquisitionMatrixPE=32, with known per-stack gains (1.0, 0.90, 1.25)
 *   - 2 distal dual-echo UTE stacks (Stacks 2 & 3, 32x32x14, 3x3x5 mm, RAS — opposite X to FSE!),
 *     with short-T2 posterior tendon cylinder (high e1, low e2 -> dES ~ +0.60) vs muscle (dES ~ +0.08)
 *   - 3 overlapping AP (12 dir + 2 b0) + PA (6 dir + 2 b0) DTI stacks (24x24x14, 4x4x5 mm, LAS),
 *     b=500 s/mm^2, with known pennate/longitudinal tensors in GM (label 1) and SOL (label 2)
 *   - 3 body masks stored with NEGATIVE Z sform (-5 mm) matching 3D Slicer exports
 *   - 1 stitched ground-truth muscle segmentation (labels 1=GM, 2=SOL) on the 32x32x36 grid
 */

// 12 AP directions + 2 b0s (normalized)
const AP_BVALS = [0, 0, 500, 500, 500, 500, 500, 500, 500, 500, 500, 500, 500, 500];
const AP_BVECS = [
  [0, 0, -1, -0.726, -0.167, -0.732, 0.239, 0.759, -0.544, -0.079, -0.773, -0.485, -0.081, -0.363],
  [0, 0, 0, 0.688, -0.199, -0.619, -0.710, -0.223, 0.480, 0.997, -0.183, -0.782, -0.788, -0.245],
  [0, 0, 0, 0, 0.966, -0.284, 0.662, 0.612, 0.688, -0.005, 0.608, 0.392, -0.611, -0.899],
];

// 6 PA directions + 2 b0s
const PA_BVALS = [0, 0, 500, 500, 500, 500, 500, 500];
const PA_BVECS = [
  [0, 0, -1, -0.446, -0.447, -0.448, -0.447, 0.449],
  [0, 0, 0, 0.895, 0.275, -0.723, -0.724, -0.277],
  [0, 0, 0, 0, 0.851, -0.525, 0.526, 0.850],
];

function normalizeBvecs(bvecs, bvals) {
  const n = bvals.length;
  const out = [new Array(n), new Array(n), new Array(n)];
  for (let i = 0; i < n; i++) {
    if (bvals[i] <= 50) {
      out[0][i] = 0; out[1][i] = 0; out[2][i] = 0;
    } else {
      const len = Math.hypot(bvecs[0][i], bvecs[1][i], bvecs[2][i]);
      out[0][i] = bvecs[0][i] / len;
      out[1][i] = bvecs[1][i] / len;
      out[2][i] = bvecs[2][i] / len;
    }
  }
  return out;
}

/**
 * Evaluate synthetic lower-limb anatomy at physical RAS coordinate (x, y, z) in mm.
 * Limb spans z in [-140, +50] mm, centered near (0, 0) with radius ~34 mm:
 *   - Bone (tibia): anterior-medial dark ellipse around (x=-6, y=+8), rx=7, ry=8
 *   - Tendon (Achilles): posterior cylinder around (x=+2, y=-24), r=6, z <= -25 (distal stacks 2 & 3)
 *   - Muscle 1 (GM): posterior-medial sector (x < +4, y < +2, outside bone/tendon, z >= -80)
 *   - Muscle 2 (SOL): deep/lateral posterior sector (x >= -2, y < +10, outside bone/tendon/GM)
 *   - Subcutaneous fat rim: bright T1 ring near limb boundary
 */
function sampleAnatomy(x, y, z) {
  // Slight taper from knee (z=+40) to ankle (z=-135)
  const taper = 1 - 0.18 * Math.max(0, Math.min(1, (40 - z) / 180));
  const rx = 34 * taper;
  const ry = 36 * taper;
  const rLimb = Math.hypot(x / rx, y / ry);
  if (rLimb > 1.0) {
    return { inBody: false, tissue: "air", label: 0, fse: 0, e1: 0, e2: 0 };
  }

  // Bone (tibia)
  const rBone = Math.hypot((x + 6 * taper) / (7.5 * taper), (y - 9 * taper) / (8.5 * taper));
  if (rBone <= 1.0) {
    return { inBody: true, tissue: "bone", label: 0, fse: 120, e1: 180, e2: 140 };
  }

  // Posterior Achilles tendon (short T2 -> bright e1, dark e2 -> high dES)
  const rTendon = Math.hypot((x - 2) / 6.5, (y + 22 * taper) / 6.0);
  if (rTendon <= 1.0 && z <= -15) {
    return { inBody: true, tissue: "tendon", label: 0, fse: 90, e1: 850, e2: 200 };
  }

  // Fat rim
  if (rLimb > 0.88) {
    return { inBody: true, tissue: "fat", label: 0, fse: 920, e1: 680, e2: 590 };
  }

  // Muscle 1 (GM — medial posterior, asymmetric x < 0, y < 0)
  if (x < 0 && y < 0 && z >= -85) {
    return { inBody: true, tissue: "gm", label: 1, fse: 440, e1: 540, e2: 460 };
  }

  // Muscle 2 (SOL — lateral/deep posterior, spans full calf; workshop label 3 = SOL)
  if (x >= 0 && y < 8) {
    return { inBody: true, tissue: "sol", label: 3, fse: 410, e1: 520, e2: 445 };
  }

  // Remaining anterior/lateral muscle tissue
  return { inBody: true, tissue: "muscle", label: 0, fse: 430, e1: 530, e2: 455 };
}

/**
 * Ground-truth diffusion tensor in RAS physical mm^2/s for each tissue:
 *   - GM (label 1): principal fiber tilted 15 deg from Z toward +X (pennate)
 *   - SOL (label 2): principal fiber tilted 18 deg from Z toward -Y (pennate)
 *   - Other muscle: longitudinal along Z
 *   - Eigenvalues: L1 = 2.0e-3, L2 = L3 = 1.0e-3 mm^2/s -> MD = 1.333e-3, FA = 0.4082
 */
function tensorForTissue(tissue) {
  const l1 = 2.0e-3;
  const l2 = 1.0e-3;
  let dir = [0, 0, 1];
  if (tissue === "gm") {
    const rad = (15 * Math.PI) / 180;
    dir = [Math.sin(rad), 0, Math.cos(rad)];
  } else if (tissue === "sol") {
    const rad = (18 * Math.PI) / 180;
    dir = [0, -Math.sin(rad), Math.cos(rad)];
  } else if (tissue === "tendon" || tissue === "bone" || tissue === "fat") {
    return {
      s0: tissue === "fat" ? 180 : 120,
      D: [0.8e-3, 0, 0, 0.8e-3, 0, 0.8e-3],
    };
  }
  const [vx, vy, vz] = dir;
  const dl = l1 - l2;
  return {
    s0: 620,
    D: [
      l2 + dl * vx * vx,
      dl * vx * vy,
      dl * vx * vz,
      l2 + dl * vy * vy,
      dl * vy * vz,
      l2 + dl * vz * vz,
    ],
  };
}

/**
 * Build the complete synthetic 3-stack limb study in memory as named file buffers.
 */
export function buildSyntheticLimbPhantom() {
  const apBvecs = normalizeBvecs(AP_BVECS, AP_BVALS);
  const paBvecs = normalizeBvecs(PA_BVECS, PA_BVALS);

  // 3 stacks along Z: 14 slices each, dz = 5 mm, overlap = 3 slices (step = 11 * 5 = 55 mm)
  // Stack 1 (proximal): z0 = -20  -> centers -20 .. +45
  // Stack 2 (middle):   z0 = -75  -> centers -75 .. -10 (overlap -20, -15, -10)
  // Stack 3 (distal):   z0 = -130 -> centers -130 .. -65 (overlap -75, -70, -65)
  // Total stitched slices: 14*3 - 2*3 = 36 slices covering z in [-130, +45]
  const stackSpecs = [
    { index: 1, z0: -20, gain: 1.0, hasUte: false },
    { index: 2, z0: -75, gain: 0.9, hasUte: true },
    { index: 3, z0: -130, gain: 1.25, hasUte: true },
  ];

  const nz = 14;
  const dz = 5.0;
  const files = [];

  for (const spec of stackSpecs) {
    // 1. FSE (64x64x14, 1.5x1.5x5 mm, LAS: srow_x = -1.5, origin x = +47.25, y = -47.25)
    const fseNx = 64, fseNy = 64;
    const fseAffine = new Float64Array([
      -1.5, 0, 0, 47.25,
      0, 1.5, 0, -47.25,
      0, 0, dz, spec.z0,
      0, 0, 0, 1,
    ]);
    const fseData = new Float32Array(fseNx * fseNy * nz);
    for (let k = 0; k < nz; k++) {
      const z = spec.z0 + k * dz;
      for (let j = 0; j < fseNy; j++) {
        const y = -47.25 + j * 1.5;
        for (let i = 0; i < fseNx; i++) {
          const x = 47.25 - i * 1.5;
          const a = sampleAnatomy(x, y, z);
          fseData[k * fseNx * fseNy + j * fseNx + i] = Math.round(a.fse * spec.gain);
        }
      }
    }
    const fseStem = `Ax_T1_FSE_Leg${spec.index}`;
    files.push({
      name: `${fseStem}.nii.gz`,
      role: "fse",
      bytes: writeNiftiBuffer({ dims: [fseNx, fseNy, nz], affine: fseAffine, data: fseData, datatype: "int16" }),
    });
    files.push({
      name: `${fseStem}.json`,
      role: "sidecar",
      bytes: new TextEncoder().encode(JSON.stringify({
        SeriesDescription: `Ax T1 FSE Leg${spec.index}`,
        EchoTime: 0.0065,
        RepetitionTime: 0.48,
        SliceThickness: dz,
        AcquisitionMatrixPE: 32,
        ReconMatrixPE: 64,
      }, null, 2)),
    });

    // 2. Body Mask (64x64x14, NEGATIVE Z sform matching 3D Slicer export!)
    const maskAffine = new Float64Array([
      -1.5, 0, 0, 47.25,
      0, 1.5, 0, -47.25,
      0, 0, -dz, spec.z0 + (nz - 1) * dz,
      0, 0, 0, 1,
    ]);
    const maskData = new Float32Array(fseNx * fseNy * nz);
    for (let k = 0; k < nz; k++) {
      const z = spec.z0 + (nz - 1 - k) * dz;
      for (let j = 0; j < fseNy; j++) {
        const y = -47.25 + j * 1.5;
        for (let i = 0; i < fseNx; i++) {
          const x = 47.25 - i * 1.5;
          maskData[k * fseNx * fseNy + j * fseNx + i] = sampleAnatomy(x, y, z).inBody ? 1 : 0;
        }
      }
    }
    files.push({
      name: `Mask${spec.index}.nii.gz`,
      role: "mask",
      bytes: writeNiftiBuffer({ dims: [fseNx, fseNy, nz], affine: maskAffine, data: maskData, datatype: "uint8" }),
    });

    // 3. Dual-echo UTE on distal stacks (32x32x14, 3.0x3.0x5 mm, RAS — positive X opposite to FSE!)
    if (spec.hasUte) {
      const uteNx = 32, uteNy = 32;
      const uteAffine = new Float64Array([
        3.0, 0, 0, -46.5,
        0, 3.0, 0, -46.5,
        0, 0, dz, spec.z0,
        0, 0, 0, 1,
      ]);
      const e1Data = new Float32Array(uteNx * uteNy * nz);
      const e2Data = new Float32Array(uteNx * uteNy * nz);
      for (let k = 0; k < nz; k++) {
        const z = spec.z0 + k * dz;
        for (let j = 0; j < uteNy; j++) {
          const y = -46.5 + j * 3.0;
          for (let i = 0; i < uteNx; i++) {
            const x = -46.5 + i * 3.0;
            const a = sampleAnatomy(x, y, z);
            const idx = k * uteNx * uteNy + j * uteNx + i;
            e1Data[idx] = Math.round(a.e1 * spec.gain);
            e2Data[idx] = Math.round(a.e2 * spec.gain);
          }
        }
      }
      files.push({
        name: `Tendon_Leg${spec.index}_e1.nii.gz`,
        role: "ute",
        bytes: writeNiftiBuffer({ dims: [uteNx, uteNy, nz], affine: uteAffine, data: e1Data, datatype: "int16" }),
      });
      files.push({
        name: `Tendon_Leg${spec.index}_e1.json`,
        role: "sidecar",
        bytes: new TextEncoder().encode(JSON.stringify({
          SeriesDescription: `Tendon Leg${spec.index}`,
          EchoTime: 0.000028,
          RepetitionTime: 0.1446,
          SliceThickness: dz,
        }, null, 2)),
      });
      files.push({
        name: `Tendon_Leg${spec.index}_e2.nii.gz`,
        role: "ute",
        bytes: writeNiftiBuffer({ dims: [uteNx, uteNy, nz], affine: uteAffine, data: e2Data, datatype: "int16" }),
      });
      files.push({
        name: `Tendon_Leg${spec.index}_e2.json`,
        role: "sidecar",
        bytes: new TextEncoder().encode(JSON.stringify({
          SeriesDescription: `Tendon Leg${spec.index}`,
          EchoTime: 0.0022,
          RepetitionTime: 0.1446,
          SliceThickness: dz,
        }, null, 2)),
      });
    }

    // 4. AP & PA DTI stacks (24x24x14, 4.0x4.0x5 mm, LAS: det(affine) < 0 so FSL bvec x = -RAS x)
    const dtiNx = 24, dtiNy = 24;
    const dtiAffine = new Float64Array([
      -4.0, 0, 0, 46.0,
      0, 4.0, 0, -46.0,
      0, 0, dz, spec.z0,
      0, 0, 0, 1,
    ]);
    const volSize = dtiNx * dtiNy * nz;

    const makeDwi = (bvals, bvecs) => {
      const nt = bvals.length;
      const out = new Float32Array(volSize * nt);
      for (let k = 0; k < nz; k++) {
        const z = spec.z0 + k * dz;
        for (let j = 0; j < dtiNy; j++) {
          const y = -46.0 + j * 4.0;
          for (let i = 0; i < dtiNx; i++) {
            const x = 46.0 - i * 4.0;
            const a = sampleAnatomy(x, y, z);
            if (!a.inBody) continue;
            const { s0, D } = tensorForTissue(a.tissue);
            const idx = k * dtiNx * dtiNy + j * dtiNx + i;
            for (let t = 0; t < nt; t++) {
              const b = bvals[t];
              // Since dtiAffine is LAS (col0 = [-1,0,0], det < 0), FSL bvec [gx, gy, gz] maps to RAS [-gx, gy, gz]
              const rx = -bvecs[0][t];
              const ry = bvecs[1][t];
              const rz = bvecs[2][t];
              const adc =
                rx * rx * D[0] + 2 * rx * ry * D[1] + 2 * rx * rz * D[2] +
                ry * ry * D[3] + 2 * ry * rz * D[4] + rz * rz * D[5];
              out[t * volSize + idx] = Math.round(s0 * spec.gain * Math.exp(-b * adc));
            }
          }
        }
      }
      return out;
    };

    const apStem = `DTI_b500_12dir_AP_Leg${spec.index}`;
    files.push({
      name: `${apStem}.nii.gz`,
      role: "dwi",
      bytes: writeNiftiBuffer({ dims: [dtiNx, dtiNy, nz, AP_BVALS.length], affine: dtiAffine, data: makeDwi(AP_BVALS, apBvecs), datatype: "int16", pixdim4: 4 }),
    });
    files.push({ name: `${apStem}.bval`, role: "bval", bytes: new TextEncoder().encode(formatBval(AP_BVALS)) });
    files.push({ name: `${apStem}.bvec`, role: "bvec", bytes: new TextEncoder().encode(formatBvec(apBvecs)) });
    files.push({
      name: `${apStem}.json`,
      role: "sidecar",
      bytes: new TextEncoder().encode(JSON.stringify({
        SeriesDescription: `DTI b500 12dir AP Leg${spec.index}`,
        PhaseEncodingDirection: "j-",
        TotalReadoutTime: 0.044488,
        SliceThickness: dz,
      }, null, 2)),
    });

    const paStem = `DTI_b500_6dir_PA_Leg${spec.index}`;
    files.push({
      name: `${paStem}.nii.gz`,
      role: "dwi",
      bytes: writeNiftiBuffer({ dims: [dtiNx, dtiNy, nz, PA_BVALS.length], affine: dtiAffine, data: makeDwi(PA_BVALS, paBvecs), datatype: "int16", pixdim4: 4 }),
    });
    files.push({ name: `${paStem}.bval`, role: "bval", bytes: new TextEncoder().encode(formatBval(PA_BVALS)) });
    files.push({ name: `${paStem}.bvec`, role: "bvec", bytes: new TextEncoder().encode(formatBvec(paBvecs)) });
    files.push({
      name: `${paStem}.json`,
      role: "sidecar",
      bytes: new TextEncoder().encode(JSON.stringify({
        SeriesDescription: `DTI b500 6dir PA Leg${spec.index}`,
        PhaseEncodingDirection: "j",
        TotalReadoutTime: 0.044488,
        SliceThickness: dz,
      }, null, 2)),
    });
  }

  // 5. Ground-truth muscle label map on stitched 32x32x36 grid (labels 1=GM, 2=SOL)
  const segNx = 32, segNy = 32, segNz = 36;
  const segAffine = new Float64Array([
    -3.0, 0, 0, 46.5,
    0, 3.0, 0, -46.5,
    0, 0, dz, -130,
    0, 0, 0, 1,
  ]);
  const segData = new Float32Array(segNx * segNy * segNz);
  for (let k = 0; k < segNz; k++) {
    const z = -130 + k * dz;
    for (let j = 0; j < segNy; j++) {
      const y = -46.5 + j * 3.0;
      for (let i = 0; i < segNx; i++) {
        const x = 46.5 - i * 3.0;
        segData[k * segNx * segNy + j * segNx + i] = sampleAnatomy(x, y, z).label;
      }
    }
  }
  files.push({
    name: "muscle_labels.nii.gz",
    role: "segmentation",
    bytes: writeNiftiBuffer({ dims: [segNx, segNy, segNz], affine: segAffine, data: segData, datatype: "uint8" }),
  });

  return {
    files,
    groundTruth: {
      expectedStitchedSlices: 36,
      expectedUteSlices: 25,
      expectedSeams: [
        { overlapSlices: 3, gainFactor: 1.0 / 0.9 },
        { overlapSlices: 3, gainFactor: 1.0 / 1.25 },
      ],
      expectedTendonDes: (850 - 200) / (850 + 200), // 0.6190
      expectedMuscleFA: Math.sqrt(1.5 * ((2 - 4 / 3) ** 2 + 2 * (1 - 4 / 3) ** 2) / (4 + 1 + 1)), // 0.4082
      expectedMuscleMD: 1.3333, // 10^-3 mm^2/s
    },
  };
}

// CLI export mode: node validation/generate-phantom.mjs <outDir>
if (process.argv[1] && process.argv[1].endsWith("generate-phantom.mjs") && process.argv[2]) {
  const outDir = process.argv[2];
  await mkdir(outDir, { recursive: true });
  const { files } = buildSyntheticLimbPhantom();
  let totalBytes = 0;
  for (const f of files) {
    await writeFile(join(outDir, f.name), f.bytes);
    totalBytes += f.bytes.byteLength;
  }
  console.log(`Wrote ${files.length} synthetic limb phantom files (${(totalBytes / 1024).toFixed(1)} KiB) to ${outDir}`);
}
