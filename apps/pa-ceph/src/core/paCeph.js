// Pure posteroanterior (PA) frontal cephalometry engine implementing:
// - Grummons & Kappeyne van de Coppello (1987) Z-plane, MSR, paired triangles,
//   horizontal plane cants, and midline linear deviations
// - Ricketts (1978, 1981) frontal transverse widths and maxillomandibular relation
//
// Pure DOM-free module so it executes identically in Web Workers and Node tests.
import {
  calibrationFromDicomMeta,
  calibrationFromPixelsPerMm,
  calibrationFromRuler,
  isCalibrated,
  pxToMm,
  uncalibrated,
} from "@neurodesk/dental-core/calibration";
import {
  asymmetryIndexPercent,
  dist2d,
  dot2d,
  polygonArea,
  projectPointOnLine,
  sub2d,
  unit2d,
} from "@neurodesk/dental-core/geometry2d";
import { APP, LANDMARK_DEFS, LANDMARK_IDS } from "../config.js";

const GRUMMONS_CITATION = "Grummons & Kappeyne van de Coppello (1987)";
const RICKETTS_CITATION = "Ricketts (1978, 1981)";
const RICKETTS_MMW_NOTE =
  "Signed distance: positive (+) when J is medial to Z–Ag frontolateral line, negative (−) when J is lateral. Ricketts age-dependent reference: ~10 mm at age 9, ~12–14 mm adult (not applied as fixed norm).";

export const TRIANGLE_SPECS = Object.freeze([
  Object.freeze({
    id: "jugal",
    label: "Jugal triangle (Cg–JR–JL)",
    apexId: "Cg",
    rightId: "JR",
    leftId: "JL",
    citation: GRUMMONS_CITATION,
  }),
  Object.freeze({
    id: "antegonial",
    label: "Antegonial triangle (Cg–AgR–AgL)",
    apexId: "Cg",
    rightId: "AgR",
    leftId: "AgL",
    citation: GRUMMONS_CITATION,
  }),
  Object.freeze({
    id: "condylar",
    label: "Condylar triangle (Cg–CoR–CoL)",
    apexId: "Cg",
    rightId: "CoR",
    leftId: "CoL",
    citation: GRUMMONS_CITATION,
  }),
  Object.freeze({
    id: "mandibular",
    label: "Mandibular morphology triangle (Me–AgR–AgL)",
    apexId: "Me",
    rightId: "AgR",
    leftId: "AgL",
    citation: GRUMMONS_CITATION,
  }),
]);

export const CANT_SPECS = Object.freeze([
  Object.freeze({
    id: "condylar_cant",
    label: "Condylar plane cant (CoR–CoL vs Z-plane)",
    rightId: "CoR",
    leftId: "CoL",
    citation: GRUMMONS_CITATION,
  }),
  Object.freeze({
    id: "maxillary_cant",
    label: "Maxillary / Jugal cant (JR–JL vs Z-plane)",
    rightId: "JR",
    leftId: "JL",
    citation: GRUMMONS_CITATION,
  }),
  Object.freeze({
    id: "occlusal_cant",
    label: "Occlusal plane cant (UMR–UML vs Z-plane)",
    rightId: "UMR",
    leftId: "UML",
    citation: GRUMMONS_CITATION,
  }),
  Object.freeze({
    id: "mandibular_cant",
    label: "Mandibular / Antegonial cant (AgR–AgL vs Z-plane)",
    rightId: "AgR",
    leftId: "AgL",
    citation: GRUMMONS_CITATION,
  }),
]);

export const MIDLINE_SPECS = Object.freeze([
  Object.freeze({
    id: "midline_ans",
    landmarkId: "ANS",
    label: "ANS midline deviation from MSR",
    citation: GRUMMONS_CITATION,
  }),
  Object.freeze({
    id: "midline_u1",
    landmarkId: "U1",
    label: "Upper incisor (U1) midline deviation from MSR",
    citation: GRUMMONS_CITATION,
  }),
  Object.freeze({
    id: "midline_l1",
    landmarkId: "L1",
    label: "Lower incisor (L1) midline deviation from MSR",
    citation: GRUMMONS_CITATION,
  }),
  Object.freeze({
    id: "midline_me",
    landmarkId: "Me",
    label: "Menton (Me) deviation from MSR",
    citation: GRUMMONS_CITATION,
  }),
]);

function getPoint(landmarks, id) {
  const pt = landmarks?.[id];
  if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return null;
  return { x: Number(pt.x), y: Number(pt.y) };
}

