// Deterministic synthetic 3D & 2D phantoms for Wave 5 dental apps:
// 1. `ceph-3d`: 3D CBCT skull volume with known RAS craniofacial landmarks (SNA/SNB/ANB, asymmetry, cant)
// 2. `cbct-ios-fuse`: Paired CBCT dental arch volume + rigidly offset optical IOS STL mesh
// 3. `periapical-cbct`: Serial T1/T2 high-res endodontic CBCT pair with healing periapical lesion (CBCTPAI 4 -> 3)
// 4. `root-resorption`: Serial T1/T2 periapical radiographs with +12% T2 magnification & known root shortening
// 5. `smile-design`: Frontal dental esthetics photo (PNG) with exact W/H, RED, cant, midline & buccal corridor
// 6. `cbct-qa`: SEDENTEXCT-style 3D CBCT QA phantom with known MTF edge, CNR inserts, uniformity & bead grid
//
// Synthetic software demonstration data only — not patient data.

import { encode as encodePng } from 'fast-png';
import { encodeGrayToPng } from './raster.js';
import { encodeNiftiGz } from './volume3d.js';
import { encodeMeshToBinaryStl } from './mesh3d.js';
import { transformMeshRigid } from './meshGeometry.js';
import { buildEulerRotation3 } from './drr.js';
import { generateDentalArchPairPhantom } from './phantomsWave4.js';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeRasAffine(sx, sy, sz, ox, oy, oz) {
  return [
    sx, 0, 0, ox,
    0, sy, 0, oy,
    0, 0, sz, oz,
    0, 0, 0, 1,
  ];
}

function paintSphere3d(data, dims, origin, spacing, center, radiusMm, hu) {
  const [nx, ny, nz] = dims;
  const i0 = Math.max(0, Math.floor((center[0] - radiusMm - origin[0]) / spacing[0]));
  const i1 = Math.min(nx - 1, Math.ceil((center[0] + radiusMm - origin[0]) / spacing[0]));
  const j0 = Math.max(0, Math.floor((center[1] - radiusMm - origin[1]) / spacing[1]));
  const j1 = Math.min(ny - 1, Math.ceil((center[1] + radiusMm - origin[1]) / spacing[1]));
  const k0 = Math.max(0, Math.floor((center[2] - radiusMm - origin[2]) / spacing[2]));
  const k1 = Math.min(nz - 1, Math.ceil((center[2] + radiusMm - origin[2]) / spacing[2]));
  const r2 = radiusMm * radiusMm;
  for (let k = k0; k <= k1; k++) {
    const z = origin[2] + k * spacing[2];
    const dz = z - center[2];
    for (let j = j0; j <= j1; j++) {
      const y = origin[1] + j * spacing[1];
      const dy = y - center[1];
      const row = (k * ny + j) * nx;
      for (let i = i0; i <= i1; i++) {
        const x = origin[0] + i * spacing[0];
        const dx = x - center[0];
        if (dx * dx + dy * dy + dz * dz <= r2) {
          data[row + i] = hu;
        }
      }
    }
  }
}

function paintEllipsoid3d(data, dims, origin, spacing, center, radii, hu) {
  const [nx, ny, nz] = dims;
  const [rx, ry, rz] = radii;
  const i0 = Math.max(0, Math.floor((center[0] - rx - origin[0]) / spacing[0]));
  const i1 = Math.min(nx - 1, Math.ceil((center[0] + rx - origin[0]) / spacing[0]));
  const j0 = Math.max(0, Math.floor((center[1] - ry - origin[1]) / spacing[1]));
  const j1 = Math.min(ny - 1, Math.ceil((center[1] + ry - origin[1]) / spacing[1]));
  const k0 = Math.max(0, Math.floor((center[2] - rz - origin[2]) / spacing[2]));
  const k1 = Math.min(nz - 1, Math.ceil((center[2] + rz - origin[2]) / spacing[2]));
  for (let k = k0; k <= k1; k++) {
    const dz = (origin[2] + k * spacing[2] - center[2]) / rz;
    for (let j = j0; j <= j1; j++) {
      const dy = (origin[1] + j * spacing[1] - center[1]) / ry;
      const row = (k * ny + j) * nx;
      for (let i = i0; i <= i1; i++) {
        const dx = (origin[0] + i * spacing[0] - center[0]) / rx;
        if (dx * dx + dy * dy + dz * dz <= 1) {
          data[row + i] = hu;
        }
      }
    }
  }
}

