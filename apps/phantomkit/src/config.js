import pkg from '../package.json' with { type: 'json' };
import { UPSTREAM_COMMIT, UPSTREAM_REPO } from '@neurodesk/phantomkit';

export const APP = {
  id: 'phantomkit',
  title: 'PhantomKit',
  version: pkg.version,
  upstreamRepo: UPSTREAM_REPO,
  upstreamCommit: UPSTREAM_COMMIT,
  description: 'MRI and PET phantom QA, relaxometry fitting, and ADC temperature calibration.',
};
