// DOM-independent app config and view logic. Kept pure so it can be unit-tested
// under Node without a browser or the pipeline package (see test/config.test.js).
import automation from "../automation.json" with { type: "json" };
import packageJson from "../package.json" with { type: "json" };

export const APP = Object.freeze({
  id: "study-deidentify",
  title: automation.title,
  version: packageJson.version,
  operation: automation.defaultOperation,
});

export const ARCHIVE_NAME = "study-deidentify.zip";
export const REPORT_FILES = Object.freeze(["deidentification_report.json", "deidentification_report.tsv"]);

// The eight @neurodesk/deface methods with the Deface app's labels, then "none".
export const METHOD_LABELS = Object.freeze({
  allineate: "allineate (fast)",
  allineate_robustfov: "allineate (fast, robustfov)",
  allineate_hel: "allineate (Hellinger)",
  allineate_hel_robustfov: "allineate (Hellinger, robustfov)",
  mindgrab: "mindgrab (tight)",
  mindgrab_robust: "mindgrab (robustfov + tight)",
  mindgrab8: "mindgrab (8 mm border)",
  mindgrab_robust8: "mindgrab (robustfov + 8 mm border)",
  none: "No defacing",
});

export const METHOD_DESCRIPTIONS = Object.freeze({
  allineate: "Fast affine fit that removes the face. Can clip the lowest brainstem on tight scans.",
  allineate_robustfov: "Crops the neck, then fast affine registration. Use when the fit includes too much neck.",
  allineate_hel: "Slower, exhaustive Hellinger registration for scans where the fast fit is not accurate.",
  allineate_hel_robustfov: "Neck crop plus exhaustive Hellinger registration. The slowest affine option.",
  mindgrab: "A neural network keeps the brain and removes everything outside it.",
  mindgrab_robust: "Crops neck and lower slices before neural-network brain extraction.",
  mindgrab8: "Neural-network brain extraction with an 8 mm border around the brain.",
  mindgrab_robust8: "Neck crop, neural-network brain extraction, and an 8 mm brain border.",
  none: "Faces stay in the images. Only names and metadata are changed.",
});

// The robustfov methods crop the image, so the output no longer shares the input grid.
export const keepsInputGrid = method => !/robust/.test(method);

export const PRESET_HINTS = Object.freeze({
  strict: "Keeps technical acquisition fields only; removes IDs, dates, times and UIDs.",
  clinical_research: "Keeps dates; replaces the patient ID with the research ID and UIDs with new ones.",
  selective: "Your own choice per field group. Direct identifiers are always removed.",
});

export const DESTINATION_HINTS = Object.freeze({
  zip: "One ZIP download (recommended under 1 GB). Use a folder for larger studies.",
  folder: "Writes a new subfolder into a folder you choose. Nothing is overwritten.",
  unsupported: "Folder output needs Chrome or Edge on a computer.",
});

// Every sidebar control at its documented default. An automation run starts from these, so it
// never inherits what an earlier run or the user left in the page; test/config.test.js holds
// them equal to index.html and automation.json.
export const CONTROL_DEFAULTS = Object.freeze({
  preset: "strict",
  method: "allineate",
  layout: "bids",
  unmatched: "auto",
  groupBy: "auto",
  defaceAnatOnly: true,
  skipDerived: true,
  includeNonAnat: false,
  descriptionNames: false,
  allowPatientIdAsCode: false,
  allowUndefaced: false,
  datasetName: "De-identified imaging study",
  scrubExtra: "",
  keepExtra: "",
});

// The presets as the sidebar shows them before the pipeline package answers. The package's
// defaultPolicy() is the authority; test/config.test.js holds the two equal.
export const PRESET_ACTIONS = Object.freeze({
  strict: Object.freeze({
    patientId: "remove",
    accession: "remove",
    dates: "remove",
    times: "remove",
    uids: "remove",
    institution: true,
    demographics: true,
    freeText: "remove",
    niftiHeader: true,
  }),
  clinical_research: Object.freeze({
    patientId: "replace_research_id",
    accession: "remove",
    dates: "keep",
    times: "date_only",
    uids: "replace_consistent",
    institution: true,
    demographics: true,
    freeText: "remove",
    niftiHeader: true,
  }),
});