function paintCapsule3d(data, dims, origin, spacing, a, b, radiusMm, hu) {
  const [nx, ny, nz] = dims;
  const minX = Math.min(a[0], b[0]) - radiusMm;
  const maxX = Math.max(a[0], b[0]) + radiusMm;
  const minY = Math.min(a[1], b[1]) - radiusMm;
  const maxY = Math.max(a[1], b[1]) + radiusMm;
  const minZ = Math.min(a[2], b[2]) - radiusMm;
  const maxZ = Math.max(a[2], b[2]) + radiusMm;
  const i0 = Math.max(0, Math.floor((minX - origin[0]) / spacing[0]));
  const i1 = Math.min(nx - 1, Math.ceil((maxX - origin[0]) / spacing[0]));
  const j0 = Math.max(0, Math.floor((minY - origin[1]) / spacing[1]));
  const j1 = Math.min(ny - 1, Math.ceil((maxY - origin[1]) / spacing[1]));
  const k0 = Math.max(0, Math.floor((minZ - origin[2]) / spacing[2]));
  const k1 = Math.min(nz - 1, Math.ceil((maxZ - origin[2]) / spacing[2]));
  const abx = b[0] - a[0]; const aby = b[1] - a[1]; const abz = b[2] - a[2];
  const ab2 = abx * abx + aby * aby + abz * abz || 1;
  const r2 = radiusMm * radiusMm;
  for (let k = k0; k <= k1; k++) {
    const z = origin[2] + k * spacing[2];
    for (let j = j0; j <= j1; j++) {
      const y = origin[1] + j * spacing[1];
      const row = (k * ny + j) * nx;
      for (let i = i0; i <= i1; i++) {
        const x = origin[0] + i * spacing[0];
        const t = Math.max(0, Math.min(1, ((x - a[0]) * abx + (y - a[1]) * aby + (z - a[2]) * abz) / ab2));
        const dx = x - (a[0] + t * abx);
        const dy = y - (a[1] + t * aby);
        const dz = z - (a[2] + t * abz);
        if (dx * dx + dy * dy + dz * dz <= r2) {
          data[row + i] = hu;
        }
      }
    }
  }
}

/**
 * 1. Generate synthetic 3D CBCT skull phantom for `ceph-3d` (Swennen 2006 3D cephalometry).
 * RAS mm: +X Right, +Y Anterior, +Z Superior.
 */
