/**
 * Deterministic synthetic 3D & 2D phantoms for Wave 3 dental cephalometrics,
 * growth superimposition, CVM staging, soft-tissue profile, and dental age apps.
 * Every synthetic example is explicitly labelled "Synthetic" with stated limitations.
 */

import { encodeGrayToPng } from './raster.js';
import { encodeNiftiGz } from './volume3d.js';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function addGaussianNoise2d(gray, seed, sigma = 3.0) {
  const rand = mulberry32(seed);
  for (let i = 0; i < gray.length; i++) {
    const u1 = Math.max(1e-6, rand());
    const u2 = rand();
    const g = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    gray[i] = Math.max(0, Math.min(255, gray[i] + g * sigma));
  }
}

function addEllipse2d(gray, w, h, cx, cy, rx, ry, intensity, angleRad = 0) {
  const cos = Math.cos(angleRad);
  const sin = Math.sin(angleRad);
  const pad = Math.ceil(Math.max(rx, ry)) + 2;
  const x0 = Math.max(0, Math.floor(cx - pad));
  const x1 = Math.min(w - 1, Math.ceil(cx + pad));
  const y0 = Math.max(0, Math.floor(cy - pad));
  const y1 = Math.min(h - 1, Math.ceil(cy + pad));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const dx = x - cx;
      const dy = y - cy;
      const u = (dx * cos + dy * sin) / rx;
      const v = (-dx * sin + dy * cos) / ry;
      const d2 = u * u + v * v;
      if (d2 <= 1) {
        const edge = Math.min(1, Math.sqrt(Math.max(0, 1 - d2)) * 3.0);
        gray[y * w + x] += intensity * edge;
      }
    }
  }
}

function addSegment2d(gray, w, h, a, b, radius, intensity) {
  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const lenSq = abx * abx + aby * aby || 1;
  const pad = Math.ceil(radius) + 2;
  const x0 = Math.max(0, Math.floor(Math.min(a.x, b.x) - pad));
  const x1 = Math.min(w - 1, Math.ceil(Math.max(a.x, b.x) + pad));
  const y0 = Math.max(0, Math.floor(Math.min(a.y, b.y) - pad));
  const y1 = Math.min(h - 1, Math.ceil(Math.max(a.y, b.y) + pad));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const t = Math.max(0, Math.min(1, ((x - a.x) * abx + (y - a.y) * aby) / lenSq));
      const d = Math.hypot(x - (a.x + t * abx), y - (a.y + t * aby));
      if (d <= radius) {
        const wgt = Math.max(0, 1 - d / radius);
        gray[y * w + x] += intensity * Math.pow(wgt, 0.55);
      }
    }
  }
}

function addPolygonFill2d(gray, w, h, pts, intensity) {
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of pts) {
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  const y0 = Math.max(0, Math.floor(minY));
  const y1 = Math.min(h - 1, Math.ceil(maxY));
  for (let y = y0; y <= y1; y++) {
    const xs = [];
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      if ((a.y <= y && b.y > y) || (b.y <= y && a.y > y)) {
        const t = (y - a.y) / (b.y - a.y);
        xs.push(a.x + t * (b.x - a.x));
      }
    }
    xs.sort((u, v) => u - v);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const x0 = Math.max(0, Math.ceil(xs[k]));
      const x1 = Math.min(w - 1, Math.floor(xs[k + 1]));
      for (let x = x0; x <= x1; x++) {
        gray[y * w + x] += intensity;
      }
    }
  }
}

function drawCalibrationBar(gray, w, h, x0, y0, lenPx) {
  addSegment2d(gray, w, h, { x: x0, y: y0 }, { x: x0 + lenPx, y: y0 }, 2.2, 210);
  addSegment2d(gray, w, h, { x: x0, y: y0 - 8 }, { x: x0, y: y0 + 8 }, 1.8, 210);
  addSegment2d(gray, w, h, { x: x0 + lenPx, y: y0 - 8 }, { x: x0 + lenPx, y: y0 + 8 }, 1.8, 210);
}

function distToSeg3(p, a, b) {
  const abx = b[0] - a[0];
  const aby = b[1] - a[1];
  const abz = b[2] - a[2];
  const ab2 = abx * abx + aby * aby + abz * abz || 1;
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * abx + (p[1] - a[1]) * aby + (p[2] - a[2]) * abz) / ab2));
  return Math.hypot(
    p[0] - (a[0] + abx * t),
    p[1] - (a[1] + aby * t),
    p[2] - (a[2] + abz * t)
  );
}

/**
 * 1. Synthetic 3D CBCT Craniofacial Skull Phantom (cbct-ceph).
 * 96 x 104 x 96 at 1.8 mm isotropic spacing (172.8 x 187.2 x 172.8 mm FOV).
 * RAS centered at (0, 0, 0). Frankfort Horizontal sits at Z = +8 mm.
 */
