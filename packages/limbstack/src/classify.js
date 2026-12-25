import { worldZRange } from "./geometry.js";
import { inferBodyPartFromFilename, WORKSHOP_ALL_MUSCLE_CODES } from "./muscles.js";

/**
 * Discover and group multi-stack limb MRI inputs (FSE, dual-echo UTE, AP/PA DTI,
 * body masks, manual Slicer transforms, and optional muscle segmentations).
 *
 * Groups stacks strictly by NIfTI world Z-extent (not filename order), preserves
 * directory-qualified series stems to prevent collisions, supports both leg and arm
 * muscle codes, requires opposite PE directions for AP/PA pairing, requires distinct
 * echoes for UTE pairs, and matches Slicer transforms by stack hint before Z rank.
 */

export function normalizeStem(filename) {
  const base = String(filename).replace(/\\/g, "/").split("/").pop();
  return base.replace(/\.(nii\.gz|nii|bvals?|bvecs?|json|mat|tfm)$/i, "");
}

/**
 * Directory-qualified normalized stem (preserves folder prefix so `Leg1/dwi.nii.gz`
 * and `Leg2/dwi.nii.gz` never collide when pairing sidecars and gradients).
 */
export function normalizePathStem(filename) {
  const norm = String(filename).replace(/\\/g, "/").replace(/^\/+/, "");
  return norm.replace(/\.(nii\.gz|nii|bvals?|bvecs?|json|mat|tfm)$/i, "");
}

export function basenameOf(filename) {
  return String(filename).replace(/\\/g, "/").split("/").pop();
}

function isBinaryVolume(data) {
  let hasZero = false;
  let hasPositive = false;
  const step = Math.max(1, Math.floor(data.length / 20000));
  for (let i = 0; i < data.length; i += step) {
    const v = data[i];
    if (!Number.isFinite(v)) continue;
    if (v === 0) {
      hasZero = true;
    } else if (v === 1 || v === 255) {
      hasPositive = true;
    } else {
      return false;
    }
  }
  return hasZero && hasPositive;
}

function uniqueIntegerLabelCount(data) {
  const seen = new Set();
  const step = Math.max(1, Math.floor(data.length / 50000));
  for (let i = 0; i < data.length; i += step) {
    const v = data[i];
    if (!Number.isFinite(v)) return -1;
    if (Math.abs(v - Math.round(v)) > 1e-4) return -1;
    seen.add(Math.round(v));
    if (seen.size > 200) return -1;
  }
  return seen.size;
}

function extractStackHint(name) {
  const m = basenameOf(name).match(/(?:leg|arm|stack|mask|transform|slab)[_-]?(\d+)/i);
  return m ? Number(m[1]) : null;
}

function oppositePe(peA, peB) {
  if (!peA || !peB) return false;
  const pairs = { "j-": "j", j: "j-", "i-": "i", i: "i-", "k-": "k", k: "k-" };
  return pairs[peA] === peB;
}

function detectPePolarity(sidecar, name) {
  const pe = sidecar?.PhaseEncodingDirection;
  if (pe === "j-" || pe === "i-" || pe === "k-") return { polarity: "ap", peDirection: pe };
  if (pe === "j" || pe === "i" || pe === "k") return { polarity: "pa", peDirection: pe };
  if (/(?:^|[_-])AP(?:[_-]|$)/i.test(name) || /blip[_-]?down/i.test(name)) {
    return { polarity: "ap", peDirection: "j-" };
  }
  if (/(?:^|[_-])PA(?:[_-]|$)/i.test(name) || /blip[_-]?up/i.test(name)) {
    return { polarity: "pa", peDirection: "j" };
  }
  return { polarity: "single", peDirection: pe ?? null };
}

function detectUteEcho(sidecar, name) {
  const te = Number(sidecar?.EchoTime);
  const hasUteName = /(?:ute|tendon|_e[12](?:[_.]|$)|echo[_-]?[12])/i.test(name);
  const hasShortTe = Number.isFinite(te) && te > 0 && te <= 0.005;
  if (!hasUteName && !hasShortTe) return null;

  if (Number.isFinite(te) && te > 0) {
    return { echoTime: te, echoHint: te < 0.001 ? 1 : 2 };
  }
  const m = name.match(/(?:_e|echo[_-]?)([12])(?:[_.]|$)/i);
  if (m) return { echoTime: m[1] === "1" ? 0.00003 : 0.0022, echoHint: Number(m[1]) };
  return { echoTime: null, echoHint: null };
}

