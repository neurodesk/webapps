// Structured HTML report renderer for CBCT QA (`#reportView`).
import { formatOpt, renderDentalReport } from '@neurodesk/dental-core/report';

function fmt(v, unit = '') {
  if (v === null || v === undefined || v === '') return 'Not measured';
  return unit ? `${v} ${unit}` : String(v);
}

export function renderCbctQaReport(container, result) {
  const unit = result.intensityUnit ?? 'HU';
  const rows = [
    ['Spatial Resolution', 'Presampled MTF50 (Samei 1998)', formatOpt(result.mtf?.mtf50LpMm, 3, ' lp/mm', 'Not measured')],
    ['Spatial Resolution', 'Presampled MTF10 (Samei 1998)', formatOpt(result.mtf?.mtf10LpMm, 3, ' lp/mm', 'Not measured')],
    ['HU Linearity', 'Linear regression R² (Pauwels 2011)', fmt(result.contrast?.linearity?.rSquared)],
    ['HU Linearity', 'Slope / Intercept', result.contrast?.linearity ? `${result.contrast.linearity.slope} / ${result.contrast.linearity.interceptHu} HU` : 'Not measured'],
    ['Uniformity & Noise', 'Center mean / Noise SD', result.uniformity ? `${result.uniformity.centerMeanHu} ${unit} / ${result.uniformity.noiseSdHu} ${unit}` : 'Not measured'],
    ['Uniformity & Noise', 'Radial cupping (rim − center)', fmt(result.uniformity?.cuppingHu, unit)],
    ['3D Geometry', 'Bead spacing X / Y / Z', result.geometry ? `${result.geometry.measuredXMm} / ${result.geometry.measuredYMm} / ${result.geometry.measuredZMm} mm` : 'Not measured'],
    ['3D Geometry', 'Max absolute geometric error', result.geometry ? `${result.geometry.maxAbsErrorMm} mm (${result.geometry.maxErrorPct}%)` : 'Not measured'],
  ];

  const tables = [
    {
      caption: 'CBCT Physics QA Summary',
      headers: ['QA Domain', 'Metric', 'Measured Value'],
      rows,
      numeric: [2],
      headerNumeric: true,
    },
  ];

  if (result.contrast?.inserts?.length) {
    tables.push({
      caption: 'Material Insert CNR Breakdown',
      headers: ['Material', 'Nominal (HU)', `Measured Mean ± SD (${unit})`, 'CNR'],
      rows: result.contrast.inserts.map((ins) => [
        ins.name,
        fmt(ins.nominalHu),
        `${ins.meanHu} ± ${ins.sdHu}`,
        fmt(ins.cnr),
      ]),
      numeric: [1, 2, 3],
      headerNumeric: true,
    });
  }

  renderDentalReport(container, {
    leadFirst: true,
    lead: result.protocolName
      ? `CBCT Physics QA · ${result.protocolName}${result.mtf ? ` · ESF bin ${result.options.binWidthMm} mm` : ''}`
      : 'CBCT Physics QA · No QA ROI protocol active.',
    warnings: result.warnings || [],
    tables,
    notes: 'Pauwels et al. (2011) SEDENTEXCT CNR and Samei et al. (1998) presampled slanted-edge MTF. Research and educational physics QA tool only; not a medical device.',
  });
}