export async function generateCeph3dPhantom() {
  const dims = [96, 96, 96];
  const spacing = [2.0, 2.0, 2.0];
  const origin = [-95.0, -95.0, -95.0];
  const data = new Int16Array(dims[0] * dims[1] * dims[2]).fill(-1000);

  // Known anatomical 3D cephalometric landmarks in RAS mm:
  // Computed ground truth in Swennen frame: SNA ~77.38 deg, SNB ~76.81 deg, ANB ~0.57 deg,
  // right/left ramal Euclidean diff ~2.97 mm (GoR z=-58 vs GoL z=-55), Menton shift -2.5 mm,
  // signed occlusal roll cant -2.20 deg (U6L 2 mm superior to U6R).
  const landmarks = {
    S: [0, 0, 20],
    N: [0, 68, 28],
    Ba: [0, -34, -14],
    PoR: [54, -22, 6],
    PoL: [-54, -22, 6],
    OrR: [32, 58, 6],
    OrL: [-32, 58, 6],
    ANS: [0, 66, -24],
    PNS: [0, 14, -24],
    A: [0, 62, -30],
    B: [-1.5, 58, -60],
    Pg: [-2.0, 60, -72],
    Me: [-2.5, 55, -80],
    CoR: [52, -16, -2],
    CoL: [-52, -16, -2],
    GoR: [46, -8, -58],    // Right ramal length ~56.9 mm
    GoL: [-46, -8, -55],   // Left ramal length ~53.9 mm (3.0 mm shorter -> measurable asymmetry!)
    U6R: [26, 26, -42],    // Right upper molar
    U6L: [-26, 26, -40],   // Left upper molar (2 mm superior -> ~2.2 deg occlusal roll cant)
    U1: [0, 64, -44],
  };

  // Soft tissue head envelope
  paintEllipsoid3d(data, dims, origin, spacing, [0, 6, -8], [76, 86, 88], 40);
  // Cranial vault bone shell (outer + inner air/brain cavity)
  paintEllipsoid3d(data, dims, origin, spacing, [0, -2, 22], [68, 78, 64], 1100);
  paintEllipsoid3d(data, dims, origin, spacing, [0, -2, 22], [62, 72, 58], 35);

  // Cranial base, nasal bridge, maxilla, and mandible bone struts
  paintCapsule3d(data, dims, origin, spacing, landmarks.Ba, landmarks.S, 6, 950);
  paintCapsule3d(data, dims, origin, spacing, landmarks.S, landmarks.N, 5, 950);
  paintCapsule3d(data, dims, origin, spacing, landmarks.PNS, landmarks.ANS, 5, 850);
  paintCapsule3d(data, dims, origin, spacing, landmarks.ANS, landmarks.A, 4, 900);
  paintCapsule3d(data, dims, origin, spacing, landmarks.CoR, landmarks.GoR, 6, 1050);
  paintCapsule3d(data, dims, origin, spacing, landmarks.CoL, landmarks.GoL, 6, 1050);
  paintCapsule3d(data, dims, origin, spacing, landmarks.GoR, landmarks.Me, 6, 1050);
  paintCapsule3d(data, dims, origin, spacing, landmarks.GoL, landmarks.Me, 6, 1050);
  paintCapsule3d(data, dims, origin, spacing, landmarks.Me, landmarks.B, 5, 1050);
  paintCapsule3d(data, dims, origin, spacing, landmarks.U6R, landmarks.U1, 4.5, 1500);
  paintCapsule3d(data, dims, origin, spacing, landmarks.U6L, landmarks.U1, 4.5, 1500);

  // High-contrast landmark beads for unambiguous visual & QA verification
  for (const pt of Object.values(landmarks)) {
    paintSphere3d(data, dims, origin, spacing, pt, 2.8, 1950);
  }

  const affine = makeRasAffine(spacing[0], spacing[1], spacing[2], origin[0], origin[1], origin[2]);
  const niftiGzBytes = await encodeNiftiGz({
    dims,
    affine,
    data,
    datatype: 'INT16',
    descrip: 'NeuroDesk Synthetic 3D CBCT Cephalometry Phantom',
  });

  return {
    filename: 'synthetic-ceph3d-cbct.nii.gz',
    dims,
    spacing,
    origin,
    affine,
    data,
    niftiGzBytes,
    landmarks,
    groundTruth: {
      ramalDiffMm: 3.0,
      mentonShiftMm: -2.5,
      occlusalCantDeg: Number(((Math.atan2(2, 52) * 180) / Math.PI).toFixed(2)),
    },
  };
}

/**
 * 2. Generate paired CBCT dental arch volume + rigidly offset optical IOS STL for `cbct-ios-fuse`.
 */
