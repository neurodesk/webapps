import assert from 'node:assert/strict';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { GenomicsFormatError, GenomicsLimitError } from '../src/io.js';
import {
  analyzeGwasStream,
  analyzeGwasTable,
  analyzeVolcanoTable,
  detectRStyleHeader,
  parseDelimitedTable,
  serializeDelimited,
} from '../src/tables.js';
import {
  analyzeSingleCellDataset,
  analyzeSpatialDataset,
  parseMatrixMarket,
  parseMatrixMarketStream,
} from '../src/singlecell.js';
import { analyzeDifferentialExpression } from '../src/de.js';
import { analyzeExpressionMap, parseExpressionMatrix, parseSampleMetadata } from '../src/expression.js';

test('R write.table() DE results without row-name header align columns and reject unusable tables', async () => {
  const stdTsv = [
    'gene\tbaseMean\tlog2FoldChange\tlfcSE\tstat\tpvalue\tpadj',
    'G1\t500.5\t2.4\t0.3\t8.0\t1e-6\t5e-5',
    'G2\t300.2\t-2.1\t0.4\t-5.2\t2e-5\t4e-4',
    'G3\t120.0\t0.2\t0.3\t0.6\t0.55\t0.80',
    'G4\t80.0\t0.1\t0.5\t0.2\t0.84\tNA',
  ].join('\n');
  const rTsv = [
    '"baseMean"\t"log2FoldChange"\t"lfcSE"\t"stat"\t"pvalue"\t"padj"',
    '"G1"\t500.5\t2.4\t0.3\t8.0\t1e-6\t5e-5',
    '"G2"\t300.2\t-2.1\t0.4\t-5.2\t2e-5\t4e-4',
    '"G3"\t120.0\t0.2\t0.3\t0.6\t0.55\t0.80',
    '"G4"\t80.0\t0.1\t0.5\t0.2\t0.84\tNA',
  ].join('\n');

  const stdRes = analyzeVolcanoTable(await parseDelimitedTable(stdTsv));
  const rRes = analyzeVolcanoTable(await parseDelimitedTable(rTsv));

  assert.equal(rRes.validRows, stdRes.validRows);
  assert.equal(rRes.upCount, 1);
  assert.equal(rRes.downCount, 1);
  assert.equal(rRes.columns.log2fc, 'log2FoldChange');
  assert.equal(rRes.columns.pvalue, 'padj');
  assert.equal(rRes.points[0].gene, 'G1');
  assert.equal(rRes.points[0].log2fc, 2.4);
  assert.equal(rRes.points[0].pvalue, 5e-5);
  assert.ok(rRes.warnings.some((w) => /row-name/i.test(w)));

  const unusable = 'gene\tlog2FoldChange\tpvalue\nA\tnotnum\tbad\nB\ttext\tbad\n';
  const unusableTable = await parseDelimitedTable(unusable);
  assert.throws(() => analyzeVolcanoTable(unusableTable), (err) => err instanceof GenomicsFormatError);
});

test('headerless Space Ranger 1.x tissue_positions_list.csv uses pixel coordinates and filters off-tissue spots', async () => {
  const rows = [
    'BARCODE_OFF-1,0,0,0,100,100',
    'S1-1,1,0,2,100,200',
    'S2-1,1,0,4,100,400',
    'S3-1,1,1,1,273,100',
    'S4-1,1,1,3,273,300',
    'S5-1,1,2,2,446,200',
    'S6-1,1,2,4,446,400',
    'S7-1,1,3,1,619,100',
    'S8-1,1,3,3,619,300',
  ];
  const headered = `barcode,in_tissue,array_row,array_col,pxl_row_in_fullres,pxl_col_in_fullres\n${rows.join('\n')}\n`;
  const headerless = `${rows.join('\n')}\n`;
  const expr = [
    'barcode,CD19',
    'BARCODE_OFF-1,0',
    'S1-1,10',
    'S2-1,10',
    'S3-1,10',
    'S4-1,10',
    'S5-1,0',
    'S6-1,0',
    'S7-1,0',
    'S8-1,0',
  ].join('\n');

  const refRes = await analyzeSpatialDataset({ coordsFile: headered, countsFile: expr, selectedGene: 'CD19', kNeighbors: 2 });
  const rawRes = await analyzeSpatialDataset({ coordsFile: headerless, countsFile: expr, selectedGene: 'CD19', kNeighbors: 2 });

  assert.equal(rawRes.nSpots, 8);
  assert.equal(rawRes.filteredOffTissue, 1);
  assert.ok(Math.abs(rawRes.moransI - refRes.moransI) < 1e-12);
  assert.ok(rawRes.moransI > 0.4, `expected positive Moran's I on pixel coords, got ${rawRes.moransI}`);
  assert.ok(rawRes.warnings.some((w) => /Space Ranger 1\.x|headerless/i.test(w)));

  const badHeaderless = 'S1,0,100,200\nS2,1,300,400\nS3,1,500,600\n';
  await assert.rejects(
    () => analyzeSpatialDataset({ coordsFile: badHeaderless, countsFile: expr }),
    (err) => err instanceof GenomicsFormatError,
  );
});

test('Spatial Map uses one R header for coordinates and genes even with an explicit spot ID', async () => {
  const rows = ['A,0,0,5', 'B,1,0,6', 'C,0,1,9', 'D,1,1,2'];
  const header = 'id,x,y,G';
  const standard = await analyzeSpatialDataset({ coordsFile: [header, ...rows].join('\n') });
  const shifted = await analyzeSpatialDataset({
    coordsFile: [header, ...rows.map((row, i) => [i + 1, row].join(','))].join('\n'),
  });
  assert.deepEqual(shifted.genes, ['G']);
  assert.deepEqual(shifted.spots, standard.spots);
  assert.equal(shifted.warnings.filter((w) => /R-style/.test(w)).length, 1);
  assert.deepEqual(standard.warnings, []);
});

test('spatial gene-by-spot matrix in R write.table() layout aligns every spot without shifting', async () => {
  const coords = [
    'barcode,x,y',
    'S1,0,0',
    'S2,1,0',
    'S3,0,1',
    'S4,1,1',
    'S5,10,0',
    'S6,11,0',
    'S7,10,1',
    'S8,11,1',
  ].join('\n');
  const stdExpr = [
    'gene\tS1\tS2\tS3\tS4\tS5\tS6\tS7\tS8',
    'CD19\t10\t10\t10\t10\t0\t0\t0\t0',
    'COL1A1\t0\t0\t0\t0\t8\t8\t8\t8',
  ].join('\n');
  const rExpr = [
    'S1\tS2\tS3\tS4\tS5\tS6\tS7\tS8',
    'CD19\t10\t10\t10\t10\t0\t0\t0\t0',
    'COL1A1\t0\t0\t0\t0\t8\t8\t8\t8',
  ].join('\n');

  const stdRes = await analyzeSpatialDataset({ coordsFile: coords, countsFile: stdExpr, selectedGene: 'CD19', kNeighbors: 3 });
  const rRes = await analyzeSpatialDataset({ coordsFile: coords, countsFile: rExpr, selectedGene: 'CD19', kNeighbors: 3 });

  assert.equal(rRes.nSpots, 8);
  assert.ok(Math.abs(rRes.moransI - stdRes.moransI) < 1e-12);
  assert.deepEqual(rRes.spots.map((s) => s.expr), stdRes.spots.map((s) => s.expr));
  assert.ok(rRes.warnings.some((w) => /R-style/i.test(w)));
});

test('GWAS TEST column keeps additive SNP tests only and reports filtered covariate rows', async () => {
  const addOnly = [
    '#CHROM\tPOS\tID\tREF\tALT\tA1\tTEST\tOBS_CT\tOR\tP',
    '21\t1000\trs1\tA\tG\tG\tADD\t500\t2.5\t1e-10',
    '21\t2000\trs2\tC\tT\tT\tADD\t500\t1.9\t1e-8',
    '21\t3000\trs3\tG\tA\tA\tADD\t500\t1.5\t1e-6',
    '22\t1000\trs4\tT\tC\tC\tADD\t500\t1.4\t1e-4',
  ].join('\n');
  const withCovar = [
    '#CHROM\tPOS\tID\tREF\tALT\tA1\tTEST\tOBS_CT\tOR\tP',
    '21\t1000\trs1\tA\tG\tG\tADD\t500\t2.5\t1e-10',
    '21\t1000\trs1\tA\tG\tG\tSEX\t500\t1.0\t0.82',
    '21\t2000\trs2\tC\tT\tT\tADD\t500\t1.9\t1e-8',
    '21\t2000\trs2\tC\tT\tT\tSEX\t500\t1.0\t0.91',
    '21\t3000\trs3\tG\tA\tA\tADD\t500\t1.5\t1e-6',
    '21\t3000\trs3\tG\tA\tA\tSEX\t500\t1.0\t0.75',
    '22\t1000\trs4\tT\tC\tC\tADD\t500\t1.4\t1e-4',
    '22\t1000\trs4\tT\tC\tC\tSEX\t500\t1.0\t0.65',
  ].join('\n');

  const ref = await analyzeGwasStream(addOnly);
  const res = await analyzeGwasStream(withCovar);

  assert.equal(res.validRows, 4);
  assert.ok(Math.abs(res.lambdaGc - ref.lambdaGc) < 1e-12);
  assert.equal(res.genomeWideCount, 2);
  assert.ok(res.warnings.some((w) => /SEX/i.test(w) && /4/.test(w)));
  assert.equal(ref.warnings.length, 0);
});

