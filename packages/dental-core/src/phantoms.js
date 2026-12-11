// Deterministic, seeded synthetic dental radiograph phantom generators.
// Each generator produces an 8-bit PNG Uint8Array plus exact analytic ground truth
// for automated tests, offline desktop verification, and pinned synthetic examples.
// Every synthetic example must be labelled "Synthetic" with stated limitations.

import { encodeGrayToPng } from './raster.js';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function addEllipse(gray, w, h, cx, cy, rx, ry, intensity, angleRad = 0) {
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
        const edge = Math.min(1, Math.sqrt(Math.max(0, 1 - d2)) * 3.2);
        gray[y * w + x] += intensity * edge;
      }
    }
  }
}

function addSegment(gray, w, h, a, b, radius, intensity) {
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
        gray[y * w + x] += intensity * Math.pow(wgt, 0.6);
      }
    }
  }
}

function addRect(gray, w, h, x0, y0, rw, rh, intensity) {
  const xa = Math.max(0, Math.floor(x0));
  const xb = Math.min(w - 1, Math.ceil(x0 + rw));
  const ya = Math.max(0, Math.floor(y0));
  const yb = Math.min(h - 1, Math.ceil(y0 + rh));
  for (let y = ya; y <= yb; y++) {
    for (let x = xa; x <= xb; x++) {
      gray[y * w + x] += intensity;
    }
  }
}

function addNoiseAndClamp(gray, seed, sigma = 3.5) {
  const rand = mulberry32(seed);
  for (let i = 0; i < gray.length; i++) {
    const u1 = Math.max(1e-6, rand());
    const u2 = rand();
    const g = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    gray[i] = Math.max(0, Math.min(255, gray[i] + g * sigma));
  }
}

// 1. Lateral cephalogram phantom (512x512, 2.0 px/mm -> 50 mm ruler = 100 px)
export function generateLateralCephPhantom(seed = 101) {
  const width = 512;
  const height = 512;
  const gray = new Float32Array(width * height);
  gray.fill(18);

  // Known anatomic landmarks in pixel coordinates (patient faces right).
  // Scale: 2.0 px/mm (100 px = 50 mm calibration bar at top-right).
  const landmarks = {
    S: { x: 210, y: 175 },
    N: { x: 345, y: 165 },
    Po: { x: 165, y: 200 },
    Or: { x: 325, y: 200 },
    Ba: { x: 155, y: 235 },
    Ar: { x: 184, y: 230 },
    Co: { x: 188, y: 214 },
    ANS: { x: 356, y: 266 },
    PNS: { x: 252, y: 266 },
    A: { x: 348, y: 286 },
    B: { x: 336, y: 360 },
    Pg: { x: 342, y: 394 },
    Gn: { x: 334, y: 406 },
    Me: { x: 320, y: 412 },
    Go: { x: 205, y: 365 },
    U1E: { x: 364, y: 322 },
    U1A: { x: 336, y: 274 },
    L1E: { x: 358, y: 324 },
    L1A: { x: 330, y: 374 },
    OP1: { x: 268, y: 318 },
    OP2: { x: 360, y: 323 },
  };
  const ruler = {
    p1: { x: 430, y: 50 },
    p2: { x: 430, y: 150 },
    knownMm: 50,
    pixelsPerMm: 2.0,
  };

  // Cranial vault & soft-tissue silhouette
  addEllipse(gray, width, height, 215, 165, 130, 108, 45);
  addEllipse(gray, width, height, 210, 165, 114, 92, -24);
  // Cranial base & sella turcica
  addSegment(gray, width, height, landmarks.Ba, landmarks.S, 6, 85);
  addSegment(gray, width, height, landmarks.S, landmarks.N, 5, 95);
  addEllipse(gray, width, height, landmarks.S.x, landmarks.S.y, 11, 9, -45);
  // Orbit & nasal bridge
  addEllipse(gray, width, height, 325, 184, 18, 16, 40);
  addEllipse(gray, width, height, 325, 184, 11, 10, -35);
  // Maxilla & palate
  addSegment(gray, width, height, landmarks.PNS, landmarks.ANS, 5, 105);
  addSegment(gray, width, height, landmarks.ANS, landmarks.A, 6, 95);
  // Mandibular ramus & body & symphysis
  addSegment(gray, width, height, { x: 196, y: 245 }, landmarks.Go, 14, 92);
  addSegment(gray, width, height, landmarks.Go, landmarks.Me, 13, 98);
  addSegment(gray, width, height, landmarks.Me, landmarks.Pg, 10, 105);
  addSegment(gray, width, height, landmarks.Pg, landmarks.B, 10, 100);
  // Upper & lower incisors
  addSegment(gray, width, height, landmarks.U1A, landmarks.U1E, 5, 135);
  addSegment(gray, width, height, landmarks.L1A, landmarks.L1E, 4.5, 130);
  // Cervical vertebrae C2-C4
  addRect(gray, width, height, 152, 290, 26, 28, 70);
  addRect(gray, width, height, 150, 328, 28, 28, 70);
  addRect(gray, width, height, 148, 366, 28, 28, 70);
  // Calibration ruler bar (50 mm = 100 px, tick every 10 mm)
  addSegment(gray, width, height, ruler.p1, ruler.p2, 2.2, 210);
  for (let mm = 0; mm <= 50; mm += 10) {
    const y = ruler.p1.y + mm * 2;
    addSegment(gray, width, height, { x: 422, y }, { x: 438, y }, 1.4, 210);
  }

  addNoiseAndClamp(gray, seed, 3.0);
  return {
    name: 'synthetic-lateral-ceph-t1.png',
    width,
    height,
    png: encodeGrayToPng(gray, width, height, 0, 255),
    truth: {
      phantom: 'synthetic-lateral-ceph-t1',
      pixelsPerMm: ruler.pixelsPerMm,
      ruler,
      landmarks,
    },
  };
}

