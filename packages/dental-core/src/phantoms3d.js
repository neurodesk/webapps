/**
 * Deterministic synthetic 3D CBCT NIfTI-1 (.nii.gz) phantoms with known analytical geometry
 * for Wave 2 dental CBCT applications.
 */

import { encodeNiftiVolume, encodeNiftiGz } from './volume3d.js';

function makePrng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0xffffffff;
  };
}

function makeGaussianNoise(rng, sigma) {
  const u1 = Math.max(1e-7, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2) * sigma;
}

function distToSegment3(p, a, b) {
  const abx = b[0] - a[0];
  const aby = b[1] - a[1];
  const abz = b[2] - a[2];
  const apx = p[0] - a[0];
  const apy = p[1] - a[1];
  const apz = p[2] - a[2];
  const ab2 = abx * abx + aby * aby + abz * abz;
  const t = ab2 < 1e-12 ? 0 : Math.max(0, Math.min(1, (apx * abx + apy * aby + apz * abz) / ab2));
  const cx = a[0] + abx * t;
  const cy = a[1] + aby * t;
  const cz = a[2] + abz * t;
  return {
    dist: Math.hypot(p[0] - cx, p[1] - cy, p[2] - cz),
    t,
  };
}

/**
 * 1. Mandible CBCT phantom (cbct-panorama, canal-tracer, implant-planner).
 * 96 x 88 x 64 at 0.8 mm isotropic spacing.
 * World origin centered: x in [-38.4, 37.6], y in [-35.2, 34.4], z in [-25.6, 24.8] mm.
 */
