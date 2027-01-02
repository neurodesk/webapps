// Structured HTML report renderer for Prep Checker (`#report`).
import { formatOpt, renderDentalReport } from "@neurodesk/dental-core/report";

export function renderPrepCheckerReport(container, result, prepName, opposingName) {
  const { metrics: m, clearance: c, quadrants: q } = result;
  const clearText = c.evaluated ? ` · Min clearance ${c.minClearanceMm.toFixed(2)} mm` : "";

  renderDentalReport(container, {
    disclaimer: result.disclaimer,
    lead: `Opposing TOC ${m.totalOcclusalConvergenceDeg.toFixed(1)}° (BL ${m.buccolingualTocDeg ?? "—"}° / MD ${m.mesiodistalTocDeg ?? "—"}°) · Undercuts ${m.undercutAreaMm2.toFixed(2)} mm² (${m.undercutPct.toFixed(1)}%)${clearText}`,
    banners: (result.warnings || []).map((text) => ({ text, kind: "info" })),
    tables: [
      {
        caption: `Crown preparation geometry (${prepName}${opposingName ? ` vs ${opposingName}` : ""})`,
        headers: ["Metric", "Value", "Unit", "Reference / Notes"],
        numeric: [1],
        headerNumeric: true,
        rows: [
          [
            "Mean opposing-wall TOC estimate",
            m.totalOcclusalConvergenceDeg.toFixed(2),
            "deg",
            `Goodacre (2001) target: ${result.settings.idealTocMinDeg}–${result.settings.idealTocMaxDeg}°`,
          ],
          [
            "Buccolingual opposing-wall TOC",
            formatOpt(m.buccolingualTocDeg, 2),
            "deg",
            `Buccal ${q.buccal.meanWallTaperDeg ?? "—"}° + Lingual ${q.lingual.meanWallTaperDeg ?? "—"}°`,
          ],
          [
            "Mesiodistal opposing-wall TOC",
            formatOpt(m.mesiodistalTocDeg, 2),
            "deg",
            `Mesial ${q.mesial.meanWallTaperDeg ?? "—"}° + Distal ${q.distal.meanWallTaperDeg ?? "—"}° (${result.settings.toothSide} side)`,
          ],
          [
            "Mean signed axial-wall taper",
            m.meanWallTaperDeg.toFixed(2),
            "deg",
            "Area-weighted signed axial walls (-45° to +65°)",
          ],
          [
            "Undercut surface area",
            m.undercutAreaMm2.toFixed(2),
            "mm²",
            `${m.undercutPct.toFixed(1)}% of ROI (worst ${m.worstUndercutDeg.toFixed(1)}°, includes overhangs down to -90°)`,
          ],
          [
            "Occlusal clearance (min / mean)",
            c.evaluated ? `${c.minClearanceMm.toFixed(2)} / ${c.meanClearanceMm.toFixed(2)}` : "—",
            "mm",
            c.evaluated ? `${c.insufficientReductionPct.toFixed(1)}% below ${result.settings.minClearanceMm.toFixed(2)} mm` : "Load opposing arch to evaluate",
          ],
        ],
      },
    ],
    notes:
      "Color map: red = undercut (< -0.5° draft), green = ideal wall taper (0–12°), amber = over-tapered (12–20°), blue = occlusal table (> 20°). Citation: Goodacre CJ, Campagni WV, Aquilino SA (2001) J Prosthet Dent 85(4):363–376. Research and educational tool only; not a medical device or clinical diagnosis.",
  });
}