test('GWAS parses whitespace-separated PLINK .assoc, REGENIE, and ##-prefixed PGC files', async () => {
  const plinkAssoc = [
    ' CHR          SNP         BP   A1      F_A      F_U   A2        CHISQ            P           OR ',
    '   1    rs1000001      10500    A    0.42     0.18    G        42.10    8.67e-11        3.30 ',
    '   1    rs1000002      20500    C    0.25     0.24    T         0.12       0.729        1.05 ',
  ].join('\n');
  const plinkRes = await analyzeGwasStream(plinkAssoc);
  assert.equal(plinkRes.validRows, 2);
  assert.equal(plinkRes.genomeWideCount, 1);
  assert.equal(plinkRes.topHits[0].snp, 'rs1000001');

  const regenie = [
    'CHROM GENPOS ID ALLELE0 ALLELE1 A1FREQ N TEST BETA SE CHISQ LOG10P EXTRA',
    '1 10000 rsR1 A G 0.3 5000 ADD 0.5 0.08 39.1 9.4 NA',
    '1 20000 rsR2 C T 0.4 5000 ADD-FIRTH 0.1 0.1 1.0 0.5 NA',
  ].join('\n');
  const regRes = await analyzeGwasStream(regenie);
  assert.equal(regRes.validRows, 2);
  assert.equal(regRes.genomeWideCount, 1);
  assert.equal(regRes.columns.isLog10P, true);

  const pgc = [
    '##fileformat=VCFv4.2',
    '##INFO=<ID=PVAL,Description="GWAS p-value">',
    '#CHROM\tPOS\tID\tA1\tA2\tPVAL',
    '2\t50000\trsP1\tA\tG\t1e-9',
    '2\t60000\trsP2\tC\tT\t0.42',
  ].join('\n');
  const pgcRes = await analyzeGwasStream(pgc);
  assert.equal(pgcRes.validRows, 2);
  assert.equal(pgcRes.genomeWideCount, 1);
  assert.equal(pgcRes.topHits[0].snp, 'rsP1');
});

test('Seurat FetchData table excludes QC/metadata columns, detects seurat_clusters, and preserves count normalization', async () => {
  const seuratCsv = [
    'barcode,orig.ident,nCount_RNA,nFeature_RNA,percent.mt,seurat_clusters,tSNE_1,tSNE_2,CD3D,MS4A1,LYZ',
    'C1,pbmc3k,2400,850,3.25,0,-5.1,1.2,80,0,1',
    'C2,pbmc3k,2100,790,2.75,0,-4.9,1.5,75,0,0',
    'C3,pbmc3k,3100,920,4.10,1,5.2,-1.1,0,90,1',
    'C4,pbmc3k,2900,880,3.80,1,5.0,-1.4,0,85,0',
    'C5,pbmc3k,3500,990,5.20,2,0.1,6.2,0,0,95',
    'C6,pbmc3k,3300,960,4.90,2,-0.2,6.0,1,0,90',
  ].join('\n');

  const res = await analyzeSingleCellDataset({ files: [new File([seuratCsv], 'seurat_FetchData.csv')] });
  assert.equal(res.nCells, 6);
  assert.equal(res.nGenes, 3);
  assert.deepEqual(res.genes, ['CD3D', 'MS4A1', 'LYZ']);
  assert.equal(res.clusters.length, 3);
  assert.equal(res.expressionUnits, 'log1p CP10K');
  assert.equal(res.clusters.find((c) => c.name === '0').topMarker, 'CD3D');
  assert.equal(res.clusters.find((c) => c.name === '1').topMarker, 'MS4A1');
  assert.equal(res.clusters.find((c) => c.name === '2').topMarker, 'LYZ');
  assert.ok(res.warnings.some((w) => /nCount_RNA/.test(w) && /percent\.mt/.test(w)));
});

test('MatrixMarket rejects mismatched barcode/feature lengths and auto-transposes cells x genes matrices', async () => {
  const mtx = [
    '%%MatrixMarket matrix coordinate integer general',
    '3 4 4',
    '1 1 50',
    '1 2 45',
    '2 3 60',
    '3 4 70',
  ].join('\n');
  const badBarcodes = 'C1\nC2\nC3\nC4\nC5\n';
  const badFeatures = 'G1\tCD3D\nG2\tMS4A1\nG3\tLYZ\nG4\tEXTRA\n';

  await assert.rejects(
    () => analyzeSingleCellDataset({
      files: [
        new File([mtx], 'matrix.mtx'),
        new File([badBarcodes], 'barcodes.tsv'),
        new File([badFeatures], 'features.tsv'),
      ],
    }),
    (err) => err instanceof GenomicsFormatError && /3.*4/.test(err.message),
  );

  // Transposed 4 cells x 3 genes matrix with 4 barcodes and 3 features
  const mtxT = [
    '%%MatrixMarket matrix coordinate integer general',
    '4 3 4',
    '1 1 50',
    '2 1 45',
    '3 2 60',
    '4 3 70',
  ].join('\n');
  const okBarcodes = 'C1\nC2\nC3\nC4\n';
  const okFeatures = 'G1\tCD3D\nG2\tMS4A1\nG3\tLYZ\n';
  const emb = 'barcode\tumap_1\tumap_2\tcluster\nC1\t0\t0\tT\nC2\t0.1\t0.1\tT\nC3\t5\t0\tB\nC4\t5.1\t0.1\tB\n';

  const resT = await analyzeSingleCellDataset({
    files: [
      new File([mtxT], 'matrix.mtx'),
      new File([okBarcodes], 'barcodes.tsv'),
      new File([okFeatures], 'genes.tsv'),
      new File([emb], 'embeddings.tsv'),
    ],
  });
  assert.equal(resT.nCells, 4);
  assert.equal(resT.nGenes, 3);
  assert.equal(resT.clusters.find((c) => c.name === 'T').topMarker, 'CD3D');
  assert.ok(resT.warnings.some((w) => /transpos/i.test(w)));
});

test('MatrixMarket streams gzipped matrices and reports limit errors in MB with guidance', async () => {
  const lines = ['%%MatrixMarket matrix coordinate integer general', '3 3 3', '1 1 25', '2 2 30', '3 3 35'];
  const gz = gzipSync(Buffer.from(`${lines.join('\n')}\n`));
  const res = await analyzeSingleCellDataset({
    files: [
      new File([gz], 'matrix.mtx.gz'),
      new File(['C1\nC2\nC3\n'], 'barcodes.tsv'),
      new File(['E1\tCD3D\nE2\tMS4A1\nE3\tLYZ\n'], 'features.tsv'),
    ],
  });
  assert.equal(res.nCells, 3);
  assert.equal(res.nGenes, 3);

  await assert.rejects(
    () => analyzeSingleCellDataset({
      files: [
        new File([gz], 'matrix.mtx.gz'),
        new File(['C1\nC2\nC3\n'], 'barcodes.tsv'),
        new File(['E1\tCD3D\nE2\tMS4A1\nE3\tLYZ\n'], 'features.tsv'),
      ],
      maxDecompressedBytes: 32,
    }),
    (err) => err instanceof GenomicsLimitError && /MB|subset/i.test(err.message),
  );
});

test('Cell Ranger projection.csv and clusters.csv companions are matched by header and joined', async () => {
  const mtx = [
    '%%MatrixMarket matrix coordinate integer general',
    '3 4 4',
    '1 1 80',
    '1 2 75',
    '2 3 90',
    '2 4 85',
  ].join('\n');
  const barcodes = 'C1-1\nC2-1\nC3-1\nC4-1\n';
  const genes = 'E1\tCD3D\nE2\tMS4A1\nE3\tLYZ\n';
  const projection = 'Barcode,TSNE-1,TSNE-2\nC1-1,-4.5,1.2\nC2-1,-4.2,1.5\nC3-1,5.1,-2.0\nC4-1,5.4,-1.8\n';
  const clusters = 'Barcode,Cluster\nC1-1,1\nC2-1,1\nC3-1,2\nC4-1,2\n';

  const projOnly = await analyzeSingleCellDataset({
    files: [
      new File([mtx], 'matrix.mtx'),
      new File([barcodes], 'barcodes.tsv'),
      new File([genes], 'genes.tsv'),
      new File([projection], 'projection.csv'),
    ],
  });
  assert.ok(!projOnly.warnings.some((w) => /No embedding file supplied/i.test(w)));
  assert.ok(Math.abs(projOnly.cells[0].x - (-4.5)) < 1e-4);

  const both = await analyzeSingleCellDataset({
    files: [
      new File([mtx], 'matrix.mtx'),
      new File([barcodes], 'barcodes.tsv'),
      new File([genes], 'genes.tsv'),
      new File([projection], 'projection.csv'),
      new File([clusters], 'clusters.csv'),
    ],
  });
  assert.equal(both.clusters.length, 2);
  assert.equal(both.clusters.find((c) => c.name === '1').topMarker, 'CD3D');
  assert.equal(both.clusters.find((c) => c.name === '2').topMarker, 'MS4A1');
  assert.ok(Math.abs(both.cells[2].x - 5.1) < 1e-4);
});

test('count matrices with non-numeric gene_name column succeed in Expression DE and Expression Map', async () => {
  const countsWithName = [
    'gene_id\tgene_name\tC1\tC2\tC3\tT1\tT2\tT3',
    'ENSMUSG001\tGnai3\t100\t110\t105\t600\t620\t590',
    'ENSMUSG002\tCdc45\t500\t520\t510\t80\t90\t85',
    'ENSMUSG003\tH19\t200\t210\t195\t205\t200\t210',
    'ENSMUSG004\tScml2\t300\t310\t290\t305\t295\t310',
    'ENSMUSG005\tApoh\t150\t160\t155\t150\t158\t152',
    'ENSMUSG006\tNarf\t400\t410\t390\t405\t395\t410',
  ].join('\n');
  const design = [
    'sample,condition',
    'C1,control',
    'C2,control',
    'C3,control',
    'T1,treated',
    'T2,treated',
    'T3,treated',
  ].join('\n');

  const deRes = await analyzeDifferentialExpression(countsWithName, design, { fdrThreshold: 0.05, lfcThreshold: 1 });
  assert.equal(deRes.testedGeneCount, 6);
  assert.equal(deRes.upRegulated, 1);
  assert.equal(deRes.downRegulated, 1);
  assert.ok(deRes.warnings.some((w) => /gene_name/.test(w)));

  const mapRes = await analyzeExpressionMap(countsWithName, { normalization: 'log2cpm', topGenes: 6 });
  assert.equal(mapRes.totalGenes, 6);
  assert.equal(mapRes.totalSamples, 6);
  assert.ok(mapRes.warnings.some((w) => /gene_name/.test(w)));
});

