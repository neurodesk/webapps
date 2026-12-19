import { computeApexToBaseNormal } from "./geometry.js";

const AHA_BASAL_NAMES = [
  { id: 1, name: "Basal Anterior", startDeg: 60, endDeg: 120 },
  { id: 2, name: "Basal Anteroseptal", startDeg: 120, endDeg: 180 },
  { id: 3, name: "Basal Inferoseptal", startDeg: 180, endDeg: 240 },
  { id: 4, name: "Basal Inferior", startDeg: 240, endDeg: 300 },
  { id: 5, name: "Basal Inferolateral", startDeg: 300, endDeg: 360 },
  { id: 6, name: "Basal Anterolateral", startDeg: 0, endDeg: 60 },
];

const AHA_MID_NAMES = [
  { id: 7, name: "Mid Anterior", startDeg: 60, endDeg: 120 },
  { id: 8, name: "Mid Anteroseptal", startDeg: 120, endDeg: 180 },
  { id: 9, name: "Mid Inferoseptal", startDeg: 180, endDeg: 240 },
  { id: 10, name: "Mid Inferior", startDeg: 240, endDeg: 300 },
  { id: 11, name: "Mid Inferolateral", startDeg: 300, endDeg: 360 },
  { id: 12, name: "Mid Anterolateral", startDeg: 0, endDeg: 60 },
];

const AHA_APICAL_NAMES = [
  { id: 13, name: "Apical Anterior", startDeg: 45, endDeg: 135 },
  { id: 14, name: "Apical Septal", startDeg: 135, endDeg: 225 },
  { id: 15, name: "Apical Inferior", startDeg: 225, endDeg: 315 },
  { id: 16, name: "Apical Lateral", startDeg: 315, endDeg: 45 },
];

function dot3(u, v) {
  return u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
}

function cross3(u, v) {
  return [
    u[1] * v[2] - u[2] * v[1],
    u[2] * v[0] - u[0] * v[2],
    u[0] * v[1] - u[1] * v[0],
  ];
}

function norm3(u) {
  return Math.hypot(u[0], u[1], u[2]);
}

function mod360(deg) {
  return ((deg % 360) + 360) % 360;
}

function angleInSector(deg, startDeg, endDeg) {
  const a = mod360(deg);
  if (startDeg < endDeg) return a >= startDeg && a < endDeg;
  return a >= startDeg || a < endDeg;
}

export function resolveSliceOrderAndLevels(sliceLvEd, sliceMyoEd, nz, sliceOrderOption = "auto") {
  const warnings = [];
  const lvSlices = [];
  for (let z = 0; z < nz; z++) {
    if (sliceLvEd[z] > 0) lvSlices.push(z);
  }
  if (lvSlices.length === 0) {
    throw new Error("No ED LV blood-pool slices found.");
  }

  let contiguous = true;
  for (let i = 1; i < lvSlices.length; i++) {
    if (lvSlices[i] !== lvSlices[i - 1] + 1) {
      contiguous = false;
      break;
    }
  }
  if (!contiguous) {
    warnings.push("ED LV blood-pool slices are not contiguous along Z; Basal/Mid/Apical level grouping is skipped.");
  }

  let resolvedOrder = sliceOrderOption;
  let orderInferred = false;
  if (sliceOrderOption === "auto") {
    orderInferred = true;
    const half = Math.floor(lvSlices.length / 2);
    if (half === 0) {
      resolvedOrder = "base_to_apex";
      warnings.push("Only 1 ED LV slice present; slice order defaulted to base_to_apex.");
    } else {
      let lowSum = 0;
      let highSum = 0;
      for (let i = 0; i < half; i++) lowSum += sliceLvEd[lvSlices[i]];
      for (let i = lvSlices.length - half; i < lvSlices.length; i++) highSum += sliceLvEd[lvSlices[i]];
      if (highSum > lowSum) {
        resolvedOrder = "apex_to_base";
      } else if (lowSum > highSum) {
        resolvedOrder = "base_to_apex";
      } else {
        resolvedOrder = "base_to_apex";
        warnings.push("ED LV area is symmetric between stack ends; confirm slice order explicitly.");
      }
    }
  } else if (sliceOrderOption !== "apex_to_base" && sliceOrderOption !== "base_to_apex") {
    throw new Error(`Unsupported sliceOrder "${sliceOrderOption}".`);
  }

  // Order LV slices from Base to Apex
  const baseToApex =
    resolvedOrder === "apex_to_base" ? [...lvSlices].reverse() : [...lvSlices];
  const baseSlice = baseToApex[0];
  const apexSlice = baseToApex[baseToApex.length - 1];

  // Partition contiguous N >= 3 slices into Base / Mid / Apical thirds
  const sliceLevel = new Map();
  const canGroupLevels = contiguous && baseToApex.length >= 3;
  if (!canGroupLevels && contiguous) {
    warnings.push(
      `Only ${baseToApex.length} ED LV slice(s) present (<3); Basal/Mid/Apical level grouping requires at least 3 contiguous slices.`
    );
  }
  if (canGroupLevels) {
    const n = baseToApex.length;
    const nApical = Math.floor(n / 3);
    const nMid = Math.floor(n / 3) + (n % 3 >= 1 ? 1 : 0);
    const nBase = n - nMid - nApical;
    for (let i = 0; i < n; i++) {
      const z = baseToApex[i];
      if (i < nBase) sliceLevel.set(z, "Basal");
      else if (i < nBase + nMid) sliceLevel.set(z, "Mid");
      else sliceLevel.set(z, "Apical");
    }
  } else {
    for (const z of baseToApex) sliceLevel.set(z, "Unassigned");
  }

  // Detect apical cap (myocardium-only slice strictly apical to apexSlice)
  const apicalCapSlices = [];
  for (let z = 0; z < nz; z++) {
    if (sliceLvEd[z] === 0 && sliceMyoEd[z] > 0) {
      const strictlyApical =
        resolvedOrder === "apex_to_base" ? z < apexSlice : z > apexSlice;
      if (strictlyApical) {
        apicalCapSlices.push(z);
        sliceLevel.set(z, "Apical Cap");
      } else {
        warnings.push(`Slice ${z} has myocardium without LV blood pool on the basal side; excluded from Apical Cap.`);
      }
    }
  }

  return {
    resolvedOrder,
    orderInferred,
    contiguous,
    canGroupLevels,
    baseToApex,
    baseSlice,
    apexSlice,
    sliceLevel,
    apicalCapSlices,
    warnings,
  };
}

