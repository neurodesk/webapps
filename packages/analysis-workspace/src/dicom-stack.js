import {
  createFloat32Nifti,
  decodeNiftiBuffer,
  extractNiftiHeader,
  readNiftiFrames,
} from "@neurodesk/webapp-components/file-io";
import { parseNiftiVolumeHeader } from "@neurodesk/webapp-components/file-io/nifti-volume";

const MAX_STACK_SAMPLES = 128 * 1024 * 1024;
const MAX_NIFTI_BYTES = 512 * 1024 * 1024;

export function niftiStem(name) {
  return String(name || "").replace(/\.(nii\.gz|nii|json)$/i, "");
}

async function parseSidecar(file) {
  if (!file) return null;
  if (typeof file.text !== "function") return file;
  try {
    const parsed = JSON.parse(await file.text());
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function classifyComponent(item) {
  const types = Array.isArray(item.sidecar?.ImageType) ? item.sidecar.ImageType.map((s) => String(s).toUpperCase()) : [];
  if (types.some((t) => t === "P" || t === "PHASE")) return "phase";
  if (types.some((t) => t === "R" || t === "REAL")) return "real";
  if (types.some((t) => t === "I" || t === "IMAGINARY")) return "imaginary";
  if (types.some((t) => t === "M" || t === "MAGNITUDE" || t === "MODULUS")) return "magnitude";
  if (/(?:^|[_-])(?:ph|phase)(?:$|[_-])/i.test(item.stem)) return "phase";
  if (/(?:^|[_-])real(?:$|[_-])/i.test(item.stem)) return "real";
  if (/(?:^|[_-])imag(?:inary)?(?:$|[_-])/i.test(item.stem)) return "imaginary";
  if (/(?:^|[_-])(?:mag|magnitude)(?:$|[_-])/i.test(item.stem)) return "magnitude";
  return "unknown";
}

function isPhaseLike(item) {
  const kind = classifyComponent(item);
  return kind === "phase" || kind === "real" || kind === "imaginary";
}

function isPurePhase(item) {
  return classifyComponent(item) === "phase";
}

function requestedComponent(role, description) {
  const desc = String(description || "");
  const mentionsMag = /\b(?:magnitude|modulus)\b/i.test(desc);
  const mentionsPhase = /\b(?:phase|phasediff)\b/i.test(desc);
  if (role === "phase" || (mentionsPhase && !mentionsMag && !/\b(?:AFI|DAM)\b/i.test(desc))) {
    return "phase";
  }
  if (role === "magnitude" || (mentionsMag && !mentionsPhase)) {
    return "magnitude";
  }
  return "ambiguous";
}

const CONTRAST_KEYS = [
  { key: "EchoTime", scale: 1000, unit: "ms", label: "echoes" },
  { key: "InversionTime", scale: 1000, unit: "ms", label: "inversion times" },
  { key: "FlipAngle", scale: 1, unit: "deg", label: "flip angles" },
  { key: "EchoNumber", scale: 1, unit: null, label: "echoes" },
];

function findPairedContrast(matching, others) {
  if (matching.length < 2 || !others.length) return null;
  for (const spec of CONTRAST_KEYS) {
    const matchVals = matching.map((e) => e.sidecar?.[spec.key]);
    const otherVals = others.map((e) => e.sidecar?.[spec.key]);
    if (!matchVals.every((v) => typeof v === "number" && Number.isFinite(v))) continue;
    if (!otherVals.every((v) => typeof v === "number" && Number.isFinite(v))) continue;
    const matchSet = new Set(matchVals);
    if (matchSet.size !== matching.length) continue;
    if (otherVals.every((v) => matchSet.has(v))) {
      return { spec, entries: matching, note: null };
    }
  }
  return null;
}

function findUniqueContrast(entries, note = null) {
  for (const spec of CONTRAST_KEYS) {
    const values = entries.map((entry) => entry.sidecar?.[spec.key]);
    if (!values.every((v) => typeof v === "number" && Number.isFinite(v))) continue;
    if (new Set(values).size === entries.length) {
      return { spec, entries, note };
    }
  }
  return null;
}

function selectContrastOrdering(entries, role, description) {
  const component = requestedComponent(role, description);
  const annotated = entries.map((entry) => ({ ...entry, kind: classifyComponent(entry) }));
  const allUnknown = annotated.every((e) => e.kind === "unknown");

  if (allUnknown) {
    return findUniqueContrast(
      entries,
      "Image type (magnitude/phase) not declared in DICOM headers."
    );
  }

  const phaseEntries = annotated.filter((e) => e.kind === "phase");
  const magLikeEntries = annotated.filter((e) => e.kind === "magnitude" || e.kind === "unknown");
  const realEntries = annotated.filter((e) => e.kind === "real");
  const imagEntries = annotated.filter((e) => e.kind === "imaginary");
  const distinctGroups = [
    magLikeEntries.length ? { label: "magnitude", sample: magLikeEntries[0] } : null,
    phaseEntries.length ? { label: "phase", sample: phaseEntries[0] } : null,
    realEntries.length ? { label: "real", sample: realEntries[0] } : null,
    imagEntries.length ? { label: "imaginary", sample: imagEntries[0] } : null,
  ].filter(Boolean);

  if (component === "phase") {
    const wrong = annotated.find((e) => e.kind !== "phase");
    if (wrong) {
      const paired = findPairedContrast(
        phaseEntries,
        annotated.filter((e) => e.kind !== "phase")
      );
      if (paired) return paired;
      const wrongKind = wrong.kind === "unknown" ? "magnitude" : wrong.kind;
      throw new Error(
        "This field expects phase volumes, but " + wrong.file.name + " is " + wrongKind + "."
      );
    }
    return findUniqueContrast(entries, null);
  }

  if (component === "magnitude") {
    const wrong = annotated.find((e) => e.kind !== "magnitude" && e.kind !== "unknown");
    if (wrong) {
      const paired = findPairedContrast(
        magLikeEntries,
        annotated.filter((e) => e.kind !== "magnitude" && e.kind !== "unknown")
      );
      if (paired) return paired;
      throw new Error(
        "This field expects magnitude volumes, but " + wrong.file.name + " is " + wrong.kind + "."
      );
    }
    const partialUnknown = annotated.some((e) => e.kind === "unknown");
    return findUniqueContrast(
      entries,
      partialUnknown ? "Some DICOM headers did not declare image type (magnitude/phase)." : null
    );
  }

  // Ambiguous field: never mix incompatible component kinds (e.g. magnitude + phase), even at distinct TEs.
  if (distinctGroups.length > 1) {
    const names = distinctGroups.map((g) => g.label);
    const labels =
      names.length === 2
        ? names[0] + " and " + names[1]
        : names.slice(0, -1).join(", ") + ", and " + names[names.length - 1];
    const samples = distinctGroups.map((g) => g.sample.file.name + " (" + g.label + ")").join(", ");
    throw new Error(
      "This series mixes " +
        labels +
        " volumes (" +
        samples +
        "), and this field does not specify which to use. Separate the magnitude and phase files before loading."
    );
  }

  return findUniqueContrast(entries, null);
}

function sameAffine(a, b) {
  return a.every((row, r) => row.every((val, c) => Math.abs(val - b[r][c]) < 1e-4));
}

function cleanBaseStem(stem) {
  return stem.replace(/(?:[_-](?:e|echo|ti|fa)\d+(?:[_-](?:ph|real|imag(?:inary)?))?)+$/i, "") || stem;
}

function computeUniformEchoSpacing(values) {
  if (values.length < 2) return null;
  const diffs = values.slice(1).map((v, i) => v - values[i]);
  const minDiff = Math.min(...diffs);
  const maxDiff = Math.max(...diffs);
  if (minDiff <= 0) return null;
  const meanDiff = diffs.reduce((a, b) => a + b, 0) / diffs.length;
  if (maxDiff - minDiff <= Math.max(0.1, meanDiff * 0.01)) {
    return Number(meanDiff.toPrecision(6));
  }
  return null;
}

export async function describeSplitVolumes(niftis, sidecars) {
  const entries = await Promise.all(
    niftis.map(async (file) => {
      const stem = niftiStem(file.name);
      const sidecar = await parseSidecar(sidecars.get(stem));
      return { file, stem, sidecar };
    })
  );
  const echoTimes = entries
    .map((e) => e.sidecar?.EchoTime)
    .filter((v) => typeof v === "number" && Number.isFinite(v));
  const hasPhase = entries.some(isPurePhase);
  const hasMag = entries.some((e) => !isPhaseLike(e));
  return {
    count: niftis.length,
    isMultiEcho: echoTimes.length === niftis.length && new Set(echoTimes).size > 1,
    isMixedMagnitudePhase: hasPhase && hasMag,
  };
}

export async function stackMultiContrastVolumes(niftis, sidecars, { role = "image", description = "" } = {}) {
  const entries = await Promise.all(
    niftis.map(async (file) => {
      const stem = niftiStem(file.name);
      const sidecar = await parseSidecar(sidecars.get(stem));
      return { file, stem, sidecar };
    })
  );

  const hasAnySidecar = entries.some((e) => e.sidecar !== null);
  if (!hasAnySidecar) {
    throw new Error(
      "Selected " +
        niftis.length +
        " NIfTI volumes without timing sidecars (EchoTime, InversionTime, or FlipAngle). Provide a single 4D NIfTI file or a DICOM series."
    );
  }

  const seriesNumbers = entries
    .map((e) => e.sidecar?.SeriesNumber)
    .filter((v) => typeof v === "number" && Number.isFinite(v));
  if (seriesNumbers.length === entries.length && new Set(seriesNumbers).size > 1) {
    const list = [...new Set(seriesNumbers)].sort((a, b) => a - b).join(", ");
    throw new Error("Multiple DICOM series found (series " + list + "). Choose one series per scan field.");
  }

  const chosen = selectContrastOrdering(entries, role, description);
  if (!chosen) {
    throw new Error(
      "The DICOM series produced " +
        niftis.length +
        " volumes without unique EchoTime, InversionTime, or FlipAngle metadata to stack into a 4D series."
    );
  }

  const { spec, entries: selected, note: componentNote } = chosen;
  const orderedEntries = [...selected].sort((a, b) => a.sidecar[spec.key] - b.sidecar[spec.key]);

  let refDims = null;
  let refAffine = null;
  let firstHeaderBytes = null;
  let stacked = null;
  let voxelCount = 0;

  for (let t = 0; t < orderedEntries.length; t++) {
    const bytes = await decodeNiftiBuffer(await orderedEntries[t].file.arrayBuffer(), { maxBytes: MAX_NIFTI_BYTES });
    const header = parseNiftiVolumeHeader(bytes);
    const ndim = header.dims[0];
    if (ndim < 3 || (ndim > 3 && header.dims.slice(4, ndim + 1).some((d) => d > 1))) {
      throw new Error("Cannot stack already-4D volumes from multiple files. Choose one 4D NIfTI or one multi-echo DICOM series.");
    }
    const dims = [header.dims[1], header.dims[2], header.dims[3]];
    if (t === 0) {
      if (header.version !== 1) {
        throw new Error("Multi-echo DICOM stacking expects NIfTI-1 outputs from dcm2niix.");
      }
      refDims = dims;
      refAffine = header.affine;
      voxelCount = dims[0] * dims[1] * dims[2];
      if (!Number.isSafeInteger(voxelCount * orderedEntries.length) || voxelCount * orderedEntries.length > MAX_STACK_SAMPLES) {
        throw new Error("Stacked 4D series exceeds the 128 million sample limit.");
      }
      firstHeaderBytes = extractNiftiHeader(bytes);
      stacked = new Float32Array(voxelCount * orderedEntries.length);
    } else {
      if (!dims.every((d, i) => d === refDims[i]) || !sameAffine(refAffine, header.affine)) {
        throw new Error("DICOM outputs have different grids and cannot be stacked into one 4D series.");
      }
    }
    const { data } = readNiftiFrames(bytes, Float32Array);
    stacked.set(data.subarray(0, voxelCount), t * voxelCount);
  }

  const buffer = createFloat32Nifti(stacked, firstHeaderBytes, [...refDims, orderedEntries.length]);
  const outName = cleanBaseStem(orderedEntries[0].stem) + "_" + orderedEntries.length + "frames.nii";
  const file = new File([buffer], outName, { type: "application/octet-stream" });
  const values = orderedEntries.map((entry) => Number((entry.sidecar[spec.key] * spec.scale).toPrecision(6)));
  const trValues = orderedEntries
    .map((entry) => entry.sidecar?.RepetitionTimeExcitation ?? entry.sidecar?.RepetitionTime)
    .filter((v) => typeof v === "number" && Number.isFinite(v) && v > 0);
  const trMs =
    trValues.length === orderedEntries.length && Math.max(...trValues) - Math.min(...trValues) <= 1e-4
      ? Number((trValues[0] * 1000).toPrecision(6))
      : null;
  const echoSpacingMs = spec.key === "EchoTime" ? computeUniformEchoSpacing(values) : null;
  return {
    file,
    key: spec.key,
    values,
    count: orderedEntries.length,
    label: spec.label,
    unit: spec.unit,
    echoSpacingMs,
    trMs,
    note: componentNote ?? null,
  };
}
