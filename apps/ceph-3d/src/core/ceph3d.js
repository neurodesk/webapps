// Pure 3D CBCT cephalometry engine (Swennen et al. 2006 anatomical reference system):
// - Constructs an orthonormal right-handed 3D anatomical frame [eRight, eAnterior, eSuperior]
//   from bilateral Porion/Orbitale (Frankfort Horizontal) and S-N (Midsagittal Plane)
// - Strictly invariant to arbitrary 3D rigid rotations and translations of the CBCT scan
// - Computes sagittal angles (SNA, SNB, ANB, FMA), bilateral 3D linear lengths & asymmetry %,
//   signed midline deviations (Me, B, Pg, U1), and occlusal/gonial roll-pitch-yaw cants
// - Strict provenance gating: missing landmarks produce null ("Not measured")
//
// Pure DOM-free module; runs identically in Node tests and browsers.

import {
  asymmetryIndexPercent,
  buildCsv,
  buildProvenanceReport,
  DENTAL_DISCLAIMER,
} from "@neurodesk/dental-core";
import { APP } from "../config.js";

const RAD_TO_DEG = 180 / Math.PI;

function sub(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}
function mid(a, b) {
  return [0.5 * (a[0] + b[0]), 0.5 * (a[1] + b[1]), 0.5 * (a[2] + b[2])];
}
function dot(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}
function cross(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}
function len(v) {
  return Math.hypot(v[0], v[1], v[2]);
}
function norm(v) {
  const l = len(v);
  return l > 1e-12 ? [v[0] / l, v[1] / l, v[2] / l] : null;
}
function dist(a, b) {
  return len(sub(a, b));
}
function isPoint3(p) {
  return Array.isArray(p) && p.length === 3 && p.every((v) => Number.isFinite(v));
}

/**
 * Construct Swennen (2006) 3D anatomical reference frame from landmarks:
 * - Origin: Sella (S) or Nasion (N)
 * - eSuperior: unit normal to Frankfort Horizontal (PoR, PoL, OrMid), oriented superiorly
 * - eAnterior: S -> N projected onto Frankfort Horizontal (perpendicular to eSuperior)
 * - eRight: eAnterior x eSuperior (oriented toward PoR - PoL, strictly right-handed det = +1)
 */
export function buildAnatomicalFrame3d(landmarks) {
  const { S, N, PoR, PoL, OrR, OrL } = landmarks || {};
  if (!isPoint3(S) || !isPoint3(N) || !isPoint3(PoR) || !isPoint3(PoL)) {
    return null;
  }
  const hasOrR = isPoint3(OrR);
  const hasOrL = isPoint3(OrL);
  if (!hasOrR && !hasOrL) return null;

  const poMid = mid(PoR, PoL);
  const orMid = hasOrR && hasOrL ? mid(OrR, OrL) : (hasOrR ? OrR : OrL);

  const vPoL2R = sub(PoR, PoL); // points Patient Right
  const vPost2Ant = sub(orMid, poMid); // points Anterior along FH
  // In right-handed frame: Right x Anterior = Superior (+Z)!
  let eSuperior = norm(cross(vPoL2R, vPost2Ant));
  if (!eSuperior) return null;

  // Ensure superior axis points toward Nasion relative to Orbitale/Porion or Menton
  const inferiorRef = isPoint3(landmarks.Me) ? landmarks.Me : (isPoint3(landmarks.A) ? landmarks.A : orMid);
  if (dot(eSuperior, sub(N, inferiorRef)) < 0) {
    eSuperior = [-eSuperior[0], -eSuperior[1], -eSuperior[2]];
  }

  // Project S -> N onto horizontal plane for exact anterior axis perpendicular to eSuperior
  const sn = sub(N, S);
  const snProj = sub(sn, [
    eSuperior[0] * dot(sn, eSuperior),
    eSuperior[1] * dot(sn, eSuperior),
    eSuperior[2] * dot(sn, eSuperior),
  ]);
  const eAnterior = norm(snProj);
  if (!eAnterior) return null;

  // Right axis = eAnterior x eSuperior (strictly right-handed with superior pointing toward Nasion).
  // Check whether bilateral landmark pairs agree with right-handed eRight or are mirrored.
  const eRightRh = norm(cross(eAnterior, eSuperior));
  if (!eRightRh) return null;
  const porionOpposesRightHanded = dot(eRightRh, vPoL2R) < 0;

  let mirroredHandedness = false;
  let porionSwappedOnly = false;
  if (porionOpposesRightHanded) {
    const otherPairs = [
      [landmarks.OrR, landmarks.OrL],
      [landmarks.CoR, landmarks.CoL],
      [landmarks.GoR, landmarks.GoL],
      [landmarks.U6R, landmarks.U6L],
    ];
    let opposeCount = 0;
    let agreeCount = 0;
    for (const [rPt, lPt] of otherPairs) {
      if (!isPoint3(rPt) || !isPoint3(lPt)) continue;
      const d = dot(eRightRh, sub(rPt, lPt));
      if (d < -1e-3) opposeCount += 1;
      else if (d > 1e-3) agreeCount += 1;
    }
    if (opposeCount > agreeCount || (opposeCount === 0 && agreeCount === 0)) {
      mirroredHandedness = true;
    } else {
      porionSwappedOnly = true;
    }
  }

  // On a mirrored scan, use anatomical PoL->PoR lateral axis while keeping eSuperior pointing toward Nasion
  const eRight = mirroredHandedness ? [-eRightRh[0], -eRightRh[1], -eRightRh[2]] : eRightRh;

  return {
    origin: N,
    fhOrigin: poMid,
    orMid,
    eRight,
    eAnterior,
    eSuperior,
    mirroredHandedness,
    porionSwappedOnly,
    project: (pt) => {
      const d = sub(pt, N);
      return [dot(d, eRight), dot(d, eAnterior), dot(d, eSuperior)];
    },
  };
}

