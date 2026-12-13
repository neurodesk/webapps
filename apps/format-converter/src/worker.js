import { serveAnalysis } from '@neurodesk/datascience-core/worker';
import { analyze, readFormat } from './analysis.js';

serveAnalysis(analyze, readFormat);