function resolveOrientationFrame(maskData, nx, ny, nz, edFrame, geom, levels, labels, options) {
  const warnings = [];
  const wantAha = Boolean(options.anatomicalAha);
  if (!wantAha) {
    return {
      mode: "geometric",
      orientationSource: "geometric_only",
      warnings,
      mapAngleDeg: (thetaRad) => mod360((thetaRad * 180) / Math.PI),
    };
  }

  // Gate anatomical AHA strictly behind confirmed slice order and contiguous >=3-slice level grouping
  if (levels.orderInferred) {
    warnings.push(
      "Anatomical AHA segment naming requires an explicitly confirmed Slice Order (apex_to_base or base_to_apex); downgraded to geometric sectors."
    );
    return {
      mode: "geometric",
      orientationSource: "geometric_only",
      warnings,
      mapAngleDeg: (thetaRad) => mod360((thetaRad * 180) / Math.PI),
    };
  }
  if (!levels.canGroupLevels) {
    warnings.push(
      "Anatomical AHA 17-segment naming requires at least 3 contiguous ED LV slices for Basal/Mid/Apical grouping; downgraded to geometric sectors."
    );
    return {
      mode: "geometric",
      orientationSource: "geometric_only",
      warnings,
      mapAngleDeg: (thetaRad) => mod360((thetaRad * 180) / Math.PI),
    };
  }

  // Option 1: explicit septalAngleDeg supplied by user (angle in degrees from +e1 toward +e2 in physical slice plane)
  // Uses the exact same determinant-corrected 3D RAS right-hand rule (uAnt = nA2B x uSept) as the RV-centroid path.
  const septRaw = options.septalAngleDeg;
  if (septRaw !== undefined && septRaw !== null && septRaw !== "") {
    const septDeg = Number(septRaw);
    if (!Number.isFinite(septDeg)) {
      throw new Error("Septal reference angle must be a finite number in degrees.");
    }
    const septRad = (septDeg * Math.PI) / 180;
    const cs = Math.cos(septRad);
    const sn = Math.sin(septRad);
    const uSept = [
      cs * geom.e1[0] + sn * geom.e2[0],
      cs * geom.e1[1] + sn * geom.e2[1],
      cs * geom.e1[2] + sn * geom.e2[2],
    ];
    const uLat = [-uSept[0], -uSept[1], -uSept[2]];
    const nA2B = computeApexToBaseNormal(geom, levels.resolvedOrder);
    const uAntRaw = cross3(nA2B, uSept);
    const uAntNorm = norm3(uAntRaw);
    const flip = options.bullseyeClockwise ? -1 : 1;
    const uAnt = [
      (flip * uAntRaw[0]) / uAntNorm,
      (flip * uAntRaw[1]) / uAntNorm,
      (flip * uAntRaw[2]) / uAntNorm,
    ];
    const e1Lat = dot3(geom.e1, uLat);
    const e1Ant = dot3(geom.e1, uAnt);
    const e2Lat = dot3(geom.e2, uLat);
    const e2Ant = dot3(geom.e2, uAnt);
    return {
      mode: "aha",
      orientationSource: "manual_septal_angle",
      septalAngleDeg: mod360(septDeg),
      uSeptRas: uSept,
      uAntRas: uAnt,
      warnings,
      mapAngleDeg: (thetaRad) => {
        const c = Math.cos(thetaRad);
        const s = Math.sin(thetaRad);
        const lat = c * e1Lat + s * e2Lat;
        const ant = c * e1Ant + s * e2Ant;
        return mod360((Math.atan2(ant, lat) * 180) / Math.PI);
      },
    };
  }

  // Option 2: RV mask present on ED slices -> 3D RAS right-hand-rule anchor
  if (labels.rv > 0) {
    const nSlice = nx * ny;
    const tOff = edFrame * nSlice * nz;
    const targetSlices = levels.canGroupLevels
      ? levels.baseToApex.filter((z) => levels.sliceLevel.get(z) === "Mid")
      : levels.baseToApex;

    let lvX = 0;
    let lvY = 0;
    let lvC = 0;
    let rvX = 0;
    let rvY = 0;
    let rvC = 0;
    const collectSlices = (sliceList) => {
      for (const z of sliceList) {
        const zOff = tOff + z * nSlice;
        for (let y = 0; y < ny; y++) {
          for (let x = 0; x < nx; x++) {
            const v = Math.round(maskData[zOff + x + y * nx]);
            if (v === labels.lv) {
              lvX += x;
              lvY += y;
              lvC++;
            } else if (v === labels.rv) {
              rvX += x;
              rvY += y;
              rvC++;
            }
          }
        }
      }
    };
    collectSlices(targetSlices);
    if (rvC === 0) {
      lvX = 0;
      lvY = 0;
      lvC = 0;
      collectSlices(levels.baseToApex);
    }

    if (lvC > 0 && rvC > 0) {
      if (geom.isAxisAligned) {
        warnings.push(
          "NIfTI affine is strictly axis-aligned (spacing-only); anatomical AHA anterior/inferior chirality from RV centroid cannot be independently verified from scanner orientation."
        );
      }
      const dx = rvX / rvC - lvX / lvC;
      const dy = rvY / rvC - lvY / lvC;
      const vec3 = [
        geom.a0[0] * dx + geom.a1[0] * dy,
        geom.a0[1] * dx + geom.a1[1] * dy,
        geom.a0[2] * dx + geom.a1[2] * dy,
      ];
      const nA2B = computeApexToBaseNormal(geom, levels.resolvedOrder);
      // Project LV->RV vector onto slice plane perpendicular to nA2B
      const projN = dot3(vec3, nA2B);
      const vPlane = [
        vec3[0] - projN * nA2B[0],
        vec3[1] - projN * nA2B[1],
        vec3[2] - projN * nA2B[2],
      ];
      const vNorm = norm3(vPlane);
      if (vNorm > 1e-6) {
        const uSept = [vPlane[0] / vNorm, vPlane[1] / vNorm, vPlane[2] / vNorm];
        const uLat = [-uSept[0], -uSept[1], -uSept[2]];
        const uAntRaw = cross3(nA2B, uSept);
        const uAntNorm = norm3(uAntRaw);
        const uAnt = [uAntRaw[0] / uAntNorm, uAntRaw[1] / uAntNorm, uAntRaw[2] / uAntNorm];

        // Map slice orthonormal (e1, e2) angle thetaRad -> 3D unit vector -> AHA angle (0=Lateral, 90=Anterior, 180=Septal, 270=Inferior)
        const e1Lat = dot3(geom.e1, uLat);
        const e1Ant = dot3(geom.e1, uAnt);
        const e2Lat = dot3(geom.e2, uLat);
        const e2Ant = dot3(geom.e2, uAnt);

        warnings.push(
          "Anatomical AHA segments anchored via RV-centroid approximation (not manual anterior/inferior RV insertion landmarks)."
        );
        return {
          mode: "aha",
          orientationSource: "rv_centroid_ras",
          uSeptRas: uSept,
          uAntRas: uAnt,
          warnings,
          mapAngleDeg: (thetaRad) => {
            const c = Math.cos(thetaRad);
            const s = Math.sin(thetaRad);
            const lat = c * e1Lat + s * e2Lat;
            const ant = c * e1Ant + s * e2Ant;
            return mod360((Math.atan2(ant, lat) * 180) / Math.PI);
          },
        };
      }
    }
  }

  warnings.push(
    "Anatomical AHA segment naming requested, but neither an RV mask nor a Septal Reference Angle was provided; downgraded to geometric sectors."
  );
  return {
    mode: "geometric",
    orientationSource: "geometric_only",
    warnings,
    mapAngleDeg: (thetaRad) => mod360((thetaRad * 180) / Math.PI),
  };
}