test('R write.table() sample metadata without row-name header aligns group columns in DE and Expression Map', async () => {
  const counts = [
    'gene,SRR1,SRR2,SRR3,SRR4',
    'G1,100,110,600,620',
    'G2,500,520,80,90',
    'G3,200,210,205,200',
    'G4,300,310,305,295',
    'G5,150,160,152,158',
  ].join('\n');
  const rDesign = [
    'SampleName\tcell\tdex\tSample',
    'SRR1\tGSM1\tN61311\tuntrt\tSRS1',
    'SRR2\tGSM2\tN052611\tuntrt\tSRS2',
    'SRR3\tGSM3\tN61311\ttrt\tSRS3',
    'SRR4\tGSM4\tN052611\ttrt\tSRS4',
  ].join('\n');

  const deRes = await analyzeDifferentialExpression(counts, rDesign, { groupColumn: 'dex' });
  assert.equal(deRes.contrastLabel, 'trt vs untrt');
  assert.ok(deRes.warnings.some((w) => /R-style/i.test(w)));

  const rCounts = await analyzeDifferentialExpression(counts.slice('gene,'.length), rDesign, { groupColumn: 'dex' });
  assert.deepEqual(rCounts.samples, deRes.samples);
  assert.ok(rCounts.warnings.some((w) => /R-style.*count matrix/i.test(w)));

  const mapRes = await analyzeExpressionMap(counts, { metadataFile: rDesign, topGenes: 5 });
  assert.equal(mapRes.metadata.matchedCount, 4);
  assert.equal(mapRes.metadata.bySample.SRR1.dex, 'untrt');
  assert.equal(mapRes.metadata.bySample.SRR3.dex, 'trt');
  assert.ok(mapRes.warnings.some((w) => /R-style/i.test(w)));
});

test('Space Ranger 2+ prefers pxl_*_in_fullres over array_row/array_col, and array-only scales array_row by sqrt(3)', async () => {
  // Hex lattice where row±2 (S4 at (2,0)) ties with col±2 (S2 at (0,2)) in unscaled array units,
  // but is √3 times farther in physical pixel space (and after √3 scaling of array_row).
  const s3 = 100 * Math.sqrt(3);
  const pts = [
    ['S1', 0, 0],
    ['S2', 0, 2],
    ['S3', 1, 1],
    ['S4', 2, 0],
    ['S5', 2, 2],
    ['S6', 3, 1],
  ];
  const coordsSr2 = [
    'barcode,in_tissue,array_row,array_col,pxl_row_in_fullres,pxl_col_in_fullres',
    ...pts.map(([id, r, c]) => `${id},1,${r},${c},${(r * s3).toFixed(6)},${c * 100}`),
  ].join('\n');
  const coordsArrayOnly = [
    'barcode,in_tissue,array_row,array_col',
    ...pts.map(([id, r, c]) => `${id},1,${r},${c}`),
  ].join('\n');
  const expr = 'barcode,COL1A1\nS1,10\nS2,10\nS3,5\nS4,0\nS5,0\nS6,0\n';

  const sr2Res = await analyzeSpatialDataset({ coordsFile: coordsSr2, countsFile: expr, selectedGene: 'COL1A1', kNeighbors: 3 });
  const arrRes = await analyzeSpatialDataset({ coordsFile: coordsArrayOnly, countsFile: expr, selectedGene: 'COL1A1', kNeighbors: 3 });

  // Pixel coords must be used (x max = 200, NOT array_col max = 2)
  assert.equal(Math.max(...sr2Res.spots.map((s) => s.x)), 200);
  // Array-only scaled by sqrt(3) matches pixel-space isotropic Moran's I
  assert.ok(Math.abs(arrRes.moransI - sr2Res.moransI) < 1e-6);
  assert.ok(arrRes.warnings.some((w) => /array_row|sqrt\(3\)|√3/i.test(w)));
});

test('numeric Length annotation column is excluded from Expression Map samples with a notice', async () => {
  const withLength = [
    'EntrezGeneID\tLength\tS1\tS2\tS3\tS4',
    '1001\t4500\t10\t12\t50\t52',
    '1002\t1200\t50\t48\t10\t12',
    '1003\t8900\t30\t31\t29\t30',
    '1004\t750\t20\t22\t40\t42',
  ].join('\n');
  const withoutLength = [
    'EntrezGeneID\tS1\tS2\tS3\tS4',
    '1001\t10\t12\t50\t52',
    '1002\t50\t48\t10\t12',
    '1003\t30\t31\t29\t30',
    '1004\t20\t22\t40\t42',
  ].join('\n');

  const parsed = parseExpressionMatrix(withLength);
  assert.deepEqual(parsed.sampleNames, ['S1', 'S2', 'S3', 'S4']);
  assert.ok(parsed.warnings.some((w) => /Length/.test(w)));

  const resWith = await analyzeExpressionMap(withLength, { normalization: 'log2cpm', topGenes: 4 });
  const resClean = await analyzeExpressionMap(withoutLength, { normalization: 'log2cpm', topGenes: 4 });
  assert.equal(resWith.totalSamples, 4);
  assert.ok(Math.abs(resWith.pca.varianceExplained[0] - resClean.pca.varianceExplained[0]) < 1e-9);
});

test('European semicolon CSV with decimal commas parses in Volcano, Expression DE, and Expression Map', async () => {
  const euVolcano = [
    'gene;baseMean;log2FoldChange;padj',
    'G1;450,5;2,45;1,2e-4',
    'G2;310,2;-1,85;0,003',
    'G3;120,0;0,25;0,62',
  ].join('\n');
  const vTable = await parseDelimitedTable(euVolcano);
  const vRes = analyzeVolcanoTable(vTable);
  assert.equal(vRes.validRows, 3);
  assert.equal(vRes.upCount, 1);
  assert.equal(vRes.downCount, 1);
  assert.ok(Math.abs(vRes.points[0].log2fc - 2.45) < 1e-12);

  const euCounts = [
    'gene;C1;C2;C3;T1;T2;T3',
    'G1;100,5;110,2;105,0;600,8;620,1;590,4',
    'G2;500,0;520,5;510,2;80,1;90,3;85,0',
    'G3;200,0;210,0;195,5;205,2;200,1;210,0',
    'G4;300,0;310,0;290,0;305,0;295,0;310,0',
    'G5;150,0;160,0;155,0;150,0;158,0;152,0',
  ].join('\n');
  const euDesign = 'sample;condition\nC1;ctrl\nC2;ctrl\nC3;ctrl\nT1;trt\nT2;trt\nT3;trt\n';

  const deRes = await analyzeDifferentialExpression(euCounts, euDesign, { fdrThreshold: 0.05, lfcThreshold: 1 });
  assert.equal(deRes.testedGeneCount, 5);
  assert.equal(deRes.upRegulated, 1);
  assert.equal(deRes.downRegulated, 1);

  const mapRes = await analyzeExpressionMap(euCounts, { metadataFile: euDesign, normalization: 'log2cpm', topGenes: 5 });
  assert.equal(mapRes.totalGenes, 5);
  assert.equal(mapRes.totalSamples, 6);
  assert.equal(mapRes.metadata.matchedCount, 6);
});

test('parseDelimitedTable preserves trailing delimiters, short rows, and unquoted description commas', async () => {
  const genes = Array.from({ length: 20 }, (_, i) => `G${i}`);

  // Trailing delimiter in header only
  const trailHdr = ['gene\tlog2FoldChange\tpvalue\t', ...genes.map((g, i) => `${g}\t${(i - 10) / 5}\t0.001`)].join('\n');
  const resTrail = analyzeVolcanoTable(await parseDelimitedTable(trailHdr));
  assert.equal(resTrail.validRows, 20);
  assert.equal(resTrail.warnings.length, 0);

  // Short rows (empty trailing description dropped)
  const shortRows = ['gene,log2FoldChange,pvalue,description', ...genes.map((g, i) => `${g},${(i - 10) / 5},0.001`)].join('\n');
  const resShort = analyzeVolcanoTable(await parseDelimitedTable(shortRows));
  assert.equal(resShort.validRows, 20);
  assert.equal(resShort.warnings.length, 0);

  // One row with an unquoted comma in trailing description
  const oneComma = [
    'gene,log2FoldChange,pvalue,description',
    ...genes.map((g, i) => `${g},${(i - 10) / 5},0.001,${i === 3 ? 'kinase, putative' : 'ok'}`),
  ].join('\n');
  const resOne = analyzeVolcanoTable(await parseDelimitedTable(oneComma));
  assert.equal(resOne.validRows, 20);
  assert.ok(resOne.warnings.some((w) => /1 row\(s\) had more columns/.test(w)));

  // Every row has an unquoted comma in trailing description (must NOT mis-shift as R layout)
  const allComma = [
    'gene,log2FoldChange,pvalue,description',
    ...genes.map((g, i) => `${g},${(i - 10) / 5},0.001,kinase, putative`),
  ].join('\n');
  const resAll = analyzeVolcanoTable(await parseDelimitedTable(allComma));
  assert.equal(resAll.validRows, 20);
  assert.equal(resAll.columns.gene, 'gene');
  assert.ok(resAll.warnings.some((w) => /20 row\(s\) had more columns/.test(w)));
});

