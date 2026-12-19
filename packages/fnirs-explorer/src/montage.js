// 2D scalp montage projection from 3D SNIRF optodes and cranial landmarks (LPA, RPA, NASION).
// Uses an orthonormal RAS head frame (+x right, +y anterior, +z superior) with azimuthal equidistant
// projection (matching eeg-explorer: top-down nose up, left on left) and falls back cleanly to a
// labelled 2D probe layout when fiducial landmarks are absent or degenerate.

const MAX_THETA_RAD = (120 * Math.PI) / 180;

function sub(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function dot(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross(a, b) {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function norm(a) {
  return Math.hypot(a[0], a[1], a[2]);
}

function normalize(a) {
  const n = norm(a);
  return n > 1e-12 ? [a[0] / n, a[1] / n, a[2] / n] : null;
}

function findLandmark(landmarks, patterns) {
  for (const lm of landmarks) {
    const label = (lm.label || "").trim().toUpperCase();
    if (patterns.some((p) => label === p)) return lm.pos;
  }
  return null;
}

function buildHeadFrame(landmarks) {
  const lpa = findLandmark(landmarks, ["LPA", "AL", "L_EAR", "LEFT_EAR", "T9"]);
  const rpa = findLandmark(landmarks, ["RPA", "AR", "R_EAR", "RIGHT_EAR", "T10"]);
  const nas = findLandmark(landmarks, ["NASION", "NAS", "NZ", "N"]);
  if (!lpa || !rpa || !nas) return null;

  const origin = [0.5 * (lpa[0] + rpa[0]), 0.5 * (lpa[1] + rpa[1]), 0.5 * (lpa[2] + rpa[2])];
  const xAxis = normalize(sub(rpa, lpa));
  if (!xAxis) return null;

  const vNas = sub(nas, origin);
  // Gram-Schmidt orthogonalization of anterior axis against xAxis
  const proj = dot(vNas, xAxis);
  const yRaw = [vNas[0] - proj * xAxis[0], vNas[1] - proj * xAxis[1], vNas[2] - proj * xAxis[2]];
  const yAxis = normalize(yRaw);
  if (!yAxis) return null;

  const zAxis = normalize(cross(xAxis, yAxis));
  if (!zAxis) return null;

  // Reject nearly collinear fiducials
  const earSpan = norm(sub(rpa, lpa));
  const nasSpan = norm(yRaw);
  if (earSpan < 1e-4 || nasSpan < 1e-4) return null;

  return { origin, xAxis, yAxis, zAxis };
}

function projectPointHead(pos, frame, sphereCenter) {
  const rel = sub(pos, frame.origin);
  const hx = dot(rel, frame.xAxis) - sphereCenter[0];
  const hy = dot(rel, frame.yAxis) - sphereCenter[1];
  const hz = dot(rel, frame.zAxis) - sphereCenter[2];
  const r3 = Math.hypot(hx, hy, hz);
  if (r3 < 1e-12) return [0, 0];
  const uz = Math.max(-1, Math.min(1, hz / r3));
  const theta = Math.acos(uz);
  const rho = Math.min(1, theta / MAX_THETA_RAD);
  const horiz = Math.hypot(hx, hy);
  if (horiz < 1e-12) return [0, 0];
  return [(rho * hx) / horiz, (rho * hy) / horiz];
}

export function projectMontage2D({ sources, detectors, pairs, landmarks = [], is3D = true }) {
  const frame = is3D ? buildHeadFrame(landmarks) : null;

  if (frame) {
    // Use the LPA-RPA-NASION head-frame origin (z = 0) so temporal optodes stay within the head outline
    // matching MNE-Python's standard Neuromag head coordinate azimuthal projection.
    const sphereCenter = [0, 0, 0];

    return {
      mode: "scalp-head",
      headRadius: (92 * Math.PI) / 180 / MAX_THETA_RAD,
      sources: sources.map((s) => ({
        ...s,
        xy: projectPointHead(s.pos, frame, sphereCenter),
      })),
      detectors: detectors.map((d) => ({
        ...d,
        xy: projectPointHead(d.pos, frame, sphereCenter),
      })),
      pairs: pairs.map((p) => ({
        id: p.id,
        srcXy: projectPointHead(p.sourcePos, frame, sphereCenter),
        detXy: projectPointHead(p.detectorPos, frame, sphereCenter),
        midXy: projectPointHead(p.midpoint, frame, sphereCenter),
      })),
    };
  }

  // Fallback: normalized 2D probe layout (labelled honestly as probe-layout, not a registered head frame)
  const allPts = [...sources.map((s) => s.pos), ...detectors.map((d) => d.pos)];
  let cx = 0;
  let cy = 0;
  for (const p of allPts) {
    cx += p[0];
    cy += p[1];
  }
  cx /= Math.max(1, allPts.length);
  cy /= Math.max(1, allPts.length);

  let maxR = 1e-9;
  for (const p of allPts) {
    const r = Math.hypot(p[0] - cx, p[1] - cy);
    if (r > maxR) maxR = r;
  }
  const scale = 0.85 / maxR;
  const map2d = (p) => [(p[0] - cx) * scale, (p[1] - cy) * scale];

  return {
    mode: "probe-layout",
    headRadius: null,
    sources: sources.map((s) => ({ ...s, xy: map2d(s.pos) })),
    detectors: detectors.map((d) => ({ ...d, xy: map2d(d.pos) })),
    pairs: pairs.map((p) => ({
      id: p.id,
      srcXy: map2d(p.sourcePos),
      detXy: map2d(p.detectorPos),
      midXy: map2d(p.midpoint),
    })),
  };
}