/**
 * Compute the 2D [col, row] line segment where a 3D plane (planeOrigin, planeNormal)
 * intersects an orthogonal MPR slice rectangle defined by its 4 world-space corners
 * in cyclic order: top-left (0,0), top-right (w-1,0), bottom-right (w-1,h-1), bottom-left (0,h-1).
 */
export function intersectPlaneWithSlice(planeOrigin, planeNormal, sliceCornersWorld, width, height) {
  if (!isPoint3(planeOrigin) || !isPoint3(planeNormal) || !Array.isArray(sliceCornersWorld) || sliceCornersWorld.length !== 4) {
    return null;
  }
  const coords = [
    [0, 0],
    [width - 1, 0],
    [width - 1, height - 1],
    [0, height - 1],
  ];
  const dists = sliceCornersWorld.map((c) => dot(sub(c, planeOrigin), planeNormal));
  const hits = [];
  const edges = [
    [0, 1],
    [1, 2],
    [2, 3],
    [3, 0],
  ];
  for (const [a, b] of edges) {
    const da = dists[a];
    const db = dists[b];
    if (Math.abs(da) < 1e-6 && Math.abs(db) < 1e-6) continue;
    if ((da <= 0 && db >= 0) || (da >= 0 && db <= 0)) {
      const denom = da - db;
      if (Math.abs(denom) < 1e-9) continue;
      const t = Math.max(0, Math.min(1, da / denom));
      const col = coords[a][0] + t * (coords[b][0] - coords[a][0]);
      const row = coords[a][1] + t * (coords[b][1] - coords[a][1]);
      const duplicate = hits.some((h) => Math.hypot(h[0] - col, h[1] - row) < 1e-3);
      if (!duplicate) hits.push([col, row]);
    }
  }
  if (hits.length < 2) return null;
  return [hits[0], hits[1]];
}

function sagittalProjectedAngleDeg(a, vertex, b, frame) {
  if (!frame || !isPoint3(a) || !isPoint3(vertex) || !isPoint3(b)) return null;
  const va = sub(a, vertex);
  const vb = sub(b, vertex);
  const u1 = [dot(va, frame.eAnterior), dot(va, frame.eSuperior)];
  const u2 = [dot(vb, frame.eAnterior), dot(vb, frame.eSuperior)];
  const l1 = Math.hypot(u1[0], u1[1]);
  const l2 = Math.hypot(u2[0], u2[1]);
  if (l1 < 1e-6 || l2 < 1e-6) return null;
  const c = Math.max(-1, Math.min(1, (u1[0] * u2[0] + u1[1] * u2[1]) / (l1 * l2)));
  return Number((Math.acos(c) * RAD_TO_DEG).toFixed(2));
}