// 2. Panoramic OPG phantom (768x384, 3.0 px/mm) with known bilateral cortical widths & Habets asymmetry
export function generatePanoramicPhantom(seed = 202) {
  const width = 768;
  const height = 384;
  const gray = new Float32Array(width * height);
  gray.fill(20);

  const pixelsPerMm = 3.0;
  // Patient right is on image LEFT (x < 384); patient left is on image RIGHT (x > 384).
  // Right Co-Go = 167.20 px, Left Co-Go = 179.12 px -> Habets-type asymmetry = -3.44%.
  // Right cortical border thickness: 12 px (4.0 mm), Left cortical border thickness: 9 px (3.0 mm).
  const landmarks = {
    R_CO: { x: 112, y: 78 },
    R_GO: { x: 132, y: 244 },
    R_MF: { x: 256, y: 274 },
    R_MC_IN: { x: 256, y: 314 },
    R_MC_OUT: { x: 256, y: 326 },
    L_CO: { x: 656, y: 66 },
    L_GO: { x: 636, y: 244 },
    L_MF: { x: 512, y: 274 },
    L_MC_IN: { x: 512, y: 317 },
    L_MC_OUT: { x: 512, y: 326 },
  };

  // Maxillary arch band
  addRect(gray, width, height, 175, 112, 418, 56, 48);
  // Bilateral condyles & rami
  addEllipse(gray, width, height, landmarks.R_CO.x, landmarks.R_CO.y + 10, 14, 18, 96);
  addEllipse(gray, width, height, landmarks.L_CO.x, landmarks.L_CO.y + 10, 14, 18, 96);
  addSegment(gray, width, height, landmarks.R_CO, landmarks.R_GO, 20, 82);
  addSegment(gray, width, height, landmarks.L_CO, landmarks.L_GO, 20, 82);
  // Mandibular body
  addSegment(gray, width, height, landmarks.R_GO, { x: 256, y: 300 }, 26, 78);
  addSegment(gray, width, height, { x: 256, y: 300 }, { x: 512, y: 300 }, 24, 78);
  addSegment(gray, width, height, { x: 512, y: 300 }, landmarks.L_GO, 26, 78);

  // Distinct bright inferior cortical bone layers at mental foramen x=256 (12 px thick) & x=512 (9 px thick)
  addRect(gray, width, height, 200, 314, 112, 12, 115);
  addRect(gray, width, height, 456, 317, 112, 9, 115);

  // Mental foramina (radiolucent dark circles)
  addEllipse(gray, width, height, landmarks.R_MF.x, landmarks.R_MF.y, 8, 7, -65);
  addEllipse(gray, width, height, landmarks.L_MF.x, landmarks.L_MF.y, 8, 7, -65);

  // Upper & lower teeth rows
  for (let i = 0; i < 14; i++) {
    const tx = 195 + i * 29;
    addRect(gray, width, height, tx - 9, 145, 18, 36, 108);
    addRect(gray, width, height, tx - 8, 212, 16, 42, 110);
  }

  addNoiseAndClamp(gray, seed, 3.0);
  return {
    name: 'synthetic-opg.png',
    width,
    height,
    png: encodeGrayToPng(gray, width, height, 0, 255),
    truth: {
      phantom: 'synthetic-opg',
      pixelsPerMm,
      landmarks,
      expected: {
        rightCorticalWidthMm: 4.0,
        leftCorticalWidthMm: 3.0,
      },
    },
  };
}

