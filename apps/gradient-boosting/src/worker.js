import { serveAnalysis } from '@neurodesk/datascience-core/worker';
import { pythonAnalysis } from '@neurodesk/datascience-core/python';
import source from './analysis.py?raw';
import models from '@neurodesk/datascience-core/models';

serveAnalysis(pythonAnalysis('scikit-learn', models + '\n' + source));
