import manifest from '../package.json' with { type: 'json' };

export const APP = {
  id: 'dicom-validator',
  title: 'DICOM Validator',
  version: manifest.version,
} as const;