export async function generateCbctIosFusePhantom() {
  const archPair = generateDentalArchPairPhantom();
  const baseMesh = archPair.lowerMesh;

  const dims = [80, 64, 36];
  const spacing = [1.0, 1.0, 1.0];
  const origin = [-40.0, -14.0, -14.0];
  const data = new Int16Array(dims[0] * dims[1] * dims[2]).fill(-1000);

  // Rasterize lower arch teeth & alveolar bone into CBCT volume around baseMesh surface
  for (let i = 0; i < baseMesh.vertexCount; i++) {
    const vx = baseMesh.vertices[i * 3];
    const vy = baseMesh.vertices[i * 3 + 1];
    const vz = baseMesh.vertices[i * 3 + 2];
    // Alveolar bone core below crown
    paintSphere3d(data, dims, origin, spacing, [vx, vy, vz - 3.0], 2.5, 650);
    // High-density enamel crown shell matching exact IOS surface
    paintSphere3d(data, dims, origin, spacing, [vx, vy, vz], 1.6, 2100);
  }

  const affine = makeRasAffine(spacing[0], spacing[1], spacing[2], origin[0], origin[1], origin[2]);
  const cbctNiftiGzBytes = await encodeNiftiGz({
    dims,
    affine,
    data,
    datatype: 'INT16',
    descrip: 'NeuroDesk Synthetic CBCT Dental Arch for IOS Fusion',
  });

  // Apply known rigid offset to IOS scan so registration must recover the inverse
  const trueYawDeg = 5.0;
  const truePitchDeg = -3.0;
  const trueRollDeg = 2.0;
  const trueTranslation = [2.5, -1.8, 1.2];
  const R = buildEulerRotation3(trueYawDeg, truePitchDeg, trueRollDeg);
  const offsetIosMesh = transformMeshRigid(baseMesh, R, trueTranslation);
  const iosStlBytes = encodeMeshToBinaryStl(offsetIosMesh, 'NeuroDesk Synthetic Offset IOS Arch');

  const fiducialFdis = ['46', '43', '33', '36'];
  const cbctFiducials = {};
  const iosFiducials = {};
  for (const fdi of fiducialFdis) {
    const p = archPair.landmarks.lower[fdi].cusp;
    cbctFiducials[fdi] = p;
    iosFiducials[fdi] = [
      Number((R[0] * p[0] + R[1] * p[1] + R[2] * p[2] + trueTranslation[0]).toFixed(3)),
      Number((R[3] * p[0] + R[4] * p[1] + R[5] * p[2] + trueTranslation[1]).toFixed(3)),
      Number((R[6] * p[0] + R[7] * p[1] + R[8] * p[2] + trueTranslation[2]).toFixed(3)),
    ];
  }

  return {
    cbctFilename: 'synthetic-fuse-cbct.nii.gz',
    iosFilename: 'synthetic-fuse-ios.stl',
    cbctNiftiGzBytes,
    iosStlBytes,
    baseMesh,
    offsetIosMesh,
    cbctFiducials,
    iosFiducials,
    groundTruth: {
      appliedYawDeg: trueYawDeg,
      appliedPitchDeg: truePitchDeg,
      appliedRollDeg: trueRollDeg,
      appliedTranslationMm: trueTranslation,
    },
  };
}

/**
 * 3. Generate serial T1/T2 high-resolution endodontic CBCT pair for `periapical-cbct` (Estrela 2008 CBCTPAI).
 */
export async function generatePeriapicalCbctPhantom() {
  const dims = [64, 64, 64];
  const spacing = [0.5, 0.5, 0.5];
  const origin = [-15.75, -15.75, -15.75];
  const affine = makeRasAffine(spacing[0], spacing[1], spacing[2], origin[0], origin[1], origin[2]);

  async function buildScan(lesionRadii, descrip) {
    const data = new Int16Array(dims[0] * dims[1] * dims[2]).fill(-1000);
    // Alveolar cancellous bone block & buccal/palatal cortical plates
    for (let k = 8; k < 56; k++) {
      for (let j = 14; j < 50; j++) {
        const isCortex = j <= 17 || j >= 46;
        const hu = isCortex ? 1250 : 680;
        const row = (k * dims[1] + j) * dims[0];
        for (let i = 10; i < 54; i++) {
          data[row + i] = hu;
        }
      }
    }
    // Tooth crown & root extending superiorly down to apex at (0, 0, -2)
    paintCapsule3d(data, dims, origin, spacing, [0, 0, 11], [0, 0, -1.5], 3.2, 1650);
    // Root canal lumen
    paintCapsule3d(data, dims, origin, spacing, [0, 0, 8], [0, 0, -1.5], 0.6, -50);
    // Periapical radiolucent lesion centered at (0, 0, -4.5)
    paintEllipsoid3d(data, dims, origin, spacing, [0, 0, -4.5], lesionRadii, -180);

    return {
      data,
      niftiGzBytes: await encodeNiftiGz({ dims, affine, data, datatype: 'INT16', descrip }),
    };
  }

  // T1: 6.0 x 5.0 x 5.0 mm lesion -> max diameter 6.0 mm -> CBCTPAI 4 (>4–8 mm), vol ~78.5 mm^3
  const t1 = await buildScan([3.0, 2.5, 2.5], 'NeuroDesk Synthetic Endodontic CBCT T1 (CBCTPAI 4)');
  // T2: 3.0 x 2.6 x 2.6 mm healing lesion -> max diameter 3.0 mm -> CBCTPAI 3 (>2–4 mm), vol ~10.6 mm^3
  const t2 = await buildScan([1.5, 1.3, 1.3], 'NeuroDesk Synthetic Endodontic CBCT T2 Healing (CBCTPAI 3)');

  const volT1 = (4 / 3) * Math.PI * 3.0 * 2.5 * 2.5;
  const volT2 = (4 / 3) * Math.PI * 1.5 * 1.3 * 1.3;

  return {
    t1Filename: 'synthetic-periapical-t1.nii.gz',
    t2Filename: 'synthetic-periapical-t2.nii.gz',
    dims,
    spacing,
    origin,
    affine,
    t1NiftiGzBytes: t1.niftiGzBytes,
    t2NiftiGzBytes: t2.niftiGzBytes,
    seedRasMm: [0, 0, -4.5],
    groundTruth: {
      t1MaxDiameterMm: 6.0,
      t1CbctpaiScore: 4,
      t1VolumeMm3: Number(volT1.toFixed(1)),
      t2MaxDiameterMm: 3.0,
      t2CbctpaiScore: 3,
      t2VolumeMm3: Number(volT2.toFixed(1)),
      healingReductionPct: Number((((volT1 - volT2) / volT1) * 100).toFixed(1)),
    },
  };
}