// 3. Periapical alveolar bone-level phantom (512x512, 10.0 px/mm)
// Molar 46: CEJ->Apex = 140 px (14.0 mm); Mesial crest at 25% root length (35 px = 3.5 mm),
// Distal crest at 40% root length (56 px = 5.6 mm).
export function generatePeriapicalBonePhantom(seed = 303) {
  const width = 512;
  const height = 512;
  const gray = new Float32Array(width * height);
  gray.fill(26);

  const pixelsPerMm = 10.0;
  const sites = {
    mesial: {
      toothFdi: 46,
      surface: 'mesial',
      cej: { x: 184, y: 210 },
      crest: { x: 184, y: 245 },
      apex: { x: 184, y: 350 },
      expectedBoneLossPct: 25.0,
      expectedCejCrestMm: 3.5,
    },
    distal: {
      toothFdi: 46,
      surface: 'distal',
      cej: { x: 276, y: 210 },
      crest: { x: 276, y: 266 },
      apex: { x: 276, y: 350 },
      expectedBoneLossPct: 40.0,
      expectedCejCrestMm: 5.6,
    },
  };

  // Alveolar trabecular bone sloped from mesial crest (y=245) to distal crest (y=266)
  for (let y = 240; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const t = Math.max(0, Math.min(1, (x - 184) / (276 - 184)));
      const crestY = x < 184 ? 245 : x > 276 ? 266 : 245 + t * (266 - 245);
      if (y >= crestY) {
        const trab = 10 * Math.sin(x * 0.25) * Math.cos(y * 0.25);
        gray[y * width + x] += 68 + trab;
      }
    }
  }

  // Molar 46 crown + mesial and distal roots
  addRect(gray, width, height, 178, 128, 104, 82, 148);
  addSegment(gray, width, height, { x: 196, y: 210 }, { x: 184, y: 350 }, 16, 128);
  addSegment(gray, width, height, { x: 264, y: 210 }, { x: 276, y: 350 }, 16, 128);
  // Neighboring premolar 45 (left) and molar 47 (right)
  addRect(gray, width, height, 68, 136, 74, 74, 138);
  addSegment(gray, width, height, { x: 105, y: 210 }, { x: 105, y: 344 }, 18, 122);
  addRect(gray, width, height, 326, 132, 98, 78, 138);
  addSegment(gray, width, height, { x: 352, y: 210 }, { x: 348, y: 346 }, 16, 120);
  addSegment(gray, width, height, { x: 402, y: 210 }, { x: 406, y: 346 }, 16, 120);

  // 10 mm calibration bar at top-left (100 px)
  const ruler = { p1: { x: 36, y: 40 }, p2: { x: 136, y: 40 }, knownMm: 10.0, pixelsPerMm };
  addSegment(gray, width, height, ruler.p1, ruler.p2, 2.5, 215);

  addNoiseAndClamp(gray, seed, 3.0);
  return {
    name: 'synthetic-periapical-molar.png',
    width,
    height,
    png: encodeGrayToPng(gray, width, height, 0, 255),
    truth: {
      phantom: 'synthetic-periapical-molar',
      pixelsPerMm,
      ruler,
      sites,
    },
  };
}