function detectNamedMuscleMask(name) {
  const stem = normalizeStem(name).toUpperCase();
  if (WORKSHOP_ALL_MUSCLE_CODES.includes(stem)) return stem;
  for (const code of WORKSHOP_ALL_MUSCLE_CODES) {
    if (new RegExp(`(?:^|[_-])${code}(?:[_-]|$)`).test(stem)) return code;
  }
  return null;
}

// Traces of the other side in a word: `R`, `Rt`, `RCalf`, `calfR` or `upright` beside a left marker
const OTHER_SIDE = { left: /^R|R(?:G?T|H)?$|RIGHT/, right: /^L|L(?:F?T|H)?$|LEFT/ };
// Common words that match these patterns but say nothing about a side
const NEUTRAL_WORDS = new Set([
  "LEG", "LEGS", "LIMB", "LOWER", "UPPER", "ANTERIOR", "POSTERIOR", "LATERAL", "MEDIAL", "LABEL", "LABELS", "LABELMAP",
  "ROI", "ROIS", "MANUAL", "FINAL", "ORIGINAL", "AXIAL", "CORONAL", "SAGITTAL", "REGISTERED", "RESAMPLED", "RESLICED",
  "RUN", "REC", "RES", "DIR", "MR", "CTRL", "CONTROL",
]);

/**
 * Side named in the file of a mask of muscle `code`: `left_GM`, `GM_R`, `GM-R` or BIDS `hemi-R`. The marker has to
 * be a field of its own, or belong to hemi, side or the code, and no other word may point to the other side. Null
 * when unsure, as in `sub-Right_GM`, `GM_R_1` or `right-handed_GM`: a wrong side is worse than none.
 */
function detectSide(name, code) {
  const stem = normalizeStem(name);
  const start = `(?:^|[\\s._]|(?:^|[\\s._-])(?:HEMI|SIDE|${code})-)`;
  const letter = `[LR](?=$|[\\s._]+(?![\\s._\\d-])|-${code}(?:[\\s._-]|$))`;
  const marker = stem.toUpperCase().match(new RegExp(`${start}((?:LEFT|RIGHT)(?![A-Z])|${letter})`))?.[1];
  if (!marker) return null;
  const side = marker[0] === "L" ? "left" : "right";
  const words = stem.replace(/([a-z])(?=[A-Z])/g, "$1 ").toUpperCase().match(/[A-Z]+/g);
  const unsure = words.some((word) =>
    word.includes("HAND") || (word !== code && !NEUTRAL_WORDS.has(word) && OTHER_SIDE[side].test(word)));
  return unsure ? null : side;
}

function stackContainsHint(stack, hint) {
  if (hint === null || hint === undefined) return false;
  const members = [stack.fse, stack.bodyMask, stack.ute.e1, stack.ute.e2, stack.dwi.ap, stack.dwi.pa].filter(Boolean);
  return members.some((m) => m.stackHint === hint);
}

/**
 * Classify parsed volumes and sidecars into a structured Study.
 */