/**
 * 4. Generate serial T1/T2 periapical radiograph pair for `root-resorption`
 * (Linge & Linge 1983 crown-ratio magnification correction + Malmgren 1982 grading).
 */
export function generateRootResorptionPhantom(seed = 504) {
  const width = 440;
  const height = 520;

  function renderPeriapical(pxPerMm, rootLen11Mm, rootLen21Mm, noiseSeed) {
    const gray = new Float32Array(width * height).fill(28);
    // Alveolar bone background gradient
    for (let y = 0; y < height; y++) {
      const bone = y < 340 ? 68 + 18 * Math.sin(y * 0.04) : 22;
      for (let x = 0; x < width; x++) gray[y * width + x] = bone;
    }

    const drawTooth = (cx, cejY, crownMm, rootMm) => {
      const crownPx = crownMm * pxPerMm;
      const rootPx = rootMm * pxPerMm;
      const incisalY = cejY + crownPx;
      const apexY = cejY - rootPx;
      // Crown (bright enamel)
      for (let y = Math.floor(cejY); y <= Math.min(height - 1, Math.ceil(incisalY)); y++) {
        const t = (y - cejY) / Math.max(1, crownPx);
        const halfW = (3.4 + 0.8 * Math.sin(t * Math.PI)) * pxPerMm;
        for (let x = Math.max(0, Math.floor(cx - halfW)); x <= Math.min(width - 1, Math.ceil(cx + halfW)); x++) {
          gray[y * width + x] = 215;
        }
      }
      // Root (dentin tapering smoothly toward apex)
      for (let y = Math.max(0, Math.floor(apexY)); y <= Math.floor(cejY); y++) {
        const t = (cejY - y) / Math.max(1, rootPx); // 0 at CEJ -> 1 at apex
        const halfW = (3.0 * (1 - 0.65 * t * t)) * pxPerMm;
        for (let x = Math.max(0, Math.floor(cx - halfW)); x <= Math.min(width - 1, Math.ceil(cx + halfW)); x++) {
          const isCanal = Math.abs(x - cx) < 0.45 * pxPerMm && t < 0.92;
          gray[y * width + x] = isCanal ? 95 : 175;
        }
      }
      return {
        incisal: { x: cx, y: Number(incisalY.toFixed(2)) },
        cej: { x: cx, y: Number(cejY.toFixed(2)) },
        apex: { x: cx, y: Number(apexY.toFixed(2)) },
      };
    };

    const t11 = drawTooth(165, 300, 10.0, rootLen11Mm);
    const t21 = drawTooth(275, 300, 10.0, rootLen21Mm);

    // 10.0 mm calibration bar at top-right (drawn at true 10 px/mm sensor scale -> 100 px)
    const barY = 36;
    const barX0 = 310;
    const barLenPx = 100;
    for (let y = barY - 2; y <= barY + 2; y++) {
      for (let x = barX0; x <= barX0 + barLenPx; x++) gray[y * width + x] = 240;
    }

    const rand = mulberry32(noiseSeed);
    for (let i = 0; i < gray.length; i++) {
      const n = (rand() - 0.5) * 8;
      gray[i] = Math.max(0, Math.min(255, gray[i] + n));
    }

    const u8 = new Uint8Array(gray.length);
    for (let i = 0; i < gray.length; i++) u8[i] = Math.round(gray[i]);
    return {
      pngBytes: encodeGrayToPng(u8, width, height),
      landmarks: { '11': t11, '21': t21 },
    };
  }

  // T1: 10.0 px/mm, root11 = 15.0 mm, root21 = 15.0 mm
  const t1 = renderPeriapical(10.0, 15.0, 15.0, seed);
  // T2: +12% projection magnification (11.2 px/mm on tooth!), true root11 = 12.5 mm (-2.50 mm, Grade 3), root21 = 13.8 mm (-1.20 mm, Grade 2)
  const t2 = renderPeriapical(11.2, 12.5, 13.8, seed + 17);

  return {
    t1Filename: 'synthetic-periapical-t1.png',
    t2Filename: 'synthetic-periapical-t2.png',
    width,
    height,
    t1PngBytes: t1.pngBytes,
    t2PngBytes: t2.pngBytes,
    t1Landmarks: t1.landmarks,
    t2Landmarks: t2.landmarks,
    t1MmPerPx: 0.1, // 10 px/mm
    groundTruth: {
      t2MagnificationFactor: 1.12,
      tooth11ShorteningMm: 2.5,
      tooth11ShorteningPct: 16.67,
      tooth11MalmgrenGrade: 3,
      tooth21ShorteningMm: 1.2,
      tooth21ShorteningPct: 8.0,
      tooth21MalmgrenGrade: 2,
    },
  };
}