export function buildMandibleCbctPhantomData() {
  const nx = 96;
  const ny = 88;
  const nz = 64;
  const sp = 0.8;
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
  const rng = makePrng(0x2026d001);

  // Arch curve: x(theta) = 26 * cos(theta), y(theta) = 28 * sin(theta) - 6 for theta in [0, pi]
  // Right molar = theta ~ 0.55 rad (+x), Anterior = pi/2 (+y), Left molar = pi - 0.55 (-x)
  const archPoint = (theta) => [26 * Math.cos(theta), 28 * Math.sin(theta) - 6];

  // Canal centerlines (right and left) sampled along theta in [0.18, 1.15] (right) and [pi-1.15, pi-0.18] (left)
  const canalCurve = (side, u) => {
    // u=0 mandibular foramen (posterior superior), u=1 mental foramen (anterior buccal)
    const theta = side > 0
      ? 0.14 + u * 0.98
      : Math.PI - (0.14 + u * 0.98);
    const radialOffset = u > 0.85 ? (u - 0.85) * 18 : 0; // exits buccally at mental foramen
    const x = (26 + radialOffset) * Math.cos(theta);
    const y = (28 + radialOffset) * Math.sin(theta) - 6;
    const z = 5.5 - 7.5 * Math.sin(u * Math.PI * 0.78);
    return [x, y, z];
  };

  const rightCanalPts = [];
  const leftCanalPts = [];
  for (let s = 0; s <= 16; s++) {
    const u = s / 16;
    rightCanalPts.push(canalCurve(1, u));
    leftCanalPts.push(canalCurve(-1, u));
  }

  // Tooth centers along arch (skipping right first molar at theta = 0.65 for edentulous implant site #46)
  const toothThetas = [0.35, 0.95, 1.18, 1.38, 1.57, 1.76, 1.96, 2.19, 2.49, 2.79];
  const teeth = toothThetas.map((th) => {
    const [tx, ty] = archPoint(th);
    return { x: tx, y: ty, theta: th, isMolar: th < 0.8 || th > Math.PI - 0.8 };
  });

  const xy = nx * ny;
  for (let k = 0; k < nz; k++) {
    const z = oz + k * sp;
    for (let j = 0; j < ny; j++) {
      const y = oy + j * sp;
      for (let i = 0; i < nx; i++) {
        const x = ox + i * sp;
        let hu = -1000;

        // Soft tissue cylinder around jaw
        const softR = Math.hypot(x / 35, (y + 2) / 34);
        if (softR < 1 && z >= -18 && z <= 22) {
          hu = 35;
        }

        // Distance to U-shaped mandibular arch (parameterized by ellipse radius)
        const ex = x / 26;
        const ey = (y + 6) / 28;
        const er = Math.hypot(ex, ey);
        const theta = Math.atan2(ey, ex);
        // Approximate signed radial distance from arch midline in mm
        const radialDistMm = Math.abs(er - 1) * 27;

        // Mandibular body: theta in [0.05, pi - 0.05], z in [-9.0, +11.0] (20 mm ridge height)
        if (theta >= 0.05 && theta <= Math.PI - 0.05 && z >= -9.0 && z <= 11.0) {
          // Taper width slightly towards alveolar crest (7.2 mm near crest, 9.6 mm at base)
          const halfWidth = 4.8 - ((z + 9.0) / 20.0) * 1.1;
          if (radialDistMm <= halfWidth) {
            const corticalShell = radialDistMm >= halfWidth - 1.3 || z <= -7.4 || z >= 9.8;
            hu = corticalShell ? 1220 : 380;
          }
        }

        // Ascending rami posteriorly (theta < 0.14 or theta > pi - 0.14)
        if (Math.abs(x) >= 22 && Math.abs(x) <= 29 && y >= -14 && y <= -2 && z >= -7 && z <= 21) {
          const cortical = Math.abs(Math.abs(x) - 25.5) > 2.2 || y < -12.5 || y > -3.5;
          hu = cortical ? 1180 : 350;
        }

        // Teeth (crowns z in [11, 18], roots z in [2, 11])
        if (z >= 1.5 && z <= 18.5 && radialDistMm < 5.5) {
          for (let t = 0; t < teeth.length; t++) {
            const tooth = teeth[t];
            const dxy = Math.hypot(x - tooth.x, y - tooth.y);
            const rCrown = tooth.isMolar ? 4.2 : 3.0;
            if (z >= 11 && z <= 18 && dxy <= rCrown) {
              hu = dxy > rCrown - 1.0 ? 2050 : 1550;
              break;
            }
            if (z >= 2.0 && z < 11) {
              const rRoot = (tooth.isMolar ? 3.2 : 2.2) * (0.4 + 0.6 * ((z - 2.0) / 9.0));
              if (dxy <= rRoot) {
                hu = dxy < 0.7 ? 80 : 1280;
                break;
              }
            }
          }
        }

        // Carve bilateral dark-lumen mandibular canals (radius 1.6 mm, -220 HU) with thin cortical rim
        const checkCanal = (pts) => {
          let best = Infinity;
          for (let s = 0; s < pts.length - 1; s++) {
            const { dist } = distToSegment3([x, y, z], pts[s], pts[s + 1]);
            if (dist < best) best = dist;
          }
          if (best <= 1.6) {
            hu = -220;
          } else if (best <= 2.3 && hu > 200 && hu < 1000) {
            hu = 880; // canal cortical wall
          }
        };
        if (x > 4 && z >= -6 && z <= 9) checkCanal(rightCanalPts);
        if (x < -4 && z >= -6 && z <= 9) checkCanal(leftCanalPts);

        data[i + j * nx + k * xy] = Math.round(hu + makeGaussianNoise(rng, 18));
      }
    }
  }

  // Reference arch control points (right posterior -> anterior -> left posterior) at z = 6 mm
  const archControlPointsMm = [0.2, 0.55, 1.0, 1.57, 2.14, 2.59, 2.94].map((th) => {
    const [ax, ay] = archPoint(th);
    return [Number(ax.toFixed(2)), Number(ay.toFixed(2)), 6.0];
  });

  // Edentulous implant site #46 center at theta = 0.65
  const [ix, iy] = archPoint(0.65);

  return {
    dims: [nx, ny, nz],
    affine,
    data,
    descrip: 'Synthetic CBCT Mandible Phantom (0.8mm iso)',
    groundTruth: {
      archControlPointsMm,
      rightCanalStartMm: rightCanalPts[0],
      rightCanalEndMm: rightCanalPts[rightCanalPts.length - 1],
      leftCanalStartMm: leftCanalPts[0],
      leftCanalEndMm: leftCanalPts[leftCanalPts.length - 1],
      canalDiameterMm: 3.2,
      implantCrestMm: [Number(ix.toFixed(2)), Number(iy.toFixed(2)), 11.0],
      implantCanalMm: canalCurve(1, 0.52),
      ridgeHeightMm: 20.0,
      crestToCanalMm: 12.9,
    },
  };
}

export async function generateMandibleCbctPhantom() {
  const built = buildMandibleCbctPhantomData();
  const niiGz = await encodeNiftiGz({
    dims: built.dims,
    affine: built.affine,
    data: built.data,
    datatype: 'INT16',
    descrip: built.descrip,
  });
  return { ...built, niiGz };
}

/**
 * 2. Pharyngeal airway & bilateral maxillary sinus CBCT phantom (dental-airway).
 * 88 x 88 x 72 at 1.0 mm isotropic spacing.
 */
