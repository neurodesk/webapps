// Deterministic synthetic 3D intraoral scan (IOS) phantoms for Wave 4 dental apps.
// Coordinate convention (RAS):
//   +X = Patient Right (FDI 1x / 4x), -X = Patient Left (FDI 2x / 3x)
//   +Y = Anterior (incisal / labial), -Y = Posterior (molar)
//   +Z = Superior (occlusal for lower arch, apical for upper arch)
//
// 1. Articulated Upper & Lower Dental Arch Pair (`arch-analysis` & `occlusion-map`):
//    - 12 maxillary + 12 mandibular tooth crowns arranged along parabolic arches with
//      known Bolton ratios (anterior 77.23%, overall 91.30%), verified Little's Irregularity Index,
//      Curve of Spee depth in the anatomical occlusal frame, realistic arch-length balance,
//      outward-wound support boxes, and clean bilateral non-penetrating occlusal contacts (0.05–0.25 mm).
// 2. Serial T1 / T2 Arch Wear Pair (`ios-superimpose`):
//    - Known rigid 3D pose shift (yaw 6°, pitch -4°, roll 3°, t = [+3.5, -2.0, +1.5] mm)
//      plus a localized occlusal wear depression (max depth 0.80 mm) on tooth 36 (patient left, -X)
//      while the remainder of the arch stays strictly rigid.
// 3. Crown Preparation + Opposing Antagonist (`prep-checker`):
//    - Prepared molar abutment frustum with exact 16.0° total occlusal convergence (8.0° wall taper),
//      a deliberate -8.0° distolingual undercut band, and an opposing occlusal antagonist at exact
//      1.50 mm occlusal clearance.
//
// Synthetic software demonstration data only — not patient scans.

import { buildMeshObject, encodeMeshToBinaryStl } from './mesh3d.js';
import { fitPlaneLeastSquares, transformMeshRigid } from './meshGeometry.js';
import { buildEulerRotation3 } from './drr.js';

function appendBoxMesh(verts, tris, cx, cy, cz, sx, sy, sz, yawRad = 0, topScale = 0.88) {
  const base = verts.length / 3;
  const hx = sx * 0.5;
  const hy = sy * 0.5;
  const hz = sz * 0.5;
  const c = Math.cos(yawRad);
  const s = Math.sin(yawRad);

  const localPts = [
    [-hx, -hy, -hz],
    [hx, -hy, -hz],
    [hx, hy, -hz],
    [-hx, hy, -hz],
    [-hx * topScale, -hy * topScale, hz],
    [hx * topScale, -hy * topScale, hz],
    [hx * topScale, hy * topScale, hz],
    [-hx * topScale, hy * topScale, hz],
  ];
  for (const [lx, ly, lz] of localPts) {
    verts.push(cx + c * lx - s * ly, cy + s * lx + c * ly, cz + lz);
  }
  // Outward-wound closed box triangles (12 tris, positive signed volume)
  const faces = [
    [0, 2, 1], [0, 3, 2], // bottom (-Z)
    [4, 5, 6], [4, 6, 7], // top (+Z)
    [0, 1, 5], [0, 5, 4], // front (-Y)
    [1, 2, 6], [1, 6, 5], // right (+X)
    [2, 3, 7], [2, 7, 6], // back (+Y)
    [3, 0, 4], [3, 4, 7], // left (-X)
  ];
  for (const [a, b, d] of faces) {
    tris.push(base + a, base + b, base + d);
  }
}

function buildSubdividedSurfacePatch(verts, tris, uSteps, vSteps, evalPoint, flipWinding = false) {
  const base = verts.length / 3;
  for (let iv = 0; iv <= vSteps; iv++) {
    const v = iv / vSteps;
    for (let iu = 0; iu <= uSteps; iu++) {
      const u = iu / uSteps;
      const p = evalPoint(u, v);
      verts.push(p[0], p[1], p[2]);
    }
  }
  const stride = uSteps + 1;
  for (let iv = 0; iv < vSteps; iv++) {
    for (let iu = 0; iu < uSteps; iu++) {
      const a = base + iv * stride + iu;
      const b = a + 1;
      const c = a + stride + 1;
      const d = a + stride;
      if (flipWinding) {
        tris.push(a, c, b, a, d, c);
      } else {
        tris.push(a, b, c, a, c, d);
      }
    }
  }
}