/**
 * 5. Generate synthetic RGB frontal smile photograph for `smile-design` (Ward 2001 RED & Sarver 2001).
 */
export function generateSmileDesignPhantom() {
  const width = 640;
  const height = 440;
  const rgba = new Uint8ClampedArray(width * height * 4);

  // Soft studio skin background
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = 224;
    rgba[i * 4 + 1] = 186;
    rgba[i * 4 + 2] = 162;
    rgba[i * 4 + 3] = 255;
  }

  const fillEllipseRgb = (cx, cy, rx, ry, rgb) => {
    const x0 = Math.max(0, Math.floor(cx - rx - 1));
    const x1 = Math.min(width - 1, Math.ceil(cx + rx + 1));
    const y0 = Math.max(0, Math.floor(cy - ry - 1));
    const y1 = Math.min(height - 1, Math.ceil(cy + ry + 1));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const dx = (x - cx) / rx;
        const dy = (y - cy) / ry;
        if (dx * dx + dy * dy <= 1) {
          const o = (y * width + x) * 4;
          rgba[o] = rgb[0];
          rgba[o + 1] = rgb[1];
          rgba[o + 2] = rgb[2];
        }
      }
    }
  };

  // Scale: 5.0 px/mm (100 px = 20.0 mm calibration bar)
  // Interpupillary reference markers at y = 60 (level 0 deg), facial midline x = 320
  fillEllipseRgb(210, 60, 12, 7, [55, 65, 81]);
  fillEllipseRgb(430, 60, 12, 7, [55, 65, 81]);

  // Lips & dark oral cavity opening (buccal corridor dark space at sides)
  fillEllipseRgb(320, 240, 165, 72, [175, 92, 98]);
  fillEllipseRgb(320, 240, 145, 48, [48, 22, 26]);
  // Pink maxillary gingiva along top of smile window
  fillEllipseRgb(320, 200, 125, 22, [215, 132, 138]);

  // Maxillary anterior 6 teeth (13, 12, 11, 21, 22, 23) with exact known proportions:
  // Dental midline shifted +6 px (+1.2 mm) right of image (patient left) -> x = 326
  // Central width = 42.5 px (8.5 mm), height = 52.5 px (10.5 mm) -> W/H = 80.95%
  // Lateral visible width = 30.0 px (6.0 mm) -> RED = 70.59%
  // Canine visible width = 21.0 px (4.2 mm) -> RED = 70.00%
  const midX = 326;
  const teeth = [
    { id: '13', x0: midX - 93.5, x1: midX - 72.5, yTop: 204, yBot: 252 },
    { id: '12', x0: midX - 72.5, x1: midX - 42.5, yTop: 208, yBot: 256 },
    { id: '11', x0: midX - 42.5, x1: midX, yTop: 204, yBot: 256.5 },
    { id: '21', x0: midX, x1: midX + 42.5, yTop: 206, yBot: 258.5 },
    { id: '22', x0: midX + 42.5, x1: midX + 72.5, yTop: 208, yBot: 256 },
    { id: '23', x0: midX + 72.5, x1: midX + 93.5, yTop: 204, yBot: 252 },
  ];
  for (const t of teeth) {
    for (let y = Math.floor(t.yTop); y <= Math.ceil(t.yBot); y++) {
      for (let x = Math.floor(t.x0) + 1; x <= Math.ceil(t.x1) - 1; x++) {
        const o = (y * width + x) * 4;
        rgba[o] = 246;
        rgba[o + 1] = 243;
        rgba[o + 2] = 234;
      }
    }
  }

  // Calibration bar at bottom-left: 100 px = 20.0 mm
  for (let y = 408; y <= 412; y++) {
    for (let x = 40; x <= 140; x++) {
      const o = (y * width + x) * 4;
      rgba[o] = 20;
      rgba[o + 1] = 20;
      rgba[o + 2] = 20;
    }
  }

  const landmarks = {
    pupilRight: { x: 210, y: 60 },
    pupilLeft: { x: 430, y: 60 },
    facialMidTop: { x: 320, y: 60 },
    facialMidBot: { x: 320, y: 340 },
    commissureRight: { x: 175, y: 245 },
    commissureLeft: { x: 465, y: 235 }, // ~1.97 deg cant
    dentalMidline: { x: 326, y: 230 },  // 6 px = 1.2 mm shift
    tooth13Distal: { x: 232.5, y: 230 },
    tooth12Distal: { x: 253.5, y: 230 },
    tooth11Distal: { x: 283.5, y: 230 },
    tooth11Zenith: { x: 304.75, y: 204 },
    tooth11Incisal: { x: 304.75, y: 256.5 },
    tooth21Zenith: { x: 347.25, y: 206 },
    tooth21Incisal: { x: 347.25, y: 258.5 },
    tooth21Distal: { x: 368.5, y: 230 },
    tooth22Distal: { x: 398.5, y: 230 },
    tooth23Distal: { x: 419.5, y: 230 },
  };

  const pngBytes = encodePng({ data: rgba, width, height, channels: 4, depth: 8 });
  return {
    filename: 'synthetic-smile-photo.png',
    width,
    height,
    pngBytes,
    landmarks,
    mmPerPx: 0.2, // 5 px/mm
    groundTruth: {
      centralWhRatioPct: Number(((42.5 / 52.5) * 100).toFixed(2)), // 80.95%
      redLateralCentralPct: Number(((30.0 / 42.5) * 100).toFixed(2)), // 70.59%
      redCanineLateralPct: Number(((21.0 / 30.0) * 100).toFixed(2)), // 70.00%
      midlineShiftMm: 1.2,
      commissureCantDeg: Number(((Math.atan2(-10, 290) * 180) / Math.PI).toFixed(2)),
      buccalCorridorPct: Number((((290 - 187) / 290) * 100).toFixed(2)),
    },
  };
}

