import { serveAnalysis } from '@neurodesk/datascience-core/worker';
import { pythonAnalysis } from '@neurodesk/datascience-core/python';
import source from './analysis.py?raw';

serveAnalysis(pythonAnalysis('statsmodels', source));
