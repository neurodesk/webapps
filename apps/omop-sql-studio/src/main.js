import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import { mountOmopWorkspace } from '@neurodesk/omop-core/workspace';
import workerUrl from './worker.js?worker&url';
import contract from '../automation.json';
import examples from '../examples.json';
import pkg from '../package.json';

mountOmopWorkspace({
  contract,
  examples,
  workerUrl,
  version: pkg.version,
  tableLabel: 'SQL query results',
  extraArtifacts: ({ result, stem }) => ({
    sqlScript: {
      description: 'Rendered OHDSI SQL script (.sql)',
      file: new File([result.sqlScript], `${stem}_query.sql`, { type: 'text/plain' }),
      handoffFile: null,
      viewable: false,
    },
  }),
});

const templateSelect = document.getElementById('templateId');
const customSqlInput = document.getElementById('customSql');
if (templateSelect && customSqlInput) {
  let savedCustomSql = customSqlInput.value;
  customSqlInput.addEventListener('input', () => {
    savedCustomSql = customSqlInput.value;
    if (customSqlInput.value.trim() && templateSelect.value !== 'custom') {
      templateSelect.value = 'custom';
    }
  });
  templateSelect.addEventListener('change', () => {
    if (templateSelect.value === 'custom') {
      if (!customSqlInput.value.trim() && savedCustomSql.trim()) {
        customSqlInput.value = savedCustomSql;
      }
    } else if (customSqlInput.value.trim()) {
      savedCustomSql = customSqlInput.value;
      customSqlInput.value = '';
    }
  });
}
