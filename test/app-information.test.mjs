import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { loadAppsRegistry, repoRoot } from '../scripts/lib/apps-registry.mjs';
import { appInformationPayload, loadAppInformation, validateAppInformation } from '../scripts/lib/app-information.mjs';
import { injectCompositeTheme } from '../scripts/lib/composite-theme.mjs';
import { mountAppShell } from '../test-utils/mount-app-shell.mjs';
import { loadTemplateCatalogue } from '../scripts/lib/templates.mjs';
import { templatesFor } from '../packages/components/src/ui/templates.js';

// Every hosted app's About and Cite dialogs are fed from
// registry/app-information.yml through the shared shell. These tests keep the
// data complete (who built it, what runs under the hood, a paper for every
// implemented method, the ecosystem statement and the platform citation) and
// keep the shell rendering it.

const registry = await loadAppsRegistry();
const information = await loadAppInformation(registry);

// Methods each app implements, by DOI or URL. Add a line when an app gains a
// method; the entry must then be cited in registry/app-information.yml.
const REQUIRED_METHODS = {
  'dicom-validator': ['10.1007/s003300101100', '10.1118/1.3611983'],
  'omop-inspector': ['10.3233/978-1-61499-564-7-574', '10.1136/amiajnl-2011-000376', '10.1145/3299869.3320212'],
  'omop-dqd': ['10.13063/2327-9214.1244', '10.1093/jamia/ocab132'],
  'omop-vocab': ['10.1093/jamia/ocad247', '10.3233/978-1-61499-564-7-574'],
  'omop-cohort-builder': ['10.3233/978-1-61499-564-7-574', '10.1136/amiajnl-2011-000376'],
  'omop-patient-viewer': ['10.3233/978-1-61499-564-7-574', '10.1136/amiajnl-2011-000376'],
  'omop-table1': ['10.1002/sim.3697', '10.1016/0021-9681(87)90171-8', '10.3233/978-1-61499-564-7-574'],
  'omop-source-scan': ['10.3233/978-1-61499-564-7-574', '10.1136/amiajnl-2011-000376', '10.1145/3299869.3320212'],
  'omop-code-mapper': ['10.1093/jamia/ocad247', '10.1016/0306-4573(88)90021-0'],
  'achilles-explorer': ['10.13063/2327-9214.1239', '10.3233/978-1-61499-564-7-574'],
  'omop-cohort-diagnostics': ['10.3233/978-1-61499-564-7-574', '10.1136/amiajnl-2011-000376'],
  'omop-era-builder': ['10.1345/aph.1H018', '10.3233/978-1-61499-564-7-574'],
  'omop-propensity': ['10.1093/biomet/70.1.41', '10.1002/sim.3697', '10.1002/pst.433', '10.2147/CER.S40357'],
  'omop-disclosure-audit': ['10.1142/S0218488502001648', '10.3233/978-1-61499-564-7-574'],
  'omop-treatment-pathways': ['10.1073/pnas.1510502113', '10.1016/j.cmpb.2022.107081'],
  'omop-sccs': ['10.2307/2533328', '10.1136/bmj.i4515'],
  'omop-plp': ['10.1093/jamia/ocy032', '10.2307/2531595', '10.1097/EDE.0b013e3181c30fb2'],
  'omop-meta-calibration': ['10.1016/0197-2456(86)90046-2', '10.1002/sim.5925', '10.1073/pnas.1708282114'],
  'omop-lab-harmonizer': ['10.1373/49.4.624', '10.1136/jamia.1999.0060151'],
  'omop-cdm-migrator': ['10.3233/978-1-61499-564-7-574', '10.1136/amiajnl-2011-000376'],
  'omop-survival': [
    '10.1111/j.2517-6161.1972.tb00899.x',
    '10.2307/2529620',
    '10.1080/01621459.1958.10501452',
    '10.2307/2344317',
    '10.1093/biomet/81.3.515',
    '10.1001/jama.1982.03320430047030',
    '10.1002/(SICI)1097-0258(19990330)18:6<695::AID-SIM60>3.0.CO;2-O',
    '10.1186/1471-2288-13-152',
  ],
  'omop-utilization': ['10.3233/978-1-61499-564-7-574', '10.1093/oxfordjournals.aje.a115507', '10.1038/s41597-022-01899-x'],
  'omop-note-deid': ['10.1186/1472-6947-8-32', '10.1038/s41597-022-01899-x'],
  'omop-sql-studio': ['10.3233/978-1-61499-564-7-574', '10.1145/3299869.3320212'],
  'omop-fhir-bridge': ['10.1093/jamia/ocv189', '10.3233/978-1-61499-564-7-574', '10.13026/vphg-y548', '10.1038/s41597-022-01899-x'],
  'omop-phenotype-eval': ['10.1016/j.jbi.2019.103258', '10.1093/oxfordjournals.aje.a112510', '10.1080/01621459.1927.10502953', '10.1177/001316446002000104', '10.1016/0005-2795(75)90109-9'],
  'omop-oncology': ['10.1200/CCI.20.00079', '10.3233/978-1-61499-564-7-574'],
  'omop-vocab-audit': ['10.1093/jamia/ocad247', '10.3233/978-1-61499-564-7-574'],
  'omop-cohort-overlap': ['10.1109/TVCG.2014.2346248', '10.3233/978-1-61499-564-7-574'],
  'omop-network-aggregator': [
    '10.1016/0197-2456(86)90046-2',
    '10.1136/bmj.327.7414.557',
    '10.1111/j.1467-985X.2008.00552.x',
    '10.1080/00031305.1983.10483115',
    '10.1136/bmj.n1435',
  ],
  'omop-dose-profiler': [
    '10.1136/amiajnl-2011-000116',
    '10.32614/cran.package.drugexposurediagnostics',
    '10.3233/978-1-61499-564-7-574',
  ],
  'omop-etl-designer': [
    '10.1093/jamia/ocu023',
    '10.3233/SHTI231079',
  ],
  'omop-ares-explorer': [
    '10.1093/jamia/ocab132',
    '10.13063/2327-9214.1244',
    '10.3233/978-1-61499-564-7-574',
  ],
  'omop-synthetic-eval': [
    '10.1186/s12874-020-00977-1',
    '10.1111/rssa.12358',
  ],
  'omop-strategus-studio': [
    '10.1093/jamia/ocaa103',
    '10.3233/978-1-61499-564-7-574',
  ],
  'omop-sketch': [
    '10.32614/cran.package.omopsketch',
    '10.1093/jamia/ocab132',
  ],
  'omop-synthetic-gen': [
    '10.18637/jss.v074.i11',
    '10.1038/s41746-024-01235-0',
    '10.1111/rssa.12358',
  ],
  'table-join': ['10.1145/362384.362685'],
  'table-stack': ['10.1145/362384.362685', '10.18637/jss.v059.i10'],
  'data-wrangler': ['10.18637/jss.v059.i10'],
  'pivot-tables': ['10.18637/jss.v040.i01', '10.18637/jss.v059.i10'],
  'missing-data': ['10.1136/bmj.b2393'],
  'format-converter': ['10.1145/3299869.3320212', '10.18637/jss.v059.i10'],
  'scatter-explorer': ['10.1186/cc2401'],
  'distribution-plots': ['10.12688/wellcomeopenres.15191.1', '10.1080/00031305.1978.10479236', '10.1080/00031305.1998.10480559'],
  'heatmap-studio': ['10.1080/01621459.1963.10500845', '10.1038/s41592-019-0686-2'],
  'chart-studio': ['10.1080/10618600.2010.528273'],
  'group-comparison': ['10.1093/biomet/34.1-2.28', '10.2307/3001968', '10.1214/aoms/1177730491', '10.1093/biomet/6.1.1', '10.1038/s41592-019-0686-2'],
  'anova': ['10.1186/cc2836', '10.5395/rde.2015.40.1.91', '10.25080/Majora-92bf1922-011'],
  'contingency-tables': ['10.1186/cc2428', '10.1038/s41592-019-0686-2'],
  'multiple-regression': ['10.1186/cc2401', '10.1080/00401706.1977.10489493', '10.25080/Majora-92bf1922-011'],
  'logistic-regression': ['10.1186/cc3045', '10.25080/Majora-92bf1922-011'],
  'mixed-effects': ['10.2307/2529876', '10.25080/Majora-92bf1922-011'],
  'survival-analysis': ['10.1080/01621459.1958.10501452', '10.1111/j.2517-6161.1972.tb00899.x', '10.25080/Majora-92bf1922-011'],
  'power-calculator': ['10.1037/0033-2909.112.1.155', '10.1038/s41592-019-0686-2'],
  'meta-analysis': ['10.1016/0197-2456(86)90046-2', '10.1038/s41592-019-0686-2'],
  'bootstrap-explorer': ['10.1214/aos/1176344552', '10.2202/1544-6115.1585', '10.1038/s41592-019-0686-2'],
  'decision-trees': ['10.1201/9781315139470', 'jmlr.org/papers/v12/pedregosa11a.html'],
  'random-forest': ['10.1023/A:1010933404324', 'jmlr.org/papers/v12/pedregosa11a.html'],
  'gradient-boosting': ['10.1214/aos/1013203451', 'jmlr.org/papers/v12/pedregosa11a.html'],
  'support-vector-machines': ['10.1007/BF00994018', '10.1023/B:STCO.0000035301.49549.88', 'jmlr.org/papers/v12/pedregosa11a.html'],
  'nearest-neighbours': ['10.1109/TIT.1967.1053964', 'jmlr.org/papers/v12/pedregosa11a.html'],
  'umap-explorer': ['10.21105/joss.00861'],
  'tsne-explorer': ['www.jmlr.org/papers/v9/vandermaaten08a.html', 'jmlr.org/papers/v12/pedregosa11a.html'],
  'hierarchical-clustering': ['10.1080/01621459.1963.10500845', '10.1038/s41592-019-0686-2'],
  'dbscan': ['10.1145/3068335', 'jmlr.org/papers/v12/pedregosa11a.html'],
  'model-benchmark': ['10.1111/j.2517-6161.1974.tb00994.x', '10.1201/9781315139470', '10.1023/A:1010933404324', '10.1109/TIT.1967.1053964', 'jmlr.org/papers/v12/pedregosa11a.html'],
  'roc-explorer': ['10.1016/j.patrec.2005.10.010', '10.1371/journal.pone.0118432', 'jmlr.org/papers/v12/pedregosa11a.html'],
  'agreement-analysis': ['10.1016/S0140-6736(86)90837-8'],
  'reliability-analysis': ['10.1037/0033-2909.86.2.420', '10.1177/001316446002000104', '10.1007/BF02310555', '10.1038/s41592-019-0686-2'],
  'time-series': ['www.wessa.net/download/stl.pdf', '10.25080/Majora-92bf1922-011'],
  'forecast-studio': ['10.18637/jss.v027.i03', '10.25080/Majora-92bf1922-011'],
  'signal-explorer': ['10.1090/S0025-5718-1965-0178586-1', '10.1038/s41592-019-0686-2'],
  'feature-selection': ['10.1109/TPAMI.2005.159', '10.1103/PhysRevE.69.066138', 'jmlr.org/papers/v12/pedregosa11a.html'],
  'anomaly-detection': ['10.1109/ICDM.2008.17', '10.1080/00401706.1999.10485670', 'jmlr.org/papers/v12/pedregosa11a.html'],
  'network-explorer': ['10.1016/0378-8733(78)90021-7'],
  'synthetic-data': ['10.1214/aoms/1177706645'],
  'mask-compare': ['10.1186/s12880-015-0068-x'],
  'roi-statistics': ['10.1016/j.jneumeth.2016.03.001', '10.1093/scan/nsm006'],
  'transform-studio': ['10.1016/j.jneumeth.2016.03.001', '10.1038/s41598-021-87564-6'],
  'cohort-explorer': ['10.1080/00031305.1978.10479236'],
  'connectome-studio': ['10.1016/j.jneumeth.2016.03.001', '10.1002/mrm.1910340409'],
  'radiomics': ['10.1016/j.jneumeth.2016.03.001', '10.1148/radiol.2020191145'],
  'radtract': ['10.1038/s41467-023-44591-3', '10.3389/fnins.2012.00175', '10.1148/radiol.2020191145', '10.1158/0008-5472.CAN-17-0339', '10.1016/j.jneumeth.2016.03.001'],
  'cell-tracker': ['10.1016/B978-0-12-391857-4.00009-4'],
  'colocalisation': ['10.1152/ajpcell.00462.2010'],
  'asl-perfusion': ['10.1016/j.jneumeth.2016.03.001', '10.1002/mrm.25197'],
  't2-mapping': ['10.1016/j.jneumeth.2016.03.001', '10.1186/1532-429X-15-69'],
  'pet-suvr': ['10.1016/j.jneumeth.2016.03.001', '10.1007/s00259-022-05784-y'],
  'msk-measures': ['10.1016/j.jneumeth.2016.03.001', '10.1002/jmri.24726'],
  'rodent-atlas': ['10.1016/j.jneumeth.2016.03.001', '10.1016/j.media.2007.06.004', '10.1038/s41598-021-87564-6'],
  'tooth-segmentation': ['10.1016/j.jneumeth.2016.03.001', '10.1109/34.87344'],
  'photo-followup': ['10.1111/iwj.12472'],
  'ortho-progress': ['10.1016/0002-9416(83)90322-6'],
  'k-means': ['10.1109/TIT.1982.1056489', 'dl.acm.org/doi/10.5555/1283383.1283494', '10.1186/1471-2164-7-142'],
  'pca-explorer': ['10.1098/rsta.2015.0202', '10.1186/1471-2164-7-142'],
  'linear-regression': ['10.1186/cc2401'],
  'correlation-matrix': ['10.1098/rsta.1896.0007', '10.1093/ije/dyq191'],
  'outlier-check': ['10.1080/00031305.1978.10479236', '10.1080/00031305.1996.10473566'],
  'histogram': ['10.1080/01621459.1926.10502161', '10.1080/00031305.1996.10473566'],
  'group-summary': ['10.18637/jss.v040.i01', '10.1080/00031305.1996.10473566'],
  'feature-scaling': ['10.1186/1471-2164-7-142'],
  'table-cleaner': ['10.1145/2882903.2912574'],
  'table-profile': ['10.1007/s00778-015-0389-y', '10.1080/00031305.1996.10473566'],
  hmc: ['10.58530/2025/3252', '10.1016/j.neuroimage.2015.07.067', '10.1016/j.neuroimage.2010.09.025', 'arxiv.org/abs/2506.11860', '10.21105/joss.05098', '10.1016/j.jneumeth.2016.03.001', 'github.com/niivue/niivue'],
  dcm2niix: ['10.1016/j.jneumeth.2016.03.001', '10.1038/sdata.2016.44', '10.1038/s41597-021-01064-w', '10.7937/TCIA.9YTJ-5Q73'],
  pypet2bids: ['10.21105/joss.06067', '10.1038/s41597-022-01164-1', '10.1038/sdata.2016.44', '10.1016/j.jneumeth.2016.03.001', '10.70883/igqp1334', 'github.com/niivue/niivue'],
  'brain-extraction': ['10.1002/hbm.10062', 'arxiv.org/abs/2506.11860', '10.1016/j.neuroimage.2022.119474', 'github.com/niivue/niivue'],
  dwi2trx: ['10.1016/S0006-3495(94)80775-1', 'github.com/dipy/GPUStreamlines', 'PMC5381389', 'brainder.org/2025/05/05/15656/'],
  sdc: ['arxiv.org/abs/2403.10706', '10.1088/0031-9155/57/18/5715', '10.1016/S1053-8119(03)00336-7', '10.1109/79.799930', '10.5281/zenodo.3758524', '10.3389/fninf.2017.00017', '10.1371/journal.pone.0152472', '10.1016/j.mri.2019.05.008', '10.1371/journal.pone.0236418', '10.1016/j.media.2007.06.004', '10.1016/j.jalz.2016.06.205', 'sites.google.com/view/greedyreg/cite', '10.1109/TMI.2010.2046908', '10.1002/jmri.22003', 'arxiv.org/abs/2506.11860', '10.1016/j.jneumeth.2016.03.001', 'github.com/niivue/niivue'],
  dwicorrect: ['10.1016/j.neuroimage.2015.10.019', '10.1016/j.neuroimage.2016.06.058', '10.1016/j.neuroimage.2017.02.085', '10.1016/j.neuroimage.2015.07.067', '10.1016/j.media.2013.02.010', '10.1038/s41592-021-01185-5', 'arxiv.org/abs/2403.10706', '10.1088/0031-9155/57/18/5715', 'arxiv.org/abs/2506.11860', '10.21105/joss.05098', '10.1016/j.jneumeth.2016.03.001', 'github.com/niivue/niivue'],
  dwidenoise: ['arxiv.org/abs/2011.01355', '10.3389/fninf.2014.00008', '10.1016/j.jneumeth.2016.03.001', 'github.com/niivue/niivue'],
  stardist: ['10.1007/978-3-030-00934-2_30', '10.1109/WACV45572.2020.9093435', '10.1038/s41592-018-0216-7', '10.1038/s41592-019-0612-7', '10.7717/peerj.453', 'onnxruntime.ai', 'github.com/niivue/niivue'],
  cellpose: ['10.1038/s41592-020-01018-x', '10.1038/s41592-025-02595-5', '10.7717/peerj.453', 'onnxruntime.ai', 'github.com/niivue/niivue'],
  degibbs: ['10.1002/mrm.26054', '10.1016/j.neuroimage.2019.116137', '10.1016/j.jneumeth.2016.03.001', 'github.com/niivue/niivue'],
  'microscope-qc': ['10.1083/jcb.202107093', '10.1111/jmi.13041', '10.1038/nmeth.3102', '10.1038/nbt899', '10.5281/zenodo.10522322', '10.1038/nmeth.2089', 'github.com/niivue/niivue'],
  'calcium-imaging': ['10.1364/OL.33.000156', '10.1016/j.jneumeth.2017.07.031', '10.1038/nn.2620', '10.1016/0165-1684(94)90060-4', '10.1038/nature12354', '10.1371/journal.pcbi.1005423', '10.1016/j.neuron.2015.11.037', '10.7554/eLife.38173', '10.1038/s41586-020-2807-6', 'github.com/niivue/niivue'],
  'cryo-em': ['10.1016/j.jsb.2012.09.006', '10.7554/eLife.42166', '10.1042/BCJ20210708', '10.1038/s41592-024-02304-8', '10.1016/j.jsb.2015.08.008', '10.1038/nmeth.2115', '10.1016/j.ultramic.2013.06.004', '10.1016/j.jmb.2003.07.013', 'EMPIAR-10204', 'github.com/niivue/niivue'],
  stitching: ['10.1093/bioinformatics/btp184', '10.1038/nmeth.2019', '10.1038/s41598-017-04567-y', 'github.com/niivue/niivue'],
  neuromorph: ['10.5281/zenodo.597333', 'PMC1244622', '10.1029/TR038i006p00913', '10.1016/S0165-0270(98)00091-0', '10.1523/JNEUROSCI.2055-07.2007', '10.1096/fba.2024-00048', '10.1152/jn.00891.2012', 'github.com/niivue/niivue'],
  'structure-tensor': ['10.1007/s10237-011-0325-z', '10.1007/978-3-319-28549-8_3', '10.1038/s41597-022-01477-1', 'github.com/niivue/niivue'],
  'lightsheet-atlas': ['10.1371/journal.pcbi.1009074', '10.1038/s41598-021-04676-9', '10.1038/ncomms11879', 'sites.google.com/view/greedyreg/about', '10.1016/j.cell.2020.04.007', 'atlas.brain-map.org', '10.21105/joss.02668', 'github.com/niivue/niivue'],
  'omezarr-convert': ['10.1038/s41592-021-01326-w', '10.1007/s00418-023-02209-1', '10.1083/jcb.201004104', 'downloads.openmicroscopy.org/images/OME-TIFF/2016-06/sub-resolutions/Z-stack/', 'github.com/niivue/niivue'],
  histo2mri: ['github.com/spittayapong/histo2mri', 'github.com/spittayapong/cleanslide', 'huggingface.co/datasets/spittayapong/histo2mri-example-data', '10.5522/04/24243835.v1', '10.1038/s41586-025-09708-2', '10.1016/j.media.2023.102789', '10.1109/TMI.2010.2046908', '10.1073/pnas.2216399120', 'github.com/niivue/niivue'],
  deconvolution: ['10.1364/JOSA.62.000055', '10.1086/111605', '10.1002/jemt.20294', '10.7717/peerj.453', '10.1364/JOSAA.8.001601', '10.1364/OE.17.006829', '10.5281/zenodo.5101351', 'github.com/niivue/niivue'],
  'ants-denoise': ['10.1002/jmri.22003', '10.1038/s41598-021-87564-6', '10.1038/s41597-025-05250-y', '10.1016/j.jneumeth.2016.03.001', 'github.com/niivue/niivue'],
  'spot-detection': ['10.1261/rna.079073.121', 'github.com/niivue/niivue'],
  n4: ['10.1109/TMI.2010.2046908', '10.1016/j.neuroimage.2010.09.025', '10.1016/j.neuroimage.2019.116137', 'arxiv.org/abs/2506.11860', '10.21105/joss.05098', '10.1016/j.jneumeth.2016.03.001', 'github.com/niivue/niivue'],
  noddi: ['10.3389/fninf.2019.00064', '10.1016/S0006-3495(94)80775-1', '10.52294/001c.94384', '10.1016/j.neuroimage.2004.07.051', '10.1016/j.neuroimage.2012.03.072', '10.1016/j.neuroimage.2014.10.026', 'arxiv.org/abs/2506.11860', '10.21105/joss.05098', '10.1016/j.jneumeth.2016.03.001', 'github.com/niivue/niivue'],
  musclemap: ['10.3390/jimaging10110262', 'arxiv.org/abs/2211.02701', '10.1016/j.jneumeth.2016.03.001'],
  vesselboost: ['10.52294/001c.123217', '10.1109/TMI.2010.2046908', '10.1109/TMI.2007.906087', '10.1109/ICCV.1998.710815', '10.1002/hbm.10062', '10.1016/j.neuroimage.2022.119474'],
  spinalcordtoolbox: ['10.1016/j.neuroimage.2016.10.009', '10.1016/j.media.2025.103473', '10.1038/s41592-020-01008-z', 'arxiv.org/abs/2407.17265', '10.1177/13524585261427333', 'github.com/neuropoly/totalspineseg', '10.1002/ana.24932', '10.1038/s41393-020-00561-w'],
  calmar: ['10.1016/j.neuroimage.2007.07.053', '10.1093/brain/awv228', '10.1016/j.neuroimage.2022.119474', '10.59275/j.melba.2025-f3g6', '10.1007/978-3-030-87234-2_41', '10.1038/sdata.2018.112', '10.1038/s41467-025-62373-x', '10.1038/s41597-024-03667-5', '10.1038/s41597-024-03819-7', '10.1038/s41592-020-01008-z', '10.1038/s41597-022-01875-5', '10.1109/TMI.2021.3116879', '10.1016/j.neuroimage.2010.07.033', '10.1152/jn.00338.2011', '10.1093/cercor/bhx179', '10.1038/s41467-018-03399-2', '10.1038/nmeth.1635', '10.1038/s41597-022-01923-0'],
  qsmbly: ['10.1002/mrm.29048', '10.1016/j.neuroimage.2021.118175', '10.1002/nbm.3570', '10.1002/nbm.4461', '10.1016/j.neuroimage.2018.06.030', '10.1016/j.neuroimage.2020.116579', '10.1016/j.neuroimage.2019.116389', '10.1002/mp.17747', '10.1007/978-3-030-59713-9_13', '10.1016/j.neuroimage.2021.118376', '10.1016/j.neuroimage.2019.116064', '10.1016/j.neuroimage.2022.119729', '10.1002/hbm.24750', '10.1002/mrm.29722', '10.1002/hbm.10062', '10.1016/j.neuroimage.2024.120769', '10.1002/mrm.28563', '10.1002/mrm.26963', '10.1002/mrm.23000', '10.1002/nbm.1670', '10.1002/mrm.22135', '10.1002/mrm.22816', '10.1016/j.neuroimage.2015.02.041', '10.1016/j.neuroimage.2020.117701', '10.1016/j.jneumeth.2016.03.001'],
  seedseg: ['10.1038/s41592-020-01008-z', '10.1007/978-3-031-72114-4_47', '10.1101/2023.10.26.564293', '10.1007/978-3-319-46723-8_49', '10.1016/j.jneumeth.2016.03.001'],
  dicompare: ['github.com/astewartau/dicompare', 'pyodide.org', '10.1016/j.jneumeth.2016.03.001'],
  dicomview: ['10.1016/j.jneumeth.2016.03.001', 'github.com/niivue/niivue', 'github.com/astewartau/dicompare', 'pyodide.org'],
  'pipeline-builder': ['github.com/cdrake/neuroflow', 'github.com/cdrake/neuroflow-spec'],
  deface: ['10.52294/001c.94384', 'arxiv.org/abs/2506.11860', '10.21105/joss.05098', '10.1016/j.neuroimage.2010.07.033', '10.1016/j.jneumeth.2016.03.001'],
  'study-deidentify': ['10.1016/j.jneumeth.2016.03.001', '10.52294/001c.94384', 'arxiv.org/abs/2506.11860', '10.21105/joss.05098', '10.1016/j.neuroimage.2010.07.033', '10.1038/sdata.2016.44', '10.1038/s41597-021-01064-w', '10.7937/TCIA.9YTJ-5Q73'],
  'easy-mp2rage': ['10.1016/j.neuroimage.2009.10.002', '10.1371/journal.pone.0069294', '10.1002/mrm.23145', '10.1371/journal.pone.0099676'],
  niimath: ['10.52294/001c.94384', '10.1016/j.jneumeth.2016.03.001'],
  mri2vid: ['10.1007/s003300101100', '10.1016/j.jneumeth.2016.03.001', 'github.com/Vanilagy/mp4-muxer'],
  browserqc: ['10.1371/journal.pone.0184661', '10.21105/joss.05098', '10.52294/001c.94384', '10.1016/j.jneumeth.2016.03.001', '10.1098/rstb.2001.0915'],
  brainchop: ['10.21105/joss.05098', '10.1016/j.neuroimage.2026.122074', '10.1016/j.jneumeth.2016.03.001', 'github.com/niivue/niivue'],
  brainchomp: ['brainchomp.org', '10.21105/joss.05098', '10.1016/j.jneumeth.2016.03.001', 'github.com/niivue/niivue'],
  brain2print: ['10.1038/s41598-025-00014-5', '10.1016/j.neuroimage.2026.122074', '10.52294/001c.94384', '10.1016/j.jneumeth.2016.03.001'],
  simcortex: ['arxiv.org/abs/2610.07378', '10.1109/TMI.2010.2046908', '10.1016/j.neuroimage.2010.09.025', '10.1098/rstb.2001.0915', '10.1145/37401.37422', '10.1016/j.jneumeth.2016.03.001', 'github.com/niivue/niivue'],
  topofit: ['arxiv.org/abs/2505.14017', 'proceedings.mlr.press/v172/hoopes22a.html', '10.1016/j.jneumeth.2016.03.001', 'github.com/niivue/niivue', '10.1016/j.neuroimage.2012.11.065', '10.52294/001c.94384', '10.1093/cercor/bhu277', '10.1167/18.13.23', '10.1016/j.neuroimage.2006.01.021'],
  surfannotate: ['10.1016/j.neuroimage.2012.01.021', 'github.com/niivue/niivue'],
  samsrf: ['10.1016/j.neuroimage.2007.09.034', 'github.com/samsrf/samsrf', '10.1152/jn.00105.2013', '10.1073/pnas.2108713118', 'damtp.cam.ac.uk/user/na/NA_papers/NA2009_06.pdf', '10.1137/0710036', '10.1090/qam/10666', '10.1137/0111030', '10.1016/j.neuroimage.2012.10.037', '10.1002/hbm.26446', 'github.com/niivue/niivue'],
  zarro: ['10.1038/s41592-021-01326-w', 'zarr.dev', 'dandiarchive.org', 'dandiarchive.org/dandiset/000108/draft', '10.1038/s41586-025-09708-2', '10.18112/openneuro.ds007677.v1.0.0', '10.5522/04/24243835.v1'],
  synthseg: ['10.1016/j.media.2023.102789', '10.52294/001c.94384', 'brain-development.org/ixi-dataset', '10.1016/j.neuroimage.2020.117200', '10.1016/j.jneumeth.2016.03.001', 'github.com/niivue/niivue'],
  synthsr: ['10.1016/j.neuroimage.2021.118206', 'github.com/neurolabusc/py_synthsr'],
  syncro: ['10.1016/j.neuroimage.2021.118206', 'arxiv.org/abs/2506.11860', 'sites.google.com/view/greedyreg/about', '10.1016/j.media.2007.06.004', '10.1016/j.neuroimage.2010.07.033', '10.52294/001c.94384'],
  'white-matter-lesions': ['10.1101/2025.05.19.25327707', '10.1038/s41592-020-01008-z', '10.1016/j.neuroimage.2022.119474', '10.1016/j.jneumeth.2016.03.001', 'github.com/niivue/niivue'],
  edgereg: ['afni.nimh.nih.gov', '10.1016/j.jneumeth.2016.03.001', 'github.com/niivue/niivue'],
  ants: ['10.1038/s41598-021-87564-6', '10.1016/j.neuroimage.2010.09.025', '10.1016/j.neuroimage.2026.122074', '10.1016/j.jneumeth.2016.03.001'],
  'carotid-flow': ['10.5281/zenodo.18712355', '10.1177/00359157740676P113', '10.1016/j.jneumeth.2016.03.001', 'github.com/niivue/niivue'],
  vesselcharter: ['10.1006/cgip.1994.1042', '10.4086/toc.2012.v008a019', '10.1145/218380.218473', '10.1109/TMI.2003.816964', '10.1073/pnas.12.3.207', '10.52294/001c.123217', '10.7554/eLife.71186', '10.1016/j.crmeth.2022.100189', '10.7717/peerj.4312', 'github.com/niivue/niivue'],
  disconnectome: ['10.1038/s41467-022-32595-4', 'github.com/neurolabusc/nii2tvx', 'github.com/niivue/niivue'],
  lcmodel: ['10.1002/mrm.1910300604', '10.1007/s10334-004-0037-9', '10.1002/nbm.895', '10.1002/nbm.1128', '10.1088/0957-0233/20/10/104035', '10.1002/mrm.28941', '10.1002/mrm.26873', '10.1002/mrm.1910140104', '10.1016/0022-2364(87)90023-0', '10.1016/0022-2364(92)90254-6', '10.1002/mrm.26091', '10.1002/mrm.25094', '10.1002/mp.12375', '10.1002/(SICI)1099-1492(199810)11:6<266::AID-NBM530>3.0.CO;2-J', '10.1002/nbm.4618', '10.1002/mrm.24391', '10.1002/mrm.20901', '10.1002/jmri.24903', '10.1016/j.jneumeth.2020.108827', '10.1016/j.neuroimage.2026.122074', '10.1002/mrm.29418', '10.1038/jcbfm.2014.233', '10.1002/mrm.30001', '10.1002/nbm.4309', '10.1002/mrm.25568', '10.1002/(SICI)1522-2586(199904)9:4<531::AID-JMRI4>3.0.CO;2-L', '10.1002/mrm.21897', '10.1016/j.neuroimage.2014.11.017', '10.1002/jmri.23817', '10.1002/mrm.21122', '10.1002/mrm.10112', '10.1016/j.jneumeth.2016.03.001'],
  greedy: ['sites.google.com/view/greedyreg/about', 'github.com/pyushkevich/greedy', 'arxiv.org/abs/2506.11860', '10.1016/j.jneumeth.2016.03.001'],
  'me-ica': ['10.21105/joss.03669', '10.1016/j.neuroimage.2011.12.028', '10.1073/pnas.1301725110', '10.1002/hbm.20359', '10.1016/j.neuroimage.2015.02.052', '10.1109/72.761722', '10.52294/001c.94384', '10.1016/j.neuroimage.2026.122074'],
  rshrf: ['10.1016/j.neuroimage.2021.118591', '10.1016/j.media.2013.01.003', '10.1006/nimg.1997.0306', '10.1109/42.897811', '10.1016/j.jneumeth.2016.03.001', 'github.com/niivue/niivue'],
  glmsingle: ['10.7554/eLife.77599', '10.3389/fnins.2013.00247', '10.1093/gigascience/giaa133', '10.1016/j.neuroimage.2011.08.076', '10.1016/j.neuroimage.2007.08.008', '10.1016/j.jneumeth.2016.03.001', 'github.com/niivue/niivue'],
  fireants: ['10.1038/s41467-026-72508-3', 'arxiv.org/abs/2506.11860', '10.1016/j.jneumeth.2016.03.001'],
  nesvor: ['10.1016/j.jneumeth.2016.03.001', '10.1109/TMI.2023.3236216', '10.1007/978-3-031-16446-0_1', 'arxiv.org/abs/2103.13314', '10.1109/TMI.2010.2046908', 'github.com/niivue/niivue'],
  reproin: ['10.1016/j.jneumeth.2016.03.001', '10.5281/zenodo.3625000', 'npacore.github.io/reproin-namer', '10.21105/joss.05839', 'github.com/niivue/niivue'],
  fastprep: ['arxiv.org/abs/2403.10706', '10.1088/0031-9155/57/18/5715', '10.1038/s41592-018-0235-4', '10.52294/001c.94384', '10.1016/j.neuroimage.2026.122074', '10.1126/sciadv.add3607', '10.1016/j.neuroimage.2010.07.033', 'sites.google.com/view/greedyreg/cite', 'github.com/pyushkevich/greedy', '10.1016/j.neuroimage.2004.07.068', '10.1002/hbm.460020402', 'cowles.yale.edu/sites/default/files/2023-05/s-0383.pdf', '10.21105/joss.03669', '10.1016/j.neuroimage.2011.12.028', '10.1002/hbm.20359'],
  elastix: ['10.1109/TMI.2009.2035616', '10.3389/fninf.2013.00050', '10.1038/s41592-021-01326-w', '10.1016/j.jneumeth.2016.03.001', 'github.com/niivue/niivue'],
  brainqcnet: ['10.1162/imag_a_00300', 'github.com/cfchen-duke/ProtoPNet', '10.1109/CVPR.2016.90', '10.1038/s41597-022-01694-8', '10.1016/j.jneumeth.2016.03.001', 'github.com/niivue/niivue'],
  microsam: ['10.1038/s41592-024-02580-4', '10.1109/ICCV51070.2023.00371', '10.48550/arXiv.2306.14289', '10.1038/s41592-019-0612-7', 'onnxruntime.ai'],
  bison: ['10.1002/mrm.28547', '10.1016/j.neuroimage.2017.06.009', '10.1016/j.neuroimage.2010.07.033', '10.1016/S1053-8119(09)70884-5', 'sites.google.com/view/greedyreg/about', '10.1109/TMI.2010.2046908', '10.1002/jmri.22003', '10.52294/001c.94384', '10.18112/openneuro.ds007522.v2.0.1', '10.1016/j.jneumeth.2016.03.001', 'github.com/niivue/niivue'],
  gliomoda: ['10.1101/2025.11.12.25339968', '10.48550/arXiv.2507.09036', '10.1038/s41592-020-01008-z', '10.1016/j.neuroimage.2022.119474', '10.21105/joss.05098', '10.1002/hbm.10062', 'sites.google.com/view/greedyreg/about', '10.1002/hbm.20906', '10.1016/j.jneumeth.2016.03.001', '10.1038/s41597-022-01560-7', '10.18112/openneuro.ds007045.v3.0.0', 'onnxruntime.ai', 'github.com/niivue/niivue'],
  'tumour-report': ['10.1038/s41598-023-42048-7', '10.3389/fneur.2022.932219', '10.1093/neuonc/noab026', '10.1016/j.neuroimage.2010.07.033', '10.1093/cercor/bhx179', '10.1093/gigascience/giy004', 'sites.google.com/view/greedyreg/about', 'onnxruntime.ai', '10.1016/j.jneumeth.2016.03.001', '10.6084/m9.figshare.29365844.v1', '10.1038/s41597-022-01560-7', 'github.com/niivue/niivue'],
  denoise: ['proceedings.mlr.press/v97/batson19a.html', 'github.com/royerlab/aydin', '10.1109/CVPR52729.2023.01347', '10.1109/CVPR.2005.38', '10.1109/ISBI.2008.4541250', '10.1109/TIP.2012.2202675', '10.1109/TIP.2008.2001399', '10.1038/s41592-019-0612-7', '10.5281/zenodo.5101351', 'github.com/niivue/niivue'],
  totalsegmentator: ['10.1148/ryai.230024', '10.1148/radiol.241613', '10.1101/2025.01.13.25319967', '10.1038/s41592-020-01008-z', 'onnxruntime.ai', '10.1016/j.jneumeth.2016.03.001', 'github.com/niivue/niivue'],
  medsam2: ['10.48550/arXiv.2504.03600', '10.48550/arXiv.2408.00714', '10.1016/j.jneumeth.2016.03.001', 'onnxruntime.ai', '10.1038/s41597-022-01560-7', '10.1148/ryai.230024', 'github.com/niivue/niivue'],
  dermoscope: ['10.1016/s0010-4825(97)00020-6', '10.2352/CIC.2004.12.1.art00008', '10.1109/JBHI.2014.2336473', '10.1109/TSMC.1979.4310076', '10.1016/s0190-9622(94)70061-3', '10.1049/iet-ipr.2015.0385', 'isic-archive.com'],
  'skin-chromophore': ['10.1111/j.1467-2494.1991.tb00561.x', '10.1111/bjd.12529', '10.1111/j.1365-2133.1984.tb14149.x', '10.1159/000211297', '10.1364/josaa.16.002169', '10.2352/CIC.2004.12.1.art00008', '10.1002/col.20070', 'isic-archive.com'],
  'wound-planimetry': ['pubmed.ncbi.nlm.nih.gov/2916597', '10.1109/TSMC.1979.4310076', '10.1155/2014/851582', 'File:Neuropathic_heel_ulcer_diabetic.jpg', 'File:Venous_ulcer_dorsal_leg.jpg'],
  'derm-compare': ['10.1001/archderm.142.9.1113', '10.1067/mjd.2000.107504', '10.1016/j.artmed.2012.08.002', '10.1002/col.20070', '10.1016/s0010-4825(97)00020-6', '10.2352/CIC.2004.12.1.art00008', '10.1109/TSMC.1979.4310076', 'isic-archive.com'],
  dermvit: ['10.48550/arXiv.2010.11929', '10.1038/sdata.2018.161', '10.2352/CIC.2004.12.1.art00008', '10.1007/978-3-319-10590-1_53', 'onnxruntime.ai', 'isic-archive.com'],
  laynii: ['10.1016/j.neuroimage.2021.118091', '10.1016/j.neuroimage.2013.03.078', '10.1002/cne.24080', '10.1016/j.jneumeth.2016.03.001', 'github.com/niivue/niivue'],
  rapidtide: ['10.5281/zenodo.814990', '10.3389/fnhum.2016.00311', '10.3389/fnhum.2014.00196', 'github.com/niivue/niivue'],
  aurora: ['10.1016/j.radonc.2023.109901', '10.1016/j.radonc.2022.11.014', '10.1016/j.neuroimage.2022.119474', '10.21105/joss.05098', '10.1002/hbm.10062', 'sites.google.com/view/greedyreg/about', '10.1002/hbm.20906', '10.1016/j.jneumeth.2016.03.001', 'arxiv.org/abs/2306.00838', '10.1038/s41597-026-07777-0', 'github.com/niivue/niivue'],
  openads: ['10.1038/s43856-021-00062-8', '10.1038/s41598-023-30242-6', '10.1038/s43856-023-00327-4', '10.1038/s41597-022-01923-0', '10.1038/s41597-023-02457-9', '10.1016/j.neuroimage.2022.119474', '10.1016/j.neuroimage.2010.09.025', '10.1038/s42256-019-0138-9', '10.1016/j.jneumeth.2016.03.001', 'onnxruntime.ai', 'github.com/niivue/niivue'],
  instanseg: ['10.48550/arXiv.2408.15954', 'onnxruntime.ai', 'github.com/niivue/niivue'],
  blastct: ['10.1016/S2589-7500(20)30085-6', '10.1016/j.media.2016.10.004', '10.1016/j.jneumeth.2016.03.001', 'onnxruntime.ai', 'github.com/niivue/niivue'],
  brkraw: ['10.5281/zenodo.3818614', 'github.com/niivue/niivue'],
  tractseg: ['10.1016/j.neuroimage.2018.07.070', '10.1016/j.media.2019.101559', '10.1016/j.neuroimage.2007.02.016', 'onnxruntime.ai', '10.1016/j.jneumeth.2016.03.001', 'github.com/niivue/niivue'],
  petpvc: [
    '10.1088/0031-9155/61/22/7975',
    'jnm.snmjournals.org/content/39/5/904',
    '10.1007/s00259-011-1745-9',
    '10.1088/0031-9155/57/21/R119',
    '10.1364/JOSA.62.000055',
    '10.18112/openneuro.ds001421.v1.4.1',
    '10.1016/j.jneumeth.2016.03.001',
    'github.com/niivue/niivue',
  ],
  'aria-report': [
    '10.1038/s41598-024-81870-5',
    '10.1101/2025.05.19.25327707',
    '10.1038/s41592-020-01008-z',
    '10.3174/ajnr.A7586',
    '10.3174/ajnr.A3475',
    'accessdata.fda.gov/drugsatfda_docs/label/2026/761375s001lbl.pdf',
    'accessdata.fda.gov/drugsatfda_docs/label/2025/761248s004lbl.pdf',
    '10.1016/j.neuroimage.2022.119474',
    'sites.google.com/view/greedyreg/about',
    '10.1016/j.neuroimage.2010.07.033',
    '10.18112/openneuro.ds007522.v3.0.2',
    'onnxruntime.ai',
    '10.1016/j.jneumeth.2016.03.001',
    'github.com/niivue/niivue',
  ],
  hippunfold: [
    '10.7554/eLife.77945',
    '10.1016/j.neuroimage.2017.11.054',
    '10.1038/s41592-020-01008-z',
    '10.1016/j.neuroimage.2021.118091',
    '10.1016/j.cmpb.2009.09.002',
    '10.1109/TMI.2010.2046908',
    '10.1016/j.media.2007.06.004',
    'sites.google.com/view/greedyreg/about',
    'onnxruntime.ai',
    '10.1016/j.jneumeth.2016.03.001',
    'github.com/niivue/niivue',
  ],
  limbstack: [
    '10.3390/bioengineering11050441',
    '10.3390/jimaging10110262',
    '10.1016/S0006-3495(94)80775-1',
    '10.1016/j.neuroimage.2019.116137',
    '10.1002/mrm.26054',
    'arxiv.org/abs/2011.01355',
    'arxiv.org/abs/2403.10706',
    '10.1016/j.neuroimage.2015.10.019',
    'sites.google.com/view/greedyreg/about',
    'onnxruntime.ai',
    '10.1016/j.jneumeth.2016.03.001',
    'github.com/niivue/niivue',
  ],
  phantomkit: [
    'github.com/Australian-Imaging-Service/phantomkit',
    '10.1016/j.neuroimage.2010.09.025',
    'arxiv.org/abs/2011.01355',
    '10.1002/mrm.26054',
    '10.1109/TMI.2010.2046908',
    '10.1038/s41592-019-0686-2',
    '10.1016/j.neuroimage.2013.05.028',
    '10.1002/jmri.20969',
    'pyodide.org',
    '10.1016/j.jneumeth.2016.03.001',
    'github.com/niivue/niivue',
  ],
  tractstudio: [
    '10.1016/j.neuroimage.2019.116137',
    '10.3389/fnins.2012.00175',
    'github.com/tee-ar-ex/trx-python',
    '10.5281/zenodo.19656193',
    '10.1016/j.jneumeth.2016.03.001',
    'github.com/niivue/niivue',
  ],
  'ceph-tracer': [
    '10.1016/0002-9416(53)90082-7',
    '10.1016/0002-9416(48)90015-3',
    '10.1016/s0002-9416(84)90352-x',
    '10.1016/0002-9416(75)90065-2',
    '10.1016/0096-6347(46)90001-4',
    'search.worldcat.org/title/599155',
    '10.1038/s41597-025-05542-3',
  ],
  'mandible-indices': [
    '10.1016/0030-4220(91)90314-3',
    '10.1111/j.1600-0722.1994.tb01156.x',
    '10.1038/sj/dmfr/4600435',
    '10.1111/j.1365-2842.1988.tb00182.x',
    '10.1007/s00198-005-2029-7',
  ],
  'bone-level': [
    '10.1902/jop.1959.30.1.7',
    '10.1002/jper.18-0006',
  ],
  'canal-curvature': [
    '10.1016/0030-4220(71)90230-1',
    '10.1016/s0099-2399(97)80250-6',
    'search.worldcat.org/title/8114084',
  ],
  'bitewing-overlap': [
    '10.1111/j.1600-0528.1981.tb01032.x',
  ],
  'dental-film-ruler': [
    '10.1016/0030-4220(79)90038-0',
  ],
  'cbct-panorama': [
    '10.1016/j.joms.2008.06.021',
    '10.1016/b978-0-323-09633-1.00011-0',
    '10.5281/zenodo.10597292',
  ],
  'canal-tracer': [
    '10.1902/jop.2006.060197',
    '10.1016/j.joms.2008.06.021',
    '10.1007/bf01386390',
  ],
  'implant-planner': [
    '10.1016/j.oooo.2012.03.005',
    '10.1097/id.0b013e31824885b5',
    '10.1902/jop.2006.060197',
    '10.1902/annals.2000.5.1.119',
    '10.5281/zenodo.10597292',
  ],
  'dental-airway': [
    '10.1016/j.ijom.2011.06.017',
    '10.1016/j.ajodo.2012.07.015',
    '10.1259/dmfr.23.3.7835518',
    '10.1186/1471-2342-11-8',
    '10.1016/s0278-2391(98)90761-3',
  ],
  'tmj-space': [
    '10.1016/j.ajodo.2007.05.021',
    '10.1111/j.1532-849x.2011.00730.x',
    '10.1016/0030-4220(86)90270-7',
  ],
  'third-molar': [
    '10.1016/0266-4356(90)90005-6',
    '10.1016/j.tripleo.2006.06.060',
    '10.1016/0030-4220(93)90035-3',
  ],
  'cbct-ceph': [
    '10.1259/dmfr/98032356',
    '10.1118/1.595715',
  ],
  'pa-ceph': [
    'pubmed.ncbi.nlm.nih.gov/3477576',
    '10.2478/aoj-1978-0002',
    'pubmed.ncbi.nlm.nih.gov/6942666',
  ],
  'ceph-superimpose': [
    '10.1093/ejo/5.1.1',
    '10.1016/0002-9416(82)90489-4',
  ],
  'cvm-staging': [
    '10.1053/j.sodo.2005.04.005',
    '10.1067/mod.2002.126896',
    '10.1038/s41597-025-05542-3',
  ],
  'soft-profile': [
    '10.1016/0002-9416(83)90144-6',
    '10.1016/s0002-9416(68)90278-9',
    '10.1016/0002-9416(60)90145-7',
    '10.1016/0002-9416(66)90250-8',
    '10.1038/s41597-025-05542-3',
  ],
  'dental-age': [
    'pubmed.ncbi.nlm.nih.gov/4714564',
    '10.1520/jfs15064j',
    '10.1007/s00414-005-0047-9',
    '10.1520/jfs13418j',
    '10.5281/zenodo.10597292',
  ],
  'arch-analysis': [
    '10.1016/0002-9416(75)90086-x',
    '10.1016/0002-9416(72)90268-0',
  ],
  'occlusion-map': [
    '10.1111/jerd.13312',
    '10.1201/b14581',
  ],
  'ios-superimpose': [
    '10.1016/j.dental.2019.01.012',
    '10.1364/josaa.4.000629',
    '10.1109/34.121791',
  ],
  'prep-checker': [
    '10.1067/mpr.2001.114685',
  ],
  'ceph-3d': [
    '10.1007/3-540-29011-7',
  ],
  'cbct-ios-fuse': [
    '10.1111/clr.12925',
    '10.1364/josaa.4.000629',
    '10.1109/34.121791',
  ],
  'periapical-cbct': [
    '10.1016/j.joen.2008.08.013',
  ],
  'root-resorption': [
    '10.1093/ejo/5.3.173',
    '10.1016/0002-9416(82)90317-7',
  ],
  'smile-design': [
    '10.1016/s0011-8532(22)00473-6',
    '10.1067/mod.2001.114301',
  ],
  'cbct-qa': [
    '10.1120/jacmp.v12i4.3478',
    '10.1118/1.598165',
  ],
  'fastq-qc': [
    'https://www.bioinformatics.babraham.ac.uk/projects/fastqc/',
    '10.1093/bioinformatics/bty560',
    '10.1093/bioinformatics/bty149',
    'https://www.ncbi.nlm.nih.gov/bioproject/PRJNA607948',
  ],
  'vcf-inspect': [
    '10.1093/gigascience/giab008',
    '10.1093/nar/gkad1049',
  ],
  'sanger-trace': [
    '10.1002/dvdy.24183',
    '10.1016/0022-2836(82)90398-9',
    '10.1093/bioinformatics/btp163',
  ],
  'plasmid-map': [
    '10.1093/nar/gkac975',
    '10.1016/0378-1119(85)90120-9',
  ],
  volcano: [
    '10.1186/gb-2003-4-4-210',
    '10.1186/s13059-014-0550-8',
    '10.1371/journal.pone.0099625',
  ],
  'gwas-view': [
    '10.21105/joss.00731',
    '10.1111/j.0006-341x.1999.00997.x',
  ],
  'ceph-ai': [
    '10.1038/s41597-025-05542-3',
    '10.1109/TPAMI.2020.2983686',
    '10.1016/0002-9416(53)90082-7',
    '10.1016/0002-9416(48)90015-3',
    '10.1016/0096-6347(46)90001-4',
    '10.1016/0002-9416(75)90065-2',
    '10.1016/s0002-9416(84)90352-x',
    '10.1016/s0002-9416(68)90278-9',
  ],
  'dental-segmentator': [
    '10.1016/j.jdent.2024.105130',
    '10.1038/s41592-020-01008-z',
  ],
  'genome-tracks': [
    '10.1038/nbt.1754',
    '10.1093/bioinformatics/btq351',
    '10.1093/bioinformatics/btq671',
    '10.1093/nar/gkad1049',
  ],
  'expression-map': [
    '10.1073/pnas.95.25.14863',
    '10.1098/rsta.2015.0202',
    '10.1371/journal.pone.0099625',
  ],
  'tree-view': [
    '10.1093/nar/gkab301',
    '10.1093/nar/gkad1049',
  ],
  'interval-tools': [
    '10.1093/bioinformatics/btq033',
    '10.1371/journal.pcbi.1002529',
    '10.1093/nar/gkad1049',
  ],
  'primer-check': [
    '10.1073/pnas.95.4.1460',
    '10.1021/bi702363u',
    '10.1146/annurev.biophys.32.110601.141800',
    '10.1016/0378-1119(85)90120-9',
  ],
  'seq-align': [
    '10.1093/bioinformatics/btp033',
    '10.1002/prot.10146',
    '10.1093/bioinformatics/btp163',
  ],
  'coverage-qc': [
    '10.1093/bioinformatics/btp352',
    '10.1093/bioinformatics/btx699',
  ],
  'cell-atlas': [
    '10.1186/s13059-017-1382-0',
  ],
  'variant-effects': [
    '10.1186/s13059-016-0974-4',
    '10.4161/fly.19695',
    '10.1093/nar/gkad1049',
  ],
  'block-map': [
    '10.1093/bioinformatics/bty191',
  ],
  'spatial-map': [
    '10.1093/biomet/37.1-2.17',
    '10.1038/s41592-021-01358-2',
  ],
  'lst-ai': [
    '10.1016/j.nicl.2024.103611',
    'sites.google.com/view/greedyreg/about',
    '10.1016/j.neuroimage.2022.119474',
    '10.1016/j.media.2023.102789',
    '10.1038/s41597-025-05250-y',
    '10.1016/j.jneumeth.2016.03.001',
    'github.com/niivue/niivue',
  ],
  'read-mapper': [
    '10.1093/bioinformatics/bty191',
    '10.1093/bioinformatics/btp352',
    '10.1038/s41586-020-2008-3',
    'https://www.ncbi.nlm.nih.gov/bioproject/PRJNA607948',
  ],
  'plasmid-verify': [
    '10.1093/bioinformatics/bty191',
    '10.1016/0022-2836(82)90398-9',
    '10.1093/bioinformatics/btr330',
  ],
  'expression-de': [
    '10.2202/1544-6115.1027',
    '10.1186/gb-2014-15-2-r29',
    '10.1186/gb-2010-11-10-r106',
    '10.1111/j.2517-6161.1995.tb02031.x',
    '10.1371/journal.pone.0099625',
  ],
  'pet-kinetics': [
    '10.1006/nimg.1996.0066',
    '10.1006/nimg.1997.0303',
    '10.1097/01.WCB.0000033967.83623.34',
    '10.1097/00004647-199609000-00008',
    '10.1038/jcbfm.1985.87',
    '10.1016/j.jneumeth.2016.03.001',
    '10.1016/j.neuroimage.2015.04.025',
    '10.18112/openneuro.ds001421.v1.4.1',
  ],
  'dce-mri': [
    '10.1002/(sici)1522-2586(199909)10:3<223::aid-jmri2>3.0.co;2-s',
    '10.1002/mrm.21066',
    '10.1038/jcbfm.1983.1',
    '10.1002/(sici)1522-2586(199909)10:3<254::aid-jmri5>3.0.co;2-9',
    '10.1016/0022-2364(86)90433-6',
    '10.1016/j.jneumeth.2016.03.001',
    '10.7937/K9TCIA.2017.MURS5CL',
    '10.1109/tmi.2014.2303821',
    '10.1007/s10278-013-9622-7',
  ],
  'dixon-fat': [
    '10.1148/radiology.153.1.6089263',
    '10.1002/mrm.20624',
    '10.1002/mrm.21301',
    '10.1016/j.mri.2007.08.012',
    '10.1002/mrm.21737',
    '10.1002/mrm.22455',
    '10.1002/nbm.1622',
    '10.1002/mrm.24369',
    '10.1002/mrm.29813',
    '10.5281/zenodo.7789414',
  ],
  'microct-bone': [
    '10.1002/jbmr.141',
    '10.1046/j.1365-2818.1997.1340694.x',
    '10.1359/jbmr.1999.14.7.1167',
    '10.1016/8756-3282(93)90245-6',
    '10.1016/j.bone.2010.08.023',
    '10.1109/TSMC.1979.4310076',
    '10.1145/37401.37422',
    '10.4086/toc.2012.v008a019',
    '10.5281/zenodo.11061947',
  ],
  'ivim-dki': [
    '10.1148/radiology.168.2.3393671',
    '10.1002/mrm.25765',
    '10.1002/mrm.20508',
    '10.1002/mrm.22655',
    '10.1002/mrm.22932',
    '10.1016/j.neuroimage.2013.05.028',
    '10.1002/mrm.24743',
    '10.1002/mrm.25090',
    '10.3389/fnhum.2021.675433',
    'openneuro.org/datasets/ds005134',
    '10.5281/zenodo.22959607',
  ],
  't1-mapping': [
    '10.1016/0730-725X(87)90021-X',
    '10.1002/mrm.10407',
    '10.1002/mrm.21669',
    '10.1137/0710036',
    '10.1002/mrm.22497',
    '10.1016/0022-2364(92)90347-A',
    '10.1002/mrm.20110',
    '10.1186/1532-429X-16-2',
    '10.5281/zenodo.5846750',
    '10.17605/OSF.IO/K4BS5',
    '10.1038/s41597-022-01571-4',
    '10.21105/joss.02343',
  ],
  'eeg-explorer': [
    '10.1016/0013-4694(92)90009-7',
    '10.1016/S1388-2457(03)00123-8',
    '10.1016/S1388-2457(00)00527-7',
    '10.1109/TAU.1967.1161901',
    '10.1016/0013-4694(89)90180-6',
    '10.1016/S0165-0173(98)00056-3',
    '10.18112/openneuro.ds003775.v1.2.1',
    '10.1016/j.dib.2022.108647',
    '10.18112/openneuro.ds002778.v1.0.5',
    '10.1523/ENEURO.0151-19.2019',
    '10.1002/ana.24507',
    '10.1016/j.nicl.2013.07.013',
  ],
  videpe: [
    '10.5281/zenodo.23312820',
    '10.1155/2011/156869',
    '10.1038/sdata.2016.44',
    '10.1016/j.jneumeth.2016.03.001',
  ],
  'mt-mri': [
    '10.1002/mrm.21732',
    '10.1002/mrm.22567',
    '10.1002/mrm.21542',
    '10.1002/mrm.70174',
    '10.3389/fnins.2013.00095',
    '10.48550/arXiv.2104.14878',
    '10.1002/mrm.29524',
    '10.1016/j.neuroimage.2019.01.029',
    '10.21105/joss.02343',
    '10.1016/j.dib.2019.104132',
    '10.1038/s41597-022-01571-4',
    '10.17605/OSF.IO/K4BS5',
  ],
  'myelin-water': [
    '10.1016/0022-2364(89)90011-5',
    '10.1002/mrm.1910310614',
    '10.1002/mrm.23157',
    '10.1016/j.zemedi.2020.04.001',
    '10.1088/2633-1357/abad0d',
    '10.1126/sciadv.adh9853',
    '10.21105/joss.02343',
  ],
  'dsc-mri': [
    '10.1002/mrm.1910360510',
    '10.1002/mrm.10522',
    '10.1002/mrm.20759',
    'pubmed.ncbi.nlm.nih.gov/16611779',
    '10.1093/neuonc/noaa141',
    '10.1038/s41597-022-01560-7',
  ],
  'cest-mri': [
    '10.1002/mrm.21873',
    '10.1007/bf02162161',
    '10.1016/j.jmr.2011.05.001',
    '10.1002/nbm.3054',
    '10.1002/mrm.29241',
    '10.1002/mrm.28825',
    '10.5281/zenodo.15053086',
    '10.1126/sciadv.adz5324',
  ],
  'lung-ct-densitometry': [
    '10.1164/ajrccm.164.9.2103121',
    '10.1164/ajrccm.154.1.8680679',
    '10.1088/0031-9155/45/2/314',
    '10.1038/s41598-020-71293-3',
    '10.1109/42.929615',
    '10.1038/sdata.2018.294',
    '10.1038/s41598-022-05868-7',
  ],
  'cartilage-t1rho': [
    '10.1002/mrm.1910380602',
    '10.1016/j.joca.2007.01.011',
    '10.1148/radiology.205.2.9356643',
    '10.4086/toc.2012.v008a019',
    '10.21105/joss.02343',
    '10.1002/mrm.30206',
  ],
  'fnirs-explorer': [
    '10.1007/BF02447083',
    '10.1117/1.NPh.1.2.025001',
    '10.1016/j.neuroimage.2018.09.025',
    '10.1088/0967-3334/35/4/717',
    '10.1364/JOSAA.22.001874',
    '10.1117/1.NPh.10.1.013509',
    '10.18112/openneuro.ds005963.v1.0.0',
    '10.18112/openneuro.ds005964.v1.0.0',
  ],
  'b1-b0-mapping': [
    '10.1002/mrm.21120',
    '10.1006/jmra.1993.1133',
    '10.1002/mrm.22357',
    '10.1002/mrm.1910340111',
    '10.1364/OL.28.001194',
    '10.1002/mrm.25279',
    '10.21105/joss.02343',
    '10.1038/s41597-019-0113-7',
    '10.1016/j.jneumeth.2016.03.001',
  ],
  'shim-toolbox': [
    '10.1002/mrm.29528',
    '10.1002/mrm.1910340111',
    '10.1364/OL.28.001194',
    '10.1002/mrm.25279',
    '10.1038/s41597-019-0113-7',
    '10.1016/j.jneumeth.2016.03.001',
  ],
  'r2star-iron': [
    '10.1137/0710036',
    '10.1002/mrm.24607',
    '10.1002/jmri.23780',
    '10.1002/mrm.21744',
    '10.1148/radiol.213256',
    '10.1148/radiol.221856',
    '10.1182/blood-2004-10-3982',
    '10.1182/blood-2008-12-191643',
    '10.1186/1532-429X-16-40',
    '10.5281/zenodo.4762501',
    '10.5281/zenodo.10868361',
    '10.1016/j.jneumeth.2016.03.001',
  ],
  'pc-flow': [
    '10.1002/jmri.1880010404',
    '10.1002/jmri.1880030315',
    '10.1002/jmri.1880050509',
    '10.1186/1532-429X-12-5',
    '10.1186/s12968-015-0174-5',
    '10.1177/00359157740676P113',
    '10.5281/zenodo.18712355',
    '10.1016/j.jneumeth.2016.03.001',
  ],
  'cardiac-cine': [
    '10.1186/s12968-020-00610-6',
    '10.1161/hc0402.102975',
    '10.1002/mrm.21677',
    '10.1016/j.jocmr.2026.102706',
    '10.1016/j.jneumeth.2016.03.001',
  ],
  'tumor-kinetics': [
    '10.1016/j.ejca.2008.10.026',
    '10.1016/S1470-2045(15)70057-4',
    '10.1200/JCO.23.01059',
    '10.1158/0008-5472.CAN-06-3822',
    '10.1371/journal.pcbi.1003800',
    '10.1038/bjc.1964.55',
    '10.1038/s41597-025-06131-0',
    '10.1016/j.jneumeth.2016.03.001',
  ],
  'frap-kinetics': [
    '10.1016/S0006-3495(76)85755-4',
    '10.1016/S0006-3495(83)84410-5',
    '10.1083/jcb.138.6.1193',
    '10.1016/S0076-6879(03)75025-3',
    '10.1529/biophysj.103.026765',
    '10.1093/nar/gky508',
    '10.1093/biomet/76.2.297',
    '10.5281/zenodo.11089141',
    '10.5281/zenodo.19225325',
  ],
  'flim-phasor': [
    '10.1529/biophysj.107.120154',
    '10.1038/s41596-018-0026-5',
    '10.1146/annurev-biophys-062920-063631',
    '10.1002/jemt.21054',
    '10.1088/2050-6120/aa72ab',
    '10.1021/j150608a006',
    '10.1080/05704928408081716',
    '10.1017/S2633903X23000211',
    '10.5281/zenodo.8046636',
    '10.5281/zenodo.8411056',
  ],
  'emg-explorer': [
    '10.1016/S1050-6411(00)00027-4',
    '10.1123/jab.13.2.135',
    '10.1109/TBME.1981.324738',
    '10.1007/s10439-007-9320-z',
    '10.1007/s00421-010-1521-8',
    '10.1109/TAU.1967.1161901',
    '10.1016/j.jelekin.2020.102440',
    '10.5281/zenodo.17465228',
    '10.5281/zenodo.18023374',
  ],
  functionnectome: [
    '10.1038/s42003-021-02530-2',
    '10.5281/zenodo.19656193',
    '10.1093/cercor/bhx179',
  ],
};

