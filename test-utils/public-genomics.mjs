import assert from 'node:assert/strict';
import { expect } from '@playwright/test';

export const genomicsStudies = {
  'block-map': {
    id: 'yeast-scer-spar-synteny',
    status: 'Synteny ready · 993 blocks',
    views: ['Synteny Ribbons', 'Blocks'],
    report: 'Spar_chr1',
    summary: {
      validLines: 1138, keptBlocks: 993, queryContigs: 16, targetContigs: 16,
      weightedIdentity: 86.839, inversionPct: 4.95, totalBlockBp: 10265889,
    },
    exports: { blocksTsv: ['Spar_chr1\t220177\t6444\t8174\t+\tScer_chr1\t230218\t7290\t'] },
    checkRows(rows) {
      assert.equal(rows.length, 993);
      assert.equal(rows.filter(row => row.split('\t')[4] === '-').length, 67);
    },
  },
  'cell-atlas': {
    id: 'pbmc-3k',
    status: 'Atlas ready · 2,700 cells · 3 clusters',
    views: ['Marker Dotplot', 'Clusters'],
    report: 'NKG7',
    summary: {
      nCells: 2700, nGenes: 32738, nnz: 2286884, clusterCount: 3,
      topMarkersByCluster: { 1: 'NKG7', 2: 'LTB', 3: 'LYZ' },
    },
    exports: {
      clustersCsv: ['1,254,', '2,1761,', '3,685,'],
      markersCsv: ['1,NKG7,', '2,LTB,', '3,LYZ,'],
    },
  },
  'spatial-map': {
    id: 'visium-mouse-brain-coronal',
    status: 'Spatial ready · 2702 spots · Mbp',
    views: ['Domain Summary', 'Spatial Genes'],
    report: 'Mbp',
    summary: { nSpots: 2702, nGenes: 45, selectedGene: 'Mbp', moransI: 0.86905 },
    exports: {
      domainsCsv: ['Domain_01,565,'],
      genesCsv: ['Nrgn,0.88340,', 'Mbp,0.86905,', 'Slc17a7,0.86605,'],
    },
  },
  'gwas-view': {
    id: 'arabidopsis-focal',
    status: 'GWAS ready · 206,416 SNPs · 1 hit',
    views: ['QQ Plot', 'Top Hits'],
    report: '4_885781',
    summary: {
      validRows: 206416, skippedRows: 0, truncated: false, chromosomes: 5,
      genomeWideCount: 1, leadSnp: '4_885781',
    },
    exports: { hits: ['4_885781,4,885781,1.4659974123532e-8,'] },
  },
  'coverage-qc': {
    id: 'pasilla-chr4',
    status: 'Coverage ready · mean 11.3× · ≥20× 12.2%',
    views: ['Breadth Curve', 'Summary'],
    report: 'chr4',
    summary: {
      totalReads: 204355, meanDepth: 11.3375, breadth1x: 39.3, breadth20x: 12.19, hasTargets: true,
    },
    exports: { coverageCsv: ['chr4,chr4,0,1351857,1351857,204355,11.3375,'] },
  },
};

const stage = key => '#resultList [data-stage="' + key + '"] .nd-download-btn';

export function verifyGenomicsStudy(app) {
  const study = genomicsStudies[app];
  return async (page, { download }) => {
    await page.locator('select[data-neurodesk-example]').selectOption(study.id);
    await expect(page.locator('nd-example-selector')).toHaveAttribute('data-example-state', 'ready', { timeout: 90000 });
    await page.locator('#runButton').click();
    await expect(page.locator('#statusText')).toContainText(study.status, { timeout: 90000 });
    for (const name of study.views) {
      await page.locator('nd-viewer-toolbar').getByRole('button', { name, exact: true }).click();
    }
    await expect(page.locator('#report')).toContainText(study.report);
    const json = await download(stage('summary'));
    const { summary } = JSON.parse(Buffer.from(json.bytes).toString('utf8'));
    for (const [key, expected] of Object.entries(study.summary)) {
      assert.deepEqual(summary[key], expected, key);
    }
    for (const [key, prefixes] of Object.entries(study.exports)) {
      const table = await download(stage(key));
      const rows = Buffer.from(table.bytes).toString('utf8').trimEnd().split('\n').slice(1);
      study.checkRows?.(rows);
      for (const prefix of prefixes) {
        assert.ok(rows.some(row => row.startsWith(prefix)), key + ' missing ' + prefix);
      }
    }
    const plot = await download(stage('plot'));
    assert.equal(Buffer.from(plot.bytes).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    return { filename: json.filename, bytes: json.bytes.length };
  };
}