/**
 * Exact textbook mesiodistal tooth widths (mm) giving Bolton anterior = 77.23% and overall = 91.30%.
 */
const MAXILLARY_WIDTHS_MM = Object.freeze({
  16: 10.2, 15: 6.8, 14: 7.0, 13: 7.8, 12: 6.7, 11: 8.6,
  21: 8.6, 22: 6.7, 23: 7.8, 24: 7.0, 25: 6.8, 26: 10.2,
});

const MANDIBULAR_WIDTHS_MM = Object.freeze({
  46: 10.9, 45: 7.16, 44: 7.1, 43: 6.8, 42: 6.0, 41: 5.04,
  31: 5.04, 32: 6.0, 33: 6.8, 34: 7.1, 35: 7.16, 36: 10.9,
});

function buildParabolicDentalArch({
  arch = 'lower',
  widthsMap,
  archWidthMm = 48,
  archDepthMm = 32,
  zOffset = 0,
  zDirection = 1,
  speeDepthMm = 2.0,
  wearDepressionMm = 0,
}) {
  const verts = [];
  const tris = [];
  // FDI order goes from Patient Right (+X, s = +1) through midline (s = 0) to Patient Left (-X, s = -1)
  const fdiOrder = arch === 'upper'
    ? [16, 15, 14, 13, 12, 11, 21, 22, 23, 24, 25, 26]
    : [46, 45, 44, 43, 42, 41, 31, 32, 33, 34, 35, 36];

  // Smooth gingival/occlusal arch ribbon surface:
  // u = 0 -> s = +1 (Patient Right, +X); u = 1 -> s = -1 (Patient Left, -X)
  // v = 0 -> lingual (-1); v = 1 -> buccal (+1)
  // Natural patch cross product e_u x e_v points toward -Z (outward for upper arch).
  // Reverse ONLY the ribbon triangles for the lower arch (zDirection > 0 -> outward +Z).
  const uSteps = 48;
  const vSteps = 16;
  buildSubdividedSurfacePatch(
    verts,
    tris,
    uSteps,
    vSteps,
    (u, v) => {
      const s = (0.5 - u) * 2; // +1 (right molar, +X) to -1 (left molar, -X)
      const xCenter = s * (archWidthMm * 0.5);
      const yCenter = archDepthMm * (1 - s * s);
      // Tangent along increasing s: (archWidth/2, -2*archDepth*s)
      const tx = archWidthMm * 0.5;
      const ty = -2 * archDepthMm * s;
      const tLen = Math.hypot(tx, ty) || 1;
      // Outward buccal normal: (-ty, tx) / tLen -> at s=0 points +Y, at s=+1 points (+X,+Y)
      const nx = -ty / tLen;
      const ny = tx / tLen;

      const halfRibbonWidth = 5.0;
      const across = (v - 0.5) * 2; // -1 lingual to +1 buccal
      const x = xCenter + nx * across * halfRibbonWidth;
      const y = yCenter + ny * across * halfRibbonWidth;

      const crownProfile = Math.cos(across * Math.PI * 0.48) * 3.2;
      const cuspRipple = 0.35 * Math.cos(u * Math.PI * 12);
      const spee = -speeDepthMm * Math.sin(Math.abs(s) * Math.PI);
      let z = zOffset + zDirection * (crownProfile + cuspRipple + spee);

      // Optional localized occlusal wear depression on tooth 36 (patient left first molar, s in [-0.95, -0.65])
      if (wearDepressionMm > 0 && s < -0.65 && s > -0.95 && Math.abs(across) < 0.75) {
        const ds = (s + 0.80) / 0.13;
        const da = across / 0.65;
        const r2 = ds * ds + da * da;
        if (r2 < 1) {
          const pit = wearDepressionMm * Math.pow(1 - r2, 1.5);
          z -= zDirection * pit;
        }
      }
      return [x, y, z];
    },
    zDirection > 0,
  );

  // Discrete anatomical tooth landmarks & outward-wound lingual/palatal support boxes
  const landmarks = {};
  const toothCount = fdiOrder.length;
  for (let idx = 0; idx < toothCount; idx++) {
    const fdi = fdiOrder[idx];
    const u = (idx + 0.5) / toothCount;
    const s = (0.5 - u) * 2; // +1 right (+X) -> -1 left (-X)
    const x = s * (archWidthMm * 0.5);
    const y = archDepthMm * (1 - s * s);
    const tx = archWidthMm * 0.5;
    const ty = -2 * archDepthMm * s;
    const tLen = Math.hypot(tx, ty) || 1;
    const ux = tx / tLen;
    const uy = ty / tLen;
    const w = widthsMap[fdi];
    const spee = -speeDepthMm * Math.sin(Math.abs(s) * Math.PI);
    const zCrown = zOffset + zDirection * (3.2 + spee);

    // Controlled anterior crowding on lower incisors for verified Little's Irregularity Index
    const crowdJitter = (arch === 'lower' && [42, 41, 31, 32].includes(fdi))
      ? ((fdi === 41 || fdi === 32) ? 0.55 : -0.45)
      : 0;
    const nx = -uy;
    const ny = ux;

    // Right teeth (idx < 6, s > 0): mesial is toward midline (decreasing s -> -1)
    // Left teeth (idx >= 6, s < 0): mesial is toward midline (increasing s -> +1)
    const mesialSign = idx < 6 ? -1 : 1;
    const cx = x + nx * crowdJitter;
    const cy = y + ny * crowdJitter;
    const mesial = [
      Number((cx + mesialSign * ux * (w * 0.5)).toFixed(3)),
      Number((cy + mesialSign * uy * (w * 0.5)).toFixed(3)),
      Number(zCrown.toFixed(3)),
    ];
    const distal = [
      Number((cx - mesialSign * ux * (w * 0.5)).toFixed(3)),
      Number((cy - mesialSign * uy * (w * 0.5)).toFixed(3)),
      Number(zCrown.toFixed(3)),
    ];
    landmarks[String(fdi)] = {
      fdi: String(fdi),
      mesial,
      distal,
      cusp: [Number(cx.toFixed(3)), Number(cy.toFixed(3)), Number(zCrown.toFixed(3))],
      widthMm: w,
      confirmed: true,
    };

    // Outward-wound lingual/palatal support boxes (never flipped!)
    if (idx % 2 === 0) {
      appendBoxMesh(verts, tris, cx - nx * 4.5, cy - ny * 4.5, zOffset - zDirection * 2.6, 4.2, 3.8, 2.8, Math.atan2(uy, ux), 0.9);
    }
  }

  const mesh = buildMeshObject(new Float32Array(verts), new Uint32Array(tris), { format: 'stl-binary' });
  return { mesh, landmarks };
}

