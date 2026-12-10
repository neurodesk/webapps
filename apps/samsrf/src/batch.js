// Pure in-browser batch discovery, multi-session grouping, ancestor inheritance, and manual
// queue snapshots for SamSrf. Zero DOM dependencies so every rule is unit-tested under Node.
import { compareRunNames, hemisphereOf, isNiftiFile, isVertexHrf, resolveHemisphere } from "@neurodesk/samsrf/inputs";
import { hemisphereStem, pairHemisphereRuns } from "@neurodesk/samsrf/bilateral";
import { classifyFile, emptyInputs, hasBilateralRuns, inputSpace, missingInputs, sortFiles } from "./inputs.js";

const TRANSPARENT_DIRS = new Set([
  "func", "anat", "surf", "label", "mri", "fmap", "stim", "stimuli",
  "roi", "rois", "apertures", "data", "runs", "freesurfer",
  "lh", "rh", "left", "right", "code", "models",
]);

const BIDS_METADATA_FILES = new Set([
  "dataset_description.json",
  "participants.tsv",
  "participants.json",
  "changes",
  "readme",
  "readme.md",
  "readme.txt",
  "license",
  "license.txt",
  "license.md",
]);

const BIDS_SIDECAR_OR_NON_INPUT = /(?:^|_)(?:bold\.json|events\.(?:tsv|json)|physio\.(?:tsv(?:\.gz)?|json)|stim\.(?:tsv(?:\.gz)?|json)|sbref\.(?:nii(?:\.gz)?|json)|t1w\.(?:nii(?:\.gz)?|json)|t2w\.(?:nii(?:\.gz)?|json)|flair\.(?:nii(?:\.gz)?|json)|dwi\.(?:nii(?:\.gz)?|json|bval|bvec)|phasediff\.(?:nii(?:\.gz)?|json)|magnitude\d*\.(?:nii(?:\.gz)?|json)|fieldmap\.(?:nii(?:\.gz)?|json)|inplanet2\.(?:nii(?:\.gz)?|json)|m0scan\.(?:nii(?:\.gz)?|json))$/i;
const MODEL_JSON_NAME = /(?:^|[._-])model\.json$|^samsrf.*model.*\.json$/i;
export const OUTPUT_MODEL_SIDECAR = /^(?:lh|rh|bi|vol|srf)_.+_model\.json$/i;
const SUB_SEGMENT = /^sub-[A-Za-z0-9_-]+$/i;
const SES_SEGMENT = /^ses-[A-Za-z0-9_-]+$/i;
const SUB_ENTITY = /(?:^|_)sub-([A-Za-z0-9]+)(?=_|\.)/i;
const SES_ENTITY = /(?:^|_)ses-([A-Za-z0-9]+)(?=_|\.)/i;
const RUN_DIR_SEGMENT = /^run[-_]?\d*$/i;

/** Relative path of a browser File or synthetic test File, normalized to forward slashes. */
export function relativePathOf(file) {
  const raw = file?.webkitRelativePath || file?._webkitRelativePath || file?.name || "";
  return String(raw).replace(/\\/g, "/").replace(/^\.?\//, "").replace(/^\/+/, "");
}

/** Safe single-directory identifier for ZIP folders and File System Access subdirectories. */
export function sanitizeJobId(raw, existing = new Set()) {
  const cleaned = String(raw ?? "job")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 64) || "job";
  const base = cleaned === "." || cleaned === ".." ? "job" : cleaned;
  if (!existing.has(base)) return base;
  let suffix = 2;
  while (existing.has(`${base}-${suffix}`)) suffix += 1;
  return `${base}-${suffix}`;
}

function stripCommonRoot(entries) {
  if (!entries.length) return { entries, root: null, strippedRoot: null };
  const split = entries.map((entry) => entry.path.split("/").filter(Boolean));
  if (split.some((parts) => parts.length < 2)) return { entries, root: null, strippedRoot: null };
  const first = split[0][0];
  if (!split.every((parts) => parts[0] === first)) return { entries, root: null, strippedRoot: null };
  // Never strip a leading sub-* directory: dropping a single participant folder (e.g. sub-01/ses-01/...)
  // must keep sub-01 as the participant rather than promoting ses-* folders to participants.
  if (SUB_SEGMENT.test(first)) return { entries, root: first, strippedRoot: null };
  return {
    root: first,
    strippedRoot: first,
    entries: entries.map((entry, idx) => ({ ...entry, rawPath: entry.rawPath ?? entry.path, path: split[idx].slice(1).join("/") })),
  };
}

function dirOf(relPath) {
  const idx = relPath.lastIndexOf("/");
  return idx >= 0 ? relPath.slice(0, idx) : "";
}

function baseOf(relPath) {
  const idx = relPath.lastIndexOf("/");
  return idx >= 0 ? relPath.slice(idx + 1) : relPath;
}

/**
 * Whether a relative path belongs to system/metadata/derivatives/non-input BIDS files that
 * batch discovery (and NIfTI header pre-sniffing) should skip before inspecting contents.
 */
