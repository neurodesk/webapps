// Structured HTML report renderer for Occlusion Map (`#report`).
import { formatOpt, renderDentalReport } from "@neurodesk/dental-core/report";

export function renderOcclusionReport(container, result, upperName, lowerName) {
  const m = result.metrics;
  const minLabel = m.minClearanceMm !== null
    ? `${m.minClearanceMm.toFixed(3)} mm (${m.minClearanceUm.toFixed(0)} µm)`
    : "No overlap";

  renderDentalReport(container, {
    disclaimer: result.disclaimer,
    lead: [
      `Contact area ${m.contactAreaMm2.toFixed(2)} mm²`,
      `Min clearance ${minLabel}`,
      `Balance R ${m.rightBalancePct.toFixed(1)}% / L ${m.leftBalancePct.toFixed(1)}%`,
    ],
    banners: (result.warnings || []).map((text) => ({ text, kind: "info" })),
    tables: [
      {
        caption: `3D occlusal contact & clearance summary (${upperName} vs ${lowerName}; target: ${result.settings.targetArch})`,
        headers: ["Metric", "Value", "Unit", "Threshold / Notes"],
        numeric: [1],
        headerNumeric: true,
        rows: [
          [
            "Minimum clearance",
            formatOpt(m.minClearanceMm, 3),
            "mm",
            m.minClearanceUm !== null ? `${m.minClearanceUm.toFixed(1)} µm (negative = penetration)` : "No matched interior points",
          ],
          [
            "Matched overlap fraction",
            m.matchedFractionPct.toFixed(1),
            "%",
            `Interior points within ${result.settings.maxDistanceMm.toFixed(1)} mm`,
          ],
          [
            "Contact area",
            m.contactAreaMm2.toFixed(2),
            "mm²",
            `<= ${result.settings.contactThresholdMm.toFixed(2)} mm (exact clipped)`,
          ],
          [
            "Near-contact area",
            m.nearContactAreaMm2.toFixed(2),
            "mm²",
            `<= ${result.settings.nearThresholdMm.toFixed(2)} mm`,
          ],
          [
            "Interpenetration area",
            m.penetrationAreaMm2.toFixed(2),
            "mm²",
            "< 0.00 mm within matched overlap",
          ],
          [
            "Right / Left contact area",
            `${m.rightContactAreaMm2.toFixed(2)} / ${m.leftContactAreaMm2.toFixed(2)}`,
            "mm²",
            `Balance R ${m.rightBalancePct.toFixed(1)}% / L ${m.leftBalancePct.toFixed(1)}% (asym ${m.bilateralAsymmetryPct.toFixed(1)}%, ${result.settings.xAxisConvention})`,
          ],
          [
            "Anterior / Posterior contact",
            `${m.anteriorContactAreaMm2.toFixed(2)} / ${m.posteriorContactAreaMm2.toFixed(2)}`,
            "mm²",
            "Exact clip across arch anteroposterior midpoint (+Y anterior)",
          ],
        ],
      },
    ],
    notes:
      "Heatmap scale: magenta (< 0 mm penetration), red (0 mm contact), orange/amber (near contact), green/blue (open clearance), grey (outside matched overlap). Exact BVH Voronoi closest-point signed distances with open-border exclusion. Research and educational tool only; not a medical device or clinical diagnosis.",
  });
}
