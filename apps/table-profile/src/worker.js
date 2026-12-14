import { serveAnalysis } from '@neurodesk/datascience-core/worker';
import { analyze } from './analysis.js';

serveAnalysis(analyze);