// Grummons bilateral asymmetry index: |R - L| / ((R + L) / 2) * 100%.
// Equivalent to 2 * |Habets asymmetryIndexPercent(R, L)|.
export function grummonsAsymmetryPercent(rightVal, leftVal) {
  if (!Number.isFinite(rightVal) || !Number.isFinite(leftVal)) return null;
  const habets = asymmetryIndexPercent(rightVal, leftVal);
  if (habets === null) return null;
  return 2 * Math.abs(habets);
}

function toLinear(px, calibration) {
  if (!Number.isFinite(px)) return { value: null, unit: isCalibrated(calibration) ? "mm" : "px" };
  if (isCalibrated(calibration)) {
    return { value: pxToMm(px, calibration), unit: "mm" };
  }
  return { value: px, unit: "px" };
}

function toArea(px2, calibration) {
  if (!Number.isFinite(px2)) {
    return { value: null, unit: isCalibrated(calibration) ? "mm²" : "px²" };
  }
  if (isCalibrated(calibration)) {
    const scale = calibration.pixelsPerMm;
    return { value: px2 / (scale * scale), unit: "mm²" };
  }
  return { value: px2, unit: "px²" };
}

export function resolveCalibration({
  calibrationMode = "auto",
  pixelsPerMm = 0,
  rulerP1 = null,
  rulerP2 = null,
  knownMm = 0,
  dicomCalibration = null,
  dicomMeta = null,
  manualNote = null,
} = {}) {
  if (calibrationMode === "none") {
    return uncalibrated(
      "Uncalibrated pixel mode; linear distances are in px and areas in px².",
    );
  }

  if (calibrationMode === "ruler") {
    if (!rulerP1 || !rulerP2 || !Number.isFinite(knownMm) || knownMm <= 0) {
      throw new RangeError(
        "2-point ruler calibration requires rulerP1, rulerP2, and positive knownMm.",
      );
    }
    return calibrationFromRuler(rulerP1, rulerP2, knownMm, {
      kind: "ruler",
      plane: "object plane",
      label: "PA calibration ruler",
    });
  }

  if (calibrationMode === "manual") {
    if (!Number.isFinite(pixelsPerMm) || pixelsPerMm <= 0) {
      throw new RangeError("Manual calibration requires a positive pixelsPerMm value.");
    }
    return calibrationFromPixelsPerMm(pixelsPerMm, {
      plane: "object plane",
      note: manualNote || `Manual PA scale (${pixelsPerMm} px/mm)`,
    });
  }

  if (calibrationMode === "dicom") {
    if (isCalibrated(dicomCalibration)) return dicomCalibration;
    if (dicomMeta) return calibrationFromDicomMeta(dicomMeta);
    return uncalibrated(
      "DICOM pixel spacing unavailable; linear distances stay in px without fabricating mm.",
    );
  }

  // Default "auto" mode: explicit ruler -> explicit manual scale -> DICOM -> uncalibrated.
  if (rulerP1 && rulerP2 && Number.isFinite(knownMm) && knownMm > 0) {
    return calibrationFromRuler(rulerP1, rulerP2, knownMm, {
      kind: "ruler",
      plane: "object plane",
      label: "PA calibration ruler",
    });
  }
  if (Number.isFinite(pixelsPerMm) && pixelsPerMm > 0) {
    return calibrationFromPixelsPerMm(pixelsPerMm, {
      plane: "object plane",
      note: manualNote || `Manual PA scale (${pixelsPerMm} px/mm)`,
    });
  }
  if (isCalibrated(dicomCalibration)) {
    return dicomCalibration;
  }
  if (dicomMeta) {
    return calibrationFromDicomMeta(dicomMeta);
  }
  return uncalibrated(
    "Uncalibrated PA radiograph; linear distances stay in px and areas in px².",
  );
}