export function buildAirwaySinusCbctPhantomData() {
  const nx = 88;
  const ny = 88;
  const nz = 72;
  const sp = 1.0;
  const ox = -44;
  const oy = -44;
  const oz = 0;
  const affine = [
    sp, 0, 0, ox,
    0, sp, 0, oy,
    0, 0, sp, oz,
    0, 0, 0, 1,
  ];
  const data = new Float32Array(nx * ny * nz);
  const rng = makePrng(0x2026d002);
  const xy = nx * ny;

  // Airway centered at (0, -16), z in [10, 62]: hourglass tapering to MCA at z=36 (rx=7.0, ry=5.5 -> ~121 mm^2)
  // Maxillary sinuses centered at (+/-22, 12, 44) with semi-axes (11, 14, 12) mm (~7.74 cm^3 each)
  for (let k = 0; k < nz; k++) {
    const z = oz + k * sp;
    const dzNarrow = (z - 36) / 24;
    const rxAir = 7.0 + 4.5 * dzNarrow * dzNarrow;
    const ryAir = 5.5 + 3.0 * dzNarrow * dzNarrow;
    for (let j = 0; j < ny; j++) {
      const y = oy + j * sp;
      for (let i = 0; i < nx; i++) {
        const x = ox + i * sp;
        let hu = -1000;

        // Enclosed head soft tissue (staying 4 mm inside volume edges so outer air is separated)
        const headR = Math.hypot(x / 39, y / 39);
        if (headR <= 1 && z >= 4 && z <= 68) {
          hu = 45;
          // Cranial/facial cortical shell
          if (headR >= 0.92) hu = 850;
        }

        // Cervical spine posteriorly behind airway
        if (Math.hypot(x / 10, (y + 30) / 8) <= 1 && z >= 6 && z <= 66) {
          hu = 620;
        }

        // Pharyngeal airway lumen (closed at z=10 and z=62 by soft tissue caps for clean leak-free region grow)
        if (z >= 10 && z <= 62) {
          const rAir = Math.hypot(x / rxAir, (y + 16) / ryAir);
          if (rAir <= 1.0) {
            hu = -950;
          }
        }

        // Bilateral maxillary sinuses surrounded by 2 mm bony walls
        for (const side of [-1, 1]) {
          const sx = (x - side * 22) / 11;
          const sy = (y - 12) / 14;
          const sz = (z - 44) / 12;
          const sr = Math.hypot(sx, sy, sz);
          if (sr <= 1.0) {
            hu = -960;
          } else if (sr <= 1.18 && hu > -200) {
            hu = 940;
          }
        }

        data[i + j * nx + k * xy] = Math.round(hu + makeGaussianNoise(rng, 16));
      }
    }
  }

  return {
    dims: [nx, ny, nz],
    affine,
    data,
    descrip: 'Synthetic CBCT Airway & Maxillary Sinus Phantom (1.0mm iso)',
    groundTruth: {
      airwaySeedMm: [0, -16, 36],
      airwayZRangeMm: [10, 62],
      expectedMcaMm2: Number((Math.PI * 7.0 * 5.5).toFixed(2)),
      expectedMcaZMm: 36,
      rightSinusSeedMm: [22, 12, 44],
      leftSinusSeedMm: [-22, 12, 44],
      expectedSinusVolumeCm3: Number(((4 / 3) * Math.PI * 11 * 14 * 12 / 1000).toFixed(2)),
    },
  };
}

export async function generateAirwaySinusCbctPhantom() {
  const built = buildAirwaySinusCbctPhantomData();
  const niiGz = await encodeNiftiGz({
    dims: built.dims,
    affine: built.affine,
    data: built.data,
    datatype: 'INT16',
    descrip: built.descrip,
  });
  return { ...built, niiGz };
}

/**
 * 3. Bilateral TMJ CBCT phantom (tmj-space).
 * 168 x 64 x 52 at 0.6 mm isotropic spacing (100.8 x 38.4 x 31.2 mm).
 * Right condyle at x=+34, Left condyle at x=-34, rotated +/-20 deg horizontally.
 */
