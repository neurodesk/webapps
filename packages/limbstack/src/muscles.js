/**
 * Limb and whole-body muscle taxonomy, MuscleMap label-space mappings
 * (wholebody v1.4, thigh v0.0, pelvis v0.0, leg v0.0, forearm v0.0),
 * workshop tractography targets (tractography_Leg.txt & tractography_Arm.txt),
 * anatomical region inference, and NiiVue label colormaps.
 */

function hslToRgb(h, s, l) {
  const sn = s / 100;
  const ln = l / 100;
  const c = (1 - Math.abs(2 * ln - 1)) * sn;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = ln - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return [
    Math.round((r + m) * 255),
    Math.round((g + m) * 255),
    Math.round((b + m) * 255),
  ];
}

function distinctColor(index) {
  const hue = (index * 137.508) % 360;
  const saturation = 68 + (index % 3) * 10;
  const lightness = 46 + (index % 4) * 6;
  return hslToRgb(hue, saturation, lightness);
}

export const WORKSHOP_LEG_MUSCLES = [
  { code: "GM", name: "Medial Gastrocnemius", region: "leg", defaultTracks: 1000, color: [230, 57, 70], wholebodyValues: [8141, 8142] },
  { code: "GL", name: "Lateral Gastrocnemius", region: "leg", defaultTracks: 1000, color: [244, 162, 97], wholebodyValues: [8151, 8152] },
  { code: "SOL", name: "Soleus", region: "leg", defaultTracks: 3000, color: [42, 157, 143], wholebodyValues: [8131, 8132] },
  { code: "TP", name: "Tibialis Posterior", region: "leg", defaultTracks: 1000, color: [69, 123, 157], wholebodyValues: [8111, 8112] },
  { code: "FIB", name: "Peroneus Longus", region: "leg", defaultTracks: 1000, color: [155, 93, 229], wholebodyValues: [8121, 8122] },
  { code: "EXT", name: "Extensor Digitorum / Hallucis Longus", region: "leg", defaultTracks: 1000, color: [241, 91, 181], wholebodyValues: [8191, 8192] },
  { code: "TA", name: "Tibialis Anterior", region: "leg", defaultTracks: 1000, color: [0, 187, 249], wholebodyValues: [8101, 8102] },
  { code: "POP", name: "Popliteus", region: "leg", defaultTracks: 500, color: [254, 228, 64], wholebodyValues: [8211, 8212] },
  { code: "FDL", name: "Flexor Digitorum Longus", region: "leg", defaultTracks: 1000, color: [144, 190, 109], wholebodyValues: [8201, 8202] },
  { code: "FHL", name: "Flexor Hallucis Longus", region: "leg", defaultTracks: 1000, color: [249, 132, 74], wholebodyValues: [8181, 8182] },
  { code: "PLT", name: "Plantaris", region: "leg", defaultTracks: 500, color: [181, 131, 141], wholebodyValues: [8221, 8222] },
];

