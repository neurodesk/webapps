import common from './common.py?raw';
import { createPythonAnalysis } from './python-runtime.js';

export function pythonAnalysis(library, source, options) {
  return createPythonAnalysis(common, library, source, options);
}
