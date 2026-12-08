/**
 * Lower-leg and forearm muscle taxonomy, MuscleMap label-space mappings
 * (wholebody v1.4, leg v0.0, forearm v0.0), workshop tractography targets
 * (tractography_Leg.txt & tractography_Arm.txt), and distinct visualization colors.
 */

export const WORKSHOP_LEG_MUSCLES = [
  { code: "GM", name: "Medial Gastrocnemius", defaultTracks: 1000, color: [230, 57, 70], wholebodyValues: [8141, 8142] },
  { code: "GL", name: "Lateral Gastrocnemius", defaultTracks: 1000, color: [244, 162, 97], wholebodyValues: [8151, 8152] },
  { code: "SOL", name: "Soleus", defaultTracks: 3000, color: [42, 157, 143], wholebodyValues: [8131, 8132] },
  { code: "TP", name: "Tibialis Posterior", defaultTracks: 1000, color: [69, 123, 157], wholebodyValues: [8111, 8112] },
  { code: "FIB", name: "Peroneus Longus", defaultTracks: 1000, color: [155, 93, 229], wholebodyValues: [8121, 8122] },
  { code: "EXT", name: "Extensor Digitorum / Hallucis Longus", defaultTracks: 1000, color: [241, 91, 181], wholebodyValues: [8191, 8192] },
  { code: "TA", name: "Tibialis Anterior", defaultTracks: 1000, color: [0, 187, 249], wholebodyValues: [8101, 8102] },
  { code: "POP", name: "Popliteus", defaultTracks: 500, color: [254, 228, 64], wholebodyValues: [8211, 8212] },
  { code: "FDL", name: "Flexor Digitorum Longus", defaultTracks: 1000, color: [144, 190, 109], wholebodyValues: [8201, 8202] },
  { code: "FHL", name: "Flexor Hallucis Longus", defaultTracks: 1000, color: [249, 132, 74], wholebodyValues: [8181, 8182] },
  { code: "PLT", name: "Plantaris", defaultTracks: 500, color: [181, 131, 141], wholebodyValues: [8221, 8222] },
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

export const WHOLEBODY_BONE_VALUES = new Set([8161, 8162, 8171, 8172]); // Tibia L/R, Fibula L/R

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

const ALL_BY_CODE = new Map([
  ...WORKSHOP_LEG_MUSCLES.map((m) => [m.code, m]),
  ...WORKSHOP_ARM_MUSCLES.map((m) => [m.code, m]),
]);

function pushBilateralRois(rois, def, values, counts, minVoxels, source) {
  // Odd value = Left, even value = Right in MuscleMap wholebody v1.4 and leg v0.0.
  const sides = values.length === 2
    ? [
        { lv: values[0], suffix: "_L", sideLabel: " (L)", side: "left" },
        { lv: values[1], suffix: "_R", sideLabel: " (R)", side: "right" },
      ]
    : values.map((lv) => ({ lv, suffix: "", sideLabel: "", side: null }));

  for (const s of sides) {
    const c = counts.get(s.lv) ?? 0;
    if (c >= minVoxels) {
      rois.push({
        code: `${def.code}${s.suffix}`,
        name: `${def.name}${s.sideLabel}`,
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

/**
 * Extract trackable muscle ROIs from either:
 *   1. A MuscleMap segmentation volume (preserving L/R laterality as separate ROIs)
 *   2. An uploaded integer label map (using generic ROI<id> names unless `labelScheme: "workshop-leg"` is specified)
 *   3. Individual binary muscle masks ({ muscleCode, volume }) covering leg, arm, or custom ROIs
 */
export function extractMuscleRois({
  labelMapVolume = null,
  labelSpaceId = null,
  labelScheme = "generic", // 'generic' | 'workshop-leg'
  muscleMasks = [],
  minVoxels = 20,
} = {}) {
  // Case 1: individual named binary muscle masks (GM.nii.gz, SOL.nii.gz, ECR.nii.gz, ...)
  if (muscleMasks && muscleMasks.length > 0) {
    return muscleMasks.map((entry, idx) => {
      const code = entry.muscleCode ?? `ROI${idx + 1}`;
      const ref = ALL_BY_CODE.get(code.toUpperCase()) ?? null;
      let count = 0;
      const d = entry.volume.data;
      for (let i = 0; i < d.length; i++) if (d[i] > 0.5) count++;
      return {
        code: ref?.code ?? code,
        name: ref?.name ?? code,
        side: null,
        labelValues: [1],
        color: ref?.color ?? FALLBACK_COLORS[idx % FALLBACK_COLORS.length],
        defaultTracks: ref?.defaultTracks ?? 1000,
        voxelCount: count,
        maskVolume: entry.volume,
        source: "uploaded-mask",
      };
    }).filter((r) => r.voxelCount >= minVoxels);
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

  const maxLabel = Math.max(...counts.keys());
  const detectedSpace = labelSpaceId ?? (maxLabel >= 8000 ? "musclemap-wholebody-v1.4" : "custom");

  if (detectedSpace === "musclemap-wholebody-v1.4") {
    const rois = [];
    for (const def of WORKSHOP_LEG_MUSCLES) {
      pushBilateralRois(rois, def, def.wholebodyValues, counts, minVoxels, "musclemap-wholebody-v1.4");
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
        side: null,
        labelValues: [id],
        color: ref ? ref.color : FALLBACK_COLORS[idx % FALLBACK_COLORS.length],
        defaultTracks: ref ? ref.defaultTracks : 1000,
        voxelCount: counts.get(id),
        source: ref ? "workshop-leg-labelmap" : "uploaded-labelmap",
      };
    });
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