// Each policy action and the sidebar control that sets it.
export const ACTION_CONTROLS = Object.freeze({
  patientId: "actionPatientId",
  accession: "actionAccession",
  dates: "actionDates",
  times: "actionTimes",
  uids: "actionUids",
  freeText: "actionFreeText",
  institution: "scrubInstitution",
  demographics: "scrubDemographics",
  niftiHeader: "scrubNiftiHeader",
});

/** Control values (`{ [elementId]: string | boolean }`) that show a policy's actions. */
export function policyToControls(actions) {
  return Object.fromEntries(Object.entries(ACTION_CONTROLS).map(([action, id]) => [id, actions[action]]));
}

/** Sidecar field names typed one per line or separated by commas. */
export function parseFieldList(text) {
  return [...new Set(String(text ?? "").split(/[\s,;]+/).filter(Boolean))];
}

/** The scrub policy the sidebar describes. */
export function controlsToPolicy(preset, values, { scrubExtra = "", keepExtra = "" } = {}) {
  const actions = Object.fromEntries(Object.entries(ACTION_CONTROLS).map(([action, id]) => [action, values[id]]));
  return { preset, actions, scrubExtra: parseFieldList(scrubExtra), keepExtra: parseFieldList(keepExtra) };
}

// Slices of head coverage from which an image can show a face, whatever the classifier called it.
const HEAD_SLICES = 20;

/**
 * Whether a series can show a face: every recognised 3D anatomical scan, and any other single
 * volume of 20 slices or more (an unknown contrast, a 2D stack, a NIfTI without a sidecar).
 * Diffusion and time series are not: the Deface methods take one anatomical volume.
 */
export function showsHead(series) {
  if (series.isAnatomical3D) return true;
  const timeSeries = ["dwi", "func", "fmap"].includes(series.datatype) || series.volumes > 1;
  return !timeSeries && series.sliceCount >= HEAD_SLICES;
}

/** Whether a series can be defaced by `@neurodesk/deface` (MRI only). */
export function supportsDefacing(series) {
  return String(series?.modality ?? "MR").trim().toUpperCase() === "MR";
}

/**
 * Whether a series is saved and defaced before the naming CSV and the table rows have their say.
 * The pipeline's classification gives the base; the Advanced settings widen it.
 */
export function seriesDefaults(series, { method, defaceAnatOnly = true, skipDerived = true, includeNonAnat = false } = {}) {
  const unsafe = Boolean(series.isBurnedIn || series.incompleteHeader || series.isUnsupportedModality || series.errors?.length);
  let include = Boolean(series.defaultInclude) && !unsafe;
  if (!unsafe && series.suffix) {
    if (!skipDerived && series.isDerivedOrScout) include = true;
    const magnitude = series.isNonMagnitude === undefined
      ? !/magnitude/i.test(series.holdReason ?? "")
      : !series.isNonMagnitude;
    if (includeNonAnat && !series.isDerivedOrScout && !series.isAnatomical3D && magnitude) include = true;
  }
  return {
    defaultInclude: include,
    defaultDeface: supportsDefacing(series) && method !== "none" && (showsHead(series) || !defaceAnatOnly) ? "default" : "none",
  };
}

/** The study handed to buildPlan: the Advanced settings and the user's row choices as series defaults. */
export function studyForPlan(study, options, overrides = new Map()) {
  const series = study.series.map(item => {
    const choice = overrides.get(item.id) ?? {};
    const defaults = seriesDefaults(item, options);
    return {
      ...item,
      defaultInclude: choice.include ?? defaults.defaultInclude,
      defaultDeface: choice.deface ?? defaults.defaultDeface,
    };
  });
  return { ...study, series };
}

/** The plan as it runs: "default" becomes the chosen method, so the report states what was done. */
export function resolveMethods(plan, method) {
  const items = plan.items.map(item => ({ ...item, deface: item.deface === "default" ? method : item.deface }));
  return { ...plan, items };
}

const distinct = values => [...new Set(values.filter(Boolean))];

/** Every reason the plan cannot run, without duplicates. */
export function blockingErrors(plan) {
  return distinct([
    ...(plan.blockingErrors ?? plan.errors ?? []),
    ...plan.items.flatMap(item => item.include
      ? (item.errors ?? [])
      : (item.errors ?? []).filter(error => error.startsWith("CSV row ") || error.startsWith("Unmapped participant"))),
  ]);
}

/** Included series that would be saved with their faces, as the plan stands. */
export function undefacedCount(plan, method) {
  return plan.items.filter(item => item.include && (item.deface === "default" ? method : item.deface) === "none").length;
}