export function buildTmjCbctPhantomData() {
  const nx = 168;
  const ny = 64;
  const nz = 52;
  const sp = 0.6;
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
  const rng = makePrng(0x2026d003);
  const xy = nx * ny;

  // Condyle semi-axes in local condylar frame: ML=9.0 mm (width 18), AP=4.5 mm (depth 9), SI=6.0 mm
  const rxC = 9.0;
  const ryC = 4.5;
  const rzC = 6.0;

  // Right TMJ: slightly anterior position -> AJS=1.6, SJS=2.4, PJS=2.2 mm
  // Left TMJ: concentric -> AJS=2.0, SJS=2.4, PJS=2.0 mm
  const sides = [
    { name: 'right', cx: 34, cy: 0, cz: -1.5, angleRad: (-20 * Math.PI) / 180, fossaShiftY: -0.3, sjs: 2.4 },
    { name: 'left', cx: -34, cy: 0, cz: -1.5, angleRad: (20 * Math.PI) / 180, fossaShiftY: 0.0, sjs: 2.4 },
  ];

  for (let k = 0; k < nz; k++) {
    const z = oz + k * sp;
    for (let j = 0; j < ny; j++) {
      const y = oy + j * sp;
      for (let i = 0; i < nx; i++) {
        const x = ox + i * sp;
        let hu = 35; // joint soft tissue

        for (const s of sides) {
          const dx = x - s.cx;
          const dy = y - s.cy;
          const dz = z - s.cz;
          if (Math.abs(dx) > 18 || Math.abs(dy) > 16) continue;
          const ca = Math.cos(s.angleRad);
          const sa = Math.sin(s.angleRad);
          // Local condylar coords: u = mediolateral, v = anteroposterior (+v = anterior)
          const u = dx * ca + dy * sa;
          const v = -dx * sa + dy * ca;

          // Condyle head ellipsoid
          const rCond = Math.hypot(u / rxC, v / ryC, dz / rzC);
          if (rCond <= 1.0) {
            hu = rCond >= 0.82 ? 1150 : 380;
          } else if (dz < -3.0 && Math.hypot(u / 5.5, v / 3.8) <= 1.0) {
            // Condylar neck extending inferiorly
            hu = Math.hypot(u / 5.5, v / 3.8) >= 0.78 ? 1120 : 360;
          }

          // Glenoid fossa roof shell above & surrounding condyle superior/anterior/posterior
          // Inner fossa surface has semi-axes (rxC + 2.2, ryC + 1.9, rzC + s.sjs) shifted by fossaShiftY
          const fv = v - s.fossaShiftY;
          const rInner = Math.hypot(u / (rxC + 2.2), fv / (ryC + 1.9), dz / (rzC + s.sjs));
          const rOuter = Math.hypot(u / (rxC + 4.4), fv / (ryC + 4.1), dz / (rzC + s.sjs + 2.4));
          if (dz >= -2.0 && rInner >= 1.0 && rOuter <= 1.0) {
            hu = 1220;
          }
          // Temporal bone above fossa
          if (dz > rzC + s.sjs + 1.2 && Math.abs(u) < 14 && Math.abs(fv) < 12) {
            hu = 1050;
          }
        }

        data[i + j * nx + k * xy] = Math.round(hu + makeGaussianNoise(rng, 16));
      }
    }
  }

  return {
    dims: [nx, ny, nz],
    affine,
    data,
    descrip: 'Synthetic Bilateral TMJ CBCT Phantom (0.6mm iso)',
    groundTruth: {
      rightCenterMm: [34, 0, -1.5],
      rightAngleDeg: -20,
      rightExpectedMm: { ajs: 1.6, sjs: 2.4, pjs: 2.2, mjs: 2.2, cjs: 2.4, ljs: 2.2 },
      leftCenterMm: [-34, 0, -1.5],
      leftAngleDeg: 20,
      leftExpectedMm: { ajs: 2.0, sjs: 2.4, pjs: 2.0, mjs: 2.2, cjs: 2.4, ljs: 2.2 },
    },
  };
}

export async function generateTmjCbctPhantom() {
  const built = buildTmjCbctPhantomData();
  const niiGz = await encodeNiftiGz({
    dims: built.dims,
    affine: built.affine,
    data: built.data,
    datatype: 'INT16',
    descrip: built.descrip,
  });
  return { ...built, niiGz };
}

/**
 * 4. Impacted Mandibular Third Molar CBCT phantom (third-molar).
 * 80 x 80 x 64 at 0.5 mm isotropic spacing (40 x 40 x 32 mm).
 * +y = mesial (anterior), +z = superior, +x = buccal.
 */