// 4. Curved root-canal phantom (512x512, 10.0 px/mm)
// Exact Schneider angle = 30.0 deg, Pruett radius = 8.0 mm (80 px), known 21 mm file bar.
export function generateCurvedCanalPhantom(seed = 404) {
  const width = 512;
  const height = 512;
  const gray = new Float32Array(width * height);
  gray.fill(32);

  const pixelsPerMm = 10.0;
  // Straight coronal third from orifice (220, 140) straight down to curve start (220, 260)
  // Then circular arc of radius 80 px centered at (300, 260) curving right by 60 deg
  // -> chord from (220, 260) to apex has angle exactly 30.0 deg from vertical!
  const orifice = { x: 220, y: 140 };
  const curveStart = { x: 220, y: 260 };
  const radiusPx = 80;
  const cx = 300;
  const cy = 260;
  const sweepRad = (60 * Math.PI) / 180; // 60 deg arc -> chord angle from tangent = 30 deg exactly!
  const midRad = (30 * Math.PI) / 180;
  const midCurve = {
    x: cx - radiusPx * Math.cos(midRad),
    y: cy + radiusPx * Math.sin(midRad),
  };
  const apex = {
    x: cx - radiusPx * Math.cos(sweepRad),
    y: cy + radiusPx * Math.sin(sweepRad),
  };

  // Crown & curved root dentin
  addRect(gray, width, height, 175, 76, 90, 66, 150);
  addSegment(gray, width, height, orifice, curveStart, 26, 130);
  for (let i = 0; i < 20; i++) {
    const a0 = (i / 20) * sweepRad;
    const a1 = ((i + 1) / 20) * sweepRad;
    const p0 = { x: cx - radiusPx * Math.cos(a0), y: cy + radiusPx * Math.sin(a0) };
    const p1 = { x: cx - radiusPx * Math.cos(a1), y: cy + radiusPx * Math.sin(a1) };
    const r = 24 - 11 * (i / 20);
    addSegment(gray, width, height, p0, p1, r, 126);
  }

  // Radiolucent root canal lumen along exact centerline
  addSegment(gray, width, height, orifice, curveStart, 3.8, -88);
  for (let i = 0; i < 24; i++) {
    const a0 = (i / 24) * sweepRad;
    const a1 = ((i + 1) / 24) * sweepRad;
    const p0 = { x: cx - radiusPx * Math.cos(a0), y: cy + radiusPx * Math.sin(a0) };
    const p1 = { x: cx - radiusPx * Math.cos(a1), y: cy + radiusPx * Math.sin(a1) };
    addSegment(gray, width, height, p0, p1, 3.2, -88);
  }

  // 21 mm reference endodontic file on right (210 px)
  const fileRef = { p1: { x: 420, y: 120 }, p2: { x: 420, y: 330 }, knownMm: 21.0, pixelsPerMm };
  addSegment(gray, width, height, fileRef.p1, fileRef.p2, 2.2, 225);

  addNoiseAndClamp(gray, seed, 2.8);
  return {
    name: 'synthetic-periapical-curved-canal.png',
    width,
    height,
    png: encodeGrayToPng(gray, width, height, 0, 255),
    truth: {
      phantom: 'synthetic-periapical-curved-canal',
      pixelsPerMm,
      fileRef,
      points: {
        orifice,
        curveStart,
        midCurve,
        apex,
      },
      expected: {
        schneiderAngleDeg: 30.0,
        pruettRadiusMm: 8.0,
      },
    },
  };
}

