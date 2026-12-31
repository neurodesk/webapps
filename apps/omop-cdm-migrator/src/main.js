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
  tableLabel: 'CDM schema migration diff',
  toolbar: createViewerToolbar(omopToolbar(true)),
  log: createConsole({ id: 'technicalLog', resizable: true }),
  info: createInfoDialog(),
  extraArtifacts: ({ result, stem }) => {
    const out = {
      migrationSql: {
        description: 'Reproducible DDL/DML migration script (SQL)',
        file: new File([result.migrationSql], `${stem}_cdm_migration.sql`, { type: 'text/plain' }),
        handoffFile: null,
        viewable: false,
      },
    };
    if (result.migratedZipBytes) {
      out.migratedZip = {
        description: 'Migrated OMOP CDM archive (row-level ZIP)',
        file: new File([result.migratedZipBytes], `${stem}_migrated_${result.details.targetVersion}.zip`, { type: 'application/zip' }),
        viewable: false,
      };
    }
    return out;
  },
});