test('GWAS TEST filter handles REGENIE methods, fallback genetic models, NA/blank, and rejects covariates-only', async () => {
  const mkGwas = (tests) => [
    'CHR\tSNP\tBP\tA1\tTEST\tBETA\tP',
    ...Array.from({ length: 10 }, (_, i) => i).flatMap((i) => (
      tests.map((t, k) => `1\trs${i}\t${1000 + i}\tA\t${t}\t0.2\t${(0.4 / (i + 1 + k)).toPrecision(4)}`)
    )),
  ].join('\n');

  // DOM-only and REC-only succeed with a warning naming the model
  const domRes = await analyzeGwasStream(mkGwas(['DOM']));
  assert.equal(domRes.validRows, 10);
  assert.ok(domRes.warnings.some((w) => /TEST=DOM/.test(w)));

  const recRes = await analyzeGwasStream(mkGwas(['REC']));
  assert.equal(recRes.validRows, 10);
  assert.ok(recRes.warnings.some((w) => /TEST=REC/.test(w)));

  // PLINK .model selects TREND only (never mixes models) and retains identical p-values to TREND-only
  const mkModelGwas = (tests) => [
    'CHR\tSNP\tBP\tA1\tTEST\tBETA\tP',
    ...Array.from({ length: 10 }, (_, i) => i).flatMap((i) => (
      tests.map((t) => {
        const pByTest = {
          GENO: (0.9 / (i + 2)).toPrecision(4),
          TREND: (0.04 / (i + 1)).toPrecision(4),
          ALLELIC: (0.7 / (i + 2)).toPrecision(4),
          DOM: (0.5 / (i + 2)).toPrecision(4),
          REC: (0.3 / (i + 2)).toPrecision(4),
        };
        return `1\trs${i}\t${1000 + i}\tA\t${t}\t0.2\t${pByTest[t]}`;
      })
    )),
  ].join('\n');
  const modelRes = await analyzeGwasStream(mkModelGwas(['GENO', 'TREND', 'ALLELIC', 'DOM', 'REC']), { suggestiveP: 0.1 });
  const trendControl = await analyzeGwasStream(mkModelGwas(['TREND']), { suggestiveP: 0.1 });
  assert.equal(modelRes.validRows, 10);
  assert.ok(modelRes.warnings.some((w) => /TEST=TREND/.test(w) && /40/.test(w)));
  assert.equal(trendControl.validRows, 10);
  assert.ok(Math.abs(modelRes.lambdaGc - trendControl.lambdaGc) < 1e-12);
  assert.deepEqual(Array.from(modelRes.yCoords), Array.from(trendControl.yCoords));
  assert.equal(modelRes.topHits.length, 10);
  assert.deepEqual(
    modelRes.topHits.map((h) => [h.snp, h.p]),
    trendControl.topHits.map((h) => [h.snp, h.p]),
  );

  // REGENIE ADD-WGR-FIRTH kept; ADD-INT_SNP / ADD-CONDTL filtered
  const wgrRes = await analyzeGwasStream(mkGwas(['ADD-WGR-FIRTH']));
  assert.equal(wgrRes.validRows, 10);
  assert.equal(wgrRes.warnings.length, 0);

  const wgrMix = await analyzeGwasStream(mkGwas(['ADD-WGR-LR', 'ADD-INT_SNP']));
  assert.equal(wgrMix.validRows, 10);
  assert.ok(wgrMix.warnings.some((w) => /ADD-INT_SNP/.test(w)));

  // NA and blank TEST treated equivalently with no warning
  const naRes = await analyzeGwasStream(mkGwas(['NA']));
  const blankRes = await analyzeGwasStream(mkGwas(['']));
  assert.equal(naRes.validRows, 10);
  assert.equal(naRes.warnings.length, 0);
  assert.equal(naRes.lambdaGc, blankRes.lambdaGc);

  // Covariates-only refused
  await assert.rejects(() => analyzeGwasStream(mkGwas(['SEX', 'AGE'])), (err) => err instanceof GenomicsFormatError);
});

test('Cell Atlas companions are order-independent, warn on duplicates, and strip barcode/feature headers', async () => {
  const cells = ['C1-1', 'C2-1', 'C3-1', 'C4-1', 'C5-1', 'C6-1'];
  const mtx = [
    '%%MatrixMarket matrix coordinate integer general',
    '3 6 6',
    '1 1 50',
    '1 2 45',
    '2 3 60',
    '2 4 55',
    '3 5 70',
    '3 6 65',
  ].join('\n');
  const base = [
    new File([mtx], 'matrix.mtx'),
    new File([cells.join('\n')], 'barcodes.tsv'),
    new File(['E1\tCD3D\nE2\tMS4A1\nE3\tLYZ\n'], 'features.tsv'),
  ];
  const umap = new File([['barcode,UMAP_1,UMAP_2', ...cells.map((c, i) => `${c},${i + 1},${-(i + 1)}`)].join('\n')], 'umap.csv');
  const tsne = new File([['Barcode,TSNE-1,TSNE-2', ...cells.map((c, i) => `${c},${(i + 1) * 5},${i + 1}`)].join('\n')], 'tsne.csv');
  const meta = new File([['barcode,orig.ident,nCount_RNA,nFeature_RNA,seurat_clusters', ...cells.map((c, i) => `${c},pbmc,${1000 + i},${200 + i},${i % 3}`)].join('\n')], 'metadata.csv');
  const cl2 = new File([['Barcode,Cluster', ...cells.map((c, i) => `${c},g${i % 2}`)].join('\n')], 'clusters2.csv');

  // Order independence: umap + metadata === metadata + umap
  const orderA = await analyzeSingleCellDataset({ files: [...base, umap, meta] });
  const orderB = await analyzeSingleCellDataset({ files: [...base, meta, umap] });
  assert.deepEqual(orderA.clusters.map((c) => c.name), ['0', '1', '2']);
  assert.deepEqual(orderB.clusters.map((c) => c.name), ['0', '1', '2']);
  assert.equal(orderA.cells[0].x, 1);
  assert.equal(orderB.cells[0].x, 1);
  assert.equal(orderA.cells[0].y, -1);
  assert.equal(orderB.cells[0].y, -1);

  // Metadata alone: QC coordinates + supplied clusters (never nCount_RNA/nFeature_RNA as coordinates)
  const metaOnly = await analyzeSingleCellDataset({ files: [...base, meta] });
  assert.deepEqual(metaOnly.clusters.map((c) => c.name), ['0', '1', '2']);
  assert.ok(metaOnly.cells[0].x < 10, `expected log10(UMI) QC x, got ${metaOnly.cells[0].x}`);
  assert.ok(metaOnly.warnings.some((w) => /metadata\.csv/.test(w)));

  // Two embedding files and two cluster files warn which is used and which is ignored
  const twoEmb = await analyzeSingleCellDataset({ files: [...base, tsne, umap] });
  assert.ok(twoEmb.warnings.some((w) => /tsne\.csv/.test(w) && /umap\.csv/.test(w)));

  const twoCl = await analyzeSingleCellDataset({ files: [...base, umap, meta, cl2] });
  assert.ok(twoCl.warnings.some((w) => /metadata\.csv/.test(w) && /clusters2\.csv/.test(w)));

  // barcodes.tsv and features.tsv with a header line drop the header with a notice
  const withHeaders = await analyzeSingleCellDataset({
    files: [
      new File([mtx], 'matrix.mtx'),
      new File([['barcode', ...cells].join('\n')], 'barcodes.tsv'),
      new File(['gene_id\tgene_name\nE1\tCD3D\nE2\tMS4A1\nE3\tLYZ\n'], 'features.tsv'),
    ],
  });
  assert.equal(withHeaders.nCells, 6);
  assert.equal(withHeaders.nGenes, 3);
  assert.ok(withHeaders.warnings.some((w) => /Dropped header line "barcode"/.test(w)));
  assert.ok(withHeaders.warnings.some((w) => /Dropped header line "gene_name"/.test(w)));
});

test('shared detectRStyleHeader, time-course start/end kept, featureCounts Start/End dropped, and non-numeric notice wording', async () => {
  // Exported shared R-header detector works directly on metadata rows
  const rProbe = detectRStyleHeader(['clade', 'aquatic'], [['Sp1', 'A', 'yes'], ['Sp2', 'B', 'no']]);
  assert.equal(rProbe.isRStyle, true);
  const stdProbe = detectRStyleHeader(['tip', 'clade', 'aquatic'], [['Sp1', 'A', 'yes'], ['Sp2', 'B', 'no']]);
  assert.equal(stdProbe.isRStyle, false);

  // Time-course samples named start/end are preserved in Expression Map
  const timeCourse = [
    'gene\tstart\tend\tmid\tlate',
    'G1\t10\t20\t30\t40',
    'G2\t50\t45\t35\t25',
    'G3\t12\t18\t22\t28',
  ].join('\n');
  const tcParsed = parseExpressionMatrix(timeCourse);
  assert.deepEqual(tcParsed.sampleNames, ['start', 'end', 'mid', 'late']);
  assert.equal(tcParsed.warnings.length, 0);

  // Control: featureCounts Start/End with Chr/Strand/Length are dropped
  const fcMatrix = [
    'Geneid\tChr\tStart\tEnd\tStrand\tLength\tS1\tS2\tS3',
    'G1\tchr1\t1000\t2500\t+\t1500\t10\t20\t30',
    'G2\tchr1\t5000\t7000\t-\t2000\t40\t50\t60',
  ].join('\n');
  const fcParsed = parseExpressionMatrix(fcMatrix);
  assert.deepEqual(fcParsed.sampleNames, ['S1', 'S2', 'S3']);
  assert.ok(fcParsed.warnings.some((w) => /non-numeric or annotation column\(s\)/.test(w)));

  // All-NA sample column notice reports "non-numeric or annotation column(s)"
  const naCol = 'gene\ta\tb\tc\nG1\t10\t20\tNA\nG2\t30\t40\tNA\n';
  const naParsed = parseExpressionMatrix(naCol);
  assert.deepEqual(naParsed.sampleNames, ['a', 'b']);
  assert.ok(naParsed.warnings.some((w) => /non-numeric or annotation column\(s\): c/.test(w)));
});

test('mostly-NA DESeq2 R write.table() results match regardless of NA row order and refuse unusable extra-width tables', async () => {
  const hdr = 'baseMean\tlog2FoldChange\tlfcSE\tstat\tpvalue\tpadj';
  const naRows = Array.from({ length: 55 }, (_, i) => `NA_G${i}\t10\tNA\t1\t1\tNA\tNA`);
  const validRows = [
    'SIG_1\t10\t2.5\t1\t1\t0.001\t0.002',
    'SIG_2\t10\t-2.2\t1\t1\t0.001\t0.003',
    'SIG_3\t10\t0.3\t1\t1\t0.400\t0.600',
    'SIG_4\t10\t1.8\t1\t1\t0.001\t0.004',
    'SIG_5\t10\t-1.6\t1\t1\t0.001\t0.005',
  ];

  const naFirst = analyzeVolcanoTable(await parseDelimitedTable([hdr, ...naRows, ...validRows].join('\n')));
  const naLast = analyzeVolcanoTable(await parseDelimitedTable([hdr, ...validRows, ...naRows].join('\n')));

  assert.equal(naFirst.validRows, 5);
  assert.equal(naFirst.upCount, naLast.upCount);
  assert.equal(naFirst.downCount, naLast.downCount);
  assert.equal(naFirst.columns.gene, 'id');
  assert.deepEqual(
    naFirst.points.map((pt) => [pt.gene, pt.log2fc, pt.pvalue]),
    naLast.points.map((pt) => [pt.gene, pt.log2fc, pt.pvalue]),
  );

  // All rows one cell wider and neither alignment yields valid numbers -> refused
  const allBad = [hdr, ...Array.from({ length: 5 }, (_, i) => `G${i}\tbad\tbad\tbad\tbad\tbad\tbad`)].join('\n');
  await assert.rejects(() => parseDelimitedTable(allBad), (err) => err instanceof GenomicsFormatError);
});