test('every registered app has app information with packages and cited methods', () => {
  for (const app of registry.apps) {
    const info = information.apps[app.id];
    assert.ok(info, `${app.id} has an app-information entry`);
    assert.ok(info.packages.length >= 1, `${app.id} lists what runs under the hood`);
    assert.ok(info.packages.some((item) => /niivue|zarrita|pyodide|rust|mp4-muxer|onnx runtime|duckdb-wasm|canvas 2d|neurodesk analysis workspace|fast-png|^csv-parse$/i.test(item.name)), `${app.id} names its runtime`);
    const cited = info.citations.map((item) => `${item.doi ?? ''} ${item.url ?? ''} ${item.code ?? ''} ${item.title}`).join('\n');
    for (const method of REQUIRED_METHODS[app.id] ?? []) {
      assert.ok(cited.includes(method), `${app.id} must cite ${method}`);
    }
    assert.ok(REQUIRED_METHODS[app.id], `${app.id} has a required-methods list in this test`);
  }
});

test('a package entry with an unknown key is rejected, such as one an unquoted comma makes', () => {
  const only = { apps: [registry.apps.find(({ id }) => id === 'dicomview')] };
  const data = structuredClone({ shared: information.shared, apps: { dicomview: information.apps.dicomview } });
  assert.doesNotThrow(() => validateAppInformation(data, only));
  data.apps.dicomview.packages[0] = parse('{ name: FreeBrowse, url: https://example.org, role: window and level, layouts and colormaps }');
  assert.throws(() => validateAppInformation(data, only), /dicomview\.packages\[0\] has unknown key 'layouts and colormaps'/);
});