// Compute orthonormal anatomical Z-plane and MSR frames.
// Under horizontal mirroring (x -> W - x) AND flipping viewerLeftIsPatientRight,
// both eLeft and eInf undergo exact horizontal reflection M(vx, vy) = (-vx, vy),
// guaranteeing exact mirror invariance for all dot-product and cant calculations.
export function computeReferencePlanes(
  landmarks,
  { msrMode = "grummons-z-perp", viewerLeftIsPatientRight = true } = {},
) {
  const warnings = [];
  const orientSign = viewerLeftIsPatientRight ? 1 : -1;
  const cg = getPoint(landmarks, "Cg");
  const zr = getPoint(landmarks, "ZR");
  const zl = getPoint(landmarks, "ZL");
  const ans = getPoint(landmarks, "ANS");

  let eLeftZ = null;
  let eInfZ = null;
  let zLengthPx = null;

  if (zr && zl) {
    const zVec = sub2d(zl, zr);
    zLengthPx = Math.hypot(zVec.x, zVec.y);
    eLeftZ = unit2d(zVec);
    if (eLeftZ) {
      if (zVec.x * orientSign < -1e-6) {
        warnings.push(
          "ZR and ZL horizontal positions are opposite to the selected PA orientation (viewerLeftIsPatientRight); verify Patient R/L orientation.",
        );
      }
      // Choose inferior perpendicular with eInfZ.y >= 0; mirrors identically when x flips.
      const sign = Math.abs(eLeftZ.x) > 1e-9 ? (eLeftZ.x >= 0 ? 1 : -1) : orientSign;
      eInfZ = { x: -sign * eLeftZ.y, y: sign * eLeftZ.x };
    }
  } else {
    warnings.push("Missing ZR or ZL landmarks; Z-plane horizontal reference cannot be constructed.");
  }

  let msrAxis = null;
  let msrLeft = null;
  const msrOrigin = cg;

  if (msrMode === "grummons-z-perp") {
    if (cg && eInfZ && eLeftZ) {
      msrAxis = eInfZ;
      msrLeft = eLeftZ;
    } else if (!cg) {
      warnings.push("Missing Cg landmark; Midsagittal Reference Plane (MSR) cannot be constructed.");
    }
  } else if (msrMode === "cg-ans") {
    if (cg && ans) {
      msrAxis = unit2d(sub2d(ans, cg));
      if (msrAxis) {
        const candA = { x: msrAxis.y, y: -msrAxis.x };
        const candB = { x: -msrAxis.y, y: msrAxis.x };
        if (eLeftZ) {
          msrLeft = dot2d(candA, eLeftZ) >= 0 ? candA : candB;
        } else {
          msrLeft = candA.x * orientSign >= 0 ? candA : candB;
        }
      } else {
        warnings.push("Cg and ANS coincide; Cg–ANS MSR axis is degenerate.");
      }
    } else {
      warnings.push("Missing Cg or ANS landmark; Cg–ANS MSR axis cannot be constructed.");
    }
  }

  return {
    msrMode,
    viewerLeftIsPatientRight,
    zPlane: eLeftZ && eInfZ
      ? {
          zr,
          zl,
          lengthPx: zLengthPx,
          eLeft: eLeftZ,
          eInf: eInfZ,
        }
      : null,
    msr: msrOrigin && msrAxis && msrLeft
      ? {
          origin: msrOrigin,
          axis: msrAxis,
          eLeft: msrLeft,
        }
      : null,
    warnings,
  };
}

function projectToMsr(pt, msr) {
  if (!pt || !msr) return null;
  const rel = sub2d(pt, msr.origin);
  const signedLateralPx = dot2d(rel, msr.eLeft); // + Patient Left, - Patient Right
  const alongMsrPx = dot2d(rel, msr.axis);       // + Inferior
  const foot = {
    x: msr.origin.x + alongMsrPx * msr.axis.x,
    y: msr.origin.y + alongMsrPx * msr.axis.y,
  };
  return {
    signedLateralPx,
    perpDistPx: Math.abs(signedLateralPx),
    alongMsrPx,
    foot,
  };
}

function directionLabel(value, calibrated) {
  if (!Number.isFinite(value)) return "—";
  const eps = calibrated ? 0.05 : 0.2;
  if (Math.abs(value) < eps) return "Centered";
  return value > 0 ? "Patient Left" : "Patient Right";
}

function cantDirectionLabel(angleDeg) {
  if (!Number.isFinite(angleDeg)) return "—";
  if (Math.abs(angleDeg) < 0.05) return "Level";
  return angleDeg > 0 ? "Patient Left higher" : "Patient Right higher";
}

