import packageJson from '../../package.json' with { type: 'json' };
import { METHODS } from '@neurodesk/deface';
import { DICOM_TAGS } from './dicom-tags.js';
import { DIRECT_IDENTIFIERS, TECHNICAL_FIELDS } from './scrub.js';
import { isSequenceToken } from './metadata.js';
import { toCsv } from './csv.js';
import { scanResidual } from './ledger.js';
import { ResidualIdentifierError } from './outputs.js';
import { REASON_CODES, REPORT_TSV_HEADER, RESIDUAL_LOCATIONS, SERIES_NOTES } from './report-schema.js';

export { REASON_CODES, REPORT_TSV_HEADER };
const reasons = new Set(REASON_CODES);
const knownFields = new Set([...DIRECT_IDENTIFIERS, ...Object.keys(TECHNICAL_FIELDS),
  ...Array.from(DICOM_TAGS.values(), tag => tag.keyword)]);
const safeResidualLocations = new Set(RESIDUAL_LOCATIONS);
const safeSeriesNotes = new Set(SERIES_NOTES);

// Unknown vendor keys can themselves contain PHI. Count all removed fields but
// publish names only from the known vocabulary and the approved extra fields.
export function buildReport(results, policy, options = {}) {
  const allowPatientIdAsCode = (options.allowPatientIdAsCode ?? options.plan?.allowPatientIdAsCode) === true;
  const fieldNames = values => [...new Set(values)].filter(key => knownFields.has(key) || policy.keepExtra?.includes(key)).sort();
  const series = results.map(row => {
    const keptFreeTextTokens = [...new Set(row.keptFreeTextTokens)].filter(isSequenceToken);
    const residualFields = row.status === 'blocked' && row.residualFields?.length
      ? [...new Set(row.residualFields)].filter(key => knownFields.has(key) || safeResidualLocations.has(key)).sort()
      : [];
    const notes = row.status === 'completed' && row.notes?.length
      ? [...new Set(row.notes)].filter(note => safeSeriesNotes.has(note)).sort()
      : [];
    return {
      id: row.id,
      participant: row.participant,
      session: row.session || '',
      status: row.status,
      reasonCode: row.status === 'completed' ? null : reasons.has(row.reasonCode) ? row.reasonCode : 'conversion-failed',
      ...(residualFields.length ? { residualFields } : {}),
      ...(notes.length ? { notes } : {}),
      method: Object.hasOwn(METHODS, row.method) ? row.method : 'none',
      defaced: !!row.defaced,
      outputs: row.outputs ?? [],
      reviewRequired: keptFreeTextTokens.length > 0 || !row.defaced || allowPatientIdAsCode,
      removedCount: row.removedCount ?? new Set(row.removedFields).size,
      removedFields: fieldNames(row.removedFields),
      keptExemptCount: new Set(row.keptExemptFields).size,
      keptExemptFields: fieldNames(row.keptExemptFields),
      keptFreeTextTokens,
    };
  });
  return {
    schemaVersion: 1,
    appVersion: options.appVersion ?? null,
    packageVersion: packageJson.version,
    status: options.status === 'incomplete' ? 'incomplete' : 'complete',
    preset: policy.preset,
    policyActions: { ...policy.actions },
    allowPatientIdAsCode,
    allowUndefaced: options.allowUndefaced === true,
    completed: series.filter(s => s.status === 'completed').length,
    failed: series.filter(s => s.status === 'failed').length,
    blocked: series.filter(s => s.status === 'blocked').length,
    series,
  };
}

export function assertReportClean(report, ledger) {
  if (scanResidual(report, ledger, { path: 'deidentification_report.json' }).length) throw new ResidualIdentifierError();
  return report;
}

export function buildPrivateNamingKeyCsv(plan, results) {
  const rows = [];
  for (const item of plan.items ?? plan) {
    if (!item.include) continue;
    const source = item.series ?? item;
    const result = results?.find(row => row.id === item.id);
    if (results && result?.status !== 'completed') continue;
    const paths = result?.outputs?.filter(path => path.endsWith('.nii.gz')) ?? [item.outputPath ?? item.path];
    for (const path of paths) {
      rows.push([source.patientName, source.patientBirthDate, source.patientId, item.participant, item.session, path]);
    }
  }
  return toCsv(['patient_name', 'dob', 'ur_number', 'research_id', 'session', 'output_path'], rows);
}
