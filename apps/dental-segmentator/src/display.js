// Structured HTML report renderer for DentalSegmentator (`#reportView`).
import { renderDentalReport } from '@neurodesk/dental-core/report';

export function renderDentalSegReport(container, result, runMeta = {}) {
  const timing = runMeta.inferenceMs ? ` · ${(runMeta.inferenceMs / 1000).toFixed(1)} s (${runMeta.backend || 'wasm'})` : '';
  const rows = result.structures.map((s) => [
    String(s.id),
    s.name,
    s.voxelCount.toLocaleString(),
    s.present ? `${s.volumeCm3} cm³` : 'Not detected',
    s.centroidRasMm ? s.centroidRasMm.join(', ') : '—',
    s.extentsMm ? s.extentsMm.join(' × ') : '—',
  ]);

  renderDentalReport(container, {
    disclaimer: 'Research and educational use only — not a cleared clinical diagnostic device. Verify all segmented masks on 3-plane MPR.',
    lead: `Model: nnU-Net v2 3d_fullres · ${result.patchCount} patch(es) · Step ${result.options.stepSize}${timing}`,
    banners: (result.warnings || []).map((text) => ({ text, kind: 'warning' })),
    tables: [
      {
        caption: 'DentalSegmentator 3D CBCT Volumetric Report',
        headers: ['Label', 'Anatomical Structure', 'Voxels', 'Volume (cm³)', 'Centroid RAS (mm)', 'Extents (mm)'],
        rows,
        numeric: [0, 2, 3],
        headerNumeric: true,
      },
    ],
    notes: '5-class 3D nnU-Net v2 dental CBCT segmentation (maxilla, mandible, upper teeth, lower teeth, mandibular canal). Exported masks and STL meshes retain scanner RAS mm coordinates.',
  });
}