export const MUSCLEMAP_THIGH_MUSCLES = [
  { code: "VL", name: "Vastus Lateralis", region: "thigh", defaultTracks: 1500, color: [230, 57, 70], wholebodyValues: [7101, 7102], thighV0Values: [1, 2] },
  { code: "VI", name: "Vastus Intermedius", region: "thigh", defaultTracks: 1200, color: [244, 162, 97], wholebodyValues: [7111, 7112], thighV0Values: [3, 4] },
  { code: "VM", name: "Vastus Medialis", region: "thigh", defaultTracks: 1200, color: [42, 157, 143], wholebodyValues: [7121, 7122], thighV0Values: [5, 6] },
  { code: "RF", name: "Rectus Femoris", region: "thigh", defaultTracks: 1200, color: [0, 187, 249], wholebodyValues: [7131, 7132], thighV0Values: [7, 8] },
  { code: "SAR", name: "Sartorius", region: "thigh", defaultTracks: 1000, color: [155, 93, 229], wholebodyValues: [7141, 7142], thighV0Values: [9, 10] },
  { code: "GRA", name: "Gracilis", region: "thigh", defaultTracks: 1000, color: [241, 91, 181], wholebodyValues: [7151, 7152], thighV0Values: [11, 12] },
  { code: "SM", name: "Semimembranosus", region: "thigh", defaultTracks: 1200, color: [254, 228, 64], wholebodyValues: [7161, 7162], thighV0Values: [13, 14] },
  { code: "ST", name: "Semitendinosus", region: "thigh", defaultTracks: 1000, color: [144, 190, 109], wholebodyValues: [7171, 7172], thighV0Values: [15, 16] },
  { code: "BFLH", name: "Biceps Femoris Long Head", region: "thigh", defaultTracks: 1200, color: [249, 132, 74], wholebodyValues: [7181, 7182], thighV0Values: [17, 18] },
  { code: "BFSH", name: "Biceps Femoris Short Head", region: "thigh", defaultTracks: 1000, color: [69, 123, 157], wholebodyValues: [7191, 7192], thighV0Values: [19, 20] },
  { code: "AM", name: "Adductor Magnus", region: "thigh", defaultTracks: 1500, color: [181, 131, 141], wholebodyValues: [7201, 7202], thighV0Values: [21, 22] },
  { code: "AL", name: "Adductor Longus", region: "thigh", defaultTracks: 1000, color: [72, 202, 228], wholebodyValues: [7211, 7212], thighV0Values: [23, 24] },
  { code: "AB", name: "Adductor Brevis", region: "thigh", defaultTracks: 1000, color: [138, 201, 38], wholebodyValues: [7221, 7222], thighV0Values: [25, 26] },
];

export const MUSCLEMAP_PELVIS_MUSCLES = [
  { code: "GMIN", name: "Gluteus Minimus", region: "pelvis", defaultTracks: 1000, color: [255, 89, 94], wholebodyValues: [6101, 6102], pelvisV0Values: [1, 2] },
  { code: "GMED", name: "Gluteus Medius", region: "pelvis", defaultTracks: 1200, color: [255, 202, 58], wholebodyValues: [6111, 6112], pelvisV0Values: [3, 4] },
  { code: "GMAX", name: "Gluteus Maximus", region: "pelvis", defaultTracks: 1500, color: [231, 111, 81], wholebodyValues: [6121, 6122], pelvisV0Values: [5, 6] },
  { code: "TFL", name: "Tensor Fasciae Latae", region: "pelvis", defaultTracks: 1000, color: [25, 130, 196], wholebodyValues: [6131, 6132], pelvisV0Values: [7, 8] },
  { code: "ILI", name: "Iliacus", region: "pelvis", defaultTracks: 1000, color: [106, 76, 147], wholebodyValues: [6141, 6142] },
  { code: "PIR", name: "Piriformis", region: "pelvis", defaultTracks: 800, color: [42, 111, 151], wholebodyValues: [6181, 6182] },
  { code: "PEC", name: "Pectineus", region: "pelvis", defaultTracks: 800, color: [255, 159, 28], wholebodyValues: [6191, 6192] },
  { code: "OI", name: "Obturator Internus", region: "pelvis", defaultTracks: 800, color: [46, 196, 182], wholebodyValues: [6201, 6202] },
  { code: "OE", name: "Obturator Externus", region: "pelvis", defaultTracks: 800, color: [214, 40, 40], wholebodyValues: [6211, 6212] },
  { code: "GQF", name: "Gemelli & Quadratus Femoris", region: "pelvis", defaultTracks: 800, color: [167, 139, 250], wholebodyValues: [6221, 6222] },
];