test('package names, links and roles keep their commas', () => {
  for (const [id, info] of Object.entries(information.apps)) {
    for (const item of info.packages) assert.deepEqual(Object.keys(item).sort(), ['name', 'role', 'url'], `${id}: ${item.name}`);
  }
  const named = (name) => information.apps.dicomview.packages.find((item) => item.name === name);
  assert.deepEqual(named('FreeBrowse'), {
    name: 'FreeBrowse',
    url: 'https://github.com/pwighton/freebrowse/tree/eae80a127fdd99974c80952e890bf18aa6e9d5dd',
    role: 'interactive viewer with window and level, layouts and colormaps',
  });
  assert.deepEqual(named('dicompare (Python, via Pyodide)'), {
    name: 'dicompare (Python, via Pyodide)',
    url: 'https://github.com/astewartau/dicompare',
    role: 'protocol summary and schema validation',
  });
});

// A built-in fixed image is part of the method: every app that offers one cites its paper.
test('every app cites the templates it offers', async () => {
  const catalogue = await loadTemplateCatalogue();
  for (const app of Object.keys(catalogue.consumers)) {
    const cited = information.apps[app].citations.map((item) => item.doi ?? '');
    for (const entry of templatesFor(catalogue, app)) {
      assert.ok(cited.includes(entry.citation.doi), `${app} must cite ${entry.label} (${entry.citation.doi})`);
    }
  }
});