function bilateralComparison(rA, rB, lA, lB) {
  if (!isPoint3(rA) || !isPoint3(rB) || !isPoint3(lA) || !isPoint3(lB)) {
    return { rightMm: null, leftMm: null, diffMm: null, asymmetryPct: null };
  }
  const rLen = dist(rA, rB);
  const lLen = dist(lA, lB);
  return {
    rightMm: Number(rLen.toFixed(2)),
    leftMm: Number(lLen.toFixed(2)),
    diffMm: Number((rLen - lLen).toFixed(2)),
    asymmetryPct: Number(Math.abs(asymmetryIndexPercent(rLen, lLen)).toFixed(2)),
  };
}

/**
 * Run complete 3D CBCT cephalometric analysis.
 */
export function computeCeph3dAnalysis({
  volumeMeta,
  landmarks = {},
  isVerifiedPhantom = false,
  landmarkSource = null,
  volumeWarnings = [],
}) {
  if (!volumeMeta || !Array.isArray(volumeMeta.dims)) {
    throw new Error("A decoded 3D CBCT volume is required.");
  }
  const frame = buildAnatomicalFrame3d(landmarks);

  // 1. Sagittal skeletal angles projected onto anatomical Midsagittal Plane (MSP)
  const snaDeg = sagittalProjectedAngleDeg(landmarks.S, landmarks.N, landmarks.A, frame);
  const snbDeg = sagittalProjectedAngleDeg(landmarks.S, landmarks.N, landmarks.B, frame);
  const anbDeg = snaDeg !== null && snbDeg !== null ? Number((snaDeg - snbDeg).toFixed(2)) : null;

  // Cranial base (S-N) inclination to Frankfort Horizontal
  let snFhDeg = null;
  if (frame && isPoint3(landmarks.S) && isPoint3(landmarks.N)) {
    const sn = sub(landmarks.N, landmarks.S);
    snFhDeg = Number((Math.atan2(dot(sn, frame.eSuperior), dot(sn, frame.eAnterior)) * RAD_TO_DEG).toFixed(2));
  }

  // Mandibular plane angle (GoMid-Me to Frankfort Horizontal, FMA)
  let fmaDeg = null;
  if (frame && isPoint3(landmarks.GoR) && isPoint3(landmarks.GoL) && isPoint3(landmarks.Me)) {
    const goMid = mid(landmarks.GoR, landmarks.GoL);
    const mp = sub(landmarks.Me, goMid);
    const mpAnt = dot(mp, frame.eAnterior);
    const mpSup = dot(mp, frame.eSuperior);
    if (Math.hypot(mpAnt, mpSup) >= 1e-3) {
      fmaDeg = Number((Math.atan2(-mpSup, mpAnt) * RAD_TO_DEG).toFixed(2));
    }
  }

  // 2. Bilateral 3D skeletal lengths & asymmetry
  const ramalHeight = bilateralComparison(landmarks.CoR, landmarks.GoR, landmarks.CoL, landmarks.GoL);
  const mandibularBody = bilateralComparison(landmarks.GoR, landmarks.Me, landmarks.GoL, landmarks.Me);
  const effectiveMandible = bilateralComparison(landmarks.CoR, landmarks.Pg, landmarks.CoL, landmarks.Pg);

  // Transverse 3D widths
  const bicondylarWidthMm = isPoint3(landmarks.CoR) && isPoint3(landmarks.CoL)
    ? Number(dist(landmarks.CoR, landmarks.CoL).toFixed(2))
    : null;
  const bigonialWidthMm = isPoint3(landmarks.GoR) && isPoint3(landmarks.GoL)
    ? Number(dist(landmarks.GoR, landmarks.GoL).toFixed(2))
    : null;
  const intermolarWidthMm = isPoint3(landmarks.U6R) && isPoint3(landmarks.U6L)
    ? Number(dist(landmarks.U6R, landmarks.U6L).toFixed(2))
    : null;

  // 3. Signed lateral deviations from Midsagittal Plane (+ = Right, - = Left)
  const mspDeviation = (pt) => (frame && isPoint3(pt) ? Number(frame.project(pt)[0].toFixed(2)) : null);
  const mentonDeviationMm = mspDeviation(landmarks.Me);
  const bPointDeviationMm = mspDeviation(landmarks.B);
  const pogonionDeviationMm = mspDeviation(landmarks.Pg);
  const dentalMidlineDeviationMm = mspDeviation(landmarks.U1);

  // 4. Roll / Pitch / Yaw cants relative to anatomical frame (null on degenerate/coincident landmarks)
  let occlusalRollCantDeg = null;
  let occlusalPitchDeg = null;
  if (frame && isPoint3(landmarks.U6R) && isPoint3(landmarks.U6L)) {
    const u6Vec = sub(landmarks.U6R, landmarks.U6L);
    const u6R = dot(u6Vec, frame.eRight);
    const u6S = dot(u6Vec, frame.eSuperior);
    if (Math.hypot(u6R, u6S) >= 1e-3) {
      occlusalRollCantDeg = Number((Math.atan2(u6S, u6R) * RAD_TO_DEG).toFixed(2));
    }
    if (isPoint3(landmarks.U1)) {
      const u6Mid = mid(landmarks.U6R, landmarks.U6L);
      const occAp = sub(landmarks.U1, u6Mid);
      const occA = dot(occAp, frame.eAnterior);
      const occS = dot(occAp, frame.eSuperior);
      if (Math.hypot(occA, occS) >= 1e-3) {
        occlusalPitchDeg = Number((Math.atan2(-occS, occA) * RAD_TO_DEG).toFixed(2));
      }
    }
  }

  let bigonialRollCantDeg = null;
  let bigonialYawDeg = null;
  if (frame && isPoint3(landmarks.GoR) && isPoint3(landmarks.GoL)) {
    const goVec = sub(landmarks.GoR, landmarks.GoL);
    const goR = dot(goVec, frame.eRight);
    const goS = dot(goVec, frame.eSuperior);
    const goA = dot(goVec, frame.eAnterior);
    if (Math.hypot(goR, goS) >= 1e-3) {
      bigonialRollCantDeg = Number((Math.atan2(goS, goR) * RAD_TO_DEG).toFixed(2));
    }
    if (Math.hypot(goR, goA) >= 1e-3) {
      bigonialYawDeg = Number((Math.atan2(goA, goR) * RAD_TO_DEG).toFixed(2));
    }
  }

  const placedCount = Object.values(landmarks).filter(isPoint3).length;
  const warnings = [...(Array.isArray(volumeWarnings) ? volumeWarnings : [])];
  if (!frame) {
    warnings.push("Place S, N, bilateral Porion (PoR/PoL), and at least one Orbitale (OrR/OrL) to establish the 3D anatomical reference frame.");
  } else if (frame.mirroredHandedness) {
    warnings.push("Mirrored coordinate handedness detected (bilateral landmarks oppose the right-handed RAS triad); sagittal superior axis kept toward Nasion and lateral measurements aligned to anatomical PoL→PoR.");
  } else if (frame.porionSwappedOnly) {
    warnings.push("PoR and PoL labels appear swapped relative to other bilateral landmarks; verify Porion placement.");
  }
  if (mentonDeviationMm !== null && Math.abs(mentonDeviationMm) >= 2.0) {
    warnings.push(
      `Menton lateral deviation (${mentonDeviationMm > 0 ? "+" : ""}${mentonDeviationMm} mm toward ${mentonDeviationMm > 0 ? "right" : "left"}) meets/exceeds 2.0 mm asymmetry threshold.`,
    );
  }
  if (ramalHeight.diffMm !== null && Math.abs(ramalHeight.diffMm) >= 2.5) {
    warnings.push(
      `Bilateral ramal height discrepancy of ${Math.abs(ramalHeight.diffMm).toFixed(2)} mm (R ${ramalHeight.rightMm} mm vs L ${ramalHeight.leftMm} mm).`,
    );
  }

  const resolvedSource = landmarkSource || (isVerifiedPhantom ? "example-reference" : "user-placed");
  if (resolvedSource === "example-estimated") {
    warnings.push("Starting landmark guides are pre-placed estimates for this example. Review each guide before interpreting measurements.");
  }
  const recordedLandmarks = {};
  for (const [k, v] of Object.entries(landmarks)) {
    if (isPoint3(v)) recordedLandmarks[k] = [v[0], v[1], v[2]];
  }

  return {
    app: APP.id,
    version: APP.version,
    disclaimer: DENTAL_DISCLAIMER,
    isVerifiedPhantom,
    provenanceStatus: {
      landmarkSource: resolvedSource,
      placedCount,
      frameEstablished: Boolean(frame),
    },
    landmarks: recordedLandmarks,
    volume: {
      dims: volumeMeta.dims,
      spacingMm: volumeMeta.spacing,
    },
    sagittal: { snaDeg, snbDeg, anbDeg, snFhDeg, fmaDeg },
    bilateral: { ramalHeight, mandibularBody, effectiveMandible },
    transverse: { bicondylarWidthMm, bigonialWidthMm, intermolarWidthMm },
    asymmetry: {
      mentonDeviationMm,
      bPointDeviationMm,
      pogonionDeviationMm,
      dentalMidlineDeviationMm,
    },
    cants: {
      occlusalRollCantDeg,
      occlusalPitchDeg,
      bigonialRollCantDeg,
      bigonialYawDeg,
    },
    warnings,
  };
}