export function buildSkullCbctPhantomData() {
  const nx = 96;
  const ny = 104;
  const nz = 96;
  const sp = 1.8;
  const ox = -(nx / 2) * sp;
  const oy = -(ny / 2) * sp;
  const oz = -(nz / 2) * sp;
  const affine = [
    sp, 0, 0, ox,
    0, sp, 0, oy,
    0, 0, sp, oz,
    0, 0, 0, 1,
  ];
  const data = new Float32Array(nx * ny * nz);
  const rand = mulberry32(0x2026d301);

  const landmarksRas = {
    porionRight: [52, -18, 8],
    porionLeft: [-52, -18, 8],
    orbitaleRight: [26, 52, 8],
    orbitaleLeft: [-26, 52, 8],
    sella: [0, -4, 24],
    nasion: [0, 58, 32],
    basion: [0, -24, -14],
    ans: [0, 62, -16],
    pns: [0, 18, -16],
    aPoint: [0, 57, -23],
    bPoint: [0, 52, -46],
    pogonion: [0, 55, -56],
    menton: [0, 48, -64],
    gonionRight: [42, -10, -48],
    gonionLeft: [-42, -10, -48],
    rightMarkerBead: [44, -6, -30],
  };

  for (let k = 0; k < nz; k++) {
    const z = oz + k * sp;
    for (let j = 0; j < ny; j++) {
      const y = oy + j * sp;
      for (let i = 0; i < nx; i++) {
        const x = ox + i * sp;
        let hu = -1000;

        // Soft-tissue head & neck envelope (+40 HU)
        const headEnv = (x / 66) ** 2 + ((y - 2) / 76) ** 2 + ((z - 12) / 74) ** 2;
        const lowerFaceEnv = (x / 52) ** 2 + ((y - 16) / 52) ** 2 + ((z + 32) / 42) ** 2;
        const noseEnv = (x / 10) ** 2 + ((y - 68) / 14) ** 2 + ((z + 4) / 16) ** 2;
        const neckEnv = (x / 40) ** 2 + ((y + 18) / 38) ** 2;
        if (headEnv <= 1 || lowerFaceEnv <= 1 || noseEnv <= 1 || (z < -42 && neckEnv <= 1)) {
          hu = 35;
        }

        // Cranial vault cortical shell (+1150 HU)
        const skullR = Math.sqrt((x / 58) ** 2 + ((y + 6) / 68) ** 2 + ((z - 28) / 52) ** 2);
        if (skullR >= 0.88 && skullR <= 1.0 && z >= -6) {
          hu = 1150;
        }

        // Cranial base (Nasion -> Sella -> Basion)
        const dNS = distToSeg3([x, y, z], [0, 58, 32], [0, -4, 24]);
        const dSBa = distToSeg3([x, y, z], [0, -4, 24], [0, -24, -14]);
        if ((dNS < 4.5 && Math.abs(x) < 16) || (dSBa < 5.0 && Math.abs(x) < 18)) {
          hu = Math.max(hu, 1100);
        }

        // Sella turcica floor concavity
        const dSella = Math.hypot(x * 0.5, y + 4, z - 24);
        if (dSella < 6.5) hu = Math.min(hu, 150);
        if (dSella >= 6.0 && dSella <= 8.5 && z <= 25 && Math.abs(x) < 10) hu = Math.max(hu, 1250);

        // Bilateral orbital rims (at Z = +8 mm inferior rim)
        for (const side of [-1, 1]) {
          const oxC = side * 26;
          const orbR = Math.hypot(x - oxC, z - 20);
          if (Math.abs(y - 50) < 6 && orbR >= 10 && orbR <= 14.5) {
            hu = Math.max(hu, 1200);
          }
          // External auditory meatus ring (Porion at Z = +8 mm)
          const poR = Math.hypot(y + 18, z - 8);
          if (Math.abs(x - side * 52) < 6 && poR >= 3.5 && poR <= 7.0) {
            hu = Math.max(hu, 1300);
          }
        }

        // Maxilla & hard palate (ANS -> PNS)
        if (Math.abs(x) < 28 && y >= 16 && y <= 60 && Math.abs(z + 16) < 4.0) {
          hu = Math.max(hu, 1100);
        }
        if (Math.abs(x) < 24 && y >= 48 && y <= 58 && z <= -16 && z >= -32) {
          hu = Math.max(hu, 950);
        }

        // Upper & lower anterior incisors (enamel +1850 HU)
        if (Math.abs(x) < 12) {
          const dU1 = distToSeg3([x, y, z], [x, 54, -22], [x, 60, -37]);
          const dL1 = distToSeg3([x, y, z], [x, 52, -47], [x, 57, -34]);
          if (dU1 < 2.6 || dL1 < 2.4) hu = Math.max(hu, 1850);
        }

        // Mandibular arch body + bilateral rami & condyles
        for (const side of [-1, 1]) {
          const cond = [side * 44, -14, 2];
          const gon = [side * 42, -10, -48];
          const bodyAnt = [side * 12, 50, -56];
          const dRamus = distToSeg3([x, y, z], cond, gon);
          const dBody = distToSeg3([x, y, z], gon, bodyAnt);
          if (dRamus < 6.5 || dBody < 7.2) {
            hu = Math.max(hu, 1080);
          }
        }
        // Symphysis / Chin (B-point -> Pogonion -> Menton)
        const dChin = distToSeg3([x, y, z], [0, 52, -45], [0, 54, -59]);
        if (dChin < 7.5 && Math.abs(x) < 16) {
          hu = Math.max(hu, 1180);
        }

        // Asymmetric high-density landmark bead on RIGHT ramus ONLY (verifies half-skull right vs left DRR)
        const dBead = Math.hypot(x - 44, y + 6, z + 30);
        if (dBead < 5.0) {
          hu = 2200;
        }

        // Cervical vertebrae C2, C3, C4
        for (const [cz, ch] of [[-26, 12], [-44, 11], [-61, 11]]) {
          if (Math.abs(x) < 12 && Math.abs(y + 24) < 10 && Math.abs(z - cz) < ch * 0.45) {
            hu = Math.max(hu, 920);
          }
        }

        // Airway lumen (dark pharyngeal space)
        if (Math.abs(x) < 11 && y >= -12 && y <= 6 && z <= -18 && z >= -70) {
          hu = -960;
        }

        const u1 = Math.max(1e-6, rand());
        const u2 = rand();
        const noise = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2) * 14;
        data[k * nx * ny + j * nx + i] = Math.max(-1000, Math.min(3000, hu + noise));
      }
    }
  }

  return {
    data,
    dims: [nx, ny, nz],
    spacing: [sp, sp, sp],
    affine,
    landmarksRas,
    groundTruth: {
      frankfortZMm: 8.0,
      asymmetryBeadSide: 'right',
      asymmetryBeadRas: landmarksRas.rightMarkerBead,
      note: 'Synthetic craniofacial CBCT skull phantom for DRR cephalogram verification; not patient data.',
    },
  };
}

