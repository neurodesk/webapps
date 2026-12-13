import { readFileSync } from 'node:fs';
import { analysisWorkflowTests } from '../../../test-utils/analysis-workflow.mjs';
import { verifyOffline } from '../test/offline.mjs';

const [example] = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url)));
analysisWorkflowTests(example, verifyOffline, { plot: false, optional: false });