export function buildCeph3dCsv(result) {
  const s = result.sagittal;
  const b = result.bilateral;
  const t = result.transverse;
  const a = result.asymmetry;
  const c = result.cants;
  return buildCsv(
    ["group", "id", "label", "value", "unit", "reference"],
    [
      ["sagittal", "sna_deg", "3D Sagittal SNA", s.snaDeg ?? "", "deg", "82 ± 2"],
      ["sagittal", "snb_deg", "3D Sagittal SNB", s.snbDeg ?? "", "deg", "80 ± 2"],
      ["sagittal", "anb_deg", "3D Sagittal ANB", s.anbDeg ?? "", "deg", "2 ± 2"],
      ["sagittal", "sn_fh_deg", "S-N to Frankfort Horizontal", s.snFhDeg ?? "", "deg", "7 ± 3"],
      ["sagittal", "fma_deg", "Mandibular plane to FH (FMA)", s.fmaDeg ?? "", "deg", "25 ± 4"],
      ["bilateral", "ramal_right_mm", "Right ramal height (CoR-GoR)", b.ramalHeight.rightMm ?? "", "mm", ""],
      ["bilateral", "ramal_left_mm", "Left ramal height (CoL-GoL)", b.ramalHeight.leftMm ?? "", "mm", ""],
      ["bilateral", "ramal_diff_mm", "Ramal height difference (R - L)", b.ramalHeight.diffMm ?? "", "mm", "|diff| < 2 mm"],
      ["bilateral", "body_right_mm", "Right mandibular body (GoR-Me)", b.mandibularBody.rightMm ?? "", "mm", ""],
      ["bilateral", "body_left_mm", "Left mandibular body (GoL-Me)", b.mandibularBody.leftMm ?? "", "mm", ""],
      ["bilateral", "effective_mandible_diff_mm", "Effective mandibular length diff (Co-Pg R-L)", b.effectiveMandible.diffMm ?? "", "mm", ""],
      ["transverse", "bicondylar_width_mm", "Bicondylar width (CoR-CoL)", t.bicondylarWidthMm ?? "", "mm", ""],
      ["transverse", "bigonial_width_mm", "Bigonial width (GoR-GoL)", t.bigonialWidthMm ?? "", "mm", ""],
      ["transverse", "intermolar_width_mm", "Maxillary intermolar width (U6R-U6L)", t.intermolarWidthMm ?? "", "mm", ""],
      ["asymmetry", "menton_deviation_mm", "Menton lateral deviation from MSP (+R / -L)", a.mentonDeviationMm ?? "", "mm", "|dev| < 2 mm"],
      ["asymmetry", "b_point_deviation_mm", "B-point lateral deviation from MSP", a.bPointDeviationMm ?? "", "mm", ""],
      ["asymmetry", "dental_midline_deviation_mm", "U1 dental midline deviation from MSP", a.dentalMidlineDeviationMm ?? "", "mm", ""],
      ["cants", "occlusal_roll_cant_deg", "Maxillary occlusal roll cant (U6R-U6L vs FH)", c.occlusalRollCantDeg ?? "", "deg", "0 ± 1"],
      ["cants", "occlusal_pitch_deg", "Maxillary occlusal plane pitch vs FH", c.occlusalPitchDeg ?? "", "deg", ""],
      ["cants", "bigonial_roll_cant_deg", "Bigonial roll cant (GoR-GoL vs FH)", c.bigonialRollCantDeg ?? "", "deg", "0 ± 1"],
      ["cants", "bigonial_yaw_deg", "Bigonial yaw angle", c.bigonialYawDeg ?? "", "deg", "0 ± 1"],
    ],
  );
}

export function buildCeph3dReportJson(result, inputs) {
  return buildProvenanceReport({
    app: APP.id,
    version: APP.version,
    inputs,
    results: result,
  });
}