export async function generateSkullCbctPhantom() {
  const built = buildSkullCbctPhantomData();
  const gzBytes = await encodeNiftiGz({
    data: built.data,
    dims: built.dims,
    spacing: built.spacing,
    affine: built.affine,
    descrip: 'Synthetic CBCT Skull Phantom (Neurodesk Dental Wave 3)',
  });
  return {
    filename: 'synthetic-cbct-skull.nii.gz',
    bytes: gzBytes,
    ...built,
  };
}

/**
 * 2. Synthetic PA Frontal Cephalogram Phantom (pa-ceph).
 * 640 x 720 at 4.0 px/mm (160 x 180 mm FOV).
 * Radiographic PA convention: viewer left = Patient Right (x < 320), viewer right = Patient Left (x > 320).
 * Deliberate mandibular asymmetry: Menton shifted +4.0 mm toward Patient Left, occlusal cant ~2.96 deg.
 */
export function generatePaCephPhantom(seed = 302) {
  const width = 640;
  const height = 720;
  const pxPerMm = 4.0;
  const gray = new Float32Array(width * height);
  gray.fill(16);

  const landmarks = {
    Cg: { x: 320, y: 170 },
    ZR: { x: 124, y: 180 },
    ZL: { x: 516, y: 180 },
    ZA_R: { x: 84, y: 264 },
    ZA_L: { x: 556, y: 264 },
    CoR: { x: 132, y: 316 },
    CoL: { x: 508, y: 310 },
    JR: { x: 192, y: 364 },
    JL: { x: 448, y: 360 },
    ANS: { x: 320, y: 368 },
    UMR: { x: 204, y: 440 },
    UML: { x: 436, y: 428 },
    LMR: { x: 212, y: 452 },
    LML: { x: 428, y: 440 },
    U1: { x: 324, y: 454 },
    L1: { x: 330, y: 462 },
    AgR: { x: 148, y: 520 },
    AgL: { x: 492, y: 504 },
    Me: { x: 336, y: 604 },
  };

  // Cranial vault outline
  addEllipse2d(gray, width, height, 320, 210, 215, 175, 42);
  addEllipse2d(gray, width, height, 320, 210, 198, 158, -26);

  // Orbits & frontozygomatic sutures (ZR, ZL)
  addEllipse2d(gray, width, height, 215, 224, 62, 54, 52);
  addEllipse2d(gray, width, height, 215, 224, 50, 44, -44);
  addEllipse2d(gray, width, height, 425, 224, 62, 54, 52);
  addEllipse2d(gray, width, height, 425, 224, 50, 44, -44);

  // Crista galli & nasal septum
  addSegment2d(gray, width, height, { x: 320, y: 148 }, { x: 320, y: 368 }, 4.2, 130);
  // Zygomatic arches
  addSegment2d(gray, width, height, landmarks.ZR, landmarks.ZA_R, 7, 92);
  addSegment2d(gray, width, height, landmarks.ZL, landmarks.ZA_L, 7, 92);
  addSegment2d(gray, width, height, landmarks.ZA_R, landmarks.JR, 6.5, 86);
  addSegment2d(gray, width, height, landmarks.ZA_L, landmarks.JL, 6.5, 86);

  // Maxillary arch & dentition
  addSegment2d(gray, width, height, landmarks.JR, landmarks.ANS, 6, 82);
  addSegment2d(gray, width, height, landmarks.JL, landmarks.ANS, 6, 82);
  addSegment2d(gray, width, height, landmarks.UMR, landmarks.U1, 7, 118);
  addSegment2d(gray, width, height, landmarks.UML, landmarks.U1, 7, 118);
  addSegment2d(gray, width, height, landmarks.LMR, landmarks.L1, 7, 114);
  addSegment2d(gray, width, height, landmarks.LML, landmarks.L1, 7, 114);

  // Mandibular rami, antegonial notches & chin (asymmetric to patient Left)
  addSegment2d(gray, width, height, landmarks.CoR, landmarks.AgR, 9, 108);
  addSegment2d(gray, width, height, landmarks.CoL, landmarks.AgL, 9, 108);
  addSegment2d(gray, width, height, landmarks.AgR, landmarks.Me, 10, 116);
  addSegment2d(gray, width, height, landmarks.AgL, landmarks.Me, 10, 116);

  // Subtle fiducial bone density peaks at key points
  for (const pt of Object.values(landmarks)) {
    addEllipse2d(gray, width, height, pt.x, pt.y, 4.0, 4.0, 48);
  }

  // 50 mm (200 px) calibration bar
  drawCalibrationBar(gray, width, height, 408, 686, 200);

  addGaussianNoise2d(gray, seed, 3.0);
  const u8 = new Uint8ClampedArray(gray.length);
  for (let i = 0; i < gray.length; i++) u8[i] = Math.round(gray[i]);

  return {
    filename: 'synthetic-pa-ceph.png',
    width,
    height,
    pxPerMm,
    calibrationBarPx: 200,
    calibrationBarMm: 50,
    landmarks,
    pngBytes: encodeGrayToPng(u8, width, height),
    groundTruth: {
      mentonDeviationMm: 4.0, // +4.0 mm toward Patient Left
      occlusalCantDeg: Number((Math.atan2(12, 232) * 180 / Math.PI).toFixed(3)),
      mandibularCantDeg: Number((Math.atan2(16, 344) * 180 / Math.PI).toFixed(3)),
      maxillaryWidthMm: Number((Math.hypot(448 - 192, 360 - 364) / pxPerMm).toFixed(3)),
      mandibularWidthMm: Number((Math.hypot(492 - 148, 504 - 520) / pxPerMm).toFixed(3)),
    },
  };
}

