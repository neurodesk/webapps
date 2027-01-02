// Structured HTML report renderer for Smile Design (`#reportView`).
import { formatOpt, renderDentalReport } from '@neurodesk/dental-core/report';

const fmt = (val, unit = '') => formatOpt(val, 2, unit ? ` ${unit}` : '', 'Not measured');

export function renderSmileDesignReport(container, result) {
  const lead = result.referencePlane
    ? `Reference: ${result.referencePlane} · ${result.placedCount} landmarks · ${result.calibrated ? `Calibrated ${result.mmPerPx} mm/px` : 'Uncalibrated (ratios & angles only)'}`
    : 'Not measured — place landmarks on the frontal smile photograph.';

  renderDentalReport(container, {
    leadFirst: true,
    lead,
    warnings: result.warnings,
    tables: [
      {
        caption: 'Frontal Smile Esthetics Report',
        headers: ['Esthetic Parameter', 'Measured', 'Reference / Note'],
        numeric: [1],
        headerNumeric: true,
        rows: [
          ['Central incisor W/H ratio', fmt(result.proportions.centralWhRatioPct, '%'), '75–85%'],
          ['Ward RED (Lateral / Central)', fmt(result.proportions.redLateralCentralPct, '%'), '68–72%'],
          ['Ward RED (Canine / Lateral)', fmt(result.proportions.redCanineLateralPct, '%'), '68–72%'],
          ['Intercommissural cant angle', fmt(result.cant.commissureCantDeg, '°'), '0° ± 2°'],
          [
            'Facial-to-dental midline shift',
            result.midline.shiftMm !== null
              ? `${result.midline.shiftMm} mm (${result.midline.direction})`
              : result.midline.shiftPctCentralWidth !== null
                ? `${result.midline.shiftPctCentralWidth}% central width (${result.midline.direction})`
                : 'Not measured',
            'Coincident (< 2 mm)',
          ],
          [
            'Gingival zenith asymmetry (11 vs 21)',
            result.gingival.zenithAsymmetryMm !== null
              ? `${result.gingival.zenithAsymmetryMm} mm`
              : result.gingival.zenithAsymmetryPx !== null
                ? `${result.gingival.zenithAsymmetryPx} px (uncalibrated)`
                : 'Not measured',
            '< 1.0 mm',
          ],
          ['Anterior buccal corridor (13–23 vs commissures)', fmt(result.buccalCorridor.ratioPct, '%'), 'Canine-to-canine anterior proxy'],
          ['Incisal vertical display proxy', fmt(result.incisalDisplayProxy.dropRatioPct, '%'), 'Vertical offset vs commissures (not Sarver arc)'],
          [
            'Sarver (2001) smile arc',
            result.smileArc.sarverClassification || 'Not assessed (place 13/23 tips & lower lip)',
            'Incisal arc vs lower-lip curvature',
          ],
        ],
      },
    ],
  });
}