function buildLevelSpecs(level, mode) {
  if (mode === "aha") {
    if (level === "Basal") return AHA_BASAL_NAMES;
    if (level === "Mid") return AHA_MID_NAMES;
    if (level === "Apical") return AHA_APICAL_NAMES;
  }
  const nSec = level === "Apical" ? 4 : 6;
  const step = 360 / nSec;
  const specs = [];
  for (let i = 0; i < nSec; i++) {
    const startDeg = i * step;
    const endDeg = (i + 1) * step;
    specs.push({
      id: i + 1,
      name: `${level} Sector ${i + 1} (${startDeg}°–${endDeg}°)`,
      startDeg,
      endDeg,
    });
  }
  return specs;
}

export function computeRegionalSectors(
  sliceResults,
  maskData,
  nx,
  ny,
  nz,
  edFrame,
  geom,
  levels,
  labels,
  options,
  edMyoSliceMassesG
) {
  const orient = resolveOrientationFrame(
    maskData,
    nx,
    ny,
    nz,
    edFrame,
    geom,
    levels,
    labels,
    options
  );
  const sectors = [];

  const levelList = levels.canGroupLevels ? ["Basal", "Mid", "Apical"] : null;

  const aggregateSlices = (levelLabel, sliceIndices) => {
    const specs = buildLevelSpecs(levelLabel, orient.mode);
    for (const spec of specs) {
      const edVals = [];
      const esVals = [];
      for (const z of sliceIndices) {
        const sr = sliceResults[z];
        if (!sr) continue;
        if (sr.edWall && sr.edWall.rays) {
          const nRays = sr.edWall.rays.length;
          for (let k = 0; k < nRays; k++) {
            const w = sr.edWall.rays[k];
            if (!Number.isFinite(w)) continue;
            const deg = orient.mapAngleDeg(((k + 0.5) * 2 * Math.PI) / nRays);
            if (angleInSector(deg, spec.startDeg, spec.endDeg)) edVals.push(w);
          }
        }
        if (sr.esWall && sr.esWall.rays) {
          const nRays = sr.esWall.rays.length;
          for (let k = 0; k < nRays; k++) {
            const w = sr.esWall.rays[k];
            if (!Number.isFinite(w)) continue;
            const deg = orient.mapAngleDeg(((k + 0.5) * 2 * Math.PI) / nRays);
            if (angleInSector(deg, spec.startDeg, spec.endDeg)) esVals.push(w);
          }
        }
      }
      const edMm = edVals.length > 0 ? edVals.reduce((a, b) => a + b, 0) / edVals.length : null;
      const esMm = esVals.length > 0 ? esVals.reduce((a, b) => a + b, 0) / esVals.length : null;
      const thickeningPct =
        edMm !== null && esMm !== null && edMm > 0 ? (100 * (esMm - edMm)) / edMm : null;
      sectors.push({
        segmentId: spec.id,
        level: levelLabel,
        label: spec.name,
        angleRangeDeg: `${spec.startDeg}–${spec.endDeg}`,
        sliceIndices: [...sliceIndices],
        edWallThicknessMm: edMm,
        esWallThicknessMm: esMm,
        wallThickeningPct: thickeningPct,
        edRayCount: edVals.length,
        esRayCount: esVals.length,
      });
    }
  };

  if (levelList) {
    for (const lvl of levelList) {
      const idxs = levels.baseToApex.filter((z) => levels.sliceLevel.get(z) === lvl);
      if (idxs.length > 0) aggregateSlices(lvl, idxs);
    }
    if (levels.apicalCapSlices.length > 0) {
      let capMassG = 0;
      for (const z of levels.apicalCapSlices) capMassG += edMyoSliceMassesG[z] || 0;
      sectors.push({
        segmentId: 17,
        level: "Apical Cap",
        label: orient.mode === "aha" ? "Apical Cap (Segment 17)" : "Apical Cap (Myocardium-Only)",
        angleRangeDeg: "0–360",
        sliceIndices: [...levels.apicalCapSlices],
        edWallThicknessMm: null,
        esWallThicknessMm: null,
        wallThickeningPct: null,
        apicalCapMassEdG: capMassG,
        edRayCount: 0,
        esRayCount: 0,
      });
    }
  } else {
    for (const z of levels.baseToApex) {
      aggregateSlices(`Slice ${z}`, [z]);
    }
  }

  return {
    mode: orient.mode,
    orientationSource: orient.orientationSource,
    sectors,
    warnings: orient.warnings,
  };
}