function computeExactGroundTruthSpee(lowerLandmarks) {
  const cuspPts = Object.values(lowerLandmarks).map((l) => l.cusp);
  const occ = fitPlaneLeastSquares(cuspPts);
  const n = occ.normal;
  const sideDepth = (incId, molId, mids) => {
    const inc = lowerLandmarks[incId].cusp;
    const mol = lowerLandmarks[molId].cusp;
    const chord = [mol[0] - inc[0], mol[1] - inc[1], mol[2] - inc[2]];
    const cLenSq = chord[0] * chord[0] + chord[1] * chord[1] + chord[2] * chord[2];
    let maxD = 0;
    for (const id of mids) {
      const p = lowerLandmarks[id].cusp;
      const t = Math.max(0, Math.min(1, ((p[0] - inc[0]) * chord[0] + (p[1] - inc[1]) * chord[1] + (p[2] - inc[2]) * chord[2]) / cLenSq));
      const onChord = [inc[0] + t * chord[0], inc[1] + t * chord[1], inc[2] + t * chord[2]];
      const diff = [onChord[0] - p[0], onChord[1] - p[1], onChord[2] - p[2]];
      const d = diff[0] * n[0] + diff[1] * n[1] + diff[2] * n[2];
      if (d > maxD) maxD = d;
    }
    return maxD;
  };
  const r = sideDepth('41', '46', ['45', '44', '43']);
  const l = sideDepth('31', '36', ['35', '34', '33']);
  return Number(((r + l) * 0.5).toFixed(2));
}

