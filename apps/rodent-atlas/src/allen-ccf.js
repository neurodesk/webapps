// Official Allen Mouse Brain Common Coordinate Framework v3 (CCFv3) major division
// names and acronyms verified against BrainGlobe allen_mouse_50um_structures.json
// (Wang et al., Cell 2020; doi:10.1016/j.cell.2020.04.007).
//
// All primary division IDs are >= 313, avoiding false attribution on sequential small
// integer labels (e.g. 1..222 Waxholm Space rat atlases or custom ROI masks).

export const ALLEN_CCFV3_DIVISIONS = Object.freeze({
  313: Object.freeze({ acronym: "MB", name: "Midbrain" }),
  315: Object.freeze({ acronym: "Isocortex", name: "Isocortex" }),
  343: Object.freeze({ acronym: "BS", name: "Brain stem" }),
  354: Object.freeze({ acronym: "MY", name: "Medulla" }),
  477: Object.freeze({ acronym: "STR", name: "Striatum" }),
  512: Object.freeze({ acronym: "CB", name: "Cerebellum" }),
  519: Object.freeze({ acronym: "CBN", name: "Cerebellar nuclei" }),
  528: Object.freeze({ acronym: "CBX", name: "Cerebellar cortex" }),
  549: Object.freeze({ acronym: "TH", name: "Thalamus" }),
  567: Object.freeze({ acronym: "CH", name: "Cerebrum" }),
  623: Object.freeze({ acronym: "CNU", name: "Cerebral nuclei" }),
  688: Object.freeze({ acronym: "CTX", name: "Cerebral cortex" }),
  695: Object.freeze({ acronym: "CTXpl", name: "Cortical plate" }),
  698: Object.freeze({ acronym: "OLF", name: "Olfactory areas" }),
  703: Object.freeze({ acronym: "CTXsp", name: "Cortical subplate" }),
  771: Object.freeze({ acronym: "P", name: "Pons" }),
  803: Object.freeze({ acronym: "PAL", name: "Pallidum" }),
  997: Object.freeze({ acronym: "root", name: "root" }),
  1009: Object.freeze({ acronym: "fiber tracts", name: "fiber tracts" }),
  1065: Object.freeze({ acronym: "HB", name: "Hindbrain" }),
  1089: Object.freeze({ acronym: "HPF", name: "Hippocampal formation" }),
  1097: Object.freeze({ acronym: "HY", name: "Hypothalamus" }),
  1129: Object.freeze({ acronym: "IB", name: "Interbrain" }),
});

// Low-numbered Allen CCFv3 macro-structures that are resolved only when the label
// set as a whole is verified as an Allen CCFv3 atlas.
const ALLEN_CCFV3_CONTEXTUAL = Object.freeze({
  73: Object.freeze({ acronym: "VS", name: "ventricular systems" }),
});

const ALLEN_FILENAME_RE =
  /(?:^|[^a-z0-9])(?:ccf[-_]?divisions|allen[-_ ]?mouse|allen[-_ ]?ccf(?:v3)?|ccfv3)(?:[^a-z0-9]|$)/i;

/**
 * Return true when an atlas filename explicitly identifies a pinned Allen
 * Mouse Brain CCFv3 label map (e.g. `ccf-divisions.nii.gz`, `allen_mouse_*`).
 */
export function isVerifiedAllenAtlasName(fileName = "") {
  return typeof fileName === "string" && ALLEN_FILENAME_RE.test(fileName);
}

/**
 * Determine whether a non-zero integer label ID set has verified Allen CCFv3
 * evidence. Prevents false ontology attribution on custom or non-Allen rodent
 * atlases that happen to contain a stray colliding ID (e.g. `[1, 2, 313]` or `[313]`).
 */
export function isAllenCcfLabelSet(allIds = [], { labelFileName = "", ontology = "auto" } = {}) {
  if (ontology === "none") return false;
  const uniqueIds = [...new Set(allIds.filter((id) => Number.isInteger(id) && id > 0))];
  if (!uniqueIds.length) return false;

  let directCount = 0;
  let contextualCount = 0;
  let hasUnmatchedLowId = false;

  for (const id of uniqueIds) {
    if (Object.hasOwn(ALLEN_CCFV3_DIVISIONS, id)) {
      directCount += 1;
    } else if (Object.hasOwn(ALLEN_CCFV3_CONTEXTUAL, id)) {
      contextualCount += 1;
    } else if (id < 313) {
      hasUnmatchedLowId = true;
    }
  }

  if (directCount === 0) return false;

  const matchedCount = directCount + contextualCount;
  const allMatch = matchedCount === uniqueIds.length;
  const matchRatio = matchedCount / uniqueIds.length;
  const highAgreement = directCount >= 4 && matchRatio >= 0.8 && !hasUnmatchedLowId;
  const explicitAllen = ontology === "allen-ccfv3" || isVerifiedAllenAtlasName(labelFileName);

  if (explicitAllen) {
    return allMatch || highAgreement;
  }
  return (allMatch && directCount >= 3) || highAgreement;
}

/**
 * Resolve an integer label ID to its official Allen CCFv3 `{ acronym, name }`, or
 * `null` when the label set does not pass Allen CCFv3 verification or the ID is unknown.
 */
export function resolveAllenStructure(id, allIds = [], options = {}) {
  const ids = allIds.length ? allIds : [id];
  if (!isAllenCcfLabelSet(ids, options)) return null;
  return ALLEN_CCFV3_DIVISIONS[id] ?? ALLEN_CCFV3_CONTEXTUAL[id] ?? null;
}

/**
 * Annotate extracted regions with Allen CCFv3 acronym/name metadata and short
 * chart tick labels (<= 10 chars for legible SVG x-ticks) only when the atlas
 * passes Allen CCFv3 verification.
 */
export function describeAtlasRegions(regions, { labelFileName = "", ontology = "auto", sourceIds } = {}) {
  const allIds = regions.map((r) => r.id);
  const idsToVerify = Array.isArray(sourceIds) && sourceIds.length ? sourceIds : allIds;
  const verifiedAllen = isAllenCcfLabelSet(idsToVerify, { labelFileName, ontology });

  if (!verifiedAllen) {
    return {
      regions: regions.map((region) => ({
        ...region,
        acronym: null,
        name: null,
        chartLabel: String(region.id),
      })),
      hasAllenLabels: false,
    };
  }

  let matchedAllen = 0;
  const annotated = regions.map((region) => {
    const structure = ALLEN_CCFV3_DIVISIONS[region.id] ?? ALLEN_CCFV3_CONTEXTUAL[region.id] ?? null;
    if (structure) matchedAllen += 1;
    const acronym = structure?.acronym ?? null;
    const name = structure?.name ?? null;
    const chartLabel = acronym && acronym.length <= 10 ? acronym : String(region.id);
    return {
      ...region,
      acronym,
      name,
      chartLabel,
    };
  });
  return {
    regions: annotated,
    hasAllenLabels: matchedAllen > 0,
  };
}