function drawLateralCephAnatomy(gray, w, h, lm) {
  // Cranium centered posterior-superior to Sella
  const s = lm.S;
  const n = lm.N;
  const snVec = { x: n.x - s.x, y: n.y - s.y };
  const angle = Math.atan2(snVec.y, snVec.x);
  const cx = s.x - Math.cos(angle) * 28 + Math.sin(angle) * 46;
  const cy = s.y - Math.sin(angle) * 28 - Math.cos(angle) * 46;
  addEllipse2d(gray, w, h, cx, cy, 175, 138, 46, angle);
  addEllipse2d(gray, w, h, cx, cy, 158, 122, -32, angle);

  // Cranial base & Frankfort
  addSegment2d(gray, w, h, lm.S, lm.N, 5.5, 118);
  addSegment2d(gray, w, h, lm.S, lm.Se, 5.0, 120);
  addSegment2d(gray, w, h, lm.S, lm.Po, 4.5, 80);
  addSegment2d(gray, w, h, lm.N, lm.Or, 4.5, 85);

  // Maxilla
  addSegment2d(gray, w, h, lm.PNS, lm.ANS, 6.0, 112);
  addSegment2d(gray, w, h, lm.ANS, lm.A, 6.0, 108);
  addSegment2d(gray, w, h, lm.U1a, lm.U1, 4.8, 148);

  // Mandible
  addSegment2d(gray, w, h, lm.Po, lm.Go, 9.5, 92);
  addSegment2d(gray, w, h, lm.Go, lm.Me, 10.5, 116);
  addSegment2d(gray, w, h, lm.Me, lm.Pg, 8.5, 124);
  addSegment2d(gray, w, h, lm.Pg, lm.B, 7.5, 114);
  addSegment2d(gray, w, h, lm.L1a, lm.L1, 4.5, 146);

  // First molars
  addEllipse2d(gray, w, h, lm.U6.x, lm.U6.y - 8, 9, 11, 132, angle);
  addEllipse2d(gray, w, h, lm.L6.x, lm.L6.y + 8, 9, 11, 132, angle);

  for (const pt of Object.values(lm)) {
    addEllipse2d(gray, w, h, pt.x, pt.y, 3.5, 3.5, 42);
  }
}