export function isIgnoredBatchPath(relPath) {
  const parts = String(relPath ?? "").replace(/\\/g, "/").split("/").filter(Boolean);
  if (!parts.length) return true;
  if (parts.some((seg) => seg.startsWith(".") || seg === "__MACOSX")) return true;
  const dirs = parts.slice(0, -1).map((seg) => seg.toLowerCase());
  if (dirs.includes("derivatives")) return true;
  const sourcedataIdx = dirs.indexOf("sourcedata");
  if (sourcedataIdx >= 0 && dirs[sourcedataIdx + 1] !== "freesurfer") return true;
  const lowerBase = parts[parts.length - 1].toLowerCase();
  if (BIDS_METADATA_FILES.has(lowerBase)) return true;
  if (BIDS_SIDECAR_OR_NON_INPUT.test(lowerBase)) return true;
  return false;
}

function normalizeProvenanceMap(provenanceResultNamesByDir, strippedRoot) {
  if (!provenanceResultNamesByDir) return null;
  const out = new Map();
  const prefix = strippedRoot ? `${strippedRoot}/` : null;
  for (const [rawDir, names] of provenanceResultNamesByDir.entries()) {
    const clean = String(rawDir ?? "").replace(/\\/g, "/").replace(/^\.?\//, "").replace(/^\/+/, "");
    const stripped = prefix && clean === strippedRoot
      ? ""
      : prefix && clean.startsWith(prefix)
        ? clean.slice(prefix.length)
        : clean;
    for (const key of new Set([clean, stripped])) {
      if (!out.has(key)) out.set(key, new Set());
      const set = out.get(key);
      for (const name of names) set.add(name);
    }
  }
  return out;
}

function batchCandidateTarget(entry, { niftiInfo, niftiErrors, modelFiles, provenanceResultNamesByDir }) {
  const relPath = entry.path;
  if (isIgnoredBatchPath(entry.rawPath ?? relPath) || isIgnoredBatchPath(relPath)) return null;
  const base = baseOf(relPath);
  const dir = dirOf(relPath);
  if (provenanceResultNamesByDir?.get(dir)?.has(base)) return null;
  if (niftiErrors?.has(entry.file)) return { slot: "niftiError" };
  const meta = niftiInfo?.get(entry.file) ?? null;
  const target = classifyFile(relPath, meta);
  if (!target || target.slot === "results") return null;
  if (target.slot === "model") {
    if (OUTPUT_MODEL_SIDECAR.test(base)) return null;
    const allowed = Boolean(modelFiles?.has(entry.file) || MODEL_JSON_NAME.test(base));
    return allowed ? target : null;
  }
  return target;
}

function detectParticipant(parts, base) {
  const dirs = parts.slice(0, -1);
  for (let i = 0; i < dirs.length; i += 1) {
    if (SUB_SEGMENT.test(dirs[i])) return { participant: dirs[i], participantIndex: i, explicit: true };
  }
  const ent = SUB_ENTITY.exec(base);
  if (ent) return { participant: `sub-${ent[1]}`, participantIndex: -1, explicit: true };
  if (
    dirs.length >= 1
    && !TRANSPARENT_DIRS.has(dirs[0].toLowerCase())
    && !SES_SEGMENT.test(dirs[0])
    && !RUN_DIR_SEGMENT.test(dirs[0])
    && dirs[0].toLowerCase() !== "sourcedata"
  ) {
    return { participant: dirs[0], participantIndex: 0, explicit: false };
  }
  return { participant: null, participantIndex: -1, explicit: false };
}

function detectExplicitSession(parts, base) {
  const dirs = parts.slice(0, -1);
  for (let i = 0; i < dirs.length; i += 1) {
    if (SES_SEGMENT.test(dirs[i])) return dirs[i];
  }
  const ent = SES_ENTITY.exec(base);
  if (ent) return `ses-${ent[1]}`;
  return null;
}

function detectImplicitSessionCandidate(parts, participantIndex) {
  const dirs = parts.slice(0, -1);
  const start = participantIndex >= 0 ? participantIndex + 1 : 0;
  for (let i = start; i < dirs.length; i += 1) {
    const seg = dirs[i];
    if (SUB_SEGMENT.test(seg) || SES_SEGMENT.test(seg)) continue;
    if (TRANSPARENT_DIRS.has(seg.toLowerCase()) || RUN_DIR_SEGMENT.test(seg) || seg.toLowerCase() === "sourcedata") continue;
    return seg;
  }
  return null;
}

function matchesRunFilter(entry, filterText) {
  const needle = String(filterText ?? "").trim().toLowerCase();
  if (!needle) return true;
  return entry.path.toLowerCase().includes(needle) || entry.file.name.toLowerCase().includes(needle);
}

/**
 * Verifies two resolved session auxiliary files represent the exact same content before
 * combining sessions: accepts identical File references or matching pre-computed SHA-256 hashes,
 * and fails closed for distinct File objects without matching hashes.
 */
function sameFileContent(a, b, fileHashes) {
  if (!a || !b) return a === b;
  if (a === b) return true;
  if (fileHashes?.has(a) && fileHashes?.has(b)) {
    return fileHashes.get(a) === fileHashes.get(b);
  }
  return false;
}

function sameRoleMap(mapA, mapB, fileHashes) {
  const keysA = Object.keys(mapA ?? {}).sort();
  const keysB = Object.keys(mapB ?? {}).sort();
  if (keysA.length !== keysB.length) return false;
  return keysA.every((key, i) => key === keysB[i] && sameFileContent(mapA[key], mapB[key], fileHashes));
}

/**
 * Wraps a File with a collision-safe logical name when pooling runs across sessions,
 * preserving `hemisphereOf`, `hemisphereStem`, and deterministic session-then-run order
 * for `engine.js`'s `pairHemisphereRuns`.
 */
export function renameForCombinedSession(file, sessionIndex, runIndex) {
  const sesTag = `s${String(sessionIndex + 1).padStart(2, "0")}`;
  const runTag = `r${String(runIndex + 1).padStart(3, "0")}`;
  const side = isNiftiFile(file.name) ? null : hemisphereOf(file.name);
  let logicalName;
  if (side === "lh" || side === "rh" || side === "bi") {
    const stem = hemisphereStem(file.name)
      .replace(/^\*[._-]?/, "")
      .replace(/[._-]\*(?=[._-]|$)/g, "")
      .replace(/[^A-Za-z0-9._-]+/g, "_")
      .replace(/^_+|_+$/g, "") || "run.gii";
    logicalName = `${side}_${sesTag}_${runTag}_${stem}`;
  } else {
    logicalName = `${sesTag}_${runTag}_${file.name}`;
  }
  if (typeof File === "function") {
    return new File([file], logicalName, { type: file.type || "application/octet-stream", lastModified: file.lastModified });
  }
  return { ...file, name: logicalName };
}

function cloneInputsSnapshot(src) {
  return {
    ...emptyInputs(),
    runs: [...(src?.runs ?? [])],
    apertures: src?.apertures ?? null,
    roi: src?.roi ?? null,
    surfaces: { ...(src?.surfaces ?? {}) },
    partner: {
      runs: [...(src?.partner?.runs ?? [])],
      roi: src?.partner?.roi ?? null,
      surfaces: { ...(src?.partner?.surfaces ?? {}) },
    },
    template: src?.template ?? null,
    seed: src?.seed ?? null,
    subjectHrf: src?.subjectHrf ?? null,
    vertexHrf: src?.vertexHrf ?? null,
    seedSource: src?.seedSource ?? null,
    seedExtraMaps: new Map(src?.seedExtraMaps ?? []),
    seedMapping: structuredClone(src?.seedMapping ?? {}),
  };
}

function sortTierEntries(entries, niftiInfo) {
  const validEntries = entries.filter((entry) => entry.target?.slot !== "niftiError");
  if (!validEntries.length) return { filled: {}, error: null };
  try {
    const { filled } = sortFiles(validEntries.map((entry) => entry.file), { niftiInfo });
    return { filled, error: null };
  } catch (error) {
    return { filled: {}, error: error.message };
  }
}

function overlayTieredInputs(tiers, dataInputs) {
  const resolved = emptyInputs();
  const sources = {};
  const inputPaths = {};
  const pathByFile = new Map();
  for (const tier of tiers) {
    for (const entry of tier.entries) pathByFile.set(entry.file, entry.path);
  }
  const pathOf = (file) => pathByFile.get(file) ?? file?.name ?? null;

  const runTier = tiers.find((tier) => tier.filled.runs?.length);
  if (runTier) {
    resolved.runs = [...runTier.filled.runs];
    resolved.partner.runs = [...(runTier.filled.partner?.runs ?? [])];
    sources.runs = runTier.scope;
    inputPaths.runs = [
      ...resolved.runs.map(pathOf),
      ...resolved.partner.runs.map(pathOf),
    ].filter(Boolean);
  }

  for (const slot of ["apertures", "template", "seed", "subjectHrf"]) {
    let picked = null;
    for (const tier of tiers) {
      if (tier.filled[slot]) {
        picked = { file: tier.filled[slot], scope: tier.scope };
        break;
      }
    }
    if (!picked && dataInputs?.[slot]) {
      picked = { file: dataInputs[slot], scope: "data" };
    }
    if (picked) {
      resolved[slot] = picked.file;
      sources[slot] = picked.scope;
      inputPaths[slot] = pathOf(picked.file);
    }
  }

  let roiPicked = null;
  for (const tier of tiers) {
    if (tier.filled.roi) {
      roiPicked = {
        roi: tier.filled.roi,
        partnerRoi: tier.filled.partner?.roi ?? null,
        scope: tier.scope,
      };
      break;
    }
  }
  if (!roiPicked && dataInputs?.roi) {
    roiPicked = { roi: dataInputs.roi, partnerRoi: dataInputs.partner?.roi ?? null, scope: "data" };
  }
  if (roiPicked) {
    resolved.roi = roiPicked.roi;
    resolved.partner.roi = roiPicked.partnerRoi;
    sources.roi = roiPicked.scope;
    inputPaths.roi = [pathOf(roiPicked.roi), roiPicked.partnerRoi ? pathOf(roiPicked.partnerRoi) : null].filter(Boolean);
  }

  const roles = new Set();
  for (const tier of tiers) {
    for (const role of Object.keys(tier.filled.surfaces ?? {})) roles.add(role);
  }
  for (const role of Object.keys(dataInputs?.surfaces ?? {})) roles.add(role);

  for (const role of roles) {
    let surfPicked = null;
    for (const tier of tiers) {
      if (tier.filled.surfaces?.[role]) {
        surfPicked = {
          primary: tier.filled.surfaces[role],
          partner: tier.filled.partner?.surfaces?.[role] ?? null,
          scope: tier.scope,
        };
        break;
      }
    }
    if (!surfPicked && dataInputs?.surfaces?.[role]) {
      surfPicked = {
        primary: dataInputs.surfaces[role],
        partner: dataInputs.partner?.surfaces?.[role] ?? null,
        scope: "data",
      };
    }
    if (surfPicked) {
      resolved.surfaces[role] = surfPicked.primary;
      if (surfPicked.partner) resolved.partner.surfaces[role] = surfPicked.partner;
      sources[`surface:${role}`] = surfPicked.scope;
      inputPaths[`surface:${role}`] = [pathOf(surfPicked.primary), surfPicked.partner ? pathOf(surfPicked.partner) : null].filter(Boolean);
    }
  }

  return { inputs: resolved, sources, inputPaths };
}

function normalizeInputEntries(files) {
  return Array.from(files ?? []).map((item) => {
    if (item && typeof item === "object" && "file" in item && "path" in item) {
      return { path: String(item.path).replace(/\\/g, "/").replace(/^\.?\//, ""), file: item.file };
    }
    return { path: relativePathOf(item), file: item };
  }).filter((entry) => entry.file);
}

/**
 * Discovers participants, sessions, and shared files from a dropped or picked study folder.
 * Returns `{ jobs, ignored, hasSessions, participantCount, explicitParticipantCount, studyModelFile, studySchemeFile, root }`.
 */
export function planBatch(files, {
  niftiInfo = null,
  niftiErrors = null,
  fileHashes = null,
  modelFiles = null,
  provenanceResultNamesByDir = null,
  sessionMode = "per-session",
  runFilter = "",
  dataInputs = null,
  analysis = "prf",
  model = null,
} = {}) {
  const rawEntries = normalizeInputEntries(files);
  const { entries: stripped, root, strippedRoot } = stripCommonRoot(rawEntries);
  const provByDir = normalizeProvenanceMap(provenanceResultNamesByDir, strippedRoot);
  const ignored = [];
  const allCandidates = [];

  for (const entry of stripped) {
    const target = batchCandidateTarget(entry, { niftiInfo, niftiErrors, modelFiles, provenanceResultNamesByDir: provByDir });
    if (!target) {
      ignored.push(entry.path);
      continue;
    }
    const parts = entry.path.split("/").filter(Boolean);
    const base = parts[parts.length - 1];
    const { participant, participantIndex, explicit } = detectParticipant(parts, base);
    const explicitSession = participant ? detectExplicitSession(parts, base) : null;
    const implicitSession = participant && !explicitSession
      ? detectImplicitSessionCandidate(parts, participantIndex)
      : null;
    allCandidates.push({
      ...entry,
      target,
      participant,
      participantIndex,
      explicitParticipant: explicit,
      explicitSession,
      implicitSession,
    });
  }

  // Infer implicit non-BIDS session subfolders BEFORE applying runFilter so filtering to one
  // session's task never collapses other sessions' files into the participant tier.
  const implicitRunDirsByParticipant = new Map();
  for (const item of allCandidates) {
    if (!item.participant || item.explicitSession || !item.implicitSession) continue;
    if (item.target.slot !== "runs" && item.target.slot !== "niftiError") continue;
    if (!implicitRunDirsByParticipant.has(item.participant)) implicitRunDirsByParticipant.set(item.participant, new Set());
    implicitRunDirsByParticipant.get(item.participant).add(item.implicitSession);
  }
  const candidates = [];
  for (const item of allCandidates) {
    if (item.explicitSession) {
      item.session = item.explicitSession;
    } else if (item.participant && item.implicitSession && (implicitRunDirsByParticipant.get(item.participant)?.size ?? 0) >= 2) {
      item.session = item.implicitSession;
    } else {
      item.session = null;
    }
    if (item.target.slot === "runs" && !matchesRunFilter(item, runFilter)) {
      ignored.push(item.path);
      continue;
    }
    candidates.push(item);
  }

  const studyEntries = [];
  const byParticipant = new Map();
  for (const item of candidates) {
    if (!item.participant) {
      studyEntries.push(item);
      continue;
    }
    if (!byParticipant.has(item.participant)) {
      byParticipant.set(item.participant, { explicit: false, unscoped: [], sessions: new Map() });
    }
    const bucket = byParticipant.get(item.participant);
    if (item.explicitParticipant) bucket.explicit = true;
    if (item.session) {
      if (!bucket.sessions.has(item.session)) bucket.sessions.set(item.session, []);
      bucket.sessions.get(item.session).push(item);
    } else {
      bucket.unscoped.push(item);
    }
  }

  const studySorted = sortTierEntries(studyEntries, niftiInfo);
  const studyNiftiErrors = studyEntries.filter((e) => e.target.slot === "niftiError").map((e) => niftiErrors.get(e.file));
  const studyModelFile = studySorted.filled.model ?? null;
  const studySchemeFile = studySorted.filled.scheme ?? null;

  const participantNames = [...byParticipant.keys()].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  let hasSessions = false;
  let participantWithRunsCount = 0;
  let explicitParticipantWithRunsCount = 0;
  const usedIds = new Set();
  const jobs = [];

  for (const participant of participantNames) {
    const bucket = byParticipant.get(participant);
    const sessionNames = [...bucket.sessions.keys()].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const hasRunnable = (list) => list.some((item) => item.target.slot === "runs" || item.target.slot === "niftiError");
    const unscopedHasRuns = hasRunnable(bucket.unscoped);
    const sessionNamesWithRuns = sessionNames.filter((ses) => hasRunnable(bucket.sessions.get(ses)));
    if (sessionNamesWithRuns.length > 0) hasSessions = true;
    if (!unscopedHasRuns && sessionNamesWithRuns.length === 0) continue;
    participantWithRunsCount += 1;
    if (bucket.explicit) explicitParticipantWithRunsCount += 1;

    const filterNonModel = (list) => {
      const kept = [];
      for (const item of list) {
        if (item.target.slot === "model" || item.target.slot === "scheme") {
          ignored.push(item.path);
        } else {
          kept.push(item);
        }
      }
      return kept;
    };

    const participantEntries = filterNonModel(bucket.unscoped);
    const participantSorted = sortTierEntries(participantEntries, niftiInfo);
    const participantNiftiErrors = participantEntries.filter((e) => e.target.slot === "niftiError").map((e) => niftiErrors.get(e.file));
    const hasMixedScopedAndUnscopedRuns = unscopedHasRuns && sessionNamesWithRuns.length > 0;

    if (sessionNamesWithRuns.length === 0 || (sessionMode === "per-session" && unscopedHasRuns)) {
      const id = sanitizeJobId(participant, usedIds);
      usedIds.add(id);
      const problems = [...studyNiftiErrors, ...participantNiftiErrors];
      if (studySorted.error) problems.push(`Study folder: ${studySorted.error}`);
      if (participantSorted.error) problems.push(participantSorted.error);
      if (hasMixedScopedAndUnscopedRuns) {
        problems.push("Participant has both sessioned and unsessioned runs; separate or remove ambiguous runs.");
      }
      const overlaid = overlayTieredInputs([
        { scope: "participant", entries: participantEntries, filled: participantSorted.filled },
        { scope: "study", entries: studyEntries, filled: studySorted.filled },
      ], dataInputs);
      jobs.push(buildJobObject({
        id,
        participant,
        sessions: [],
        inputs: overlaid.inputs,
        sources: overlaid.sources,
        inputPaths: overlaid.inputPaths,
        renamed: [],
        problems: [...new Set(problems)],
        origin: "folder",
        analysis,
        model,
      }));
    }

    if (sessionNamesWithRuns.length > 0 && sessionMode === "per-session") {
      for (const session of sessionNamesWithRuns) {
        const id = sanitizeJobId(`${participant}_${session}`, usedIds);
        usedIds.add(id);
        const sesEntries = filterNonModel(bucket.sessions.get(session));
        const sesSorted = sortTierEntries(sesEntries, niftiInfo);
        const sesNiftiErrors = sesEntries.filter((e) => e.target.slot === "niftiError").map((e) => niftiErrors.get(e.file));
        const problems = [...studyNiftiErrors, ...participantNiftiErrors, ...sesNiftiErrors];
        if (studySorted.error) problems.push(`Study folder: ${studySorted.error}`);
        if (participantSorted.error) problems.push(participantSorted.error);
        if (sesSorted.error) problems.push(sesSorted.error);
        const overlaid = overlayTieredInputs([
          { scope: "session", entries: sesEntries, filled: sesSorted.filled },
          { scope: "participant", entries: participantEntries, filled: participantSorted.filled },
          { scope: "study", entries: studyEntries, filled: studySorted.filled },
        ], dataInputs);
        jobs.push(buildJobObject({
          id,
          participant,
          sessions: [session],
          inputs: overlaid.inputs,
          sources: overlaid.sources,
          inputPaths: overlaid.inputPaths,
          renamed: [],
          problems: [...new Set(problems)],
          origin: "folder",
          analysis,
          model,
        }));
      }
    } else if (sessionNamesWithRuns.length > 0 && sessionMode === "combine-sessions") {
      const id = sanitizeJobId(participant, usedIds);
      usedIds.add(id);
      const problems = [...studyNiftiErrors, ...participantNiftiErrors];
      if (studySorted.error) problems.push(`Study folder: ${studySorted.error}`);
      if (participantSorted.error) problems.push(participantSorted.error);
      if (hasMixedScopedAndUnscopedRuns) {
        problems.push("Participant has both sessioned and unsessioned runs; separate or remove ambiguous runs.");
      }

      const perSession = [];
      for (const session of sessionNamesWithRuns) {
        const sesEntries = filterNonModel(bucket.sessions.get(session));
        const sesSorted = sortTierEntries(sesEntries, niftiInfo);
        for (const e of sesEntries) {
          if (e.target.slot === "niftiError") problems.push(`${session}: ${niftiErrors.get(e.file)}`);
        }
        if (sesSorted.error) problems.push(`${session}: ${sesSorted.error}`);
        const overlaid = overlayTieredInputs([
          { scope: "session", entries: sesEntries, filled: sesSorted.filled },
          { scope: "participant", entries: participantEntries, filled: participantSorted.filled },
          { scope: "study", entries: studyEntries, filled: studySorted.filled },
        ], dataInputs);
        perSession.push({ session, entries: sesEntries, sorted: sesSorted, overlaid });
      }

      const combined = emptyInputs();
      const sources = {};
      const inputPaths = { runs: [] };
      const renamed = [];

      if (perSession.length) {
        const ref = perSession[0].overlaid.inputs;
        const refSpace = inputSpace(ref);
        const refBilateral = hasBilateralRuns(ref);
        const sideOf = (inp, space, bilat) => {
          if (space === "volume") return "vol";
          if (bilat) return "bi";
          try {
            return resolveHemisphere(inp.runs.map((f) => f.name));
          } catch {
            return null;
          }
        };
        const refSide = sideOf(ref, refSpace, refBilateral);

        for (let idx = 1; idx < perSession.length; idx += 1) {
          const cur = perSession[idx].overlaid.inputs;
          const curSpace = inputSpace(cur);
          const curBilateral = hasBilateralRuns(cur);
          const curSide = sideOf(cur, curSpace, curBilateral);
          if (curSpace !== refSpace) {
            problems.push("Sessions mix surface GIfTI and volumetric NIfTI runs; use One job per session.");
          } else if (curBilateral !== refBilateral || curSide !== refSide) {
            problems.push("Sessions disagree on hemisphere coverage; use One job per session.");
          }
          for (const slot of ["apertures", "roi", "template", "seed", "subjectHrf"]) {
            if (!sameFileContent(cur[slot], ref[slot], fileHashes)) {
              problems.push(`Sessions differ in ${slot}; use One job per session.`);
            }
          }
          if (!sameFileContent(cur.partner?.roi ?? null, ref.partner?.roi ?? null, fileHashes)) {
            problems.push("Sessions differ in bilateral ROI; use One job per session.");
          }
          if (!sameRoleMap(cur.surfaces, ref.surfaces, fileHashes) || !sameRoleMap(cur.partner?.surfaces, ref.partner?.surfaces, fileHashes)) {
            problems.push("Sessions differ in surface files; use One job per session.");
          }
        }

        for (const slot of ["apertures", "roi", "template", "seed", "subjectHrf"]) {
          combined[slot] = ref[slot];
          if (perSession[0].overlaid.sources[slot]) sources[slot] = perSession[0].overlaid.sources[slot];
          if (perSession[0].overlaid.inputPaths[slot]) inputPaths[slot] = perSession[0].overlaid.inputPaths[slot];
        }
        combined.partner.roi = ref.partner?.roi ?? null;
        combined.surfaces = { ...ref.surfaces };
        combined.partner.surfaces = { ...(ref.partner?.surfaces ?? {}) };
        for (const key of Object.keys(perSession[0].overlaid.sources)) {
          if (key.startsWith("surface:")) {
            sources[key] = perSession[0].overlaid.sources[key];
            inputPaths[key] = perSession[0].overlaid.inputPaths[key];
          }
        }

        const multiSession = perSession.length > 1;
        const pathByFile = new Map();
        for (const s of perSession) {
          for (const e of s.entries) pathByFile.set(e.file, e.path);
        }
        for (let sIdx = 0; sIdx < perSession.length; sIdx += 1) {
          const sInputs = perSession[sIdx].overlaid.inputs;
          if (hasBilateralRuns(sInputs)) {
            let paired;
            try {
              paired = pairHemisphereRuns(sInputs.runs, sInputs.partner.runs);
            } catch (error) {
              problems.push(`${perSession[sIdx].session}: ${error.message}`);
              continue;
            }
            for (let rIdx = 0; rIdx < paired.lh.length; rIdx += 1) {
              const lhOrig = paired.lh[rIdx];
              const rhOrig = paired.rh[rIdx];
              const lhFile = multiSession ? renameForCombinedSession(lhOrig, sIdx, rIdx) : lhOrig;
              const rhFile = multiSession ? renameForCombinedSession(rhOrig, sIdx, rIdx) : rhOrig;
              combined.runs.push(lhFile);
              combined.partner.runs.push(rhFile);
              inputPaths.runs.push(pathByFile.get(lhOrig) ?? lhOrig.name, pathByFile.get(rhOrig) ?? rhOrig.name);
              if (multiSession) {
                renamed.push([lhFile.name, pathByFile.get(lhOrig) ?? lhOrig.name]);
                renamed.push([rhFile.name, pathByFile.get(rhOrig) ?? rhOrig.name]);
              }
            }
          } else {
            const ordered = [...sInputs.runs].sort(compareRunNames);
            for (let rIdx = 0; rIdx < ordered.length; rIdx += 1) {
              const orig = ordered[rIdx];
              const wrapped = multiSession ? renameForCombinedSession(orig, sIdx, rIdx) : orig;
              combined.runs.push(wrapped);
              inputPaths.runs.push(pathByFile.get(orig) ?? orig.name);
              if (multiSession) renamed.push([wrapped.name, pathByFile.get(orig) ?? orig.name]);
            }
          }
        }
        sources.runs = "session";
      }

      jobs.push(buildJobObject({
        id,
        participant,
        sessions: sessionNamesWithRuns,
        inputs: combined,
        sources,
        inputPaths,
        renamed,
        problems: [...new Set(problems)],
        origin: "folder",
        analysis,
        model,
      }));
    }
  }

  return {
    jobs,
    ignored,
    hasSessions,
    participantCount: participantWithRunsCount,
    explicitParticipantCount: explicitParticipantWithRunsCount,
    studyModelFile,
    studySchemeFile,
    root,
  };
}

/**
 * Whether a page-dropped folder should auto-route to Batch mode rather than single-subject Data.
 * Requires >= 2 explicit `sub-*` participants so single-subject folders with arbitrary subfolders
 * (e.g. `X001/lh/`, `X001/rh/`, `X001/run1/`, `X001/bars/`) never get hijacked into Batch.
 */
export function isMultiParticipantBatch(files, options = {}) {
  const raw = normalizeInputEntries(files);
  if (!raw.some((entry) => entry.path.includes("/"))) return false;
  const planned = planBatch(raw, { ...options, sessionMode: "per-session" });
  return planned.explicitParticipantCount >= 2;
}

function fileFingerprint(file, fileHashes) {
  if (!file) return null;
  return {
    name: file.name,
    path: relativePathOf(file),
    size: Number.isFinite(file.size) ? file.size : null,
    lastModified: Number.isFinite(file.lastModified) ? file.lastModified : null,
    hash: fileHashes?.get(file) ?? null,
  };
}

/** Deterministic signature of a job's resolved inputs (including file metadata/hashes) for preserving completed artifacts across re-plans. */
export function jobInputSignature(job, fileHashes = null) {
  const inp = job?.inputs;
  const surfaces = Object.fromEntries(
    Object.entries(inp?.surfaces ?? {})
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([role, file]) => [role, fileFingerprint(file, fileHashes)]),
  );
  const partnerSurfaces = Object.fromEntries(
    Object.entries(inp?.partner?.surfaces ?? {})
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([role, file]) => [role, fileFingerprint(file, fileHashes)]),
  );
  return JSON.stringify({
    id: job.id,
    sessions: job.sessions ?? [],
    inputPaths: job.inputPaths ?? {},
    renamed: job.renamed ?? [],
    files: {
      runs: (inp?.runs ?? []).map((file) => fileFingerprint(file, fileHashes)),
      partnerRuns: (inp?.partner?.runs ?? []).map((file) => fileFingerprint(file, fileHashes)),
      apertures: fileFingerprint(inp?.apertures, fileHashes),
      roi: fileFingerprint(inp?.roi, fileHashes),
      partnerRoi: fileFingerprint(inp?.partner?.roi, fileHashes),
      template: fileFingerprint(inp?.template, fileHashes),
      seed: fileFingerprint(inp?.seed, fileHashes),
      subjectHrf: fileFingerprint(inp?.subjectHrf, fileHashes),
      surfaces,
      partnerSurfaces,
    },
  });
}

function modelBatchProblems(job, analysis, model) {
  if (!model) return [];
  const problems = [];
  if (typeof model.Name === "string" && (/[\\/\0]/.test(model.Name) || model.Name.startsWith("."))) {
    problems.push("Model Name must not start with a dot or contain path separators.");
  }
  if (job.origin === "folder") {
    if (analysis !== "cf" && isVertexHrf(model.Hrf)) {
      problems.push("Batch folder mode does not support per-subject vertex HRF maps; switch HRF or use Add current inputs.");
    }
  }
  const missing = missingInputs(analysis, model, job.inputs);
  if (missing.length) problems.push(`Needs ${missing.join(", ")}`);
  return problems;
}

function buildJobObject({ id, participant, sessions, inputs, sources, inputPaths, renamed, problems, origin, analysis, model }) {
  const discoveryProblems = [...problems];
  const allProblems = [...discoveryProblems, ...modelBatchProblems({ origin, inputs }, analysis, model)];
  return {
    id,
    participant,
    sessions,
    origin,
    inputs,
    sources,
    inputPaths,
    renamed,
    discoveryProblems,
    problems: allProblems,
    status: allProblems.length ? "blocked" : "queued",
    error: null,
    seconds: null,
    outName: null,
    outputs: null,
    losslessSha256: null,
    runConfig: null,
    artifact: null,
  };
}

/** Re-evaluates model/missing-input validity on every pending/blocked job when sidebar settings change. */
export function revalidateBatchJobs(jobs, { analysis, model, dataInputs = null }) {
  return jobs.map((job) => {
    if (job.status === "done" || job.status === "saved" || job.status === "running") return job;
    const updated = job.origin === "folder" && dataInputs
      ? reapplyDataFallback(job, dataInputs)
      : { inputs: job.inputs, sources: job.sources, inputPaths: job.inputPaths };
    const problems = [
      ...(job.discoveryProblems ?? []),
      ...modelBatchProblems({ origin: job.origin, inputs: updated.inputs }, analysis, model),
    ];
    const nextStatus = problems.length
      ? "blocked"
      : job.status === "blocked"
        ? "queued"
        : job.status;
    return {
      ...job,
      inputs: updated.inputs,
      sources: updated.sources,
      inputPaths: updated.inputPaths,
      problems,
      status: nextStatus,
    };
  });
}

function reapplyDataFallback(job, dataInputs) {
  const next = cloneInputsSnapshot(job.inputs);
  const sources = { ...(job.sources ?? {}) };
  const inputPaths = { ...(job.inputPaths ?? {}) };
  for (const slot of ["apertures", "template", "seed", "subjectHrf"]) {
    if (!sources[slot] || sources[slot] === "data") {
      next[slot] = dataInputs?.[slot] ?? null;
      if (next[slot]) {
        sources[slot] = "data";
        inputPaths[slot] = relativePathOf(next[slot]);
      } else {
        delete sources[slot];
        delete inputPaths[slot];
      }
    }
  }
  if (!sources.roi || sources.roi === "data") {
    next.roi = dataInputs?.roi ?? null;
    next.partner.roi = dataInputs?.partner?.roi ?? null;
    if (next.roi) {
      sources.roi = "data";
      inputPaths.roi = [relativePathOf(next.roi), next.partner.roi ? relativePathOf(next.partner.roi) : null].filter(Boolean);
    } else {
      delete sources.roi;
      delete inputPaths.roi;
    }
  }
  const allRoles = new Set([
    ...Object.keys(next.surfaces ?? {}),
    ...Object.keys(dataInputs?.surfaces ?? {}),
  ]);
  for (const role of allRoles) {
    const key = `surface:${role}`;
    if (!sources[key] || sources[key] === "data") {
      const primary = dataInputs?.surfaces?.[role] ?? null;
      const partner = dataInputs?.partner?.surfaces?.[role] ?? null;
      if (primary) {
        next.surfaces[role] = primary;
        if (partner) next.partner.surfaces[role] = partner;
        else delete next.partner.surfaces[role];
        sources[key] = "data";
        inputPaths[key] = [relativePathOf(primary), partner ? relativePathOf(partner) : null].filter(Boolean);
      } else {
        delete next.surfaces[role];
        delete next.partner.surfaces[role];
        delete sources[key];
        delete inputPaths[key];
      }
    }
  }
  return { inputs: next, sources, inputPaths };
}

/** Snapshots current Data inputs into a standalone manual batch job (for messy/non-uniform studies). */
export function createManualBatchJob(currentInputs, { existingIds = new Set(), analysis = "prf", model = null, label = null } = {}) {
  const snapshot = cloneInputsSnapshot(currentInputs);
  const firstRun = snapshot.runs[0];
  let inferred = label;
  if (!inferred && firstRun) {
    const rel = relativePathOf(firstRun);
    const parts = rel.split("/").filter(Boolean);
    const sub = parts.find((seg) => SUB_SEGMENT.test(seg));
    inferred = sub ?? (parts.length > 1 ? parts[parts.length - 2] : firstRun.name.replace(/\.[^.]+$/, ""));
  }
  const id = sanitizeJobId(inferred || `job-${existingIds.size + 1}`, existingIds);
  const inputPaths = {
    runs: [...snapshot.runs, ...(snapshot.partner?.runs ?? [])].map(relativePathOf),
  };
  for (const slot of ["apertures", "roi", "template", "seed", "subjectHrf"]) {
    if (snapshot[slot]) inputPaths[slot] = relativePathOf(snapshot[slot]);
  }
  return buildJobObject({
    id,
    participant: id,
    sessions: [],
    inputs: snapshot,
    sources: { runs: "data" },
    inputPaths,
    renamed: [],
    problems: [],
    origin: "manual",
    analysis,
    model,
  });
}

/** Concise one-line label for a batch queue row. */
export function describeBatchJob(job) {
  const runCount = hasBilateralRuns(job.inputs)
    ? `${job.inputs.runs.length} bilateral pair${job.inputs.runs.length === 1 ? "" : "s"}`
    : `${job.inputs.runs.length} run${job.inputs.runs.length === 1 ? "" : "s"}`;
  const sesNote = job.sessions?.length > 1 ? ` · ${job.sessions.length} ses` : "";
  if (job.status === "done" || job.status === "saved") {
    const tag = job.status === "saved" ? "saved" : "done";
    const time = Number.isFinite(job.seconds) ? ` (${job.seconds.toFixed(1)} s)` : "";
    return `${job.id} · ${tag}${time}`;
  }
  if (job.status === "running") return `${job.id} · running…`;
  if (job.status === "failed") return `${job.id} · failed`;
  if (job.status === "cancelled") return `${job.id} · cancelled`;
  if (job.status === "blocked") return `${job.id} · blocked`;
  return `${job.id} · ${runCount}${sesNote}`;
}