export const MUSCLEMAP_UPPER_BODY_MUSCLES = [
  { code: "LS", name: "Levator Scapulae", region: "neck", defaultTracks: 1000, color: distinctColor(0), wholebodyValues: [1101, 1102] },
  { code: "SCMF", name: "Semispinalis Cervicis & Multifidus", region: "neck", defaultTracks: 1000, color: distinctColor(1), wholebodyValues: [1111, 1112] },
  { code: "SCAP", name: "Semispinalis Capitis", region: "neck", defaultTracks: 1000, color: distinctColor(2), wholebodyValues: [1121, 1122] },
  { code: "SPLC", name: "Splenius Capitis", region: "neck", defaultTracks: 1000, color: distinctColor(3), wholebodyValues: [1131, 1132] },
  { code: "SCM", name: "Sternocleidomastoid", region: "neck", defaultTracks: 1000, color: distinctColor(4), wholebodyValues: [1141, 1142] },
  { code: "LC", name: "Longus Colli", region: "neck", defaultTracks: 1000, color: distinctColor(5), wholebodyValues: [1151, 1152] },
  { code: "TRAP", name: "Trapezius", region: "neck", defaultTracks: 1000, color: distinctColor(6), wholebodyValues: [1161, 1162] },
  { code: "SSP", name: "Supraspinatus", region: "shoulder", defaultTracks: 1000, color: distinctColor(7), wholebodyValues: [2101, 2102] },
  { code: "SSC", name: "Subscapularis", region: "shoulder", defaultTracks: 1000, color: distinctColor(8), wholebodyValues: [2111, 2112] },
  { code: "ISP", name: "Infraspinatus", region: "shoulder", defaultTracks: 1000, color: distinctColor(9), wholebodyValues: [2121, 2122] },
  { code: "DELT", name: "Deltoid", region: "shoulder", defaultTracks: 1000, color: distinctColor(10), wholebodyValues: [2141, 2142] },
  { code: "RHB", name: "Rhomboid", region: "thorax", defaultTracks: 1000, color: distinctColor(11), wholebodyValues: [4101, 4102] },
  { code: "TLMF", name: "Thoracolumbar Multifidus", region: "abdomen", defaultTracks: 1000, color: distinctColor(12), wholebodyValues: [5101, 5102] },
  { code: "ES", name: "Erector Spinae", region: "abdomen", defaultTracks: 1000, color: distinctColor(13), wholebodyValues: [5111, 5112] },
  { code: "PM", name: "Psoas Major", region: "abdomen", defaultTracks: 1000, color: distinctColor(14), wholebodyValues: [5121, 5122] },
  { code: "QL", name: "Quadratus Lumborum", region: "abdomen", defaultTracks: 1000, color: distinctColor(15), wholebodyValues: [5131, 5132] },
  { code: "LD", name: "Latissimus Dorsi", region: "abdomen", defaultTracks: 1000, color: distinctColor(16), wholebodyValues: [5141, 5142] },
];

export const MUSCLEMAP_WHOLEBODY_MUSCLES = [
  ...MUSCLEMAP_UPPER_BODY_MUSCLES,
  ...MUSCLEMAP_PELVIS_MUSCLES,
  ...MUSCLEMAP_THIGH_MUSCLES,
  ...WORKSHOP_LEG_MUSCLES,
];

export const WORKSHOP_ARM_MUSCLES = [
  { code: "ANC", name: "Anconeus", defaultTracks: 1000, color: [230, 57, 70] },
  { code: "APL", name: "Abductor Pollicis Longus", defaultTracks: 1000, color: [244, 162, 97] },
  { code: "BR", name: "Brachioradialis", defaultTracks: 1000, color: [42, 157, 143] },
  { code: "ECR", name: "Extensor Carpi Radialis", defaultTracks: 1000, color: [69, 123, 157] },
  { code: "ECU", name: "Extensor Carpi Ulnaris", defaultTracks: 1000, color: [155, 93, 229] },
  { code: "ED", name: "Extensor Digitorum", defaultTracks: 1000, color: [241, 91, 181] },
  { code: "EDM", name: "Extensor Digiti Minimi", defaultTracks: 1000, color: [0, 187, 249] },
  { code: "EI", name: "Extensor Indicis", defaultTracks: 1000, color: [254, 228, 64] },
  { code: "EPB", name: "Extensor Pollicis Brevis", defaultTracks: 1000, color: [144, 190, 109] },
  { code: "EPL", name: "Extensor Pollicis Longus", defaultTracks: 1000, color: [249, 132, 74] },
  { code: "FCR", name: "Flexor Carpi Radialis", defaultTracks: 1000, color: [181, 131, 141] },
  { code: "FCU", name: "Flexor Carpi Ulnaris", defaultTracks: 1000, color: [72, 202, 228] },
  { code: "FDP", name: "Flexor Digitorum Profundus", defaultTracks: 1000, color: [231, 111, 81] },
  { code: "FDS", name: "Flexor Digitorum Superficialis", defaultTracks: 1000, color: [42, 111, 151] },
  { code: "FPL", name: "Flexor Pollicis Longus", defaultTracks: 1000, color: [138, 201, 38] },
  { code: "PQ", name: "Pronator Quadratus", defaultTracks: 1000, color: [255, 202, 58] },
  { code: "PT", name: "Pronator Teres", defaultTracks: 1000, color: [106, 76, 147] },
  { code: "SUP", name: "Supinator", defaultTracks: 1000, color: [25, 130, 196] },
  { code: "PL", name: "Palmaris Longus", defaultTracks: 1000, color: [255, 89, 94] },
];