function computeExactGroundTruthLittles(lowerLandmarks) {
  const cuspPts = Object.values(lowerLandmarks).map((l) => l.cusp);
  const n = fitPlaneLeastSquares(cuspPts).normal;
  const pairs = [
    ['43', 'mesial', '42', 'distal'],
    ['42', 'mesial', '41', 'distal'],
    ['41', 'mesial', '31', 'mesial'],
    ['31', 'distal', '32', 'mesial'],
    ['32', 'distal', '33', 'mesial'],
  ];
  let sum = 0;
  for (const [aId, aSide, bId, bSide] of pairs) {
    const a = lowerLandmarks[aId][aSide];
    const b = lowerLandmarks[bId][bSide];
    const d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const dn = d[0] * n[0] + d[1] * n[1] + d[2] * n[2];
    sum += Math.hypot(d[0] - dn * n[0], d[1] - dn * n[1], d[2] - dn * n[2]);
  }
  return Number(sum.toFixed(2));
}

/**
 * Generate articulated synthetic Upper & Lower 3D dental arch pair for `arch-analysis` and `occlusion-map`.
 */
export function generateDentalArchPairPhantom() {
  const lower = buildParabolicDentalArch({
    arch: 'lower',
    widthsMap: MANDIBULAR_WIDTHS_MM,
    archWidthMm: 47.0,
    archDepthMm: 31.5,
    zOffset: 0,
    zDirection: 1,
    speeDepthMm: 2.0,
  });
  // Position upper arch so bilateral occlusal domes achieve clean non-penetrating clinical
  // contacts (min clearance ~+0.08 mm, zero interpenetration, symmetric bilateral contact <= 0.25 mm).
  const upper = buildParabolicDentalArch({
    arch: 'upper',
    widthsMap: MAXILLARY_WIDTHS_MM,
    archWidthMm: 48.0,
    archDepthMm: 32.3,
    zOffset: 7.08,
    zDirection: -1,
    speeDepthMm: 1.85,
  });

  const maxAnt6 = [13, 12, 11, 21, 22, 23].reduce((s, f) => s + MAXILLARY_WIDTHS_MM[f], 0);
  const mandAnt6 = [43, 42, 41, 31, 32, 33].reduce((s, f) => s + MANDIBULAR_WIDTHS_MM[f], 0);
  const maxAll12 = Object.values(MAXILLARY_WIDTHS_MM).reduce((s, v) => s + v, 0);
  const mandAll12 = Object.values(MANDIBULAR_WIDTHS_MM).reduce((s, v) => s + v, 0);

  return {
    upperFilename: 'synthetic-upper-arch.stl',
    lowerFilename: 'synthetic-lower-arch.stl',
    upperMesh: upper.mesh,
    lowerMesh: lower.mesh,
    upperStlBytes: encodeMeshToBinaryStl(upper.mesh, 'NeuroDesk Synthetic Upper Arch IOS'),
    lowerStlBytes: encodeMeshToBinaryStl(lower.mesh, 'NeuroDesk Synthetic Lower Arch IOS'),
    landmarks: {
      upper: upper.landmarks,
      lower: lower.landmarks,
    },
    groundTruth: {
      coordinateConvention: 'RAS (+X Right, +Y Anterior, +Z Superior)',
      boltonAnteriorPct: Number(((mandAnt6 / maxAnt6) * 100).toFixed(3)),
      boltonOverallPct: Number(((mandAll12 / maxAll12) * 100).toFixed(3)),
      maxillaryAnt6Mm: Number(maxAnt6.toFixed(2)),
      mandibularAnt6Mm: Number(mandAnt6.toFixed(2)),
      maxillaryAll12Mm: Number(maxAll12.toFixed(2)),
      mandibularAll12Mm: Number(mandAll12.toFixed(2)),
      speeDepthMm: computeExactGroundTruthSpee(lower.landmarks),
      littlesIndexMm: computeExactGroundTruthLittles(lower.landmarks),
    },
  };
}