/**
 * 6. Generate SEDENTEXCT-style 3D CBCT QA phantom for `cbct-qa`:
 * - Uniform water cylinder (0 HU, noise sigma = 18 HU, mild deterministic cupping)
 * - Slanted high-contrast PTFE edge (tilted 5 deg, Gaussian blurred PSF sigma = 0.65 mm) for oversampled ESF/MTF
 * - 4 contrast insert cylinders (PTFE +950, PMMA +120, LDPE -100, Air -1000) for CNR & linearity
 * - 4 high-contrast geometric beads at exact 20.0 mm X, Y, Z spacings
 */
export async function generateCbctQaPhantom(seed = 506) {
  const dims = [80, 80, 48];
  const spacing = [1.0, 1.0, 1.0];
  const origin = [-39.5, -39.5, -23.5];
  const data = new Int16Array(dims[0] * dims[1] * dims[2]).fill(-1000);
  const rand = mulberry32(seed);
  const gauss = () => {
    const u1 = Math.max(1e-6, rand());
    const u2 = rand();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  };

  // Approximate erf(x) (Abramowitz & Stegun 7.1.26, max error 1.5e-7) for exact analytic blurred ESF
  const erf = (x) => {
    const sign = x < 0 ? -1 : 1;
    const ax = Math.abs(x);
    const t = 1 / (1 + 0.3275911 * ax);
    const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-ax * ax);
    return sign * y;
  };

  const psfSigmaMm = 0.65;
  const edgeAngleRad = (5 * Math.PI) / 180;
  const cosE = Math.cos(edgeAngleRad);
  const sinE = Math.sin(edgeAngleRad);

  const inserts = [
    { name: 'PTFE', center: [16, 14, 0], radius: 6, hu: 950 },
    { name: 'PMMA', center: [-16, 14, 0], radius: 6, hu: 120 },
    { name: 'LDPE', center: [16, -14, 0], radius: 6, hu: -100 },
    { name: 'Air', center: [-16, -14, 0], radius: 6, hu: -1000 },
  ];

  // Geometric accuracy fiducial beads at exact 20.0 mm orthogonal spacings (z = +14 and z = -6)
  const beads = {
    origin: [-10, -10, 14],
    plusX: [10, -10, 14],   // 20.0 mm along X
    plusY: [-10, 10, 14],   // 20.0 mm along Y
    minusZ: [-10, -10, -6], // 20.0 mm along Z
  };

  for (let k = 0; k < dims[2]; k++) {
    const z = origin[2] + k * spacing[2];
    for (let j = 0; j < dims[1]; j++) {
      const y = origin[1] + j * spacing[1];
      const row = (k * dims[1] + j) * dims[0];
      for (let i = 0; i < dims[0]; i++) {
        const x = origin[0] + i * spacing[0];
        const r = Math.hypot(x, y);
        if (r > 34) continue;

        // Uniform water body (0 HU) + mild cupping (-14 HU at center vs +4 HU at rim) + 18 HU noise
        let hu = -14 + 18 * ((r / 34) ** 2) + gauss() * 18;

        // Z slab [-16..-8]: slanted high-contrast PTFE edge block for oversampled ESF/MTF (Samei 1998)
        if (z >= -16 && z <= -8 && Math.abs(x) <= 18 && Math.abs(y) <= 18) {
          // Signed distance to slanted edge line passing through (0, 0) tilted by 5 deg
          const dEdge = x * cosE + y * sinE;
          const step = 0.5 * (1 + erf(dEdge / (Math.SQRT2 * psfSigmaMm)));
          hu = step * 1200 + gauss() * 8;
        }

        // Z slab [-4..+6]: 4 cylindrical contrast inserts for CNR & linearity
        if (z >= -4 && z <= 6) {
          for (const ins of inserts) {
            const dr = Math.hypot(x - ins.center[0], y - ins.center[1]);
            if (dr <= ins.radius) {
              hu = ins.hu + gauss() * 15;
            }
          }
        }

        data[row + i] = Math.round(hu);
      }
    }
  }

  // Paint geometric accuracy beads (+2500 HU, radius 1.8 mm)
  for (const pt of Object.values(beads)) {
    paintSphere3d(data, dims, origin, spacing, pt, 1.8, 2500);
  }

  const affine = makeRasAffine(spacing[0], spacing[1], spacing[2], origin[0], origin[1], origin[2]);
  const niftiGzBytes = await encodeNiftiGz({
    dims,
    affine,
    data,
    datatype: 'INT16',
    descrip: 'NeuroDesk Synthetic SEDENTEXCT-Style CBCT QA Phantom',
  });

  // Analytic Gaussian MTF(f) = exp(-2 * pi^2 * sigma^2 * f^2):
  // MTF50 = sqrt(ln(2) / 2) / (pi * sigma), MTF10 = sqrt(ln(10) / 2) / (pi * sigma)
  const trueMtf50 = Math.sqrt(Math.LN2 / 2) / (Math.PI * psfSigmaMm);
  const trueMtf10 = Math.sqrt(Math.LN10 / 2) / (Math.PI * psfSigmaMm);

  return {
    filename: 'synthetic-cbct-qa.nii.gz',
    dims,
    spacing,
    origin,
    affine,
    data,
    niftiGzBytes,
    inserts,
    beads,
    mtfRoi: { zMin: -15, zMax: -9, xMin: -12, xMax: 12, yMin: -12, yMax: 12, edgeAngleDeg: 5 },
    uniformityRoi: { z: 16, centerRadiusMm: 6, rimOffsetMm: 22, rimRadiusMm: 5 },
    groundTruth: {
      psfSigmaMm,
      analyticMtf50LpMm: Number(trueMtf50.toFixed(3)),
      analyticMtf10LpMm: Number(trueMtf10.toFixed(3)),
      nominalNoiseSdHu: 18,
      beadSpacingMm: 20.0,
    },
  };
}