test('the shared statements say who builds the apps and which ecosystem they belong to', () => {
  assert.match(information.shared.builder, /Neurodesk team/);
  assert.equal(information.shared.execution, 'It runs entirely in your browser.');
  assert.equal(information.shared.ecosystem, 'This app is part of the lightNIIng ecosystem (lightniing.org), which aims to make neuroimaging tools widely available for clinical translation.');
  assert.equal(information.shared.ecosystem_url, 'https://lightniing.org');
  assert.equal(information.shared.platform_citation.doi, '10.1038/s41592-023-02145-x');
  assert.match(information.shared.platform_citation.reference, /Renton/);
});

test('QSMbly About credits and links its upstream application', () => {
  const upstream = information.apps.qsmbly.packages.find(item => item.name === 'QSMbly (upstream)');
  assert.equal(upstream.url, 'https://github.com/astewartau/qsmbly');
  assert.match(information.apps.qsmbly.builders, /Ashley Stewart/);
});

test('Easy MP2RAGE About credits its author and links the original repository and the MATLAB code it ports', () => {
  const { builders, packages } = information.apps['easy-mp2rage'];
  assert.match(builders, /Thomas B\. Shaw.*José P\. Marques.*Ashley Stewart/);
  const urls = packages.map(item => item.url);
  assert.ok(urls.includes('https://github.com/thomshaw92/Easy-MP2RAGE-T1-Map'));
  assert.ok(urls.includes('https://github.com/JosePMarques/MP2RAGE-related-scripts'));
});