export const WORKSHOP_MUSCLE_CODES = WORKSHOP_LEG_MUSCLES.map((m) => m.code);
export const WORKSHOP_ARM_MUSCLE_CODES = WORKSHOP_ARM_MUSCLES.map((m) => m.code);
export const WORKSHOP_ALL_MUSCLE_CODES = [...WORKSHOP_MUSCLE_CODES, ...WORKSHOP_ARM_MUSCLE_CODES];

export const WHOLEBODY_BONE_NAMES = new Map([
  [6151, "Ilium (L)"],
  [6152, "Ilium (R)"],
  [6160, "Sacrum"],
  [6171, "Femur (L)"],
  [6172, "Femur (R)"],
  [7231, "Patella (L)"],
  [7232, "Patella (R)"],
  [8161, "Tibia (L)"],
  [8162, "Tibia (R)"],
  [8171, "Fibula (L)"],
  [8172, "Fibula (R)"],
]);

export const WHOLEBODY_BONE_VALUES = new Set(WHOLEBODY_BONE_NAMES.keys());

const V0_BONE_NAMES = {
  "musclemap-leg-v0.0": new Map([
    [11, "Tibia (L)"],
    [12, "Tibia (R)"],
    [13, "Fibula (L)"],
    [14, "Fibula (R)"],
  ]),
  "musclemap-forearm-v0.0": new Map([
    [2, "Radius"],
    [3, "Ulna"],
  ]),
};

/** Bone names by label value. Uploaded maps that mix known and custom labels may hold whole-body bones. */
export function boneNames(labelSpaceId) {
  return V0_BONE_NAMES[labelSpaceId] ?? WHOLEBODY_BONE_NAMES;
}

export const LEG_V0_MUSCLES = [
  { code: "ANT", name: "Anterior Compartment", defaultTracks: 1000, color: [0, 187, 249], values: [1, 2] },
  { code: "DP", name: "Deep Posterior Compartment", defaultTracks: 1000, color: [69, 123, 157], values: [3, 4] },
  { code: "LAT", name: "Lateral Compartment", defaultTracks: 1000, color: [155, 93, 229], values: [5, 6] },
  { code: "SOL", name: "Soleus", defaultTracks: 3000, color: [42, 157, 143], values: [7, 8] },
  { code: "GAS", name: "Gastrocnemius", defaultTracks: 1500, color: [230, 57, 70], values: [9, 10] },
];

export const FOREARM_V0_MUSCLES = [
  { code: "FLEX", name: "Flexor Compartment", defaultTracks: 1500, color: [42, 157, 143], values: [5] },
  { code: "EXT", name: "Extensor Compartment", defaultTracks: 1500, color: [0, 187, 249], values: [4] },
  { code: "OTH", name: "Other Forearm Muscles", defaultTracks: 1000, color: [244, 162, 97], values: [1] },
];

const FALLBACK_COLORS = [
  [230, 57, 70], [42, 157, 143], [0, 187, 249], [244, 162, 97],
  [155, 93, 229], [241, 91, 181], [144, 190, 109], [254, 228, 64],
  [69, 123, 157], [249, 132, 74], [181, 131, 141], [72, 202, 228],
];