test('Volcano keeps Scanpy log2 effects and distinguishes adjusted and raw p-values', async () => {
  const table = await parseDelimitedTable([
    ',group,names,scores,logfoldchanges,pvals,pvals_adj',
    '0,A,G1,4,1.25,0.001,0.08',
    '1,A,G2,-3,-2.5,0.002,0.03',
  ].join('\n'));
  const result = analyzeVolcanoTable(table);
  assert.equal(result.pvalueType, 'adjusted');
  assert.equal(result.columns.pvalue, 'pvals_adj');
  assert.deepEqual(result.points.map((p) => [p.gene, p.log2fc, p.direction]), [
    ['G1', 1.25, 'ns'], ['G2', -2.5, 'down'],
  ]);
  assert.ok(result.warnings.some((w) => /Scanpy.*log2/.test(w)));
  assert.equal(analyzeVolcanoTable(table, { pvalueCol: 6 }).pvalueType, 'adjusted');
  const raw = analyzeVolcanoTable(await parseDelimitedTable('names,logfoldchanges,pvals\nG1,1.25,0.001'));
  assert.equal(raw.pvalueType, 'raw');
  assert.equal(raw.upCount, 1);
});

test('Volcano warns first when Scanpy groups share genes, keeping all plotted rows', async () => {
  const header = 'group,names,logfoldchanges,pvals_adj';
  const result = analyzeVolcanoTable(await parseDelimitedTable([
    header, 'A,G1,2,0.01', 'B,G1,-2,0.02', 'C,G2,1,0.04', 'C,G3,0,0.2',
  ].join('\n')));
  assert.match(result.warnings[0], /3 comparisons.*filter to one group.*A, B, C/i);
  assert.ok(result.warnings.some((w) => /Scanpy.*log2/.test(w)));
  assert.deepEqual([result.upCount, result.downCount, result.nsCount], [2, 1, 1]);

  const oneGroup = [header, 'A,G1,2,0.01', 'A,G1,-2,0.02'].join('\n');
  const single = analyzeVolcanoTable(await parseDelimitedTable(oneGroup));
  assert.ok(!single.warnings.some((w) => /comparisons/i.test(w)));
  const skipped = analyzeVolcanoTable(await parseDelimitedTable(oneGroup + '\nB,G1,NA,0.04'));
  assert.deepEqual(skipped.warnings, single.warnings);
  const annotated = analyzeVolcanoTable(await parseDelimitedTable(
    'gene,log2FoldChange,padj,cluster\nG1,2,0.01,A\nG2,-2,0.02,B',
  ));
  assert.deepEqual(annotated.warnings, []);
});

test('Volcano limits the displayed Seurat cluster names to five', async () => {
  const rows = ['zero', 'one', 'two', 'three', 'four', 'five'].map((name) => 'G,2,0.01,' + name);
  const result = analyzeVolcanoTable(await parseDelimitedTable([
    'gene,avg_log2FC,p_val_adj,CLUSTER', ...rows,
  ].join('\n')));
  assert.match(result.warnings[0], /6 comparisons.*cluster.*zero, one, two, three, four/i);
  assert.doesNotMatch(result.warnings[0], /five/);
  const long = analyzeVolcanoTable(await parseDelimitedTable(
    'gene,avg_log2FC,p_val_adj,cluster\nG,2,0.01,0\nG,2,0.01,' + 'x'.repeat(100),
  ));
  assert.match(long.warnings[0], /2 comparisons.*0, x+…/);
  assert.ok(long.warnings[0].length <= 90);
});

test('Volcano detects Seurat FindAllMarkers columns and prefers explicit gene column over integer R row names', async () => {
  const seuratR = [
    '"p_val"\t"avg_log2FC"\t"pct.1"\t"pct.2"\t"p_val_adj"\t"cluster"\t"gene"',
    '"CD3D.1"\t0.0001\t2.4\t0.8\t0.1\t0.001\t"0"\t"CD3D"',
    '"MS4A1.1"\t0.0002\t-2.1\t0.7\t0.2\t0.002\t"1"\t"MS4A1"',
    '"ACTB.1"\t0.5000\t0.1\t0.9\t0.9\t0.800\t"0"\t"ACTB"',
  ].join('\n');
  const sRes = analyzeVolcanoTable(await parseDelimitedTable(seuratR));
  assert.equal(sRes.columns.gene, 'gene');
  assert.equal(sRes.columns.log2fc, 'avg_log2FC');
  assert.equal(sRes.columns.pvalue, 'p_val_adj');
  assert.equal(sRes.pvalueType, 'adjusted');
  assert.equal(sRes.upCount, 1);
  assert.equal(sRes.downCount, 1);
  assert.deepEqual(sRes.points.map((pt) => pt.gene), ['CD3D', 'MS4A1', 'ACTB']);

  // R data.frame with explicit gene column and 1..N row numbers must label points with gene symbols
  const dfWithGene = [
    'gene\tlog2FC\tpvalue',
    '1\tTP53\t-2.5\t0.001',
    '2\tMYC\t2.8\t0.0005',
    '3\tGAPDH\t0.1\t0.75',
  ].join('\n');
  const dfRes = analyzeVolcanoTable(await parseDelimitedTable(dfWithGene));
  assert.equal(dfRes.columns.gene, 'gene');
  assert.deepEqual(dfRes.points.map((pt) => pt.gene), ['TP53', 'MYC', 'GAPDH']);
});

test('GWAS stream aligns R write.table() qqman files while leaving PLINK and standard files unchanged', async () => {
  const rows = Array.from({ length: 12 }, (_, i) => ({
    idx: i + 1,
    snp: `rs${i}`,
    chr: 1 + (i % 3),
    bp: 1000 + i * 100,
    p: (0.2 / (i * i + 1)).toExponential(3),
  }));

  const qqmanSpace = [
    '"SNP" "CHR" "BP" "P"',
    ...rows.map((r) => `"${r.idx}" "${r.snp}" ${r.chr} ${r.bp} ${r.p}`),
  ].join('\n');
  const qqmanTab = [
    'SNP\tCHR\tBP\tP',
    ...rows.map((r) => `${r.idx}\t${r.snp}\t${r.chr}\t${r.bp}\t${r.p}`),
  ].join('\n');
  const chrFirstR = [
    'CHR\tSNP\tBP\tP',
    ...rows.map((r) => `${r.idx}\t${r.chr}\t${r.snp}\t${r.bp}\t${r.p}`),
  ].join('\n');
  const stdControl = [
    'SNP\tCHR\tBP\tP',
    ...rows.map((r) => `${r.snp}\t${r.chr}\t${r.bp}\t${r.p}`),
  ].join('\n');
  const plinkControl = [
    ' CHR         SNP         BP   A1            P ',
    ...rows.map((r) => `   ${r.chr}   ${r.snp}  ${r.bp}    A    ${r.p} `),
  ].join('\n');

  const ref = await analyzeGwasStream(stdControl);
  const spRes = await analyzeGwasStream(qqmanSpace);
  const tabRes = await analyzeGwasStream(qqmanTab);
  const chrRes = await analyzeGwasStream(chrFirstR);
  const plinkRes = await analyzeGwasStream(plinkControl);

  for (const res of [spRes, tabRes, chrRes]) {
    assert.equal(res.validRows, 12);
    assert.equal(res.chromosomes.length, 3);
    assert.equal(res.columns.snp, 'SNP');
    assert.ok(Math.abs(res.lambdaGc - ref.lambdaGc) < 1e-12);
    assert.ok(res.warnings.some((w) => /R-style/i.test(w)));
  }
  assert.equal(plinkRes.validRows, 12);
  assert.equal(plinkRes.warnings.length, 0);
  assert.ok(Math.abs(plinkRes.lambdaGc - ref.lambdaGc) < 1e-12);
});

test('Volcano R write.table() with explicit gene column and baseMean aligns log2FoldChange and padj instead of shifting', async () => {
  const tsv = [
    'gene\tbaseMean\tlog2FoldChange\tlfcSE\tstat\tpvalue\tpadj',
    '1\tTP53\t500\t-2.5\t0.3\t-8.3\t0.001\t0.02',
    '2\tMYC\t300\t2.8\t0.4\t7.0\t0.002\t0.03',
    '3\tACTB\t900\t0.1\t0.2\t0.5\t0.600\t0.80',
  ].join('\n');
  const res = analyzeVolcanoTable(await parseDelimitedTable(tsv));
  assert.equal(res.columns.gene, 'gene');
  assert.equal(res.columns.log2fc, 'log2FoldChange');
  assert.equal(res.columns.pvalue, 'padj');
  assert.equal(res.columns.baseMean, 'baseMean');
  assert.equal(res.points[0].gene, 'TP53');
  assert.equal(res.points[0].log2fc, -2.5);
  assert.equal(res.points[0].pvalue, 0.02);
  assert.equal(res.points[0].baseMean, 500);
  assert.equal(res.points[0].direction, 'down');
  assert.equal(res.points[1].gene, 'MYC');
  assert.equal(res.points[1].log2fc, 2.8);
  assert.equal(res.points[1].pvalue, 0.03);
  assert.equal(res.points[1].direction, 'up');

  // Control: CSV with unquoted comma in trailing description keeps unshifted alignment even with baseMean/pvalue/padj
  const csvDesc = [
    'gene,baseMean,log2FoldChange,pvalue,padj,description',
    'TP53,500,-2.5,0.001,0.02,tumor protein, p53',
    'MYC,300,2.8,0.002,0.03,myc proto-oncogene, bHLH',
  ].join('\n');
  const descRes = analyzeVolcanoTable(await parseDelimitedTable(csvDesc));
  assert.equal(descRes.points[0].gene, 'TP53');
  assert.equal(descRes.points[0].log2fc, -2.5);
  assert.equal(descRes.points[0].pvalue, 0.02);
});