test('DWI Correct About credits the author of the app and its shoreline core, and its contributor', () => {
  assert.match(information.apps.dwicorrect.builders, /shoreline/);
  assert.match(information.apps.dwicorrect.builders, /https:\/\/github\.com\/parent41/);
  assert.match(information.apps.dwicorrect.builders, /Gabriel A\. Devenyi \(https:\/\/github\.com\/gdevenyi\)/);
});

test('theme injection carries the app information as one JSON script and stays idempotent', () => {
  const html = '<!doctype html><html><head><title>Demo</title></head><body></body></html>';
  const metadata = {
    appId: 'synthsr', shell: 'imaging-workspace', title: 'SynthSR', description: 'Synthesis.', version: '1.0.0',
    measurementId: 'G-TEST', href: './app-theme.css', themeHref: './theme.js', shellHref: './app-shell.js',
    analyticsHref: './analytics.js', moreAppsHref: '../', iconHref: './neurodesk-logo.svg',
    information: appInformationPayload(information, 'synthsr'),
  };
  const themed = injectCompositeTheme(html, metadata);
  const match = themed.match(/<script type="application\/json" data-neurodesk-app-information>([\s\S]*?)<\/script>/);
  assert.ok(match, 'information script present');
  const parsed = JSON.parse(match[1]);
  assert.equal(parsed.shared.ecosystem, information.shared.ecosystem);
  assert.ok(parsed.citations.some((item) => item.doi === '10.1016/j.neuroimage.2021.118206'));
  assert.ok(!match[1].includes('</script'), 'JSON cannot terminate the script element');
  assert.equal(injectCompositeTheme(themed, metadata), themed, 'second injection is a no-op');
});