function transformPoint2d(pt, cx, cy, angleDeg, tx, ty) {
  const rad = (angleDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const dx = pt.x - cx;
  const dy = pt.y - cy;
  return {
    x: Number((cx + dx * c - dy * s + tx).toFixed(3)),
    y: Number((cy + dx * s + dy * c + ty).toFixed(3)),
  };
}

/**
 * 3. Synthetic Serial T1/T2 Lateral Cephalogram Pair (ceph-superimpose).
 * 640 x 600 at 3.0 px/mm.
 * T2 has both biological mandibular growth (+4.5 mm Pg, +1.5 mm A, -1.5 mm U1, +1.5 mm L1)
 * AND a deliberate rigid head-pose shift (+5.0 deg rotation + (+15, -9) px translation).
 */
export function generateSerialCephPairPhantom(seed = 303) {
  const width = 640;
  const height = 600;
  const pxPerMm = 3.0;

  const landmarksT1 = {
    S: { x: 210, y: 180 },
    N: { x: 420, y: 174 },
    Se: { x: 294, y: 178 },
    AW: { x: 228, y: 182 },
    Po: { x: 150, y: 219 },
    Or: { x: 393, y: 219 },
    ANS: { x: 429, y: 315 },
    PNS: { x: 279, y: 315 },
    A: { x: 414, y: 336 },
    B: { x: 396, y: 435 },
    Pg: { x: 402, y: 468 },
    Me: { x: 384, y: 486 },
    Go: { x: 216, y: 429 },
    U1: { x: 432, y: 396 },
    U1a: { x: 393, y: 333 },
    L1: { x: 420, y: 399 },
    L1a: { x: 387, y: 456 },
    U6: { x: 333, y: 393 },
    L6: { x: 330, y: 396 },
  };

  // Biological growth in T1 cranial-base coordinate frame (3.0 px/mm)
  const landmarksT2Aligned = {
    S: { x: 210, y: 180 },
    N: { x: 420, y: 174 },
    Se: { x: 294, y: 178 },
    AW: { x: 228, y: 182 },
    Po: { x: 150, y: 219 },
    Or: { x: 393, y: 219 },
    ANS: { x: 433.5, y: 318 },
    PNS: { x: 280.5, y: 318 },
    A: { x: 418.5, y: 339 },       // +1.5 mm anterior, +1.0 mm inferior
    B: { x: 408.0, y: 441 },       // +4.0 mm anterior, +2.0 mm inferior
    Pg: { x: 415.5, y: 474 },      // +4.5 mm anterior, +2.0 mm inferior
    Me: { x: 396.0, y: 492 },      // +4.0 mm anterior, +2.0 mm inferior
    Go: { x: 219.0, y: 438 },      // +1.0 mm anterior, +3.0 mm inferior
    U1: { x: 427.5, y: 399 },      // -1.5 mm retracted
    U1a: { x: 394.5, y: 336 },
    L1: { x: 424.5, y: 402 },      // +1.5 mm proclined
    L1a: { x: 396.0, y: 462 },
    U6: { x: 330.0, y: 396 },      // -1.0 mm distalized
    L6: { x: 336.0, y: 399 },      // +2.0 mm mesialized
  };

  const poseShiftDeg = 5.0;
  const poseShiftTxPx = 15;
  const poseShiftTyPx = -9;
  const cx = width * 0.5;
  const cy = height * 0.5;
  const landmarksT2 = {};
  for (const [k, pt] of Object.entries(landmarksT2Aligned)) {
    landmarksT2[k] = transformPoint2d(pt, cx, cy, poseShiftDeg, poseShiftTxPx, poseShiftTyPx);
  }

  const renderCeph = (lm, s) => {
    const gray = new Float32Array(width * height);
    gray.fill(16);
    drawLateralCephAnatomy(gray, width, height, lm);
    drawCalibrationBar(gray, width, height, 456, 566, 150);
    addGaussianNoise2d(gray, s, 2.8);
    const u8 = new Uint8ClampedArray(gray.length);
    for (let i = 0; i < gray.length; i++) u8[i] = Math.round(gray[i]);
    return encodeGrayToPng(u8, width, height);
  };

  return {
    t1: {
      filename: 'synthetic-ceph-t1.png',
      width,
      height,
      pxPerMm,
      landmarks: landmarksT1,
      pngBytes: renderCeph(landmarksT1, seed),
    },
    t2: {
      filename: 'synthetic-ceph-t2.png',
      width,
      height,
      pxPerMm,
      landmarks: landmarksT2,
      pngBytes: renderCeph(landmarksT2, seed + 17),
    },
    groundTruth: {
      poseShiftDeg,
      poseShiftTxMm: poseShiftTxPx / pxPerMm,
      poseShiftTyMm: poseShiftTyPx / pxPerMm,
      expectedDeltaAMm: 1.5,
      expectedDeltaPgMm: 4.5,
      expectedOverjetChangeMm: -3.0,
    },
  };
}

/**
 * 4. Synthetic CVM Cervical Vertebrae Lateral Cephalogram Phantom (cvm-staging).
 * 512 x 512 at 5.0 px/mm (102.4 x 102.4 mm zoomed lateral cervical spine).
 * Unambiguous Baccetti CS3: C2 and C3 inferior borders concave (~2.1 mm & ~1.8 mm),
 * C4 inferior border flat (~0.2 mm), C3 & C4 horizontal rectangular/trapezoidal.
 */
export function generateCvmCephPhantom(seed = 304) {
  const width = 512;
  const height = 512;
  const pxPerMm = 5.0;
  const gray = new Float32Array(width * height);
  gray.fill(18);

  // Patient faces right (+x = anterior, +y = inferior)
  const landmarks = {
    C2p: { x: 150, y: 162 },
    C2m: { x: 200, y: 152 },
    C2a: { x: 250, y: 166 },
    C3up: { x: 145, y: 222 },
    C3ua: { x: 245, y: 232 },
    C3lp: { x: 145, y: 294 },
    C3m: { x: 195, y: 285 },
    C3la: { x: 245, y: 294 },
    C4up: { x: 145, y: 336 },
    C4ua: { x: 245, y: 344 },
    C4lp: { x: 145, y: 408 },
    C4m: { x: 195, y: 407 },
    C4la: { x: 245, y: 408 },
  };

  // Soft tissue neck background anterior to spine & pharyngeal airway dark band
  addPolygonFill2d(gray, width, height, [
    { x: 60, y: 20 }, { x: 350, y: 20 }, { x: 365, y: 500 }, { x: 60, y: 500 },
  ], 24);
  addPolygonFill2d(gray, width, height, [
    { x: 278, y: 30 }, { x: 334, y: 30 }, { x: 342, y: 495 }, { x: 282, y: 495 },
  ], -22);

  // C2 odontoid process + body with clear inferior concavity
  addPolygonFill2d(gray, width, height, [
    { x: 175, y: 46 }, { x: 222, y: 46 }, { x: 242, y: 112 },
    landmarks.C2a, landmarks.C2m, landmarks.C2p, { x: 148, y: 112 },
  ], 106);

  // C3 vertebral body with clear inferior concavity
  addPolygonFill2d(gray, width, height, [
    landmarks.C3up, landmarks.C3ua, landmarks.C3la, landmarks.C3m, landmarks.C3lp,
  ], 108);

  // C4 vertebral body with flat inferior border
  addPolygonFill2d(gray, width, height, [
    landmarks.C4up, landmarks.C4ua, landmarks.C4la, landmarks.C4m, landmarks.C4lp,
  ], 108);

  // Cortical rims
  for (const seg of [
    [landmarks.C2p, landmarks.C2m], [landmarks.C2m, landmarks.C2a],
    [landmarks.C3up, landmarks.C3ua], [landmarks.C3ua, landmarks.C3la],
    [landmarks.C3la, landmarks.C3m], [landmarks.C3m, landmarks.C3lp], [landmarks.C3lp, landmarks.C3up],
    [landmarks.C4up, landmarks.C4ua], [landmarks.C4ua, landmarks.C4la],
    [landmarks.C4la, landmarks.C4m], [landmarks.C4m, landmarks.C4lp], [landmarks.C4lp, landmarks.C4up],
  ]) {
    addSegment2d(gray, width, height, seg[0], seg[1], 2.8, 62);
  }

  // Posterior spinous elements for anatomical context
  addSegment2d(gray, width, height, { x: 132, y: 130 }, { x: 86, y: 152 }, 10, 68);
  addSegment2d(gray, width, height, { x: 132, y: 256 }, { x: 88, y: 278 }, 9, 64);
  addSegment2d(gray, width, height, { x: 132, y: 372 }, { x: 90, y: 394 }, 9, 64);

  // 20 mm (100 px) calibration bar
  drawCalibrationBar(gray, width, height, 382, 478, 100);

  addGaussianNoise2d(gray, seed, 3.0);
  const u8 = new Uint8ClampedArray(gray.length);
  for (let i = 0; i < gray.length; i++) u8[i] = Math.round(gray[i]);

  return {
    filename: 'synthetic-cvm-ceph.png',
    width,
    height,
    pxPerMm,
    calibrationBarPx: 100,
    calibrationBarMm: 20,
    landmarks,
    pngBytes: encodeGrayToPng(u8, width, height),
    groundTruth: {
      expectedStage: 'CS3',
      c2ConcavityMm: 2.398,
      c3ConcavityMm: 1.8,
      c4ConcavityMm: 0.2,
    },
  };
}

/**
 * 5. Synthetic Soft-Tissue Lateral Profile Cephalogram Phantom (soft-profile).
 * 640 x 640 at 3.0 px/mm (patient faces right).
 */
export function generateSoftProfilePhantom(seed = 305) {
  const width = 640;
  const height = 640;
  const pxPerMm = 3.0;
  const gray = new Float32Array(width * height);
  gray.fill(14);

  const landmarks = {
    // Skeletal references (FH & N-B)
    Po: { x: 162, y: 230 },
    Or: { x: 390, y: 230 },
    N: { x: 414, y: 174 },
    B: { x: 398, y: 440 },
    // Soft-tissue profile landmarks (facing right)
    Gp: { x: 438, y: 132 },
    Np: { x: 434, y: 176 },
    Pn: { x: 504, y: 294 },
    Cm: { x: 484, y: 312 },
    Sn: { x: 458, y: 320 },
    Ap: { x: 454, y: 344 },
    Ls: { x: 468, y: 368 },
    Stms: { x: 452, y: 386 },
    Li: { x: 464, y: 404 },
    Bp: { x: 436, y: 440 },
    Pgp: { x: 450, y: 480 },
    Mep: { x: 418, y: 522 },
  };

  // Soft-tissue facial fill silhouette
  addPolygonFill2d(gray, width, height, [
    { x: 60, y: 40 }, { x: 410, y: 40 },
    landmarks.Gp, landmarks.Np,
    { x: 468, y: 238 }, landmarks.Pn, landmarks.Cm, landmarks.Sn,
    landmarks.Ap, landmarks.Ls, landmarks.Stms, landmarks.Li,
    landmarks.Bp, landmarks.Pgp, landmarks.Mep,
    { x: 310, y: 550 }, { x: 290, y: 620 }, { x: 60, y: 620 },
  ], 58);

  // Underlying cranial + jaw bone density for radiographic realism
  addEllipse2d(gray, width, height, 240, 175, 165, 130, 52);
  addEllipse2d(gray, width, height, 240, 175, 148, 114, -36);
  addSegment2d(gray, width, height, landmarks.Po, landmarks.Or, 4.0, 56);
  addSegment2d(gray, width, height, landmarks.N, { x: 432, y: 322 }, 5.5, 86);
  addSegment2d(gray, width, height, { x: 280, y: 320 }, { x: 432, y: 320 }, 6.0, 96);
  addSegment2d(gray, width, height, { x: 224, y: 444 }, { x: 408, y: 492 }, 11.0, 102);
  addSegment2d(gray, width, height, { x: 408, y: 492 }, landmarks.B, 9.0, 104);

  // Crisp soft-tissue contour edge highlight
  const profileChain = [
    landmarks.Gp, landmarks.Np, landmarks.Pn, landmarks.Cm,
    landmarks.Sn, landmarks.Ap, landmarks.Ls, landmarks.Stms,
    landmarks.Li, landmarks.Bp, landmarks.Pgp, landmarks.Mep,
  ];
  for (let i = 0; i < profileChain.length - 1; i++) {
    addSegment2d(gray, width, height, profileChain[i], profileChain[i + 1], 2.0, 44);
  }

  // 50 mm (150 px) calibration bar
  drawCalibrationBar(gray, width, height, 456, 606, 150);

  addGaussianNoise2d(gray, seed, 2.8);
  const u8 = new Uint8ClampedArray(gray.length);
  for (let i = 0; i < gray.length; i++) u8[i] = Math.round(gray[i]);

  return {
    filename: 'synthetic-soft-profile.png',
    width,
    height,
    pxPerMm,
    calibrationBarPx: 150,
    calibrationBarMm: 50,
    landmarks,
    pngBytes: encodeGrayToPng(u8, width, height),
    groundTruth: {
      facing: 'right',
    },
  };
}

/**
 * 6. Synthetic Pediatric Mixed-Dentition OPG Phantom (dental-age).
 * 840 x 420 at 4.0 px/mm.
 * Shows left mandibular teeth 31..37 (+ developing 38) with realistic crowns, roots,
 * and open apices on 33, 34, 35, 37 and closed apices on 31, 32, 36.
 * Matches a ~9.5-year-old male under both Willems (2001) and Cameriere (2006).
 */
export function generatePediatricOpgPhantom(seed = 306) {
  const width = 840;
  const height = 420;
  const pxPerMm = 4.0;
  const gray = new Float32Array(width * height);
  gray.fill(16);

  // Mandibular arch band
  for (let x = 70; x <= 770; x++) {
    const u = (x - 420) / 350;
    const archY = 290 - 38 * u * u;
    for (let dy = -48; dy <= 52; dy++) {
      const y = Math.round(archY + dy);
      if (y >= 0 && y < height) {
        const cortical = Math.abs(dy - 44) < 6 ? 78 : 42;
        gray[y * width + x] += cortical;
      }
    }
  }
  // Maxillary arch band (upper context)
  for (let x = 110; x <= 730; x++) {
    const u = (x - 420) / 310;
    const archY = 128 + 26 * u * u;
    for (let dy = -38; dy <= 28; dy++) {
      const y = Math.round(archY + dy);
      if (y >= 0 && y < height) gray[y * width + x] += 36;
    }
  }

  // Left mandibular teeth (patient left = right half of OPG, x > 420)
  // Each entry has crown center, tooth length L (px), open apex width A (px, 0 if closed), Demirjian stage
  const teethSpec = [
    { fdi: '31', cx: 444, crownY: 236, lengthPx: 84, openApexPx: 0, roots: 1, stage: 'H' },
    { fdi: '32', cx: 482, crownY: 236, lengthPx: 88, openApexPx: 0, roots: 1, stage: 'H' },
    { fdi: '33', cx: 524, crownY: 244, lengthPx: 86, openApexPx: 9, roots: 1, stage: 'F' },
    { fdi: '34', cx: 568, crownY: 248, lengthPx: 78, openApexPx: 14, roots: 1, stage: 'E' },
    { fdi: '35', cx: 614, crownY: 252, lengthPx: 72, openApexPx: 18, roots: 1, stage: 'E' },
    { fdi: '36', cx: 668, crownY: 232, lengthPx: 82, openApexPx: 0, roots: 2, stage: 'H' },
    { fdi: '37', cx: 726, crownY: 244, lengthPx: 64, openApexPx: 22, roots: 2, stage: 'D' },
  ];

  // Mirror teeth on right side for realistic bilateral OPG appearance
  for (const t of teethSpec) {
    for (const side of [-1, 1]) {
      const cx = side === 1 ? t.cx : (840 - t.cx);
      const crownW = t.roots === 2 ? 18 : 11;
      addEllipse2d(gray, width, height, cx, t.crownY, crownW, 18, 148);
      if (t.roots === 1) {
        const apexY = t.crownY + t.lengthPx;
        const leftWallTop = { x: cx - crownW * 0.72, y: t.crownY + 12 };
        const rightWallTop = { x: cx + crownW * 0.72, y: t.crownY + 12 };
        const halfA = Math.max(1.5, t.openApexPx * 0.5);
        addSegment2d(gray, width, height, leftWallTop, { x: cx - halfA, y: apexY }, 4.2, 118);
        addSegment2d(gray, width, height, rightWallTop, { x: cx + halfA, y: apexY }, 4.2, 118);
      } else {
        const apexY = t.crownY + t.lengthPx;
        const eachA = Math.max(1.5, t.openApexPx * 0.25);
        for (const rOff of [-10, 10]) {
          addSegment2d(gray, width, height, { x: cx + rOff - 4, y: t.crownY + 12 }, { x: cx + rOff - eachA, y: apexY }, 3.8, 114);
          addSegment2d(gray, width, height, { x: cx + rOff + 4, y: t.crownY + 12 }, { x: cx + rOff + eachA, y: apexY }, 3.8, 114);
        }
      }
    }
  }

  // Developing mandibular third molar crypt (38 & 48)
  addEllipse2d(gray, width, height, 768, 250, 13, 11, 76);
  addEllipse2d(gray, width, height, 72, 250, 13, 11, 76);

  drawCalibrationBar(gray, width, height, 690, 392, 120);

  addGaussianNoise2d(gray, seed, 3.0);
  const u8 = new Uint8ClampedArray(gray.length);
  for (let i = 0; i < gray.length; i++) u8[i] = Math.round(gray[i]);

  const toothMeasurements = {};
  for (const t of teethSpec) {
    toothMeasurements[t.fdi] = {
      stage: t.stage,
      crownTip: { x: t.cx, y: t.crownY - 14 },
      apexCenter: { x: t.cx, y: t.crownY - 14 + t.lengthPx },
      lengthPx: t.lengthPx,
      openApexPx: t.openApexPx,
      closed: t.openApexPx === 0,
    };
  }

  return {
    filename: 'synthetic-pediatric-opg.png',
    width,
    height,
    pxPerMm,
    sex: 'male',
    chronologicalAgeYears: 9.5,
    toothMeasurements,
    thirdMolarStage: 'D',
    pngBytes: encodeGrayToPng(u8, width, height),
  };
}