const WHOLEBODY_MUSCLE_VALUES = new Set();
const WHOLEBODY_REGION_BY_VALUE = new Map();
for (const def of MUSCLEMAP_WHOLEBODY_MUSCLES) {
  for (const lv of def.wholebodyValues) {
    WHOLEBODY_MUSCLE_VALUES.add(lv);
    WHOLEBODY_REGION_BY_VALUE.set(lv, def.region);
  }
}
for (const boneVal of WHOLEBODY_BONE_VALUES) {
  if (boneVal >= 8000) WHOLEBODY_REGION_BY_VALUE.set(boneVal, "leg");
  else if (boneVal >= 7000) WHOLEBODY_REGION_BY_VALUE.set(boneVal, "thigh");
  else WHOLEBODY_REGION_BY_VALUE.set(boneVal, "pelvis");
}

const THIGH_FILENAME_RE = /(?:thigh|femur|femoris|biceps[\s._-]*femor|quadriceps|hamstring|glute|pelvis|(?:^|[^a-z])(?:quad|hip)(?:[^a-z]|$))/i;
const LEG_FILENAME_RE = /(?:calf|gastroc(?:nemius)?|soleus|triceps[\s._-]*surae|tibialis|tibia|fibula|achilles|(?:^|[^a-z])(?:leg|shank)(?:[^a-z]|$))/i;
const ARM_FILENAME_RE = /(?:forearm|biceps(?![\s._-]*femor)|triceps(?![\s._-]*surae)|brachioradialis|(?:^|[^a-z])arm(?:[^a-z]|$))/i;

/**
 * Infer anatomical region ("arm", "thigh", or "leg") from a filename.
 * Unambiguous multi-syllable anatomical terms match as substrings (so CamelCase
 * compounds like `LeftForearm_T2.nii.gz`, `MidCalf_FSE.nii.gz`, and
 * `tibialis_anterior.nii.gz` match), lower-limb anatomical compounds
 * (`biceps.femoris`, `triceps_surae`) take precedence over generic arm terms,
 * and short ambiguous words (`arm`, `leg`, `shank`, `quad`, `hip`) require
 * non-letter boundaries so `warm` / `legacy` never false-match.
 */
export function inferBodyPartFromFilename(filename) {
  const name = String(filename || "");
  if (THIGH_FILENAME_RE.test(name)) return "thigh";
  if (LEG_FILENAME_RE.test(name)) return "leg";
  if (ARM_FILENAME_RE.test(name)) return "arm";
  return null;
}

const ALL_BY_CODE = new Map([
  ...MUSCLEMAP_WHOLEBODY_MUSCLES.map((m) => [m.code, m]),
  ...WORKSHOP_ARM_MUSCLES.map((m) => [m.code, m]),
]);

const SIDES = {
  left: { suffix: "_L", sideLabel: " (L)", side: "left" },
  right: { suffix: "_R", sideLabel: " (R)", side: "right" },
};
const NO_SIDE = { suffix: "", sideLabel: "", side: null };

/** ROI codes name the tract files and key the metrics, so no two may match, even where file names ignore case. */
function withUniqueCodes(rois) {
  const key = (code) => code.toUpperCase();
  const count = new Map();
  for (const { code } of rois) count.set(key(code), (count.get(key(code)) ?? 0) + 1);
  const taken = new Set();
  return rois.map((roi) => {
    let code = roi.code;
    for (let n = 2; taken.has(key(code)); n++) code = `${roi.code}_${n}`;
    taken.add(key(code));
    const name = count.get(key(roi.code)) > 1 ? `${roi.name} (${roi.file ?? code})` : roi.name;
    return { ...roi, code, name };
  });
}