test('DE and Expression Map prefer explicit sample column over numeric R row names and refuse conflicting mappings', async () => {
  // Samples named 1, 2, 3, 4: group {3,4} = control (low), group {1,2} = treated (high) for G1
  const counts = [
    'gene\t1\t2\t3\t4',
    'G1\t900\t950\t20\t25',
    'G2\t20\t25\t900\t950',
    'G3\t200\t210\t205\t195',
    'G4\t150\t160\t155\t145',
    'G5\t300\t310\t305\t295',
    'G6\t400\t410\t405\t395',
  ].join('\n');
  const rDesignReversed = [
    'sample,condition',
    '1,4,control',
    '2,3,control',
    '3,2,treated',
    '4,1,treated',
  ].join('\n');

  const deRes = await analyzeDifferentialExpression(counts, rDesignReversed, {
    controlGroup: 'control',
    treatedGroup: 'treated',
  });
  const g1 = deRes.genes.find((r) => r.gene === 'G1');
  const g2 = deRes.genes.find((r) => r.gene === 'G2');
  assert.ok(g1 && g1.log2FoldChange > 3, `expected G1 upregulated in treated (samples 1,2), got log2FC=${g1?.log2FoldChange}`);
  assert.ok(g2 && g2.log2FoldChange < -3, `expected G2 downregulated in treated (samples 1,2), got log2FC=${g2?.log2FoldChange}`);

  const meta = parseSampleMetadata(rDesignReversed, ['1', '2', '3', '4']);
  assert.equal(meta.idColumn, 'sample');
  assert.equal(meta.bySample['1'].condition, 'treated');
  assert.equal(meta.bySample['2'].condition, 'treated');
  assert.equal(meta.bySample['3'].condition, 'control');
  assert.equal(meta.bySample['4'].condition, 'control');

  // Genuinely conflicting non-sequential R row names vs explicit sample column must be refused
  const countsNamed = counts.replace('gene\t1\t2\t3\t4', 'gene\tS1\tS2\tS3\tS4');
  const conflictingDesign = [
    'sample,condition',
    'S1,S4,control',
    'S2,S3,control',
    'S3,S2,treated',
    'S4,S1,treated',
  ].join('\n');
  await assert.rejects(
    () => analyzeDifferentialExpression(countsNamed, conflictingDesign),
    (err) => err instanceof GenomicsFormatError && /Ambiguous sample ID/i.test(err.message),
  );
  assert.throws(
    () => parseSampleMetadata(conflictingDesign, ['S1', 'S2', 'S3', 'S4']),
    /Ambiguous sample ID/i,
  );
});

test('Expression Map drops Length even with only 1 sample, preserves start/end with Length, and retains samples with >50 leading NAs', () => {
  // Single sample + Length must exclude Length and reject (<2 biological samples)
  const oneSamplePlusLength = [
    'gene\tLength\tS1',
    'G1\t300\t5',
    'G2\t800\t9',
    'G3\t450\t2',
  ].join('\n');
  assert.throws(() => parseExpressionMatrix(oneSamplePlusLength), /at least 2 numeric sample columns/i);

  // Length alongside time-course start/end samples drops Length only and preserves start/end
  const lengthPlusTimeCourse = [
    'gene\tLength\tstart\tend\tmid\tlate',
    'G1\t1500\t10.2\t20.4\t30.1\t40.8',
    'G2\t2200\t50.5\t45.0\t35.2\t25.9',
    'G3\t980\t12.1\t18.7\t22.3\t28.4',
  ].join('\n');
  const tcRes = parseExpressionMatrix(lengthPlusTimeCourse);
  assert.deepEqual(tcRes.sampleNames, ['start', 'end', 'mid', 'late']);
  assert.ok(tcRes.warnings.some((w) => /Length/.test(w)));

  // Sample with 55 leading NA values followed by valid measurements is retained (not dropped at row 50)
  const leadingNaRows = Array.from({ length: 55 }, (_, i) => `NA_G${i}\t10\t20\tNA`);
  const validRows = [
    'V1\t15\t25\t35',
    'V2\t18\t28\t38',
    'V3\t21\t31\t41',
  ];
  const sparseRes = parseExpressionMatrix(['gene\tS1\tS2\tS3', ...leadingNaRows, ...validRows].join('\n'));
  assert.deepEqual(sparseRes.sampleNames, ['S1', 'S2', 'S3']);
  assert.equal(sparseRes.genes.length, 3);
});

test('GWAS R-layout prefers stronger alignment on BP=1 and resolves after >50 leading NA rows in streaming mode', async () => {
  const bpOneR = [
    'SNP\tCHR\tBP\tP',
    '1\trsA\t1\t1\t0.01',
    '2\trsB\t1\t1000\t0.05',
  ].join('\n');
  const bpOneRes = await analyzeGwasStream(bpOneR, { suggestiveP: 0.1 });
  assert.equal(bpOneRes.validRows, 2);
  assert.equal(bpOneRes.chromosomes.length, 1);
  assert.equal(bpOneRes.chromosomes[0].chrom, '1');
  assert.equal(bpOneRes.topHits[0].snp, 'rsA');
  assert.equal(bpOneRes.topHits[0].p, 0.01);
  assert.deepEqual(
    bpOneRes.topHits.map((h) => [h.snp, h.p]),
    [['rsA', 0.01], ['rsB', 0.05]],
  );

  // 55 leading P=NA rows followed by valid R-layout rows must resolve to shifted alignment
  const naPrefix = Array.from({ length: 55 }, (_, i) => `${i + 1}\trsNA${i}\t1\t${100 + i}\tNA`);
  const validSuffix = [
    '56\trsHit1\t1\t5000\t1e-8',
    '57\trsHit2\t2\t6000\t0.02',
    '58\trsHit3\t3\t7000\t0.25',
  ];
  const streamRes = await analyzeGwasStream(['SNP\tCHR\tBP\tP', ...naPrefix, ...validSuffix].join('\n'));
  assert.equal(streamRes.validRows, 3);
  assert.equal(streamRes.skippedRows, 55);
  assert.equal(streamRes.topHits[0].snp, 'rsHit1');
  assert.ok(streamRes.warnings.some((w) => /R-style/i.test(w)));

  // All-NA R-width GWAS file must refuse instead of silently falling back to unshifted headers
  await assert.rejects(
    () => analyzeGwasStream(['SNP\tCHR\tBP\tP', ...naPrefix].join('\n')),
    (err) => err instanceof GenomicsFormatError,
  );
});

test('parseDelimitedTable keeps short rows sparse and enforces cell cap without memory amplification', async () => {
  const wideHeader = Array.from({ length: 200 }, (_, i) => `c${i}`).join('\t');
  const shortBody = Array.from({ length: 100 }, (_, i) => `row${i}`).join('\n');
  const parsed = await parseDelimitedTable(`${wideHeader}\n${shortBody}\n`);
  assert.equal(parsed.headers.length, 200);
  assert.equal(parsed.rows.length, 100);
  assert.equal(parsed.rows[0].length, 1, 'short rows must remain sparse rather than padded to header length');
  const serialized = serializeDelimited(['a', 'b', 'c'], [['1'], ['2', '3', '4']], ',');
  assert.equal(serialized, 'a,b,c\n1,,\n2,3,4\n');

  await assert.rejects(
    () => parseDelimitedTable('a\tb\tc\n1\t2\t3\n4\t5\t6\n7\t8\t9\n', { maxCells: 5 }),
    (err) => err instanceof GenomicsLimitError,
  );
});

test('MatrixMarket streaming enforces line limits linearly and rejects unsupported formats, symmetry, trailing tokens, and float32 overflow', async () => {
  // Chunked oversized unterminated comment line fails quickly with GenomicsLimitError
  const bigLine = `%${'x'.repeat(2048)}\n`;
  const encoder = new TextEncoder();
  const payload = encoder.encode(`%%MatrixMarket matrix coordinate integer general\n${bigLine}1 1 1\n1 1 5\n`);
  const chunkedSource = {
    stream() {
      return new ReadableStream({
        start(controller) {
          for (let i = 0; i < payload.byteLength; i += 64) {
            controller.enqueue(payload.subarray(i, Math.min(i + 64, payload.byteLength)));
          }
          controller.close();
        },
      });
    },
  };
  await assert.rejects(
    () => parseMatrixMarketStream(chunkedSource, { maxLineBytes: 512 }),
    (err) => err instanceof GenomicsLimitError && /line limit/i.test(err.message),
  );

  // Reject complex field, symmetric storage, trailing tokens, and float32 overflow
  await assert.rejects(
    () => parseMatrixMarketStream('%%MatrixMarket matrix coordinate complex general\n2 2 1\n1 1 1 2\n'),
    (err) => err instanceof GenomicsFormatError && /field type/i.test(err.message),
  );
  await assert.rejects(
    () => parseMatrixMarketStream('%%MatrixMarket matrix coordinate real symmetric\n2 2 1\n1 2 3.5\n'),
    (err) => err instanceof GenomicsFormatError && /symmetry/i.test(err.message),
  );
  await assert.rejects(
    () => parseMatrixMarketStream('%%MatrixMarket matrix coordinate real general\n2 2 1\n1 1 1 2\n'),
    (err) => err instanceof GenomicsFormatError && /trailing/i.test(err.message),
  );
  await assert.rejects(
    () => parseMatrixMarketStream('%%MatrixMarket matrix coordinate real general\n2 2 1\n1 1 1e60\n'),
    (err) => err instanceof GenomicsFormatError && /overflows 32-bit float/i.test(err.message),
  );
  assert.throws(
    () => parseMatrixMarket('%%MatrixMarket matrix coordinate real symmetric\n2 2 1\n1 2 3.5\n'),
    (err) => err instanceof GenomicsFormatError && /symmetry/i.test(err.message),
  );
  assert.throws(
    () => parseMatrixMarket('%%MatrixMarket matrix coordinate real general\n2 2 1\n1 1 1e60\n'),
    (err) => err instanceof GenomicsFormatError && /overflows 32-bit float/i.test(err.message),
  );
});

