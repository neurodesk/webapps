import { METHODS } from '@neurodesk/deface';
import { DICOM_TAGS } from './dicom-tags.js';
import { TECHNICAL_FIELDS } from './metadata.js';

const safeResidualField = value => typeof value === 'string' && (
  RESIDUAL_LOCATIONS.includes(value)
  || Object.hasOwn(TECHNICAL_FIELDS, value)
  || [...DICOM_TAGS.values()].some(spec => spec.keyword === value)
);

// The report's own vocabulary. This package writes these keys and values; none of them is text
// from a source file. The residual scan must not read them as identifiers: dcm2niix writes
// InstitutionalDepartmentName "None", which would otherwise match the method "none" and stop
// every undefaced export, and a scan dated like the package version would match the version.
// A closed field holding anything else is scanned like any other text.
export const REASON_CODES = Object.freeze([
  'conversion-failed', 'defacing-failed', 'defacing-unchanged', 'defacing-geometry', 'defacing-datatype',
  'undefaced-not-allowed', 'residual-identifier', 'unsafe-source', 'unsupported-suffix',
  'unequal-slice-spacing', 'invalid-sidecar',
]);
export const REPORT_TSV_HEADER = 'participant\tsession\tstatus\tdefaced\toutputs';
export const RESIDUAL_LOCATIONS = Object.freeze(['NIfTI header', 'output path', 'gradients']);
export const SERIES_NOTES = Object.freeze(['dropped-roi-overlay', 'used-tilt-corrected-image']);

const oneOf = (...values) => value => values.includes(value);
const flag = value => typeof value === 'boolean';
const count = value => Number.isSafeInteger(value) && value >= 0;
const version = value => typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value);
const seriesStatus = oneOf('completed', 'failed', 'blocked');
const action = oneOf('remove', 'keep', 'year_only', 'date_only', 'replace_research_id', 'replace_consistent', 'clean', true, false);

// Each closed field by the depth it is written at: the report, its policy actions, a series row.
const closed = [
  {
    schemaVersion: count, appVersion: value => value === null || version(value), packageVersion: version,
    status: oneOf('complete', 'incomplete'), preset: oneOf('strict', 'clinical_research', 'selective'),
    allowPatientIdAsCode: flag, allowUndefaced: flag, completed: count, failed: count, blocked: count,
  },
  Object.fromEntries(['patientId', 'accession', 'dates', 'times', 'uids', 'institution', 'demographics', 'freeText', 'niftiHeader']
    .map(name => [name, action])),
  {
    id: value => typeof value === 'string' && /^s(?:0|[1-9]\d*)$/.test(value),
    status: seriesStatus, reasonCode: value => value === null || REASON_CODES.includes(value),
    method: value => value === 'none' || Object.hasOwn(METHODS, value),
    defaced: flag, reviewRequired: flag, removedCount: count, keptExemptCount: count,
    residualFields: value => Array.isArray(value) && value.every(safeResidualField),
    notes: value => Array.isArray(value) && value.every(note => SERIES_NOTES.includes(note)),
  },
];
// Keys that hold source-derived values, which are always scanned; the keys themselves are ours.
const open = [['policyActions', 'series'], [], ['participant', 'session', 'outputs', 'removedFields', 'keptExemptFields', 'keptFreeTextTokens']];

/** Whether `key` at `depth` is part of the report's schema, so the key is not source text. */
export function isReportKey(key, depth) {
  return depth <= 2 && (Object.hasOwn(closed[depth], key) || open[depth].includes(key));
}

/** Whether `value` is one of the closed values the report writes under `key` at `depth`. */
export function isClosedReportValue(key, value, depth) {
  return depth <= 2 && Object.hasOwn(closed[depth], key) && closed[depth][key](value);
}

/** The source-derived cells of one report table row, or the whole row when it is not ours. */
export function reportTableCells(line) {
  const cells = line.split('\t');
  if (cells.length !== 5 || !seriesStatus(cells[2]) || !['true', 'false'].includes(cells[3])) return [line];
  return [cells[0], cells[1], cells[4]];
}