function pushBilateralRois(rois, def, values, counts, minVoxels, source) {
  // Odd value = Left, even value = Right in MuscleMap wholebody v1.4, thigh/pelvis/leg v0.0.
  const sides = values.length === 2
    ? [
        { lv: values[0], ...SIDES.left },
        { lv: values[1], ...SIDES.right },
      ]
    : values.map((lv) => ({ lv, ...NO_SIDE }));

  for (const s of sides) {
    const c = counts.get(s.lv) ?? 0;
    if (c >= minVoxels) {
      rois.push({
        code: `${def.code}${s.suffix}`,
        name: `${def.name}${s.sideLabel}`,
        region: def.region ?? null,
        side: s.side,
        labelValues: [s.lv],
        color: def.color,
        defaultTracks: def.defaultTracks,
        voxelCount: c,
        source,
      });
    }
  }
}

function detectLabelSpaceFromCounts(counts) {
  let knownMuscle = 0;
  let knownBone = 0;
  let total = 0;
  for (const id of counts.keys()) {
    total++;
    if (WHOLEBODY_MUSCLE_VALUES.has(id)) knownMuscle++;
    else if (WHOLEBODY_BONE_VALUES.has(id)) knownBone++;
  }
  const knownWholebody = knownMuscle + knownBone;
  if (knownMuscle === 0 || total === 0) {
    return "custom";
  }
  if (knownWholebody === total) {
    return "musclemap-wholebody-v1.4";
  }
  if (knownWholebody >= 2 && knownWholebody / total >= 0.8) {
    return "musclemap-wholebody-v1.4";
  }
  return "custom";
}

