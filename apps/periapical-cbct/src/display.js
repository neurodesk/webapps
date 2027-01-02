// Structured HTML report renderer for Periapical CBCT (`#reportView`).
import { renderDentalReport } from '@neurodesk/dental-core/report';

export function renderPeriapicalReport(container, result) {
  const allWarnings = [...(result.warnings || []), ...result.t1.warnings, ...(result.t2?.warnings || [])];
  const headers = result.t2 ? ['Metric', 'Baseline (T1)', 'Follow-up (T2)'] : ['Metric', 'Baseline (T1)'];
  const rawRows = [
    ['Estrela CBCTPAI score (0–5)', result.t1.cbctpai.label, result.t2?.cbctpai.label],
    ['CBCTPAI description', result.t1.cbctpai.description, result.t2?.cbctpai.description],
    ['Max 3D Feret diameter', `${result.t1.maxDiameterMm} mm`, result.t2 ? `${result.t2.maxDiameterMm} mm` : null],
    ['3D lesion volume', `${result.t1.volumeMm3} mm³`, result.t2 ? `${result.t2.volumeMm3} mm³` : null],
    [
      'World extents (X × Y × Z)',
      `${result.t1.extentsMm.x} × ${result.t1.extentsMm.y} × ${result.t1.extentsMm.z} mm`,
      result.t2 ? `${result.t2.extentsMm.x} × ${result.t2.extentsMm.y} × ${result.t2.extentsMm.z} mm` : null,
    ],
    ['Mean attenuation', `${result.t1.meanHu ?? '—'} HU`, result.t2 ? `${result.t2.meanHu ?? '—'} HU` : null],
    ['Cortical E / D modifiers', 'Not assessed automatically (review MPR)', result.t2 ? 'Not assessed automatically (review MPR)' : null],
    ['Exterior air contact voxels', String(result.t1.cortical.exteriorAirContactVoxels), result.t2 ? String(result.t2.cortical.exteriorAirContactVoxels) : null],
  ];
  if (result.comparison && !result.comparison.blocked) {
    rawRows.push(
      ['Serial volume change (T1 → T2)', '—', `${result.comparison.volumeDeltaMm3} mm³ (${result.comparison.healingReductionPct}% reduction)`],
      ['Healing outcome', '—', result.comparison.healingStatus],
    );
  }
  const rows = rawRows.map((r) => (result.t2 ? r.map((v) => v ?? '—') : [r[0], r[1] ?? '—']));

  renderDentalReport(container, {
    leadFirst: true,
    lead: `Periapical CBCT & Estrela CBCTPAI · Threshold [${result.options.lowerHu}, ${result.options.upperHu}] HU · Leak guard ${result.options.maxRadiusMm} mm · Canal opening ${result.options.detachCanal ? 'On' : 'Off'}`,
    warnings: allWarnings,
    tables: [{ caption: 'Periapical Lesion Volumetry & Estrela CBCTPAI', headers, rows }],
    notes: result.disclaimer,
  });
}
