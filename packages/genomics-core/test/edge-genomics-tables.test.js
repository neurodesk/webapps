import assert from 'node:assert/strict';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { GenomicsFormatError, GenomicsLimitError } from '../src/io.js';
import {
  analyzeGwasStream,
  analyzeVolcanoTable,
  parseDelimitedTable,
} from '../src/tables.js';
import {
  analyzeSingleCellDataset,
  analyzeSpatialDataset,
} from '../src/singlecell.js';
import { analyzeDifferentialExpression } from '../src/de.js';
import { analyzeExpressionMap, parseExpressionMatrix } from '../src/expression.js';

test('gen-2-01: R write.table() DE results without row-name header align columns and reject ragged tables', async () => {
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

  const ragged = 'a\tb\tc\n1\t2\t3\t4\t5\n6\t7\t8\t9\t10\n';
  await assert.rejects(() => parseDelimitedTable(ragged), (err) => err instanceof GenomicsFormatError);
});

test('gen-2-02: headerless Space Ranger 1.x tissue_positions_list.csv uses pixel coordinates and filters off-tissue spots', async () => {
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

test('gen-2-03: spatial gene-by-spot matrix in R write.table() layout aligns every spot without shifting', async () => {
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

test('gen-2-04: GWAS TEST column keeps additive SNP tests only and reports filtered covariate rows', async () => {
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

test('gen-2-06: GWAS parses whitespace-separated PLINK .assoc, REGENIE, and ##-prefixed PGC files', async () => {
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

test('gen-2-07: Seurat FetchData table excludes QC/metadata columns, detects seurat_clusters, and preserves count normalization', async () => {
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

test('gen-2-08: MatrixMarket rejects mismatched barcode/feature lengths and auto-transposes cells x genes matrices', async () => {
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

test('gen-2-09: MatrixMarket streams gzipped matrices and reports limit errors in MB with guidance', async () => {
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

test('gen-2-10: Cell Ranger projection.csv and clusters.csv companions are matched by header and joined', async () => {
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

test('gen-2-11: count matrices with non-numeric gene_name column succeed in Expression DE and Expression Map', async () => {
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

test('gen-2-13: R write.table() sample metadata without row-name header aligns group columns in DE and Expression Map', async () => {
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

  const mapRes = await analyzeExpressionMap(counts, { metadataFile: rDesign, topGenes: 5 });
  assert.equal(mapRes.metadata.matchedCount, 4);
  assert.equal(mapRes.metadata.bySample.SRR1.dex, 'untrt');
  assert.equal(mapRes.metadata.bySample.SRR3.dex, 'trt');
  assert.ok(mapRes.warnings.some((w) => /R-style/i.test(w)));
});

test('gen-2-16: Space Ranger 2+ prefers pxl_*_in_fullres over array_row/array_col, and array-only scales array_row by sqrt(3)', async () => {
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

test('gen-2-20: numeric Length annotation column is excluded from Expression Map samples with a notice', async () => {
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

test('gen-2-21: European semicolon CSV with decimal commas parses in Volcano, Expression DE, and Expression Map', async () => {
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