export function computePaCephAnalysis(
  landmarks,
  calibration,
  { msrMode = "grummons-z-perp", viewerLeftIsPatientRight = true } = {},
) {
  const cal = calibration ?? uncalibrated();
  const calibrated = isCalibrated(cal);
  const linearUnit = calibrated ? "mm" : "px";
  const areaUnit = calibrated ? "mm²" : "px²";
  const linearStatus = calibrated ? "measured" : "uncalibrated-px";

  const planes = computeReferencePlanes(landmarks, {
    msrMode,
    viewerLeftIsPatientRight,
  });
  const warnings = [...planes.warnings];
  if (!calibrated) {
    warnings.push(
      "Radiograph is uncalibrated; angles, ratios, and asymmetry % are exact while linear distances remain in px and areas in px².",
    );
  }

  let landmarkCount = 0;
  for (const id of LANDMARK_IDS) {
    if (getPoint(landmarks, id)) landmarkCount++;
  }

  const measures = [];

  // 1. Grummons Paired Triangles (1987)
  const triangles = [];
  const trianglesById = {};
  for (const spec of TRIANGLE_SPECS) {
    const apex = getPoint(landmarks, spec.apexId);
    const ptR = getPoint(landmarks, spec.rightId);
    const ptL = getPoint(landmarks, spec.leftId);

    if (!apex || !ptR || !ptL || !planes.msr) {
      const missing = {
        id: spec.id,
        label: spec.label,
        apexId: spec.apexId,
        rightId: spec.rightId,
        leftId: spec.leftId,
        citation: spec.citation,
        linearUnit,
        areaUnit,
        status: "missing-landmarks",
        legRight: null,
        legLeft: null,
        legRightPx: null,
        legLeftPx: null,
        legDiff: null,
        legDiffPx: null,
        legAsymmetryPct: null,
        asymmetryIndexPct: null,
        perpRight: null,
        perpLeft: null,
        perpRightPx: null,
        perpLeftPx: null,
        perpDiff: null,
        perpDiffPx: null,
        perpAsymmetryPct: null,
        zRight: null,
        zLeft: null,
        zRightPx: null,
        zLeftPx: null,
        deltaZ: null,
        deltaZPx: null,
        area: null,
        areaPx2: null,
      };
      triangles.push(missing);
      trianglesById[spec.id] = missing;
      continue;
    }

    const legRightPx = dist2d(apex, ptR);
    const legLeftPx = dist2d(apex, ptL);
    const legDiffPx = legRightPx - legLeftPx;
    const legAsymmetryPct = grummonsAsymmetryPercent(legRightPx, legLeftPx);

    const projR = projectToMsr(ptR, planes.msr);
    const projL = projectToMsr(ptL, planes.msr);
    const perpRightPx = projR.perpDistPx;
    const perpLeftPx = projL.perpDistPx;
    const perpDiffPx = perpRightPx - perpLeftPx;
    const perpAsymmetryPct = grummonsAsymmetryPercent(perpRightPx, perpLeftPx);

    const zRightPx = projR.alongMsrPx;
    const zLeftPx = projL.alongMsrPx;
    const deltaZPx = zRightPx - zLeftPx; // Δz = zR − zL (+ = Patient Left higher)

    const areaPx2 = polygonArea([apex, ptR, ptL]);

    const legRight = toLinear(legRightPx, cal).value;
    const legLeft = toLinear(legLeftPx, cal).value;
    const legDiff = toLinear(legDiffPx, cal).value;
    const perpRight = toLinear(perpRightPx, cal).value;
    const perpLeft = toLinear(perpLeftPx, cal).value;
    const perpDiff = toLinear(perpDiffPx, cal).value;
    const zRight = toLinear(zRightPx, cal).value;
    const zLeft = toLinear(zLeftPx, cal).value;
    const deltaZ = toLinear(deltaZPx, cal).value;
    const area = toArea(areaPx2, cal).value;

    const tri = {
      id: spec.id,
      label: spec.label,
      apexId: spec.apexId,
      rightId: spec.rightId,
      leftId: spec.leftId,
      citation: spec.citation,
      linearUnit,
      areaUnit,
      status: linearStatus,
      legRight,
      legLeft,
      legRightPx,
      legLeftPx,
      legDiff,
      legDiffPx,
      legAsymmetryPct,
      asymmetryIndexPct: legAsymmetryPct,
      perpRight,
      perpLeft,
      perpRightPx,
      perpLeftPx,
      perpDiff,
      perpDiffPx,
      perpAsymmetryPct,
      zRight,
      zLeft,
      zRightPx,
      zLeftPx,
      deltaZ,
      deltaZPx,
      area,
      areaPx2,
    };
    triangles.push(tri);
    trianglesById[spec.id] = tri;

    measures.push(
      {
        id: `triangle_${spec.id}_leg_right`,
        label: `${spec.label} — Right leg (${spec.apexId}–${spec.rightId})`,
        group: "Grummons Triangles",
        value: legRight,
        unit: linearUnit,
        valuePx: legRightPx,
        status: linearStatus,
        note: "",
        citation: spec.citation,
      },
      {
        id: `triangle_${spec.id}_leg_left`,
        label: `${spec.label} — Left leg (${spec.apexId}–${spec.leftId})`,
        group: "Grummons Triangles",
        value: legLeft,
        unit: linearUnit,
        valuePx: legLeftPx,
        status: linearStatus,
        note: "",
        citation: spec.citation,
      },
      {
        id: `triangle_${spec.id}_asymmetry`,
        label: `${spec.label} — Leg asymmetry index`,
        group: "Grummons Triangles",
        value: legAsymmetryPct,
        unit: "%",
        valuePx: null,
        status: "measured",
        note: "|R - L| / ((R + L)/2) * 100%",
        citation: spec.citation,
      },
      {
        id: `triangle_${spec.id}_perp_right`,
        label: `${spec.label} — Right distance to MSR (dR)`,
        group: "Grummons Triangles",
        value: perpRight,
        unit: linearUnit,
        valuePx: perpRightPx,
        status: linearStatus,
        note: "",
        citation: spec.citation,
      },
      {
        id: `triangle_${spec.id}_perp_left`,
        label: `${spec.label} — Left distance to MSR (dL)`,
        group: "Grummons Triangles",
        value: perpLeft,
        unit: linearUnit,
        valuePx: perpLeftPx,
        status: linearStatus,
        note: "",
        citation: spec.citation,
      },
      {
        id: `triangle_${spec.id}_perp_asymmetry`,
        label: `${spec.label} — MSR distance asymmetry index`,
        group: "Grummons Triangles",
        value: perpAsymmetryPct,
        unit: "%",
        valuePx: null,
        status: "measured",
        note: "|dR - dL| / ((dR + dL)/2) * 100%",
        citation: spec.citation,
      },
      {
        id: `triangle_${spec.id}_delta_z`,
        label: `${spec.label} — Vertical level offset (Δz = zR − zL)`,
        group: "Grummons Triangles",
        value: deltaZ,
        unit: linearUnit,
        valuePx: deltaZPx,
        status: linearStatus,
        note: "+ = Patient Left superior",
        citation: spec.citation,
      },
      {
        id: `triangle_${spec.id}_area`,
        label: `${spec.label} — Triangle area`,
        group: "Grummons Triangles",
        value: area,
        unit: areaUnit,
        valuePx: areaPx2,
        status: linearStatus,
        note: "",
        citation: spec.citation,
      },
    );
  }

  // 2. Horizontal Plane Cants (signed degrees relative to Z-plane, + = Patient Left higher)
  const cants = [];
  const cantsById = {};
  for (const spec of CANT_SPECS) {
    const ptR = getPoint(landmarks, spec.rightId);
    const ptL = getPoint(landmarks, spec.leftId);
    let angleDeg = null;
    let status = "missing-landmarks";
    if (ptR && ptL && planes.zPlane) {
      const vec = sub2d(ptL, ptR);
      const dLat = dot2d(vec, planes.zPlane.eLeft);
      const dSup = -dot2d(vec, planes.zPlane.eInf);
      if (Math.hypot(dLat, dSup) > 1e-9) {
        angleDeg = (Math.atan2(dSup, dLat) * 180) / Math.PI;
        status = "measured";
      }
    }
    const cant = {
      id: spec.id,
      label: spec.label,
      rightId: spec.rightId,
      leftId: spec.leftId,
      angleDeg,
      unit: "deg",
      higherSide: cantDirectionLabel(angleDeg),
      status,
      citation: spec.citation,
    };
    cants.push(cant);
    cantsById[spec.id] = cant;

    measures.push({
      id: spec.id,
      label: spec.label,
      group: "Horizontal Plane Cants",
      value: angleDeg,
      unit: "deg",
      valuePx: null,
      status,
      note: `${cant.higherSide} (+ = Patient Left higher)`,
      citation: spec.citation,
    });
  }

  // 3. Midline Linear Deviations from MSR (+ = Patient Left, - = Patient Right)
  const midline = [];
  const midlineById = {};
  for (const spec of MIDLINE_SPECS) {
    const pt = getPoint(landmarks, spec.landmarkId);
    let valuePx = null;
    let value = null;
    let status = "missing-landmarks";
    let foot = null;
    if (pt && planes.msr) {
      const proj = projectToMsr(pt, planes.msr);
      valuePx = proj.signedLateralPx;
      value = toLinear(valuePx, cal).value;
      foot = proj.foot;
      status = linearStatus;
    }
    const entry = {
      id: spec.id,
      landmarkId: spec.landmarkId,
      label: spec.label,
      value,
      valuePx,
      unit: linearUnit,
      direction: directionLabel(value, calibrated),
      foot,
      status,
      citation: spec.citation,
    };
    midline.push(entry);
    midlineById[spec.landmarkId] = entry;

    measures.push({
      id: spec.id,
      label: spec.label,
      group: "Midline Deviations (MSR)",
      value,
      unit: linearUnit,
      valuePx,
      status,
      note: `${entry.direction} (+ = Patient Left, - = Patient Right)`,
      citation: spec.citation,
    });
  }

  // 4. Ricketts Frontal Transverse Widths & Maxillomandibular Relation (1978, 1981)
  const ricketts = [];
  const rickettsById = {};

  function addRickettsMeasure(entry) {
    ricketts.push(entry);
    rickettsById[entry.id] = entry;
    measures.push({
      id: entry.id,
      label: entry.label,
      group: "Ricketts Frontal Widths",
      value: entry.value,
      unit: entry.unit,
      valuePx: entry.valuePx,
      status: entry.status,
      note: entry.note || "",
      citation: entry.citation,
    });
  }

  function addPairWidth(id, label, idA, idB, note = "") {
    const a = getPoint(landmarks, idA);
    const b = getPoint(landmarks, idB);
    if (!a || !b) {
      addRickettsMeasure({
        id,
        label,
        points: [idA, idB],
        value: null,
        valuePx: null,
        unit: linearUnit,
        status: "missing-landmarks",
        note,
        citation: RICKETTS_CITATION,
      });
      return null;
    }
    const px = dist2d(a, b);
    const conv = toLinear(px, cal);
    addRickettsMeasure({
      id,
      label,
      points: [idA, idB],
      value: conv.value,
      valuePx: px,
      unit: conv.unit,
      status: linearStatus,
      note,
      citation: RICKETTS_CITATION,
    });
    return { value: conv.value, valuePx: px };
  }

  addPairWidth("facial_width", "Facial width (ZA_R–ZA_L)", "ZA_R", "ZA_L");
  const maxWidth = addPairWidth("maxillary_width", "Maxillary / Jugal width (JR–JL)", "JR", "JL");
  const mandWidth = addPairWidth(
    "mandibular_width",
    "Mandibular / Antegonial width (AgR–AgL)",
    "AgR",
    "AgL",
  );
  addPairWidth(
    "maxillary_intermolar",
    "Maxillary intermolar width (UMR–UML)",
    "UMR",
    "UML",
  );
  addPairWidth(
    "mandibular_intermolar",
    "Mandibular intermolar width (LMR–LML)",
    "LMR",
    "LML",
  );

  // Maxillomandibular differential: (Ag–Ag) − (J–J)
  if (maxWidth && mandWidth) {
    const diffPx = mandWidth.valuePx - maxWidth.valuePx;
    const diffConv = toLinear(diffPx, cal);
    addRickettsMeasure({
      id: "maxillomandibular_diff",
      label: "Maxillomandibular width differential (Ag–Ag − J–J)",
      points: ["AgR", "AgL", "JR", "JL"],
      value: diffConv.value,
      valuePx: diffPx,
      unit: diffConv.unit,
      status: linearStatus,
      note: "Mandibular width minus maxillary width",
      citation: RICKETTS_CITATION,
    });
  } else {
    addRickettsMeasure({
      id: "maxillomandibular_diff",
      label: "Maxillomandibular width differential (Ag–Ag − J–J)",
      points: ["AgR", "AgL", "JR", "JL"],
      value: null,
      valuePx: null,
      unit: linearUnit,
      status: "missing-landmarks",
      note: "Mandibular width minus maxillary width",
      citation: RICKETTS_CITATION,
    });
  }

  // J–J / Ag–Ag ratio (%) — dimensionless, always exact even when uncalibrated
  if (maxWidth && mandWidth && mandWidth.valuePx > 1e-9) {
    addRickettsMeasure({
      id: "jj_ag_ratio",
      label: "Maxillary-to-mandibular width ratio (J–J / Ag–Ag)",
      points: ["JR", "JL", "AgR", "AgL"],
      value: (100 * maxWidth.valuePx) / mandWidth.valuePx,
      valuePx: null,
      unit: "%",
      status: "measured",
      note: "Dimensionless transverse proportion",
      citation: RICKETTS_CITATION,
    });
  } else {
    addRickettsMeasure({
      id: "jj_ag_ratio",
      label: "Maxillary-to-mandibular width ratio (J–J / Ag–Ag)",
      points: ["JR", "JL", "AgR", "AgL"],
      value: null,
      valuePx: null,
      unit: "%",
      status: "missing-landmarks",
      note: "Dimensionless transverse proportion",
      citation: RICKETTS_CITATION,
    });
  }

  // Ricketts Frontal Maxillomandibular Width:
  // JR perpendicular to line ZR–AgR (Right) and JL perpendicular to line ZL–AgL (Left).
  // Signed so medial (inward toward facial midline) is positive and lateral is negative,
  // invariant under horizontal mirroring when viewerLeftIsPatientRight flips.
  const orientSign = viewerLeftIsPatientRight ? 1 : -1;
  function addRickettsFrontolateral(id, label, jId, zId, agId, side) {
    const jPt = getPoint(landmarks, jId);
    const zPt = getPoint(landmarks, zId);
    const agPt = getPoint(landmarks, agId);
    const proj = jPt && zPt && agPt ? projectPointOnLine(jPt, zPt, agPt) : null;
    if (!proj) {
      addRickettsMeasure({
        id,
        label,
        points: [jId, zId, agId],
        value: null,
        valuePx: null,
        unit: linearUnit,
        status: "missing-landmarks",
        note: RICKETTS_MMW_NOTE,
        citation: RICKETTS_CITATION,
      });
      return;
    }
    const sideDir = side === "right" ? -1 : 1;
    const signedPx = sideDir * orientSign * proj.signedDistance;
    const conv = toLinear(signedPx, cal);
    addRickettsMeasure({
      id,
      label,
      points: [jId, zId, agId],
      value: conv.value,
      valuePx: signedPx,
      unit: conv.unit,
      status: linearStatus,
      note: RICKETTS_MMW_NOTE,
      citation: RICKETTS_CITATION,
    });
  }

  addRickettsFrontolateral(
    "ricketts_mmw_right",
    "Ricketts Frontal Maxillomandibular Width — Right (JR to ZR–AgR)",
    "JR",
    "ZR",
    "AgR",
    "right",
  );
  addRickettsFrontolateral(
    "ricketts_mmw_left",
    "Ricketts Frontal Maxillomandibular Width — Left (JL to ZL–AgL)",
    "JL",
    "ZL",
    "AgL",
    "left",
  );

  const validAsymmetries = triangles
    .map((t) => t.asymmetryIndexPct)
    .filter((v) => Number.isFinite(v));
  const maxTriangleAsymmetryPct = validAsymmetries.length
    ? Math.max(...validAsymmetries)
    : null;

  const meEntry = midlineById.Me;
  const summary = {
    mentonDeviation: meEntry?.value ?? null,
    mentonDeviationPx: meEntry?.valuePx ?? null,
    mentonUnit: linearUnit,
    mentonDirection: meEntry?.direction ?? "—",
    occlusalCantDeg: cantsById.occlusal_cant?.angleDeg ?? null,
    mandibularCantDeg: cantsById.mandibular_cant?.angleDeg ?? null,
    maxillaryWidth: rickettsById.maxillary_width?.value ?? null,
    mandibularWidth: rickettsById.mandibular_width?.value ?? null,
    jjAgRatioPct: rickettsById.jj_ag_ratio?.value ?? null,
    maxTriangleAsymmetryPct,
  };

  return {
    app: APP.id,
    version: APP.version,
    disclaimer: APP.disclaimer,
    msrMode,
    viewerLeftIsPatientRight,
    calibrated,
    calibration: cal,
    linearUnit,
    areaUnit,
    landmarkCount,
    totalLandmarks: LANDMARK_IDS.length,
    planes,
    triangles,
    trianglesById,
    cants,
    cantsById,
    midline,
    midlineById,
    ricketts,
    rickettsById,
    measures,
    summary,
    warnings,
  };
}