const mountShell = (appId, bodyHtml = '') =>
  mountAppShell({ appId, information: appInformationPayload(information, appId), bodyHtml });

test('the shell Cite action renders every registry citation and the platform paper', async () => {
  const window = await mountShell('syncro');
  window.document.querySelector('.nd-app-bar [data-neurodesk-shell-control="cite"]').click();
  const dialog = window.document.querySelector('.nd-app-dialog[data-dialog="cite"]');
  assert.ok(dialog?.hasAttribute('open'), 'cite dialog opened');
  const text = dialog.textContent;
  for (const item of information.apps.syncro.citations) assert.ok(text.includes(item.title), `cites ${item.title}`);
  assert.ok(text.includes('Renton'), 'platform citation present');
  assert.equal([...dialog.querySelectorAll('h3')].at(-1).textContent, 'Platform');
  assert.ok(dialog.querySelector('a[href="https://doi.org/10.1038/s41592-023-02145-x"]'));
  assert.ok(dialog.querySelector('.nd-app-dialog__close'));
});

test('the shell About action appends the packages, builder and ecosystem block to an app dialog', async () => {
  const window = await mountShell('qsmbly', `
    <button id="openAbout" data-neurodesk-control="about">About</button>
    <div class="modal-overlay" id="aboutModal"><div class="modal"><div class="modal-body"><p>App text</p></div></div></div>`);
  const overlay = window.document.getElementById('aboutModal');
  window.document.getElementById('openAbout').addEventListener('click', () => overlay.classList.add('active'));
  window.document.querySelector('.nd-app-bar [data-neurodesk-shell-control="about"]').click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const block = overlay.querySelector('.modal-body [data-neurodesk-app-info="about"]');
  assert.ok(block, 'shared block appended inside the app dialog body');
  assert.match(block.textContent, /Under the hood/);
  assert.match(block.textContent, /QSM\.rs/);
  assert.match(block.textContent, /Ashley Stewart/);
  assert.match(block.textContent, /Neurodesk team/);
  assert.match(block.textContent, /runs entirely in your browser/);
  assert.match(block.textContent, /lightNIIng ecosystem \(lightniing\.org\), which aims to make neuroimaging tools widely available for clinical translation/);
  assert.ok(block.querySelector('a[href="https://lightniing.org"]'), 'About links to lightniing.org');
  assert.equal(window.document.querySelector('.nd-app-bar a[href="https://lightniing.org"]'), null, 'ecosystem link stays in About only');
  assert.ok(window.document.querySelector('.nd-app-bar [data-neurodesk-shell-control="standalone"]'), 'every app exposes Standalone');
  assert.equal(overlay.querySelectorAll('[data-neurodesk-app-info="about"]').length, 1);
  window.document.querySelector('.nd-app-bar [data-neurodesk-shell-control="about"]').click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(overlay.querySelectorAll('[data-neurodesk-app-info="about"]').length, 1, 'block is not duplicated on reopen');
});