export function classifyStudy(items, transforms = []) {
  const warnings = [];
  const fseList = [];
  const uteList = [];
  const dwiList = [];
  const bodyMasks = [];
  const muscleMasks = [];
  let labelMap = null;

  let detectedBodyPart = null;
  let detectedAcqMatrix = null;

  for (const item of items) {
    const base = basenameOf(item.name);
    const lower = base.toLowerCase();
    const vol = item.volume;
    const zRange = worldZRange(vol);
    const nt = vol.dims.length >= 4 ? vol.dims[3] : 1;

    if (!detectedBodyPart) {
      detectedBodyPart = inferBodyPartFromFilename(item.name);
    }

    const enriched = { ...item, base, zRange, stackHint: extractStackHint(base) };

    // Explicit segmentation role hint: keep every binary mask as a named ROI (leg, arm, or custom)
    if (item.roleHint === "segmentation" || item.roleHint === "muscle-mask") {
      const muscleCode = detectNamedMuscleMask(base);
      if (isBinaryVolume(vol.data)) {
        muscleMasks.push(muscleCode
          ? { ...enriched, muscleCode, side: detectSide(base, muscleCode) }
          : { ...enriched, muscleCode: normalizeStem(base) });
      } else {
        if (labelMap) {
          warnings.push(`Multiple multi-label segmentation files supplied; using ${base} instead of ${labelMap.base}.`);
        }
        labelMap = enriched;
      }
      continue;
    }

    // 4D DWI
    if (nt > 1 || item.bval || item.roleHint === "dwi") {
      const { polarity, peDirection } = detectPePolarity(item.sidecar, base);
      const readout = Number(item.sidecar?.TotalReadoutTime);
      dwiList.push({
        ...enriched,
        polarity,
        peDirection,
        totalReadoutTime: Number.isFinite(readout) && readout > 0 ? readout : null,
      });
      continue;
    }

    // Named individual muscle mask (leg or arm: GM, SOL, ECR, FCU, BR, ...)
    const muscleCode = detectNamedMuscleMask(base);
    if (muscleCode && isBinaryVolume(vol.data)) {
      muscleMasks.push({ ...enriched, muscleCode, side: detectSide(base, muscleCode) });
      continue;
    }

    // Multi-label segmentation volume
    const isSegName = /(?:label|seg|musclemap|muscles)/i.test(lower);
    if (isSegName) {
      const uniq = uniqueIntegerLabelCount(vol.data);
      if (uniq >= 2 && uniq <= 200) {
        if (labelMap) {
          warnings.push(`Multiple multi-label segmentation files supplied; using ${base} instead of ${labelMap.base}.`);
        }
        labelMap = enriched;
        continue;
      }
    }

    // Body mask
    if (item.roleHint === "mask" || /mask/i.test(lower) || isBinaryVolume(vol.data)) {
      bodyMasks.push(enriched);
      continue;
    }

    // Dual-echo UTE
    const uteInfo = detectUteEcho(item.sidecar, base);
    if (item.roleHint === "ute" || uteInfo) {
      uteList.push({ ...enriched, ...(uteInfo ?? { echoTime: null, echoHint: null }) });
      continue;
    }

    // Anatomical FSE / T1
    const acqPe = Number(item.sidecar?.AcquisitionMatrixPE);
    if (Number.isInteger(acqPe) && acqPe >= 32 && acqPe <= 1024 && !detectedAcqMatrix) {
      detectedAcqMatrix = acqPe;
    }
    fseList.push(enriched);
  }

  // Group into physical stacks by overlapping world Z center
  const allSlabItems = [
    ...fseList.map((x) => ({ kind: "fse", item: x })),
    ...dwiList.map((x) => ({ kind: "dwi", item: x })),
    ...uteList.map((x) => ({ kind: "ute", item: x })),
    ...bodyMasks.map((x) => ({ kind: "bodyMask", item: x })),
  ];

  const stacks = [];

  const findOrCreateStack = (zRange) => {
    const slabSpan = Math.max(10, zRange.maxEdgeZ - zRange.minEdgeZ);
    const tol = slabSpan * 0.35;
    let best = null;
    let bestDist = Infinity;
    for (const s of stacks) {
      const dist = Math.abs(s.zRange.centerZ - zRange.centerZ);
      if (dist <= tol && dist < bestDist) {
        best = s;
        bestDist = dist;
      }
    }
    if (best) return best;
    const created = {
      index: stacks.length + 1,
      zRange: { ...zRange },
      fse: null,
      ute: { e1: null, e2: null },
      dwi: { ap: null, pa: null },
      bodyMask: null,
      transform: null,
      extras: [],
    };
    stacks.push(created);
    return created;
  };

  for (const entry of allSlabItems) {
    const stack = findOrCreateStack(entry.item.zRange);
    if (entry.kind === "fse") {
      if (!stack.fse) stack.fse = entry.item;
      else {
        stack.extras.push(entry.item);
        warnings.push(`Duplicate FSE volume in stack (${entry.item.base}); keeping ${stack.fse.base}.`);
      }
    } else if (entry.kind === "bodyMask") {
      if (!stack.bodyMask) stack.bodyMask = entry.item;
      else {
        stack.extras.push(entry.item);
        warnings.push(`Duplicate body mask in stack (${entry.item.base}); keeping ${stack.bodyMask.base}.`);
      }
    } else if (entry.kind === "dwi") {
      const d = entry.item;
      if (d.polarity === "pa") {
        if (!stack.dwi.pa) stack.dwi.pa = d;
        else {
          stack.extras.push(d);
          warnings.push(`Duplicate PA DWI in stack (${d.base}); keeping ${stack.dwi.pa.base}.`);
        }
      } else if (d.polarity === "ap") {
        if (!stack.dwi.ap) stack.dwi.ap = d;
        else {
          stack.extras.push(d);
          warnings.push(`Duplicate AP DWI in stack (${d.base}); keeping ${stack.dwi.ap.base}.`);
        }
      } else if (!stack.dwi.ap) {
        stack.dwi.ap = d;
      } else if (!stack.dwi.pa && oppositePe(stack.dwi.ap.peDirection, d.peDirection)) {
        stack.dwi.pa = d;
      } else {
        stack.extras.push(d);
        warnings.push(
          `Additional DWI ${d.base} in stack does not have an opposite phase-encoding direction to ${stack.dwi.ap.base}; ignored for AP/PA pairing.`,
        );
      }
    } else if (entry.kind === "ute") {
      const u = entry.item;
      if (!stack.ute.e1) {
        stack.ute.e1 = u;
      } else if (!stack.ute.e2) {
        const sameEchoHint = u.echoHint && stack.ute.e1.echoHint && u.echoHint === stack.ute.e1.echoHint;
        const sameEchoTime =
          Number.isFinite(u.echoTime) && Number.isFinite(stack.ute.e1.echoTime) &&
          Math.abs(u.echoTime - stack.ute.e1.echoTime) < 1e-5;
        if (sameEchoHint || sameEchoTime) {
          stack.extras.push(u);
          warnings.push(`Duplicate UTE echo ${u.base} matches ${stack.ute.e1.base}; not paired as e1/e2.`);
        } else {
          stack.ute.e2 = u;
        }
      } else {
        stack.extras.push(u);
        warnings.push(`Extra UTE volume ${u.base} ignored (stack already has e1 and e2).`);
      }
    }
  }

  // Sort stacks superior (highest RAS Z) to inferior (lowest RAS Z)
  stacks.sort((a, b) => b.zRange.centerZ - a.zRange.centerZ);
  stacks.forEach((s, idx) => {
    s.index = idx + 1;
    if (s.ute.e1 && s.ute.e2) {
      const te1 = s.ute.e1.echoTime ?? (s.ute.e1.echoHint === 2 ? 2 : 1);
      const te2 = s.ute.e2.echoTime ?? (s.ute.e2.echoHint === 1 ? 1 : 2);
      if (te1 > te2) {
        const tmp = s.ute.e1;
        s.ute.e1 = s.ute.e2;
        s.ute.e2 = tmp;
      }
    }
  });

  // Attach manual 3D Slicer transforms: match stable filename stackHint first, then explicit stackIndex
  for (const tf of transforms) {
    const hint = tf.stackIndex ?? extractStackHint(tf.name);
    let target = hint !== null ? stacks.find((s) => stackContainsHint(s, hint)) : null;
    if (!target && tf.stackIndex !== undefined && tf.stackIndex !== null) {
      target = stacks.find((s) => s.index === tf.stackIndex) ?? null;
    }
    if (!target && hint !== null && stacks.every((s) => !stackContainsHint(s, s.index))) {
      target = stacks.find((s) => s.index === hint) ?? null;
    }
    if (target) {
      if (target.transform) {
        warnings.push(`Multiple transforms matched Stack ${target.index}; replacing ${target.transform.name} with ${tf.name}.`);
      }
      target.transform = tf;
    } else {
      warnings.push(`Transform ${tf.name} could not be matched to any stack.`);
    }
  }

  if (labelMap && muscleMasks.length > 0) {
    // The results come from the masks, so a label map shown or edited beside them would name other muscles
    warnings.push(`Separate muscle masks supplied; ${labelMap.base} is not used.`);
    labelMap = null;
  }

  const bodyPart = detectedBodyPart ?? "leg";
  const acqMatrixFromSidecar = detectedAcqMatrix !== null;
  const acqMatrix = detectedAcqMatrix ?? (bodyPart === "arm" ? 192 : 256);

  const counts = {
    stacks: stacks.length,
    fse: stacks.filter((s) => s.fse).length,
    utePairs: stacks.filter((s) => s.ute.e1 && s.ute.e2).length,
    dwiStacks: stacks.filter((s) => s.dwi.ap || s.dwi.pa).length,
    dwiPairs: stacks.filter((s) => s.dwi.ap && s.dwi.pa).length,
    bodyMasks: stacks.filter((s) => s.bodyMask).length,
    hasSegmentation: Boolean(labelMap || muscleMasks.length > 0),
    transforms: stacks.filter((s) => s.transform).length,
  };

  if (counts.fse === 0 && counts.utePairs === 0 && counts.dwiStacks === 0) {
    warnings.push("No processable FSE, dual-echo UTE, or DTI series were identified in the loaded files.");
  }

  return {
    bodyPart,
    acqMatrix,
    acqMatrixFromSidecar,
    stacks,
    segmentation: {
      labelMap,
      muscleMasks,
    },
    counts,
    warnings,
  };
}