/**
 * Why the run cannot start: the plan's errors, an undefaced export nobody allowed, and an invalid
 * scrub policy. The disabled run button always has one of these beside the table.
 */
export function runBlockers(plan, { method = "allineate", allowUndefaced = false, policyError = "" } = {}) {
  const reasons = plan ? blockingErrors(plan) : [];
  if (plan && plan.items.length > 0 && plan.items.every(item => item.series?.isUnsupportedModality)) {
    reasons.push("No supported NIfTI imaging series found. Study De-identify converts volumetric MRI, CT, PET and NM series to NIfTI; 2D/projection modalities such as XA are not supported.");
  }
  const undefacedItems = plan && !allowUndefaced
    ? plan.items.filter(item => item.include && (item.deface === "default" ? method : item.deface) === "none")
    : [];
  if (undefacedItems.length) {
    if (undefacedItems.some(item => !supportsDefacing(item.series))) {
      reasons.push(`${undefacedItems.length} included series would be saved without defacing (defacing supports MRI only). Tick "Allow exporting without defacing" in Advanced settings to export CT, PET, NM or undefaced MRI.`);
    } else {
      reasons.push(`${undefacedItems.length} included series would be saved without defacing. Choose a defacing method, or tick "Allow exporting without defacing" in Advanced settings.`);
    }
  }
  if (policyError) reasons.push(`Fields to scrub, Always keep: ${policyError}`);
  return reasons;
}

/** Row numbers (as in the CSV file) of naming rows that matched no series. */
export function unusedRows(plan, mapping) {
  if (plan.unusedRuleRows) return plan.unusedRuleRows;
  const used = new Set(plan.items.flatMap(item => item.rules ?? []));
  return (mapping?.rows ?? []).filter(row => !used.has(row)).map(row => row.rowNumber);
}

// The pipeline's closed reason codes as the Status column and the technical log state them.
export const REASON_LABELS = Object.freeze({
  "conversion-failed": "conversion to NIfTI failed",
  "defacing-failed": "defacing failed",
  "defacing-unchanged": "defacing removed too little of the image",
  "defacing-geometry": "defacing changed the image grid unexpectedly",
  "defacing-datatype": "defacing changed the image data type unexpectedly",
  "undefaced-not-allowed": "it has no defacing and undefaced export is not allowed",
  "residual-identifier": "an original identifier remained in the output",
  "unsafe-source": "burned-in text, incomplete header or unsupported modality",
  "unsupported-suffix": "the converter made an image type that has no output name",
  "unequal-slice-spacing": "missing or unequal slices in source series",
  "invalid-sidecar": "its metadata could not be scrubbed",
});

/** Why a series was not saved, from the run's result row. Never holds a value from the source. */
export function failureReason(result) {
  const base = REASON_LABELS[result?.reasonCode] ?? (result?.status === "blocked" ? REASON_LABELS["residual-identifier"] : "processing failed");
  if (result?.reasonCode === "residual-identifier" && result?.residualFields?.length) {
    return `${base} (${result.residualFields.join(", ")})`;
  }
  return base;
}

// Reasons the study reader skips a file, for the technical log.
export const SKIP_LABELS = Object.freeze({
  "duplicate-path": "the same path was given twice",
  "system-file": "system files such as .DS_Store",
  "zip-archive": "ZIP archives (unzip them and drop the folder)",
  unsupported: "neither DICOM nor NIfTI",
  unreadable: "could not be read",
  "duplicate-sop": "duplicate DICOM images",
});

export const skipLabel = reason => SKIP_LABELS[reason] ?? "not used";

const NOTE_LABELS = Object.freeze({
  "dropped-roi-overlay": "ROI overlay omitted",
  "used-tilt-corrected-image": "tilt-corrected image used",
});

/** What the run did to one saved series: fields removed, sequence words kept, converter adjustments, and a face left in. */
function scrubSummary(result) {
  const count = result.removedCount ?? 0;
  const parts = [`${count} field${count === 1 ? "" : "s"} removed`];
  if (result.keptFreeTextTokens?.length) parts.push(`kept: ${result.keptFreeTextTokens.join(", ")}`);
  for (const note of result.notes ?? []) {
    if (NOTE_LABELS[note]) parts.push(NOTE_LABELS[note]);
  }
  if (result.defaced === false) parts.push("undefaced");
  return parts.join(" · ");
}