/**
 * Generate serial T1 & T2 3D dental arch scans for `ios-superimpose` (wear & tooth movement).
 * T2 has an exact known 3D rigid pose offset plus an 0.80 mm localized occlusal wear pit on tooth 36 (-X).
 */
export function generateWearPairPhantom() {
  const t1Built = buildParabolicDentalArch({
    arch: 'lower',
    widthsMap: MANDIBULAR_WIDTHS_MM,
    archWidthMm: 47.0,
    archDepthMm: 31.5,
    zOffset: 0,
    zDirection: 1,
    speeDepthMm: 2.0,
    wearDepressionMm: 0,
  });
  const t2AlignedBuilt = buildParabolicDentalArch({
    arch: 'lower',
    widthsMap: MANDIBULAR_WIDTHS_MM,
    archWidthMm: 47.0,
    archDepthMm: 31.5,
    zOffset: 0,
    zDirection: 1,
    speeDepthMm: 2.0,
    wearDepressionMm: 0.80,
  });

  // Apply known rigid pose shift to T2 so ICP must recover the inverse transform
  const trueYawDeg = 6.0;
  const truePitchDeg = -4.0;
  const trueRollDeg = 3.0;
  const trueTranslation = [3.5, -2.0, 1.5];
  const R = buildEulerRotation3(trueYawDeg, truePitchDeg, trueRollDeg);
  const t2ShiftedMesh = transformMeshRigid(t2AlignedBuilt.mesh, R, trueTranslation);

  return {
    t1Filename: 'synthetic-arch-t1.stl',
    t2Filename: 'synthetic-arch-t2.stl',
    t1Mesh: t1Built.mesh,
    t2Mesh: t2ShiftedMesh,
    t2TrueAlignedMesh: t2AlignedBuilt.mesh,
    t1StlBytes: encodeMeshToBinaryStl(t1Built.mesh, 'NeuroDesk Synthetic Arch T1 Baseline'),
    t2StlBytes: encodeMeshToBinaryStl(t2ShiftedMesh, 'NeuroDesk Synthetic Arch T2 Wear Follow-up'),
    groundTruth: {
      appliedR: R,
      appliedYawDeg: trueYawDeg,
      appliedPitchDeg: truePitchDeg,
      appliedRollDeg: trueRollDeg,
      appliedTranslationMm: trueTranslation,
      wearDepthMm: 0.80,
      wearSiteFdi: '36',
    },
  };
}

/**
 * Generate synthetic prepared molar abutment + opposing antagonist mesh for `prep-checker`.
 * - Axial wall single-side taper = 8.0° -> Total Occlusal Convergence (TOC) = 16.0° (within Goodacre 10–20° ideal)
 * - Deliberate distolingual undercut band (negative draft angle ~ -8.0°) spanning theta in [210°, 255°]
 * - Opposing occlusal table positioned at exact 1.50 mm clearance above the prepared occlusal plateau.
 */