// Landmark display list for createRadiographViewer()
const GROUP_COLORS = Object.freeze({
  Midline: "#f59e0b",
  "Orbital / Z-plane": "#38bdf8",
  "Cranial / Facial": "#a78bfa",
  Condylar: "#2dd4bf",
  Maxilla: "#22c55e",
  Dental: "#fb7185",
  Mandible: "#f97316",
});

export function viewerLandmarksList(
  landmarks,
  { rulerP1 = null, rulerP2 = null, showRuler = false } = {},
) {
  const list = [];
  for (const def of LANDMARK_DEFS) {
    const pt = getPoint(landmarks, def.id);
    if (!pt) continue;
    list.push({
      id: def.id,
      x: pt.x,
      y: pt.y,
      label: def.id,
      color: GROUP_COLORS[def.group] || "#22c55e",
    });
  }
  if (showRuler || rulerP1) {
    if (rulerP1) {
      list.push({ id: "R1", x: rulerP1.x, y: rulerP1.y, label: "R1", color: "#eab308" });
    }
    if (rulerP2) {
      list.push({ id: "R2", x: rulerP2.x, y: rulerP2.y, label: "R2", color: "#eab308" });
    }
  }
  return list;
}

// Vector overlays for createRadiographViewer() and full-res annotated PNG export.
export function buildPaCephOverlays(
  landmarks,
  {
    msrMode = "grummons-z-perp",
    viewerLeftIsPatientRight = true,
    showTriangles = true,
    width = 640,
    height = 720,
    rulerP1 = null,
    rulerP2 = null,
    knownMm = 0,
  } = {},
) {
  const overlays = [];
  const planes = computeReferencePlanes(landmarks, {
    msrMode,
    viewerLeftIsPatientRight,
  });

  // Patient R / L orientation badges at top corners of radiograph
  overlays.push(
    {
      type: "label",
      point: { x: 14, y: 26 },
      text: viewerLeftIsPatientRight ? "Patient R" : "Patient L",
      color: "#38bdf8",
    },
    {
      type: "label",
      point: { x: Math.max(20, width - 86), y: 26 },
      text: viewerLeftIsPatientRight ? "Patient L" : "Patient R",
      color: "#38bdf8",
    },
  );

  // Z-plane horizontal reference (ZR–ZL)
  if (planes.zPlane) {
    const { zr, zl, eLeft } = planes.zPlane;
    const pad = 28;
    overlays.push({
      type: "segment",
      a: { x: zr.x - eLeft.x * pad, y: zr.y - eLeft.y * pad },
      b: { x: zl.x + eLeft.x * pad, y: zl.y + eLeft.y * pad },
      color: "#38bdf8",
      width: 2.0,
      label: "Z-plane",
      labelT: 0.24,
    });
  }

  // Midsagittal Reference Plane (MSR) extending across radiograph height
  if (planes.msr) {
    const { origin, axis } = planes.msr;
    const spanUp = Math.max(40, origin.y - 24);
    const spanDown = Math.max(40, height - origin.y - 24);
    overlays.push({
      type: "segment",
      a: { x: origin.x - axis.x * spanUp, y: origin.y - axis.y * spanUp },
      b: { x: origin.x + axis.x * spanDown, y: origin.y + axis.y * spanDown },
      color: "#f59e0b",
      width: 2.0,
      dash: [7, 5],
      label: msrMode === "cg-ans" ? "MSR (Cg–ANS)" : "MSR (⊥Z)",
      labelT: 0.16,
    });
  }

  if (showTriangles) {
    // Grummons Paired Triangles (1987)
    const triColors = {
      condylar: "#2dd4bf",
      jugal: "#22c55e",
      antegonial: "#a78bfa",
      mandibular: "#f97316",
    };
    for (const spec of TRIANGLE_SPECS) {
      const apex = getPoint(landmarks, spec.apexId);
      const ptR = getPoint(landmarks, spec.rightId);
      const ptL = getPoint(landmarks, spec.leftId);
      if (!apex || !ptR || !ptL) continue;
      overlays.push({
        type: "polyline",
        points: [apex, ptR, ptL],
        closed: true,
        color: triColors[spec.id] || "#22c55e",
        width: 1.5,
        fillAlpha: 0.08,
      });
    }

    // Horizontal plane cant lines
    const cantColors = {
      condylar_cant: "#2dd4bf",
      maxillary_cant: "#22c55e",
      occlusal_cant: "#fb7185",
      mandibular_cant: "#f97316",
    };
    for (const spec of CANT_SPECS) {
      const ptR = getPoint(landmarks, spec.rightId);
      const ptL = getPoint(landmarks, spec.leftId);
      if (!ptR || !ptL) continue;
      overlays.push({
        type: "segment",
        a: ptR,
        b: ptL,
        color: cantColors[spec.id] || "#fb7185",
        width: 1.75,
        dash: spec.id === "occlusal_cant" ? [4, 3] : null,
      });
    }

    // Ricketts frontolateral facial lines (ZR–AgR and ZL–AgL)
    const zr = getPoint(landmarks, "ZR");
    const zl = getPoint(landmarks, "ZL");
    const agR = getPoint(landmarks, "AgR");
    const agL = getPoint(landmarks, "AgL");
    if (zr && agR) {
      overlays.push({
        type: "segment",
        a: zr,
        b: agR,
        color: "#94a3b8",
        width: 1.25,
        dash: [3, 4],
      });
    }
    if (zl && agL) {
      overlays.push({
        type: "segment",
        a: zl,
        b: agL,
        color: "#94a3b8",
        width: 1.25,
        dash: [3, 4],
      });
    }

    // Midline deviation drop segments to MSR
    if (planes.msr) {
      for (const spec of MIDLINE_SPECS) {
        const pt = getPoint(landmarks, spec.landmarkId);
        if (!pt) continue;
        const proj = projectToMsr(pt, planes.msr);
        if (proj && proj.perpDistPx >= 0.5) {
          overlays.push({
            type: "segment",
            a: pt,
            b: proj.foot,
            color: "#ef4444",
            width: 2.0,
          });
        }
      }
    }
  }

  // 2-point calibration ruler
  if (rulerP1 && rulerP2) {
    const px = dist2d(rulerP1, rulerP2);
    const label =
      Number.isFinite(knownMm) && knownMm > 0
        ? `${knownMm} mm (${px.toFixed(1)} px)`
        : `${px.toFixed(1)} px`;
    overlays.push({
      type: "segment",
      a: rulerP1,
      b: rulerP2,
      color: "#eab308",
      width: 2.25,
      label,
    });
  }

  return overlays;
}