// 5. Bitewing contact overlap phantom (640x480, 10.0 px/mm)
// Three upper/lower posterior contact pairs:
// Contact 1 (46/45): disjoint (0 px overlap, 4 px gap)
// Contact 2 (45/44): moderate overlap (12 px = 1.2 mm)
// Contact 3 (16/15): severe overlap (24 px = 2.4 mm)
export function generateBitewingPhantom(seed = 505) {
  const width = 640;
  const height = 480;
  const gray = new Float32Array(width * height);
  gray.fill(24);

  const pixelsPerMm = 10.0;
  const contacts = [
    {
      id: 'c1',
      pairLabel: '46–45',
      arch: 'lower',
      toothA: { x0: 80, x1: 180, y: 310 },
      toothB: { x0: 184, x1: 274, y: 310 },
      expectedOverlapPx: 0,
      expectedGapPx: 4,
    },
    {
      id: 'c2',
      pairLabel: '45–44',
      arch: 'lower',
      toothA: { x0: 320, x1: 420, y: 310 },
      toothB: { x0: 408, x1: 508, y: 310 },
      expectedOverlapPx: 12,
      expectedGapPx: 0,
    },
    {
      id: 'c3',
      pairLabel: '16–15',
      arch: 'upper',
      toothA: { x0: 140, x1: 250, y: 155 },
      toothB: { x0: 226, x1: 336, y: 155 },
      expectedOverlapPx: 24,
      expectedGapPx: 0,
    },
  ];

  // Upper & lower alveolar bone background
  addRect(gray, width, height, 0, 0, width, 112, 58);
  addRect(gray, width, height, 0, 368, width, 112, 58);

  // Draw upper and lower crowns; overlapping regions naturally sum to brighter radiopacity!
  for (const c of contacts) {
    const yTop = c.arch === 'upper' ? 105 : 270;
    const hCrown = 90;
    addRect(gray, width, height, c.toothA.x0, yTop, c.toothA.x1 - c.toothA.x0, hCrown, 98);
    addRect(gray, width, height, c.toothB.x0, yTop, c.toothB.x1 - c.toothB.x0, hCrown, 98);
  }

  // 10 mm reference bar at top-right (100 px)
  const ruler = { p1: { x: 500, y: 36 }, p2: { x: 600, y: 36 }, knownMm: 10.0, pixelsPerMm };
  addSegment(gray, width, height, ruler.p1, ruler.p2, 2.2, 220);

  addNoiseAndClamp(gray, seed, 2.8);
  return {
    name: 'synthetic-bitewing.png',
    width,
    height,
    png: encodeGrayToPng(gray, width, height, 0, 255),
    truth: {
      phantom: 'synthetic-bitewing',
      pixelsPerMm,
      ruler,
      contacts,
    },
  };
}

// 6. Calibrated dental film ruler phantom (512x512, 5.0 px/mm)
// Features a 10.0 mm reference ball bearing (diameter = 50 px) and a 3-4-5 right triangle
// (30 mm, 40 mm, 50 mm -> 150 px, 200 px, 250 px) for exact geometric oracle verification.
export function generateFilmRulerPhantom(seed = 606) {
  const width = 512;
  const height = 512;
  const gray = new Float32Array(width * height);
  gray.fill(26);

  const pixelsPerMm = 5.0;
  const ruler = {
    p1: { x: 70, y: 90 },
    p2: { x: 120, y: 90 },
    knownMm: 10.0,
    pixelsPerMm,
  };
  const fiducials = {
    A: { x: 150, y: 170 },
    B: { x: 300, y: 170 }, // |AB| = 150 px = 30.0 mm
    C: { x: 300, y: 370 }, // |BC| = 200 px = 40.0 mm, |AC| = 250 px = 50.0 mm, angle ABC = 90.0 deg
  };

  // Dental bone and tooth context
  addRect(gray, width, height, 80, 220, 352, 220, 56);
  addRect(gray, width, height, 195, 130, 88, 120, 118);
  // 10.0 mm radiopaque calibration ball bearing centered at (95, 90), radius 25 px -> diameter 50 px
  addEllipse(gray, width, height, 95, 90, 25, 25, 200);
  // Three bright fiducial beads at A, B, C
  for (const pt of Object.values(fiducials)) {
    addEllipse(gray, width, height, pt.x, pt.y, 7, 7, 190);
  }

  addNoiseAndClamp(gray, seed, 2.5);
  return {
    name: 'synthetic-calibration-film.png',
    width,
    height,
    png: encodeGrayToPng(gray, width, height, 0, 255),
    truth: {
      phantom: 'synthetic-calibration-film',
      pixelsPerMm,
      ruler,
      fiducials,
      expected: {
        abMm: 30.0,
        bcMm: 40.0,
        acMm: 50.0,
        angleAbcDeg: 90.0,
      },
    },
  };
}

export function generateWave1Phantoms() {
  return [
    generateLateralCephPhantom(),
    generatePanoramicPhantom(),
    generatePeriapicalBonePhantom(),
    generateCurvedCanalPhantom(),
    generateBitewingPhantom(),
    generateFilmRulerPhantom(),
  ];
}