export function generateCrownPrepPhantom() {
  const verts = [];
  const tris = [];
  const radialSegs = 48;
  const heightSegs = 20;
  const prepHeightMm = 5.5;
  const baseRadiusMm = 4.8;
  const idealWallAngleRad = (8.0 * Math.PI) / 180; // 8 deg single-wall -> 16 deg TOC
  const undercutAngleRad = (-8.0 * Math.PI) / 180;

  const wallBase = 0;
  for (let iz = 0; iz <= heightSegs; iz++) {
    const frac = iz / heightSegs;
    const z = frac * prepHeightMm;
    for (let ir = 0; ir <= radialSegs; ir++) {
      const theta = (ir / radialSegs) * Math.PI * 2;
      const deg = (theta * 180) / Math.PI;
      const inUndercutSector = deg >= 210 && deg <= 255;
      let r;
      if (inUndercutSector && frac >= 0.25 && frac <= 0.75) {
        const baseAt025 = baseRadiusMm - (0.25 * prepHeightMm) * Math.tan(idealWallAngleRad);
        r = baseAt025 - ((frac - 0.25) * prepHeightMm) * Math.tan(undercutAngleRad);
      } else if (inUndercutSector && frac > 0.75) {
        const baseAt025 = baseRadiusMm - (0.25 * prepHeightMm) * Math.tan(idealWallAngleRad);
        const rAt075 = baseAt025 - (0.50 * prepHeightMm) * Math.tan(undercutAngleRad);
        r = rAt075 - ((frac - 0.75) * prepHeightMm) * Math.tan(idealWallAngleRad);
      } else {
        r = baseRadiusMm - z * Math.tan(idealWallAngleRad);
      }
      verts.push(r * Math.cos(theta), r * Math.sin(theta), z);
    }
  }
  const stride = radialSegs + 1;
  for (let iz = 0; iz < heightSegs; iz++) {
    for (let ir = 0; ir < radialSegs; ir++) {
      const a = wallBase + iz * stride + ir;
      const b = a + 1;
      const c = a + stride + 1;
      const d = a + stride;
      tris.push(a, b, c, a, c, d);
    }
  }

  const topCenterIdx = verts.length / 3;
  verts.push(0, 0, prepHeightMm);
  const topRingStart = heightSegs * stride;
  for (let ir = 0; ir < radialSegs; ir++) {
    tris.push(topCenterIdx, topRingStart + ir, topRingStart + ir + 1);
  }

  const botCenterIdx = verts.length / 3;
  verts.push(0, 0, 0);
  for (let ir = 0; ir < radialSegs; ir++) {
    tris.push(botCenterIdx, ir + 1, ir);
  }

  const prepMesh = buildMeshObject(new Float32Array(verts), new Uint32Array(tris), { format: 'stl-binary' });

  const oppVerts = [];
  const oppTris = [];
  const clearanceMm = 1.50;
  buildSubdividedSurfacePatch(
    oppVerts,
    oppTris,
    14,
    14,
    (u, v) => {
      const x = (u - 0.5) * 11.0;
      const y = (v - 0.5) * 11.0;
      const z = prepHeightMm + clearanceMm + 0.15 * (x * x + y * y) / 30;
      return [x, y, z];
    },
    true,
  );
  const opposingMesh = buildMeshObject(new Float32Array(oppVerts), new Uint32Array(oppTris), { format: 'stl-binary' });

  return {
    prepFilename: 'synthetic-crown-prep.stl',
    opposingFilename: 'synthetic-opposing-tooth.stl',
    prepMesh,
    opposingMesh,
    prepStlBytes: encodeMeshToBinaryStl(prepMesh, 'NeuroDesk Synthetic Molar Crown Preparation'),
    opposingStlBytes: encodeMeshToBinaryStl(opposingMesh, 'NeuroDesk Synthetic Opposing Antagonist'),
    groundTruth: {
      nominalSingleWallTaperDeg: 8.0,
      nominalTotalOcclusalConvergenceDeg: 16.0,
      hasUndercut: true,
      undercutWallAngleDeg: -8.0,
      minOcclusalClearanceMm: clearanceMm,
      prepHeightMm,
    },
  };
}