test('the shell Privacy dialog adds the app\'s own network statement from the registry', async () => {
  const window = await mountShell('dicompare');
  window.document.querySelector('.nd-app-bar [data-neurodesk-shell-control="privacy"]').click();
  const dialog = window.document.querySelector('.nd-app-dialog[data-dialog="privacy"]');
  assert.ok(dialog?.hasAttribute('open'));
  assert.match(dialog.textContent, /counts page views with Google Analytics, which sets cookies/);
  assert.equal((dialog.textContent.match(/\bsets\s+cookies\b/gi) ?? []).length, 1, 'does not duplicate cookie disclosure when registry privacy already states it');
  assert.match(dialog.textContent, /cdn\.jsdelivr\.net/);
  const zarro = await mountShell('zarro');
  zarro.document.querySelector('.nd-app-bar [data-neurodesk-shell-control="privacy"]').click();
  const privacy = zarro.document.querySelector('.nd-app-dialog[data-dialog="privacy"]').textContent;
  assert.doesNotMatch(privacy, /Cloudflare/);
  assert.match(privacy, /32 MiB of image slices from public DANDI and NextBrain/);
});

function extractTaggedBlocks(html, tag, idPattern) {
  const openRe = new RegExp(`<${tag}\\b[^>]*\\bid=["'](?:${idPattern})["'][^>]*>`, 'gi');
  const results = [];
  for (const match of html.matchAll(openRe)) {
    const tokenRe = new RegExp(`<(\\/?)${tag}\\b`, 'gi');
    tokenRe.lastIndex = match.index + match[0].length;
    let depth = 1;
    let token;
    while ((token = tokenRe.exec(html)) && depth > 0) {
      depth += token[1] ? -1 : 1;
      if (depth === 0) {
        const end = html.indexOf('>', token.index) + 1;
        results.push(html.slice(match.index, end));
      }
    }
  }
  return results;
}

const ANALYTICS_MENTION = /\b(?:page[- ]?views?|google analytics|site analytics)\b/i;

test('every Privacy text naming page views or Google Analytics also discloses cookies', async () => {
  // Upstream sites used Cloudflare Web Analytics; a sync must not bring that statement back.
  for (const file of [
    'apps/qsmbly/index.html',
    'apps/qsmbly/README.md',
    'apps/dicompare/src/components/common/PrivacyModal.tsx',
    'apps/seedseg/web/index.html',
  ]) {
    const text = await readFile(join(repoRoot, file), 'utf8');
    assert.match(text, /Google Analytics[\s\S]{1,500}\bsets\s+cookies/, file);
    assert.doesNotMatch(text, /Cloudflare Web Analytics|cloudflareinsights|sets no cookies|not use cookies/i, file);
  }

  // Catalogue-wide check across every registered app's own Privacy dialog markup and registry text.
  const checked = [];
  for (const app of registry.apps) {
    const sources = [];
    const registryPrivacy = information.apps[app.id]?.privacy;
    if (registryPrivacy) sources.push({ label: `registry/app-information.yml:${app.id}.privacy`, text: registryPrivacy });
    for (const rel of ['index.html', 'web/index.html', 'src/components/common/PrivacyModal.tsx']) {
      let raw;
      try {
        raw = await readFile(join(repoRoot, 'apps', app.id, rel), 'utf8');
      } catch (error) {
        if (error?.code === 'ENOENT') continue;
        throw error;
      }
      const blocks = rel.endsWith('.tsx')
        ? [raw]
        : [
            ...extractTaggedBlocks(raw, 'template', 'privacyContent|privacyTemplate|privacyDlgContent'),
            ...extractTaggedBlocks(raw, 'div', 'privacyModal'),
            ...extractTaggedBlocks(raw, 'dialog', 'privacyDialog'),
          ];
      for (const block of blocks) {
        const text = block.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
        sources.push({ label: `apps/${app.id}/${rel}`, text });
      }
    }
    for (const { label, text } of sources) {
      assert.doesNotMatch(
        text,
        /\banonymous\s+page[- ]?views?\b|Cloudflare Web Analytics|sets no cookies|not use cookies/i,
        `${label} must not claim anonymous page views, no cookies, or Cloudflare Web Analytics`,
      );
      if (!ANALYTICS_MENTION.test(text)) continue;
      checked.push(label);
      assert.match(text, /Google Analytics/, `${label} must name Google Analytics`);
      assert.match(text, /\bsets\s+cookies\b/i, `${label} must state that Google Analytics sets cookies`);
    }
  }
  assert.ok(checked.length >= 12, `expected at least 12 privacy texts naming analytics, found ${checked.length}`);
});

