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

// Low-numbered Allen CCFv3 macro-structures that are resolved only when accompanied by
// at least one high-ID Allen CCFv3 division (>= 313) in the same label map.
const ALLEN_CCFV3_CONTEXTUAL = Object.freeze({
  73: Object.freeze({ acronym: "VS", name: "ventricular systems" }),
});

/**
 * Resolve an integer label ID to its official Allen CCFv3 `{ acronym, name }`, or
 * `null` when the label does not belong to the known Allen CCFv3 divisions.
 */
export function resolveAllenStructure(id, allIds = []) {
  const direct = ALLEN_CCFV3_DIVISIONS[id];
  if (direct) return direct;
  const contextual = ALLEN_CCFV3_CONTEXTUAL[id];
  if (contextual && allIds.some((other) => Object.hasOwn(ALLEN_CCFV3_DIVISIONS, other))) {
    return contextual;
  }
  return null;
}

/**
 * Annotate extracted regions with Allen CCFv3 acronym/name metadata and short
 * chart tick labels (<= 10 chars for legible SVG x-ticks).
 */
export function describeAtlasRegions(regions) {
  const allIds = regions.map((r) => r.id);
  let matchedAllen = 0;
  const annotated = regions.map((region) => {
    const structure = resolveAllenStructure(region.id, allIds);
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
