import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import { createConsole, createInfoDialog } from '@neurodesk/webapp-components/ui';
import { createViewerToolbar } from '@neurodesk/webapp-components/elements/viewer-toolbar-base';
import { mountOmopWorkspace, omopToolbar } from '@neurodesk/omop-core/workspace';
import workerUrl from './worker.js?worker&url';
import contract from '../automation.json';
import examples from '../examples.json';
import pkg from '../package.json';

mountImagingWorkspace({
  controls: '#controls',
  viewer: '#viewer',
  status: '#status',
  title: contract.title,
  controlsContract: { privacy: '#privacyBtn' },
});

mountOmopWorkspace({
  contract,
  examples,
  workerUrl,
  version: pkg.version,
  tableLabel: 'OMOP ETL column mapping specification',
  toolbar: createViewerToolbar(omopToolbar(true)),
  log: createConsole({ id: 'technicalLog', resizable: true }),
  info: createInfoDialog(),
  extraArtifacts: ({ result, stem }) => ({
    dbtSql: {
      description: 'Reproducible dbt-core OMOP CDM SQL models',
      file: new File([result.dbtSql], `${stem}_omop_dbt_models.sql`, { type: 'text/plain' }),
      handoffFile: null,
      viewable: false,
    },
    carrotSpec: {
      description: 'Carrot-CDM mapping rules & dqdbt schema tests (JSON)',
      file: new File([result.carrotSpecJson], `${stem}_carrot_dqdbt_spec.json`, { type: 'application/json' }),
      handoffFile: null,
      viewable: false,
    },
  }),
});