test('every Privacy dialog, the app\'s own included, ends with what a browser AI agent can read', async () => {
  const fallback = await mountShell('zarro');
  fallback.document.querySelector('.nd-app-bar [data-neurodesk-shell-control="privacy"]').click();
  const shared = fallback.document.querySelector('.nd-app-dialog[data-dialog="privacy"] [data-neurodesk-app-info="privacy"]');
  assert.equal(shared?.textContent.includes(information.shared.agents), true);
  assert.match(shared.textContent, /five recent app IDs in this browser/);
  const window = await mountShell('qsmbly', `
    <button id="openPrivacy" data-neurodesk-control="privacy">Privacy</button>
    <div class="modal-overlay" id="privacyModal"><div class="modal"><div class="modal-body"><p>App text</p></div></div></div>`);
  const overlay = window.document.getElementById('privacyModal');
  window.document.getElementById('openPrivacy').addEventListener('click', () => overlay.classList.add('active'));
  for (let open = 0; open < 2; open += 1) {
    window.document.querySelector('.nd-app-bar [data-neurodesk-shell-control="privacy"]').click();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const blocks = overlay.querySelectorAll('.modal-body [data-neurodesk-app-info="privacy"]');
  assert.equal(blocks.length, 1, 'appended once inside the app\'s own dialog');
  assert.match(blocks[0].textContent, /Clear history/);
  assert.match(blocks[0].textContent, /Nothing reaches the agent until it calls a tool/);
  assert.match(blocks[0].textContent, /file names and checksums, measurements, the viewer's state/);
  assert.match(blocks[0].textContent, /cannot take a picture of the viewer/);
  assert.match(blocks[0].textContent, /web address only after you allow that address/);
  assert.match(blocks[0].textContent, /in the cloud sends what it reads to its provider/);
  assert.equal(window.document.querySelector('.nd-app-dialog[data-dialog="privacy"]'), null, 'the app\'s own dialog opened, not the fallback');
});

test('the shared agent statement must keep each fact the Privacy dialogs promise', () => {
  const registry = { apps: [] };
  const withAgents = (agents) => ({ ...information, shared: { ...information.shared, agents }, apps: {} });
  assert.throws(() => validateAppInformation(withAgents('Agents can read things.'), registry), /nothing is shared until a tool is called/);
});

test('the shell About fallback uses registry paragraphs when the app has no About dialog', async () => {
  const window = await mountShell('zarro');
  window.document.querySelector('.nd-app-bar [data-neurodesk-shell-control="about"]').click();
  const dialog = window.document.querySelector('.nd-app-dialog[data-dialog="about"]');
  assert.ok(dialog?.hasAttribute('open'));
  assert.match(dialog.textContent, /OME-Zarr/);
  assert.match(dialog.textContent, /zarrita/);
  assert.match(dialog.textContent, /lightniing\.org/);
});

test('FLAMeS About explains ensemble memory and the single-fold option', async () => {
  const about = information.apps['white-matter-lesions'].about.join(' ');
  assert.match(about, /several gigabytes.*five-fold CPU ensemble/);
  assert.match(about, /single fold.*memory-limited/);
  assert.match(about, /browser, backend and image size affect memory/);
  const window = await mountShell('white-matter-lesions');
  window.document.querySelector('.nd-app-bar [data-neurodesk-shell-control="about"]').click();
  assert.match(window.document.querySelector('dialog[open]').textContent, /several gigabytes/);
});

test('every page carries the site catalog, so one app can open another with its data', () => {
  const { catalog } = appInformationPayload(information, 'dicomview');
  const offered = registry.apps.filter((app) => app.support_status !== 'retired' && app.handoff !== 'none');
  assert.deepEqual(catalog.map(({ id }) => id), offered.map(({ id }) => id));
  for (const entry of catalog) {
    const app = registry.apps.find(({ id }) => id === entry.id);
    assert.deepEqual(entry, { id: app.id, path: app.path, title: app.title, receives: app.handoff ?? 'nifti' });
  }
  assert.equal(catalog.find(({ id }) => id === 'dicompare').receives, 'dicom');
  assert.ok(!catalog.some(({ id }) => id === 'zarro'), 'Zarro streams from URLs and takes no files');
  assert.ok(!catalog.some(({ id }) => id === 'me-ica'), 'ME-ICA needs an echo bundle, not a single image');
  assert.ok(!catalog.some(({ id }) => id === 'sdc'), 'SDC needs an opposite-phase pair, not a single image');
  assert.ok(!catalog.some(({ id }) => id === 'pipeline-builder'), 'Pipeline builder opens workflow documents, not images');
});

test('DICOM handoff Privacy discloses unchanged scanner headers', () => {
  const privacy = information.apps.dicomview.privacy;
  assert.match(privacy, /Open in another webapp/);
  assert.match(privacy, /Apps that read DICOM/);
  assert.match(privacy, /headers do hold the patient/);
});

test('SDC About records the reverse-PE ANTs exclusion and the single-PE SyN-SDC and Synb0-DisCo methods', async () => {
  const about = information.apps.sdc.about.join(' ');
  assert.match(about, /ANTs restricted SyN is not offered for reverse-PE pairs/);
  assert.match(about, /failed the image gate on all six subjects/);
  assert.match(about, /SyN-SDC estimates the field from one DWI series and a T1w/);
  assert.match(about, /the direction is never guessed/);
  assert.match(about, /only SyN-SDC writes a corrected DWI series; Synb0-DisCo, below, writes one too/);
  assert.match(about, /Synb0-DisCo also needs only one DWI series and a T1w/);
  const window = await mountShell('sdc');
  window.document.querySelector('.nd-app-bar [data-neurodesk-shell-control="about"]').click();
  assert.match(window.document.querySelector('dialog[open]').textContent, /not offered for reverse-PE pairs/);
});

test('fastprep About describes browser PEPOLAR and GPL solver distribution', () => {
  const about = information.apps.fastprep.about.join(' ');
  assert.match(about, /bundled app is distributed under GPL-3.0-or-later/);
  assert.match(about, /Opposite-PE EPI references support PyHySCO field estimation in this browser/);
  assert.doesNotMatch(about, /opposite-PE fieldmaps are native-only/);
});

test('NODDI About names the optional nonlinear fit and its validation scope', () => {
  const about = information.apps.noddi.about.join(' ');
  assert.match(about, /AMICO \(the default\), the nonlinear dmipy model or the NODDI toolbox fit/);
  assert.match(about, /nonconverged and failed voxel counts/);
  assert.match(about, /full-brain validation outside that mask remains pending/);
});

test('NODDI cites the NODDI toolbox paper and code for the toolbox fit', () => {
  const app = information.apps.noddi;
  const toolbox = app.citations.find((citation) => citation.doi === '10.1016/j.neuroimage.2012.03.072');
  assert.equal(toolbox.title, 'NODDI and the NODDI toolbox');
  assert.equal(toolbox.code, 'https://www.nitrc.org/projects/noddi_toolbox');
  assert.ok(app.packages.some((entry) => entry.name === 'NODDI toolbox 1.05 (Rust and WebAssembly port)'));
  assert.match(app.about.join(' '), /toolbox 1\.05 grid search and two-stage Rician maximum-likelihood fit/);
});

test('a hosted site offers handoffs only to the apps it serves', () => {
  const neuro = registry.apps.filter((app) => app.catalog === 'neuro').map(({ id }) => id);
  const { catalog } = appInformationPayload(information, 'dicomview', neuro);
  const ids = catalog.map(({ id }) => id);
  for (const moved of ['musclemap', 'seedseg', 'carotid-flow']) assert.ok(!ids.includes(moved), `${moved} is served from another host`);
  assert.ok(ids.includes('white-matter-lesions'));
  assert.ok(ids.every((id) => neuro.includes(id)));
});

test('the shell names the hosting catalogue in its Privacy text and More Apps link', async () => {
  const neurodesk = await mountShell('syncro');
  neurodesk.document.querySelector('.nd-app-bar [data-neurodesk-shell-control="privacy"]').click();
  const neuroPrivacy = neurodesk.document.querySelector('.nd-app-dialog[data-dialog="privacy"]').textContent;
  assert.match(neuroPrivacy, /The Neurodesk hosting layer records page views only/);
  assert.match(neuroPrivacy, /Google Analytics sets cookies to recognise your browser on later visits/);
  assert.ok(neurodesk.document.querySelector('.nd-app-bar a[title="More Neurodesk web apps"]'));

  const sciget = await mountAppShell({
    appId: 'syncro',
    information: {
      ...appInformationPayload(information, 'syncro'),
      resultTargets: [{ path: 'niimath', title: 'NiiMath', formats: ['nifti'] }],
    },
    brandName: 'SciGet',
    moreAppsLabel: 'More MSK web apps',
  });
  sciget.document.querySelector('.nd-app-bar [data-neurodesk-shell-control="privacy"]').click();
  const privacy = sciget.document.querySelector('.nd-app-dialog[data-dialog="privacy"]').textContent;
  assert.match(privacy, /The SciGet hosting layer records page views only/);
  assert.match(privacy, /Google Analytics sets cookies to recognise your browser on later visits/);
  assert.match(privacy, /Only the file you choose passes to the other app on this site/);
  assert.match(privacy, /unclaimed transfer expires after two minutes/);
  assert.doesNotMatch(privacy, /Neurodesk hosting/);
  assert.ok(sciget.document.querySelector('.nd-app-bar a[title="More MSK web apps"]'));
  const cite = (sciget.document.querySelector('.nd-app-bar [data-neurodesk-shell-control="cite"]').click(), sciget.document.querySelector('.nd-app-dialog[data-dialog="cite"]').textContent);
  assert.match(cite, /Neurodesk \(\d{4}\)\. /, 'the citation keeps its factual Neurodesk attribution');
});

test('the shell appends the analytics and cookie notice to app Privacy dialogs that omit analytics, unless offline', async () => {
  const plain = await mountShell('brain-extraction', `
    <button id="openPrivacy" data-neurodesk-control="privacy">Privacy</button>
    <div class="modal-overlay" id="privacyModal"><div class="modal"><div class="modal-body"><p>Images are processed locally.</p></div></div></div>`);
  plain.document.getElementById('openPrivacy').addEventListener('click', () => {
    plain.document.getElementById('privacyModal').classList.add('active');
  });
  plain.document.querySelector('.nd-app-bar [data-neurodesk-shell-control="privacy"]').click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const plainBlock = plain.document.querySelector('#privacyModal [data-neurodesk-app-info="privacy"]').textContent;
  assert.match(plainBlock, /The Neurodesk hosting layer records page views only with Google Analytics/);
  assert.match(plainBlock, /Google Analytics sets cookies to recognise your browser on later visits/);

  const scigetOwned = await mountAppShell({
    appId: 'brain-extraction',
    information: appInformationPayload(information, 'brain-extraction'),
    brandName: 'SciGet',
    moreAppsLabel: 'More MSK web apps',
    bodyHtml: `
      <button id="openPrivacy" data-neurodesk-control="privacy">Privacy</button>
      <div class="modal-overlay" id="privacyModal"><div class="modal"><div class="modal-body"><p>Images are processed locally.</p></div></div></div>`,
  });
  scigetOwned.document.getElementById('openPrivacy').addEventListener('click', () => {
    scigetOwned.document.getElementById('privacyModal').classList.add('active');
  });
  scigetOwned.document.querySelector('.nd-app-bar [data-neurodesk-shell-control="privacy"]').click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const scigetOwnedBlock = scigetOwned.document.querySelector('#privacyModal [data-neurodesk-app-info="privacy"]').textContent;
  assert.match(scigetOwnedBlock, /The SciGet hosting layer records page views only with Google Analytics/);
  assert.match(scigetOwnedBlock, /Google Analytics sets cookies to recognise your browser on later visits/);
  assert.doesNotMatch(scigetOwnedBlock, /Neurodesk hosting/);

  const incomplete = await mountShell('brain-extraction', `
    <button id="openPrivacy" data-neurodesk-control="privacy">Privacy</button>
    <div class="modal-overlay" id="privacyModal"><div class="modal"><div class="modal-body"><p>The hosted page counts page views.</p></div></div></div>`);
  incomplete.document.getElementById('openPrivacy').addEventListener('click', () => {
    incomplete.document.getElementById('privacyModal').classList.add('active');
  });
  incomplete.document.querySelector('.nd-app-bar [data-neurodesk-shell-control="privacy"]').click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const incompleteBlock = incomplete.document.querySelector('#privacyModal [data-neurodesk-app-info="privacy"]').textContent;
  assert.match(incompleteBlock, /Google Analytics sets cookies to recognise your browser on later visits/, 'incomplete page-view text still gets the shared cookie notice');

  const alreadyDisclosed = await mountShell('qsmbly', `
    <button id="openPrivacy" data-neurodesk-control="privacy">Privacy</button>
    <div class="modal-overlay" id="privacyModal"><div class="modal"><div class="modal-body"><p>The website counts page views with Google\nAnalytics. It sets cookies to recognise your browser on later visits.</p></div></div></div>`);
  alreadyDisclosed.document.getElementById('openPrivacy').addEventListener('click', () => {
    alreadyDisclosed.document.getElementById('privacyModal').classList.add('active');
  });
  alreadyDisclosed.document.querySelector('.nd-app-bar [data-neurodesk-shell-control="privacy"]').click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const disclosedBlock = alreadyDisclosed.document.querySelector('#privacyModal [data-neurodesk-app-info="privacy"]').textContent;
  assert.doesNotMatch(disclosedBlock, /Google Analytics/, 'does not duplicate analytics notice when app already states it');

  const offline = await mountShell('brain-extraction', `
    <button id="openPrivacy" data-neurodesk-control="privacy">Privacy</button>
    <div class="modal-overlay" id="privacyModal"><div class="modal"><div class="modal-body"><p>Images are processed locally.</p></div></div></div>`);
  offline.document.documentElement.setAttribute('data-neurodesk-offline', '');
  offline.document.getElementById('openPrivacy').addEventListener('click', () => {
    offline.document.getElementById('privacyModal').classList.add('active');
  });
  offline.document.querySelector('.nd-app-bar [data-neurodesk-shell-control="privacy"]').click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const offlineBlock = offline.document.querySelector('#privacyModal [data-neurodesk-app-info="privacy"]').textContent;
  assert.doesNotMatch(offlineBlock, /Google Analytics/, 'offline desktop suite omits hosted analytics notice');
});

test('PET Kinetics cites SRTM, Gunn BFM, SRTM2, Logan, Patlak, dcm2niix, and Cimbi', () => {
  const app = information.apps['pet-kinetics'];
  assert.ok(app, 'pet-kinetics entry exists');
  const dois = new Set(app.citations.map((c) => c.doi));
  for (const doi of [
    '10.1006/nimg.1996.0066',
    '10.1006/nimg.1997.0303',
    '10.1097/01.WCB.0000033967.83623.34',
    '10.1097/00004647-199609000-00008',
    '10.1038/jcbfm.1985.87',
    '10.1016/j.jneumeth.2016.03.001',
    '10.1016/j.neuroimage.2015.04.025',
    '10.18112/openneuro.ds001421.v1.4.1',
  ]) {
    assert.ok(dois.has(doi), `missing citation DOI ${doi}`);
  }
});

test('Functionnectome cites Nozais 2021, ENIGMA Symmetric, and Schaefer 2018', () => {
  const app = information.apps.functionnectome;
  assert.ok(app, 'functionnectome entry exists');
  const dois = new Set(app.citations.map((c) => c.doi));
  for (const doi of [
    '10.1038/s42003-021-02530-2',
    '10.5281/zenodo.19656193',
    '10.1093/cercor/bhx179',
  ]) {
    assert.ok(dois.has(doi), `missing citation DOI ${doi}`);
  }
});