export function detectLabelSpace(labelMapVolume, labelScheme = "auto") {
  if (!labelMapVolume?.data || labelScheme !== "auto") return "custom";
  const counts = new Map();
  const data = labelMapVolume.data;
  for (let i = 0; i < data.length; i++) {
    const v = Math.round(data[i]);
    if (v > 0) counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  return detectLabelSpaceFromCounts(counts);
}

/**
 * Infer the anatomical region ("leg", "thigh", or "arm") from MuscleMap whole-body
 * label values when available, falling back to study filenames and classifier default.
 */
export function inferAnatomicalRegion({
  labelMapVolume = null,
  filenames = [],
  fallbackBodyPart = "leg",
} = {}) {
  if (labelMapVolume?.data) {
    const data = labelMapVolume.data;
    const step = Math.max(1, Math.floor(data.length / 50000));
    const sampledCounts = new Map();
    let thighPelvis = 0;
    let leg = 0;
    for (let i = 0; i < data.length; i += step) {
      const v = Math.round(data[i]);
      if (v <= 0) continue;
      sampledCounts.set(v, (sampledCounts.get(v) ?? 0) + 1);
      const region = WHOLEBODY_REGION_BY_VALUE.get(v);
      if (region === "thigh" || region === "pelvis") thighPelvis++;
      else if (region === "leg") leg++;
    }
    if (detectLabelSpaceFromCounts(sampledCounts) === "musclemap-wholebody-v1.4") {
      if (thighPelvis > 0 && thighPelvis >= leg) return "thigh";
      if (leg > 0 && leg > thighPelvis) return "leg";
    }
  }

  for (const rawName of filenames) {
    const inferred = inferBodyPartFromFilename(rawName);
    if (inferred) return inferred;
  }

  return fallbackBodyPart ?? "leg";
}

/**
 * Extract trackable muscle ROIs from either:
 *   1. A MuscleMap segmentation volume (whole-body v1.4 incl. pelvis/thigh/leg, thigh/pelvis/leg/forearm v0.0)
 *   2. An uploaded integer label map (auto-detecting MuscleMap whole-body labels under `labelScheme: "auto"`,
 *      preserving generic `ROI<id>` names under `"generic"`, or mapping 1..11 under `"workshop-leg"`)
 *   3. Individual binary muscle masks ({ muscleCode, side, volume }) covering leg, arm, or custom ROIs
 */
export function extractMuscleRois({
  labelMapVolume = null,
  labelSpaceId = null,
  labelScheme = "auto", // 'auto' | 'generic' | 'workshop-leg'
  muscleMasks = [],
  minVoxels = 20,
} = {}) {
  // Case 1: individual named binary muscle masks (GM.nii.gz, SOL.nii.gz, ECR.nii.gz, ...)
  if (muscleMasks && muscleMasks.length > 0) {
    return withUniqueCodes(muscleMasks.map((entry, idx) => {
      const code = entry.muscleCode ?? `ROI${idx + 1}`;
      const ref = ALL_BY_CODE.get(code.toUpperCase()) ?? null;
      const { suffix, sideLabel, side } = SIDES[entry.side] ?? NO_SIDE;
      let count = 0;
      const d = entry.volume.data;
      for (let i = 0; i < d.length; i++) if (d[i] > 0.5) count++;
      return {
        code: `${ref?.code ?? code}${suffix}`,
        name: `${ref?.name ?? code}${sideLabel}`,
        file: entry.name,
        region: ref?.region ?? null,
        side,
        labelValues: [1],
        color: ref?.color ?? FALLBACK_COLORS[idx % FALLBACK_COLORS.length],
        defaultTracks: ref?.defaultTracks ?? 1000,
        voxelCount: count,
        maskVolume: entry.volume,
        source: "uploaded-mask",
      };
    }).filter((r) => r.voxelCount >= minVoxels));
  }

  if (!labelMapVolume) return [];

  // Count voxel frequencies in label map
  const counts = new Map();
  const data = labelMapVolume.data;
  for (let i = 0; i < data.length; i++) {
    const v = Math.round(data[i]);
    if (v > 0) counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  if (counts.size === 0) return [];

  const detectedSpace = labelSpaceId ?? (labelScheme === "auto" ? detectLabelSpaceFromCounts(counts) : "custom");

  if (detectedSpace === "musclemap-wholebody-v1.4") {
    const rois = [];
    const handled = new Set(WHOLEBODY_BONE_VALUES);
    for (const def of MUSCLEMAP_WHOLEBODY_MUSCLES) {
      for (const lv of def.wholebodyValues) handled.add(lv);
      pushBilateralRois(rois, def, def.wholebodyValues, counts, minVoxels, "musclemap-wholebody-v1.4");
    }
    const extraIds = [...counts.keys()]
      .filter((id) => !handled.has(id) && (counts.get(id) ?? 0) >= minVoxels)
      .sort((a, b) => a - b);
    for (const id of extraIds) {
      rois.push({
        code: `ROI${id}`,
        name: `Region ${id}`,
        region: null,
        side: null,
        labelValues: [id],
        color: distinctColor(rois.length),
        defaultTracks: 1000,
        voxelCount: counts.get(id),
        source: "uploaded-labelmap",
      });
    }
    return rois;
  }

  if (detectedSpace === "musclemap-thigh-v0.0") {
    const rois = [];
    for (const def of MUSCLEMAP_THIGH_MUSCLES) {
      if (def.thighV0Values) {
        pushBilateralRois(rois, def, def.thighV0Values, counts, minVoxels, "musclemap-thigh-v0.0");
      }
    }
    return rois;
  }

  if (detectedSpace === "musclemap-pelvis-v0.0") {
    const rois = [];
    for (const def of MUSCLEMAP_PELVIS_MUSCLES) {
      if (def.pelvisV0Values) {
        pushBilateralRois(rois, def, def.pelvisV0Values, counts, minVoxels, "musclemap-pelvis-v0.0");
      }
    }
    return rois;
  }

  if (detectedSpace === "musclemap-leg-v0.0") {
    const rois = [];
    for (const def of LEG_V0_MUSCLES) {
      pushBilateralRois(rois, def, def.values, counts, minVoxels, "musclemap-leg-v0.0");
    }
    return rois;
  }

  if (detectedSpace === "musclemap-forearm-v0.0") {
    const rois = [];
    for (const def of FOREARM_V0_MUSCLES) {
      pushBilateralRois(rois, def, def.values, counts, minVoxels, "musclemap-forearm-v0.0");
    }
    return rois;
  }

  // Uploaded integer label map: use generic ROI names unless explicit workshop-leg scheme is requested
  const sortedIds = [...counts.keys()].sort((a, b) => a - b);
  return sortedIds
    .filter((id) => (counts.get(id) ?? 0) >= minVoxels)
    .map((id, idx) => {
      const ref = labelScheme === "workshop-leg" && id >= 1 && id <= WORKSHOP_LEG_MUSCLES.length
        ? WORKSHOP_LEG_MUSCLES[id - 1]
        : null;
      return {
        code: ref ? ref.code : `ROI${id}`,
        name: ref ? ref.name : `Region ${id}`,
        region: ref?.region ?? null,
        side: null,
        labelValues: [id],
        color: ref ? ref.color : (FALLBACK_COLORS[idx] ?? distinctColor(idx)),
        defaultTracks: ref ? ref.defaultTracks : 1000,
        voxelCount: counts.get(id),
        source: ref ? "workshop-leg-labelmap" : "uploaded-labelmap",
      };
    });
}

/**
 * Build a NiiVue 1.0 discrete label colormap ({ R, G, B, A, I, labels }) covering
 * background 0 plus contiguous display indices 1..K for an ordered list of ROIs.
 */
export function buildRoiDisplayColormap(rois = []) {
  const R = [0];
  const G = [0];
  const B = [0];
  const A = [0];
  const I = [0];
  const labels = ["Background"];
  for (let i = 0; i < rois.length && i < 255; i++) {
    const roi = rois[i];
    const rgb = Array.isArray(roi?.color) && roi.color.length >= 3 ? roi.color : distinctColor(i);
    R.push(rgb[0]);
    G.push(rgb[1]);
    B.push(rgb[2]);
    A.push(255);
    I.push(i + 1);
    labels.push(roi?.name ? `${roi.code} (${roi.name})` : (roi?.code ?? `ROI ${i + 1}`));
  }
  return { R, G, B, A, I, labels };
}

/**
 * Build a NiiVue 1.0 drawing/overlay label colormap covering every remapped uint8
 * edit label 1..K (up to 254) so indices >= 7 are vivid and opaque during MaskEditor
 * sessions instead of transparent under NiiVue's default 7-color drawing palette.
 * Labels of an earlier edit (`keptLabels`: original value -> { color }) keep their colour, because
 * custom ROIs are coloured by position and move up when one before them is erased.
 */
export function buildEditableLabelColormap(editToOrig, rois = [], editLabelNames = {}, keptLabels = new Map()) {
  const roiByOrig = new Map();
  for (const roi of rois ?? []) {
    for (const lv of roi.labelValues ?? []) roiByOrig.set(lv, roi);
  }
  let maxEditId = 0;
  if (editToOrig instanceof Map) {
    for (const editId of editToOrig.keys()) {
      if (Number.isInteger(editId) && editId > maxEditId && editId <= 255) maxEditId = editId;
    }
  }
  const R = [0];
  const G = [0];
  const B = [0];
  const A = [0];
  const I = [0];
  const labels = ["Background"];
  for (let editId = 1; editId <= maxEditId; editId++) {
    const orig = editToOrig.get(editId);
    const roi = orig !== undefined ? roiByOrig.get(orig) : null;
    const color = keptLabels.get(orig)?.color ?? roi?.color;
    const rgb = Array.isArray(color) && color.length >= 3 ? color : distinctColor(editId - 1);
    R.push(rgb[0]);
    G.push(rgb[1]);
    B.push(rgb[2]);
    A.push(255);
    I.push(editId);
    labels.push(
      editLabelNames?.[editId]
      ?? (roi ? `${roi.code} (${roi.name})` : (orig !== undefined ? (WHOLEBODY_BONE_NAMES.get(orig) ?? `Label ${orig}`) : `Label ${editId}`)),
    );
  }
  return { R, G, B, A, I, labels };
}

/**
 * Create a binary Float32 mask volume (values 0/1) for a single ROI from a label map.
 */
export function buildBinaryRoiMask(labelMapVolume, labelValues) {
  const allowed = new Set(labelValues);
  const src = labelMapVolume.data;
  const out = new Float32Array(src.length);
  for (let i = 0; i < src.length; i++) {
    if (allowed.has(Math.round(src[i]))) out[i] = 1;
  }
  return {
    dims: labelMapVolume.dims.slice(0, 3),
    affine: new Float64Array(labelMapVolume.affine),
    data: out,
  };
}
