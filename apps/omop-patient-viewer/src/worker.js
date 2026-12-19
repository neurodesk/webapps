import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { buildPatientTimeline, listPersonIds } from '@neurodesk/omop-core/patient';

serveOmopAnalysis({
  preview: bundle => ({
    headers: ['table_name', 'rows', 'columns', 'format'],
    rows: bundle.tableNames.map(name => [name, bundle.tables[name].rows.length, bundle.tables[name].columns.length, bundle.tables[name].format]),
    count: bundle.tableNames.length,
    cdmVersion: bundle.cdmVersion,
    tableNames: bundle.tableNames,
    totalRows: bundle.totalRows,
    personIds: listPersonIds(bundle.tables, 200),
  }),
  analyze: (bundle, params) => buildPatientTimeline(bundle, params),
});