/**
 * One table row per series. `results` are the run's rows, keyed by series id; `live` holds the
 * stage of the series in progress. Nothing here is logged: `original` is for the table only.
 */
export function planRows(plan, { results = new Map(), live = new Map(), method = "allineate" } = {}) {
  return plan.items.map((item, index) => {
    const series = item.series ?? {};
    const result = results.get(item.id);
    const errors = distinct(item.errors ?? []);
    const csv = field => (item.rules ?? []).some(rule => rule[field] !== undefined && rule[field] !== "");
    const unsafe = Boolean(series.isBurnedIn || series.incompleteHeader);
    const unconvertible = Boolean(series.isUnsupportedModality);
    let status = "Ready";
    let flag = "";
    const review = result?.status === "completed" && Boolean(result.reviewRequired || result.keptFreeTextTokens?.length);
    if (result?.status === "completed") {
      status = review ? "Saved · review before sharing" : "Saved";
      flag = review ? "review" : "";
    } else if (result) {
      status = `Not saved: ${failureReason(result)}`;
      flag = "failed";
    } else if (live.has(item.id)) {
      status = live.get(item.id);
    } else if (errors.length) {
      status = errors.join(" ");
      flag = "attention";
    } else if (!item.include) {
      status = series.holdReason ? `Left out: ${series.holdReason}` : "Left out";
      flag = "excluded";
    } else if (series.holdReason) {
      status = `Review: ${series.holdReason}`;
      flag = "attention";
    } else if (item.normalizedMatch) {
      status = "Ready · verify normalized match";
      flag = "attention";
    }
    const resolved = item.deface === "default" ? method : item.deface;
    const images = (result?.outputs ?? []).filter(output => output.endsWith(".nii.gz"));
    return {
      id: item.id,
      number: index + 1,
      include: Boolean(item.include),
      includeLocked: unsafe || unconvertible || csv("include"),
      original: {
        participant: distinct([series.patientName, series.patientId]).join(" · ") || series.sourceFolder || "",
        source: item.source ?? "",
        date: series.studyDate ?? "",
        seriesNumber: series.seriesNumber ?? "",
        description: series.description ?? "",
      },
      type: unconvertible && series.displayModality
        ? series.displayModality
        : (distinct([item.datatype, item.suffix]).join(" · ") || "unknown"),
      path: item.include ? item.path ?? item.outputPath ?? "" : "",
      outputs: result?.outputs ?? [],
      images,
      deface: item.deface,
      defaceLocked: unsafe || unconvertible || !supportsDefacing(series) || csv("deface"),
      undefaced: Boolean(item.include) && resolved === "none",
      scrubbed: result?.status === "completed" ? scrubSummary(result) : "",
      review,
      status,
      flag,
      viewable: result?.status === "completed" && images.length > 0,
      comparable: (!result || images.length === 1) && series.volumes === 1 && resolved !== "none" && keepsInputGrid(resolved),
    };
  });
}

/** Whether a row passes the Study table's filter. */
export function rowMatchesFilter(row, filter) {
  if (filter === "attention") return ["attention", "failed", "review"].includes(row.flag);
  if (filter === "excluded") return !row.include;
  if (filter === "failed") return row.flag === "failed";
  return true;
}

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : (word.endsWith("s") ? "" : "s")}`;

/** The line above the Study table: the plan before a run, the audit after it. */
export function summaryLine(study, rows, report) {
  if (report) {
    const removed = report.series.reduce((sum, row) => sum + (row.removedCount ?? 0), 0);
    const parts = [`${plural(report.completed, "series")} saved`, `${removed} sidecar fields removed`];
    const notSaved = report.failed + (report.blocked ?? 0);
    if (notSaved) parts.push(`${notSaved} not saved`);
    const review = report.series.filter(row => row.status === "completed" && row.reviewRequired).length;
    if (review) parts.push(`${review} to review`);
    parts.push("0 known identifiers found in saved files");
    return parts.join(" · ");
  }
  const named = rows.filter(row => row.include && row.path).length;
  const parts = [
    plural(study.participants.length, "participant"),
    plural(rows.length, "series"),
    `${named} named`,
    `${rows.filter(row => !row.include).length} left out`,
  ];
  const undefaced = rows.filter(row => row.undefaced).length;
  if (undefaced) parts.push(`${undefaced} without defacing`);
  return parts.join(" · ");
}