export function buildThirdMolarCbctPhantomData() {
  const nx = 80;
  const ny = 80;
  const nz = 64;
  const sp = 0.5;
  const ox = -20;
  const oy = -20;
  const oz = -16;
  const affine = [
    sp, 0, 0, ox,
    0, sp, 0, oy,
    0, 0, sp, oz,
    0, 0, 0, 1,
  ];
  const data = new Float32Array(nx * ny * nz);
  const rng = makePrng(0x2026d004);
  const xy = nx * ny;

  // M2 (upright, FDI #47): center y=+10, crown z in [5, 11], root z in [-4, 5]
  // M3 (mesioangular +45 deg, FDI #48): crown center (0, +1.2, +5.6), apex (0, -6.5, -2.1)
  // Canal centerline passing inferior-lingual: x=-1.4, y in [-18, +18], z = -5.2 + 0.05 * y
  const canalStart = [-1.4, -18, -6.1];
  const canalEnd = [-1.4, 18, -4.3];
  const m3Apex = [0.0, -6.5, -2.1];
  const m3CrownCenter = [0.0, 1.2, 5.6];

  for (let k = 0; k < nz; k++) {
    const z = oz + k * sp;
    for (let j = 0; j < ny; j++) {
      const y = oy + j * sp;
      for (let i = 0; i < nx; i++) {
        const x = ox + i * sp;
        let hu = 35;

        // Mandibular body & ascending ramus (anterior ramus border slopes up at y = -4.5)
        const ramusHeight = y < -4.5 ? Math.min(13.5, 4.5 + (-4.5 - y) * 1.1) : 4.5;
        if (Math.abs(x) <= 6.2 && z >= -11.5 && z <= ramusHeight && y >= -17 && y <= 17) {
          const cortical = Math.abs(x) >= 4.7 || z <= -9.8 || z >= ramusHeight - 1.2;
          hu = cortical ? 1180 : 370;
        }

        // Upright M2 (#47) at x=0, y=+10
        const dM2 = Math.hypot(x / 4.2, (y - 10) / 4.8);
        if (z >= 5.0 && z <= 11.0 && dM2 <= 1.0) {
          hu = dM2 > 0.8 ? 2050 : 1600;
        } else if (z >= -4.5 && z < 5.0) {
          const frac = (z + 4.5) / 9.5;
          const dRoot = Math.hypot(x / (2.0 + 1.5 * frac), (y - 10) / (2.2 + 1.8 * frac));
          if (dRoot <= 1.0) hu = dRoot < 0.25 ? 80 : 1280;
        }

        // Mesioangular impacted M3 (#48) along axis from m3Apex -> m3CrownCenter (+45 deg)
        const { dist: dM3, t: tM3 } = distToSegment3([x, y, z], m3Apex, m3CrownCenter);
        if (tM3 >= 0 && tM3 <= 1) {
          const rM3 = tM3 > 0.58 ? 4.3 : 1.5 + tM3 * 3.8;
          if (dM3 <= rM3) {
            if (tM3 > 0.58) {
              hu = dM3 > rM3 - 0.9 ? 2020 : 1580;
            } else {
              hu = dM3 < 0.65 ? 90 : 1260;
            }
          }
        }

        // Inferior alveolar canal (dark lumen radius 1.5 mm, -240 HU)
        const { dist: dCan } = distToSegment3([x, y, z], canalStart, canalEnd);
        if (dCan <= 1.5) {
          hu = -240;
        } else if (dCan <= 2.1 && hu > 200 && hu < 1000) {
          hu = 900;
        }

        data[i + j * nx + k * xy] = Math.round(hu + makeGaussianNoise(rng, 16));
      }
    }
  }

  return {
    dims: [nx, ny, nz],
    affine,
    data,
    descrip: 'Synthetic Impacted Third Molar CBCT Phantom (0.5mm iso)',
    groundTruth: {
      toothFdi: '48',
      m2OcclusalMm: [0, 10, 11.0],
      m2CejMm: [0, 10, 5.0],
      m2ApexMm: [0, 10, -4.5],
      m2DistalMm: [0, 5.2, 7.0],
      ramusAnteriorMm: [0, -2.0, 7.0],
      m3CrownMesialMm: [0, 4.2, 8.6],
      m3CrownDistalMm: [0, -1.8, 2.6],
      m3CrownCenterMm: m3CrownCenter,
      m3ApexMm: m3Apex,
      canalPointsMm: [
        [-1.4, -14, -5.9],
        [-1.4, -6.5, -5.525],
        [-1.4, 2, -5.1],
        [-1.4, 12, -4.6],
      ],
      canalRadiusMm: 1.5,
      expectedWinterAngleDeg: 45.0,
      expectedPellGregoryLevel: 'B',
      expectedPellGregoryClass: 'II',
    },
  };
}

export async function generateThirdMolarCbctPhantom() {
  const built = buildThirdMolarCbctPhantomData();
  const niiGz = await encodeNiftiGz({
    dims: built.dims,
    affine: built.affine,
    data: built.data,
    datatype: 'INT16',
    descrip: built.descrip,
  });
  return { ...built, niiGz };
}

export { encodeNiftiVolume };