test('Cell Atlas handles shared filename prefixes, R-style barcode companions, 0-match QC fallback, and PCA whitespace headers', async () => {
  const mtx = [
    '%%MatrixMarket matrix coordinate integer general',
    '2 3 4',
    '1 1 50',
    '1 2 30',
    '2 2 40',
    '2 3 60',
  ].join('\n');
  const barcodes = 'C1\nC2\nC3\n';
  const features = 'E1\tCD3D\nE2\tMS4A1\n';
  const rUmap = [
    'barcode,PCA 1,PCA 2',
    '1,C1,-4.5,1.2',
    '2,C2,5.1,-2.0',
    '3,C3,0.4,3.3',
  ].join('\n');

  // Prefix containing "gene" in every filename must classify identically in any order
  const bundleA = [
    new File([mtx], 'sample_gene_matrix.mtx'),
    new File([barcodes], 'sample_gene_barcodes.tsv'),
    new File([features], 'sample_gene_features.tsv'),
    new File([rUmap], 'sample_gene_projection.csv'),
  ];
  const bundleB = [...bundleA].reverse();

  const resA = await analyzeSingleCellDataset({ files: bundleA });
  const resB = await analyzeSingleCellDataset({ files: bundleB });
  assert.deepEqual(resA.genes, ['CD3D', 'MS4A1']);
  assert.deepEqual(resB.genes, ['CD3D', 'MS4A1']);
  assert.ok(Math.abs(resA.cells[0].x - (-4.5)) < 1e-5);
  assert.ok(Math.abs(resA.cells[0].y - 1.2) < 1e-5);
  assert.ok(Math.abs(resB.cells[1].x - 5.1) < 1e-5);
  assert.ok(Math.abs(resB.cells[1].y - (-2.0)) < 1e-5);

  // Zero-match embedding must fall back to QC coordinates rather than plotting all cells at (0, 0)
  const mismatchedUmap = new File(['barcode,UMAP_1,UMAP_2\nNO1,1,2\nNO2,3,4\n'], 'umap.csv');
  const zeroMatch = await analyzeSingleCellDataset({
    files: [
      new File([mtx], 'matrix.mtx'),
      new File([barcodes], 'barcodes.tsv'),
      new File([features], 'features.tsv'),
      mismatchedUmap,
    ],
  });
  assert.ok(zeroMatch.warnings.some((w) => /matched 0 of 3.*QC coordinates/i.test(w)));
  assert.ok(zeroMatch.cells.every((c) => c.x > 0 && c.y > 0), 'expected non-zero QC coordinates on 0-match embedding');
});

test('MatrixMarket accepts SciPy unsigned-integer headers and rejects duplicate aggregation float32 overflow', async () => {
  const uintMtx = [
    '%%MatrixMarket matrix coordinate unsigned-integer general',
    '2 2 2',
    '1 1 5',
    '2 2 10',
  ].join('\n');
  const streamed = await parseMatrixMarketStream(uintMtx);
  const parsed = parseMatrixMarket(uintMtx);
  assert.equal(streamed.rawCount, 2);
  assert.equal(streamed.values[0], 5);
  assert.equal(parsed.nnz, 2);
  assert.equal(parsed.values[1], 10);

  // Two entries individually representable in float32 whose sum overflows float32 must be rejected
  const dupOverflowMtx = [
    '%%MatrixMarket matrix coordinate real general',
    '2 2 2',
    '1 1 2e38',
    '1 1 2e38',
  ].join('\n');
  assert.throws(
    () => parseMatrixMarket(dupOverflowMtx),
    (err) => err instanceof GenomicsFormatError && /overflows 32-bit float/i.test(err.message),
  );
  await assert.rejects(
    () => analyzeSingleCellDataset({
      files: [
        new File([dupOverflowMtx], 'matrix.mtx'),
        new File(['C1\nC2\n'], 'barcodes.tsv'),
        new File(['E1\tG1\nE2\tG2\n'], 'features.tsv'),
      ],
    }),
    (err) => err instanceof GenomicsFormatError && /overflows 32-bit float/i.test(err.message),
  );
});

test('sample metadata matches non-unique non-standard ID columns, and synthetic R row numbers never fabricate unrelated matches', async () => {
  // Sample metadata with IDs in Run_ID and one repeated row matches all distinct samples
  const metaDup = [
    'patient,Run_ID,group',
    'P1,S1,A',
    'P1,S1,A',
    'P2,S2,A',
    'P3,S3,A',
    'P4,S4,B',
    'P5,S5,B',
    'P6,S6,B',
  ].join('\n');
  const metaRes = parseSampleMetadata(metaDup, ['S1', 'S2', 'S3', 'S4', 'S5', 'S6']);
  assert.equal(metaRes.idColumn, 'Run_ID');
  assert.equal(metaRes.matchedCount, 6);

  // Numeric matrix samples 1..4 with unrelated R-style design (sample=A,B,C,D) must NOT match via 1..4 row numbers
  const unrelatedDesign = [
    'sample,condition',
    '1,A,control',
    '2,B,control',
    '3,C,treated',
    '4,D,treated',
  ].join('\n');
  const unrelatedMeta = parseSampleMetadata(unrelatedDesign, ['1', '2', '3', '4']);
  assert.equal(unrelatedMeta.matchedCount, 0);
  const numCounts = [
    'gene\t1\t2\t3\t4',
    'G1\t100\t110\t200\t210',
    'G2\t200\t210\t100\t110',
    'G3\t150\t160\t155\t145',
  ].join('\n');
  await assert.rejects(
    () => analyzeDifferentialExpression(numCounts, unrelatedDesign),
    (err) => err instanceof GenomicsFormatError && /Matched only 0 sample/i.test(err.message),
  );

  // Numeric Cell Atlas barcodes 1..3 with unrelated R-style companion (barcode=NO1..NO3) must fall back to QC
  const mtx = '%%MatrixMarket matrix coordinate integer general\n2 3 3\n1 1 50\n1 2 40\n2 3 60\n';
  const rUnrelated = 'barcode,PCA 1,PCA 2\n1,NO1,90,91\n2,NO2,80,81\n3,NO3,70,71\n';
  const scRes = await analyzeSingleCellDataset({
    files: [
      new File([mtx], 'matrix.mtx'),
      new File(['1\n2\n3\n'], 'barcodes.tsv'),
      new File(['E1\tG1\nE2\tG2\n'], 'features.tsv'),
      new File([rUnrelated], 'pca.csv'),
    ],
  });
  assert.ok(scRes.warnings.some((w) => /matched 0 of 3.*QC coordinates/i.test(w)));
  assert.ok(scRes.cells[0].x < 10, `expected QC log10(UMI) coordinate, got ${scRes.cells[0].x}`);
});

test('DE drops entirely-NA protected sample columns with a notice and handles >50 leading sparse rows', async () => {
  const design5 = [
    'sample\tcondition',
    'S1\tctrl',
    'S2\tctrl',
    'S3\ttrt',
    'S4\ttrt',
    'S5\ttrt',
  ].join('\n');
  const countsAllNaS5 = [
    'gene\tS1\tS2\tS3\tS4\tS5',
    'G1\t10\t12\t900\t920\tNA',
    'G2\t900\t920\t10\t12\tNA',
    'G3\t200\t210\t205\t195\tNA',
    'G4\t300\t310\t305\t295\tNA',
    'G5\t400\t410\t405\t395\tNA',
  ].join('\n');
  const deNa = await analyzeDifferentialExpression(countsAllNaS5, design5);
  assert.equal(deNa.samples.length, 4);
  assert.ok(deNa.warnings.some((w) => /non-numeric or annotation column\(s\).*S5/i.test(w)));

  // 55 leading rows with only 1 numeric cell followed by valid 4-sample counts must still succeed
  const sparsePrefix = Array.from({ length: 55 }, (_, i) => `SP_${i}\tNA\tNA\tNA\t21`);
  const validBody = [
    'G1\t10\t12\t900\t920',
    'G2\t900\t920\t10\t12',
    'G3\t200\t210\t205\t195',
    'G4\t300\t310\t305\t295',
    'G5\t400\t410\t405\t395',
  ];
  const design4 = 'sample\tcondition\nS1\tctrl\nS2\tctrl\nS3\ttrt\nS4\ttrt\n';
  const deSparse = await analyzeDifferentialExpression(
    ['gene\tS1\tS2\tS3\tS4', ...sparsePrefix, ...validBody].join('\n'),
    design4,
  );
  assert.equal(deSparse.samples.length, 4);
  assert.equal(deSparse.testedGeneCount, 5);
});

test('Volcano accepts 0-100 pct.1/pct.2 in R layout, and GWAS resolves BP=1 + leading NA rows and preserves SNP in analyzeGwasTable', async () => {
  const pct100R = [
    'p_val\tavg_log2FC\tpct.1\tpct.2\tp_val_adj',
    'TP53\t0.001\t-2.5\t55\t20\t0.02',
    'MYC\t0.002\t2.8\t80\t15\t0.03',
    'ACTB\t0.500\t0.1\t95\t94\t0.80',
  ].join('\n');
  const pctRes = analyzeVolcanoTable(await parseDelimitedTable(pct100R));
  assert.equal(pctRes.upCount, 1);
  assert.equal(pctRes.downCount, 1);
  assert.deepEqual(pctRes.points.map((pt) => pt.gene), ['TP53', 'MYC', 'ACTB']);

  // Empty/unusable R-width table preserves "neither alignment yields valid numeric values"
  await assert.rejects(
    () => parseDelimitedTable('gene\tlog2FC\tpvalue\n1\tG1\tNA\tNA\n2\tG2\tNA\tNA\n'),
    (err) => err instanceof GenomicsFormatError && /neither alignment yields valid numeric values/i.test(err.message),
  );

  // GWAS R-layout with 55 leading NA rows starting at BP=1 followed by genuine hits
  const bp1NaPrefix = Array.from({ length: 55 }, (_, i) => `${i + 1}\trs${i + 1}\t2\t${i + 1}\tNA`);
  const bp1Hits = [
    '56\trsHit\t2\t200\t1e-8',
    '57\trsOther\t2\t300\t0.001',
  ];
  const gwasRes = await analyzeGwasStream(['SNP\tCHR\tBP\tP', ...bp1NaPrefix, ...bp1Hits].join('\n'), { suggestiveP: 0.01 });
  assert.equal(gwasRes.validRows, 2);
  assert.equal(gwasRes.chromosomes.length, 1);
  assert.equal(gwasRes.chromosomes[0].chrom, '2');
  assert.deepEqual(gwasRes.topHits.map((h) => [h.snp, h.p]), [['rsHit', 1e-8], ['rsOther', 0.001]]);

  // All-NA BP=1 prefix alone must refuse (must NOT fabricate 1 row with chrom="rs1")
  await assert.rejects(
    () => analyzeGwasStream(['SNP\tCHR\tBP\tP', ...bp1NaPrefix].join('\n')),
    (err) => err instanceof GenomicsFormatError,
  );

  // Non-streaming analyzeGwasTable preserves SNP column over synthetic prepended id
  const tableGwas = analyzeGwasTable(
    await parseDelimitedTable('SNP\tCHR\tBP\tP\n1\trsA\t1\t1\t0.01\n2\trsB\t1\t1000\t0.05\n'),
    { suggestiveP: 0.1 },
  );
  assert.equal(tableGwas.columns.snp, 'SNP');
  assert.deepEqual(tableGwas.topHits.map((h) => [h.snp, h.p]), [['rsA', 0.01], ['rsB', 0.05]]);
});

test('R-style design never falls back to covariates when explicit sample has 0 matches, and GWAS handles repeated BP=1 + LOG10P in linear time', async () => {
  // Explicit sample column with 0 matches must NOT fall back to covariate `batch` (4,3,2,1)
  const batchDesign = [
    'sample,batch,condition',
    '1,A,4,control',
    '2,B,3,control',
    '3,C,2,treated',
    '4,D,1,treated',
  ].join('\n');
  const numCounts = 'gene\t1\t2\t3\t4\nG1\t100\t110\t200\t210\nG2\t200\t210\t100\t110\nG3\t150\t160\t155\t145\n';
  assert.equal(parseSampleMetadata(batchDesign, ['1', '2', '3', '4']).matchedCount, 0);
  await assert.rejects(
    () => analyzeDifferentialExpression(numCounts, batchDesign),
    (err) => err instanceof GenomicsFormatError && /Matched only 0 sample/i.test(err.message),
  );

  // GWAS with two BP=1 NA rows + 1 genuine hit (both P and LOG10P, streaming and non-streaming)
  const twoBp1P = [
    'SNP,CHR,BP,P',
    ...Array.from({ length: 55 }, (_, i) => `${i + 1},rs${i + 1},${i === 0 ? 1 : 2},${Math.max(1, i)},NA`),
    '56,rsHit,2,200,1e-8',
  ].join('\n');
  const pStream = await analyzeGwasStream(twoBp1P, { suggestiveP: 0.01 });
  const pTable = analyzeGwasTable(await parseDelimitedTable(twoBp1P), { suggestiveP: 0.01 });
  for (const res of [pStream, pTable]) {
    assert.equal(res.validRows, 1);
    assert.equal(res.chromosomes[0].chrom, '2');
    assert.deepEqual(res.topHits.map((h) => [h.snp, h.p]), [['rsHit', 1e-8]]);
  }

  const twoBp1Log10 = [
    'SNP,CHR,BP,LOG10P',
    ...Array.from({ length: 55 }, (_, i) => `${i + 1},rs${i + 1},${i === 0 ? 1 : 2},${Math.max(1, i)},NA`),
    '56,rsHit,2,200,8',
  ].join('\n');
  const lpStream = await analyzeGwasStream(twoBp1Log10, { suggestiveP: 0.01 });
  const lpTable = analyzeGwasTable(await parseDelimitedTable(twoBp1Log10), { suggestiveP: 0.01 });
  for (const res of [lpStream, lpTable]) {
    assert.equal(res.validRows, 1);
    assert.equal(res.chromosomes[0].chrom, '2');
    assert.equal(res.topHits[0].snp, 'rsHit');
    assert.ok(Math.abs(res.topHits[0].negLog10P - 8) < 1e-9);
  }

  // Linear-time streaming on 55 BP=2..56 NA rows followed by 2,400 repeated BP=1 NA rows + 1 genuine hit
  const longBp1Na = [
    'SNP,CHR,BP,P',
    ...Array.from({ length: 55 }, (_, i) => `${i + 1},rs${i + 1},2,${i + 2},NA`),
    ...Array.from({ length: 2400 }, (_, i) => `${56 + i},rsRep${i},2,1,NA`),
    '2456,rsFinal,2,500,1e-8',
  ].join('\n');
  const t0 = performance.now();
  const longRes = await analyzeGwasStream(longBp1Na, { suggestiveP: 0.01 });
  const elapsedMs = performance.now() - t0;
  assert.equal(longRes.validRows, 1);
  assert.equal(longRes.skippedRows, 2455);
  assert.equal(longRes.topHits[0].snp, 'rsFinal');
  assert.ok(elapsedMs < 500, `expected linear-time deferred GWAS streaming (<500ms), took ${elapsedMs.toFixed(1)}ms`);

  // CHR-first LOG10P + SNP parity between streaming and table across 0, 1, 50, and 400 leading NA rows, with/without R row names
  for (const naCount of [0, 1, 50, 400]) {
    for (const rStyle of [false, true]) {
      const naRows = Array.from({ length: naCount }, (_, i) => (
        rStyle ? `${i + 1},2,${100 + i},NA,rsNA${i + 1}` : `2,${100 + i},NA,rsNA${i + 1}`
      ));
      const hitRow = rStyle ? `${naCount + 1},2,200,8,rsHit` : '2,200,8,rsHit';
      const csv = ['CHR,BP,LOG10P,SNP', ...naRows, hitRow].join('\n');
      const sRes = await analyzeGwasStream(csv, { suggestiveP: 0.01 });
      const tRes = analyzeGwasTable(await parseDelimitedTable(csv), { suggestiveP: 0.01 });
      assert.deepEqual(sRes.columns, tRes.columns);
      assert.equal(sRes.validRows, 1);
      assert.equal(tRes.validRows, 1);
      assert.equal(sRes.chromosomes[0].chrom, '2');
      assert.equal(sRes.topHits[0].snp, 'rsHit');
      assert.equal(tRes.topHits[0].snp, 'rsHit');
      assert.ok(Math.abs(sRes.topHits[0].negLog10P - 8) < 1e-9);
      assert.ok(Math.abs(tRes.topHits[0].negLog10P - 8) < 1e-9);
    }
  }

  // Disqualified unshifted alignment in streaming GWAS must never win after a single numeric SNP row
  const disqGwas = [
    'SNP,CHR,BP,LOG10P',
    ...Array.from({ length: 50 }, (_, i) => `${i + 1},rs${i + 1},2,${100 + i},NA`),
    '51,1,2,150,NA',
    '52,rsHit,2,200,8',
  ].join('\n');
  const disqStream = await analyzeGwasStream(disqGwas, { suggestiveP: 0.01 });
  const disqTable = analyzeGwasTable(await parseDelimitedTable(disqGwas), { suggestiveP: 0.01 });
  for (const res of [disqStream, disqTable]) {
    assert.equal(res.validRows, 1);
    assert.equal(res.chromosomes[0].chrom, '2');
    assert.equal(res.topHits[0].snp, 'rsHit');
    assert.ok(Math.abs(res.topHits[0].negLog10P - 8) < 1e-9);
  }

  // Rightmost recognized role segment decides for multi-extension & competing-name single-cell companions
  const mtx = '%%MatrixMarket matrix coordinate integer general\n2 3 3\n1 1 50\n1 2 40\n2 3 60\n';
  const gzMtx = gzipSync(Buffer.from(mtx));
  const gzFeatures = gzipSync(Buffer.from('E1\tCD3D\nE2\tMS4A1\n'));
  const umapCsv = 'barcode,UMAP_1,UMAP_2\nC1,1.5,-2.5\nC2,3.0,4.0\nC3,-1.0,2.0\n';

  const verRes = await analyzeSingleCellDataset({
    files: [
      new File([mtx], 'matrix.mtx'),
      new File(['C1\nC2\nC3\n'], 'barcodes.tsv'),
      new File([umapCsv], 'gene_expression_projection.v2.csv'),
      new File(['E1\tCD3D\nE2\tMS4A1\n'], 'gene_names.tsv'),
    ],
  });
  assert.deepEqual(verRes.genes, ['CD3D', 'MS4A1']);
  assert.ok(Math.abs(verRes.cells[0].x - 1.5) < 1e-5);

  const competingRes = await analyzeSingleCellDataset({
    files: [
      new File([umapCsv], 'sample.barcodes.umap.csv'),
      new File(['C1\nC2\nC3\n'], 'sample.barcodes.tsv'),
      new File([gzMtx], 'matrix.mtx.gz'),
      new File([gzFeatures], 'GSM123_x_features.tsv.gz'),
    ],
  });
  assert.deepEqual(competingRes.genes, ['CD3D', 'MS4A1']);
  assert.ok(Math.abs(competingRes.cells[0].x - 1.5) < 1e-5);

  const competingGenesRes = await analyzeSingleCellDataset({
    files: [
      new File([umapCsv], 'x.genes.umap.csv'),
      new File(['C1\nC2\nC3\n'], 'sample.barcodes.tsv'),
      new File([gzMtx], 'matrix.mtx.gz'),
      new File([gzFeatures], 'GSM123_x_features.tsv.gz'),
    ],
  });
  assert.deepEqual(competingGenesRes.genes, ['CD3D', 'MS4A1']);
  assert.ok(Math.abs(competingGenesRes.cells[0].x - 1.5) < 1e-5);
});
