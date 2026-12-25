import { unzipSync } from 'fflate';
import { isDqdCheckFailed } from './dqd.js';
import { parseDelimited } from './loader.js';
import {
  isSuppressedCount,
  suppressSmallCell,
  toCsv,
} from './privacy.js';

const MAX_INPUT_BYTES = 256 * 1024 * 1024;
const MAX_DECOMPRESSED_BYTES = 256 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 50000;
const MAX_PARSED_ENTRIES = 2048;

function stripDirPrefix(pathStr) {
  return String(pathStr ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
}

function isJunkEntry(relPath) {
  const parts = relPath.split('/');
  return parts.some(p => p === '__MACOSX' || p.startsWith('._') || p === '.DS_Store');
}

function asArray(val) {
  if (val === null || val === undefined) return [];
  return Array.isArray(val) ? val : [val];
}

function formatReleaseDate(val) {
  if (val === null || val === undefined || val === '') return '—';
  if (typeof val === 'number' && Number.isFinite(val) && val > 1000 && val < 100000) {
    // R Date integer (days since 1970-01-01)
    const d = new Date(val * 86400000);
    return Number.isNaN(d.getTime()) ? String(val) : d.toISOString().slice(0, 10);
  }
  const s = String(val).trim();
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : s.slice(0, 32);
}

function toRowObjects(block) {
  if (!block) return [];
  if (Array.isArray(block)) {
    return block.filter(item => item && typeof item === 'object' && !Array.isArray(item));
  }
  if (typeof block === 'object') {
    const keys = Object.keys(block);
    if (!keys.length) return [];
    const maxLen = Math.max(...keys.map(k => (Array.isArray(block[k]) ? block[k].length : 1)));
    const rows = [];
    for (let i = 0; i < maxLen; i += 1) {
      const row = {};
      for (const k of keys) {
        row[k] = Array.isArray(block[k]) ? block[k][i] : block[k];
      }
      rows.push(row);
    }
    return rows;
  }
  return [];
}

function parseNonNegativeCount(raw) {
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim().replace(/,/g, '');
  if (!text) return null;
  const v = Number(text);
  return Number.isFinite(v) && v >= 0 ? v : null;
}

function getField(obj, ...names) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const name of names) {
    if (obj[name] !== undefined) return obj[name];
  }
  const lowerMap = new Map(Object.keys(obj).map(k => [k.toLowerCase(), obj[k]]));
  for (const name of names) {
    const hit = lowerMap.get(name.toLowerCase());
    if (hit !== undefined) return hit;
  }
  return undefined;
}

function normalizeAresDomainLabel(raw) {
  const key = String(raw ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  const map = {
    condition: 'Condition',
    conditions: 'Condition',
    condition_occurrence: 'Condition',
    condition_occurrences: 'Condition',
    condition_era: 'Condition Era',
    condition_eras: 'Condition Era',
    drug: 'Drug',
    drugs: 'Drug',
    drug_exposure: 'Drug',
    drug_exposures: 'Drug',
    drug_era: 'Drug Era',
    drug_eras: 'Drug Era',
    procedure: 'Procedure',
    procedures: 'Procedure',
    procedure_occurrence: 'Procedure',
    procedure_occurrences: 'Procedure',
    measurement: 'Measurement',
    measurements: 'Measurement',
    observation: 'Observation',
    observations: 'Observation',
    visit: 'Visit',
    visits: 'Visit',
    visit_occurrence: 'Visit',
    visit_occurrences: 'Visit',
    device: 'Device',
    devices: 'Device',
    device_exposure: 'Device',
    device_exposures: 'Device',
    specimen: 'Specimen',
    specimens: 'Specimen',
  };
  return map[key] ?? String(raw ?? '').trim();
}

const ARES_INTERNAL_SUBDIR_RE = /^(?:achilles|2_achilles_json|3_data_quality_dashboard_files|dqd|data_quality|conditions?|condition_occurrences?|conditioneras?|condition_eras?|drugs?|drug_exposures?|drugeras?|drug_eras?|measurements?|observations?|procedures?|procedure_occurrences?|visits?|visit_occurrences?|devices?|device_exposures?|specimens?|person|death|observationperiod|observation_period|datadensity|data_density|reports|drilldowns|concepts|metadata)$/i;
const ARES_DRILLDOWN_SUBDIR_RE = /^(?:conditions?|condition_occurrences?|conditioneras?|condition_eras?|drugs?|drug_exposures?|drugeras?|drug_eras?|measurements?|observations?|procedures?|procedure_occurrences?|visits?|visit_occurrences?|devices?|device_exposures?|specimens?|drilldowns|concepts)$/i;
const ARES_INDEX_FILE_RE = /^(?:index\.json|.*[-_]index\.json|network[-_].*\.(?:json|csv|tsv))$/i;

function isDrilldownPath(cleanPath) {
  const parts = cleanPath.split('/');
  if (parts.length < 2) return false;
  return parts.slice(0, -1).some(seg => ARES_DRILLDOWN_SUBDIR_RE.test(seg));
}

/**
 * Custom loader for omop-ares-explorer: preserves per-database/per-release folder hierarchy
 * across ZIP archives or multiple uploaded Achilles/DQD files.
 */
export async function loadAresBundle(files, { onProgress } = {}) {
  if (!Array.isArray(files) || !files.length) {
    throw new Error('Select an Ares multi-release ZIP archive or Achilles/DQD files.');
  }
  const decoder = new TextDecoder('utf-8');
  const releases = new Map(); // releaseId -> { id, files: [{ name, relPath, kind, text }] }

  function addEntry(releaseId, relPath, text, { isDrilldown = false } = {}) {
    const cleanRel = stripDirPrefix(relPath);
    const base = cleanRel.split('/').pop().toLowerCase();
    if (!base || isJunkEntry(cleanRel)) return;
    if (!base.endsWith('.json') && !base.endsWith('.csv') && !base.endsWith('.tsv')) return;
    if (!releases.has(releaseId)) {
      releases.set(releaseId, { id: releaseId, jsons: new Map(), tables: new Map(), fileCount: 0 });
    }
    const rel = releases.get(releaseId);
    rel.fileCount += 1;
    if (base.endsWith('.json')) {
      try {
        const parsed = JSON.parse(text);
        const key = isDrilldown ? cleanRel.toLowerCase() : base;
        if (!isDrilldown || !rel.jsons.has(key)) {
          rel.jsons.set(key, parsed);
        }
      } catch {
        // Skip malformed non-JSON files silently
      }
    } else {
      const parsed = parseDelimited(text);
      const tableKey = base.replace(/\.(csv|tsv)$/i, '');
      rel.tables.set(tableKey, parsed);
    }
  }

  const zipCount = files.filter(f => String(f?.name ?? '').toLowerCase().endsWith('.zip')).length;
  const seenZipPrefixes = new Map();
  let totalBytes = 0;
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    const name = String(file?.name ?? `file_${i + 1}`);
    const ab = await file.arrayBuffer();
    totalBytes += ab.byteLength;
    if (totalBytes > MAX_INPUT_BYTES) {
      throw new Error('Input archive exceeds the 256 MB browser memory limit.');
    }
    onProgress?.({ fraction: 0.1 + (0.5 * (i + 1)) / files.length, message: `Reading ${name}…` });

    if (name.toLowerCase().endsWith('.zip')) {
      let seenEntries = 0;
      let keptEntries = 0;
      let plannedBytes = 0;
      let limitError = null;
      const entries = unzipSync(new Uint8Array(ab), {
        filter(zFile) {
          if (limitError) return false;
          const k = zFile.name;
          if (k.endsWith('/') || isJunkEntry(k)) return false;
          seenEntries += 1;
          if (seenEntries > MAX_ZIP_ENTRIES) {
            limitError = new Error(`Archive contains too many entries (>${MAX_ZIP_ENTRIES}).`);
            return false;
          }
          const clean = stripDirPrefix(k);
          const base = clean.split('/').pop().toLowerCase();
          // Skip OHDSI Ares root/network index metadata files and per-concept drilldown files before decompression
          if (!base || ARES_INDEX_FILE_RE.test(base)) return false;
          if (!base.endsWith('.json') && !base.endsWith('.csv') && !base.endsWith('.tsv')) return false;
          if (isDrilldownPath(clean)) return false;
          keptEntries += 1;
          if (keptEntries > MAX_PARSED_ENTRIES) {
            limitError = new Error(`Archive contains too many summary entries (>${MAX_PARSED_ENTRIES}).`);
            return false;
          }
          plannedBytes += Number(zFile.originalSize ?? 0);
          if (plannedBytes > MAX_DECOMPRESSED_BYTES) {
            limitError = new Error('Archive exceeds the 256 MB decompressed browser memory limit.');
            return false;
          }
          return true;
        },
      });
      if (limitError) throw limitError;
      let actualBytes = 0;
      const names = Object.keys(entries);
      for (const entryName of names) {
        actualBytes += entries[entryName].byteLength;
        if (actualBytes > MAX_DECOMPRESSED_BYTES) {
          throw new Error('Archive exceeds the 256 MB decompressed browser memory limit.');
        }
      }
      const rawZipBase = name.replace(/\.zip$/i, '').trim() || `archive_${i + 1}`;
      const dupCount = (seenZipPrefixes.get(rawZipBase) ?? 0) + 1;
      seenZipPrefixes.set(rawZipBase, dupCount);
      const zipPrefix = dupCount === 1 ? rawZipBase : `${rawZipBase}_${dupCount}`;

      // M7: Derive releaseId from parent folder of achilles/dqd/domain subfolders so data/<source>/<release>/ stays distinct,
      // AchillesWeb domain subfolders stay inside their release, and separate ZIP uploads never collide.
      const cleanedNames = names.map(stripDirPrefix);
      const topSegments = new Set(cleanedNames.map(n => n.split('/')[0]));
      const singleTop = topSegments.size === 1 ? [...topSegments][0] : null;
      const hasSingleWrapper = singleTop !== null
        && !ARES_INTERNAL_SUBDIR_RE.test(singleTop)
        && cleanedNames.every(n => n.split('/').length >= 3);
      for (const entryName of names) {
        const clean = stripDirPrefix(entryName);
        const parts = clean.split('/');
        const relParts = hasSingleWrapper ? parts.slice(1) : parts;
        const internalIdx = relParts.findIndex((seg, idx) => idx < relParts.length - 1 && ARES_INTERNAL_SUBDIR_RE.test(seg));
        let localReleaseId = '';
        if (internalIdx > 0) {
          localReleaseId = relParts.slice(0, internalIdx).join('/');
        } else if (internalIdx === 0) {
          localReleaseId = '';
        } else if (relParts.length >= 2) {
          localReleaseId = relParts.slice(0, relParts.length - 1).join('/');
        }
        let releaseId;
        if (zipCount > 1) {
          releaseId = localReleaseId ? `${zipPrefix}/${localReleaseId}` : zipPrefix;
        } else {
          releaseId = localReleaseId || (hasSingleWrapper ? singleTop : zipPrefix);
        }
        const bytes = entries[entryName];
        if (!bytes?.length) continue;
        addEntry(releaseId, clean, decoder.decode(bytes), { isDrilldown: false });
      }
    } else {
      const releaseId = name.replace(/\.(json|csv|tsv)$/i, '');
      addEntry(releaseId, name, decoder.decode(new Uint8Array(ab)));
    }
  }

  const releaseList = [...releases.values()].sort((a, b) => a.id.localeCompare(b.id));
  const tableNames = releaseList.map(r => r.id);
  let totalFiles = 0;
  let totalAchillesRows = 0;
  let totalDqdChecks = 0;
  const previewRows = [];
  const tables = {};

  for (const r of releaseList) {
    const metrics = extractReleaseMetrics(r);
    const achillesRows = [...r.tables.values()].reduce((sum, tbl) => sum + (tbl.rows?.length ?? 0), 0);
    const dqdChecks = metrics.dqd?.total ?? 0;
    const recordCount = achillesRows + dqdChecks;
    totalFiles += r.fileCount;
    totalAchillesRows += achillesRows;
    totalDqdChecks += dqdChecks;
    previewRows.push([r.id, metrics.cdmVersion, r.fileCount, achillesRows, dqdChecks]);
    tables[r.id] = {
      columns: ['release_id', 'cdm_version', 'files', 'achilles_rows', 'dqd_checks'],
      rows: [[r.id, metrics.cdmVersion, r.fileCount, achillesRows, dqdChecks]],
      recordCount,
      format: 'ares',
    };
  }

  const totalRecords = totalAchillesRows + totalDqdChecks;
  return {
    aresReleases: releaseList,
    tables,
    tableNames,
    totalRows: totalRecords > 0 ? totalRecords : totalFiles,
    cdmVersion: 'Ares Multi-Release',
    jsonArtifacts: [],
    warnings: [],
    previewHeaders: ['release_id', 'cdm_version', 'files', 'achilles_rows', 'dqd_checks'],
    previewRows,
    previewCards: [
      { label: 'Releases', value: releaseList.length },
      { label: 'Total Files', value: totalFiles },
      { label: 'Achilles Rows', value: totalAchillesRows },
      { label: 'DQD Checks', value: totalDqdChecks },
    ],
    captionSummary: `${releaseList.length} release(s) · ${totalFiles} file(s) · Ares Multi-Release`,
  };
}

function extractReleaseMetrics(rel) {
  let cdmName = rel.id;
  let cdmVersion = '—';
  let releaseDate = '—';
  let vocabVersion = '—';
  let persons = null;
  let femaleCount = null;
  let maleCount = null;
  let medianObsDays = null;
  const domainRecords = new Map(); // domain -> total records
  const conceptPrevalence = new Map(); // conceptId -> { name, persons, pct }

  // 1. Parse AchillesWeb & AresIndexer JSONs and CSVs
  const cdmSrcJson = rel.jsons.get('cdm_source.json') ?? rel.jsons.get('cdmsource.json');
  if (cdmSrcJson) {
    const rawM = cdmSrcJson.MESSAGES ?? cdmSrcJson;
    const m = Array.isArray(rawM) ? rawM[0] : rawM;
    if (m && typeof m === 'object') {
      const srcName = getField(m, 'CDM_SOURCE_NAME', 'cdm_source_name', 'CDM_SOURCE_ABBREVIATION', 'cdm_source_abbreviation');
      const ver = getField(m, 'CDM_VERSION', 'cdm_version');
      const relDt = getField(m, 'CDM_RELEASE_DATE', 'cdm_release_date');
      const vocab = getField(m, 'VOCABULARY_VERSION', 'vocabulary_version');
      if (srcName) cdmName = String(srcName);
      if (ver) cdmVersion = String(ver).replace(/^v?/i, 'v');
      if (relDt !== undefined && relDt !== null && relDt !== '') releaseDate = formatReleaseDate(relDt);
      if (vocab) vocabVersion = String(vocab);
    }
  }

  const cdmSrcCsv = rel.tables.get('cdmsource') ?? rel.tables.get('cdm_source');
  if (cdmSrcCsv?.rows?.length) {
    const cols = cdmSrcCsv.columns.map(c => c.toLowerCase());
    const row0 = cdmSrcCsv.rows[0];
    const readCol = (...names) => {
      for (const n of names) {
        const idx = cols.indexOf(n);
        if (idx >= 0 && row0[idx] !== null && row0[idx] !== undefined && String(row0[idx]).trim() !== '') {
          return String(row0[idx]).trim();
        }
      }
      return null;
    };
    const srcName = readCol('cdm_source_name', 'cdm_source_abbreviation');
    const ver = readCol('cdm_version');
    const relDt = readCol('cdm_release_date');
    const vocab = readCol('vocabulary_version');
    if (srcName && cdmName === rel.id) cdmName = srcName;
    if (ver && cdmVersion === '—') cdmVersion = ver.replace(/^v?/i, 'v');
    if (relDt && releaseDate === '—') releaseDate = formatReleaseDate(relDt);
    if (vocab && vocabVersion === '—') vocabVersion = vocab;
  }

  const personJson = rel.jsons.get('person.json');
  if (personJson) {
    for (const row of toRowObjects(personJson.SUMMARY)) {
      const attrName = String(getField(row, 'ATTRIBUTE_NAME', 'attribute_name') ?? '');
      const attrVal = getField(row, 'ATTRIBUTE_VALUE', 'attribute_value');
      if (/number of persons/i.test(attrName)) {
        const n = parseNonNegativeCount(attrVal);
        if (n !== null) persons = n;
      } else if (/source name/i.test(attrName) && attrVal && cdmName === rel.id) {
        cdmName = String(attrVal).trim();
      }
    }
    for (const row of toRowObjects(personJson.GENDER_DATA)) {
      const gid = Number(getField(row, 'CONCEPT_ID', 'concept_id'));
      const gname = String(getField(row, 'CONCEPT_NAME', 'concept_name') ?? '').trim();
      const cnt = parseNonNegativeCount(getField(row, 'COUNT_VALUE', 'count_value'));
      if (cnt === null) continue;
      if (gid === 8532 || /^female$/i.test(gname)) femaleCount = cnt;
      if (gid === 8507 || /^male$/i.test(gname)) maleCount = cnt;
    }
  }

  const obsJson = rel.jsons.get('observationperiod.json')
    ?? rel.jsons.get('observation_period.json')
    ?? rel.jsons.get('observation-period.json');
  if (obsJson) {
    const statRows = toRowObjects(obsJson.OBSERVATION_LENGTH_STATS);
    for (const row of statRows) {
      const rawMed = getField(row, 'MEDIAN_VALUE', 'median_value', 'P50_VALUE', 'p50_value');
      if (rawMed !== undefined && rawMed !== null) {
        const m = Number(rawMed);
        if (Number.isFinite(m)) {
          medianObsDays = m;
          break;
        }
      }
    }
    const histData = obsJson.OBSERVATION_LENGTH_HISTOGRAM?.DATA ?? obsJson.OBSERVATION_LENGTH_DATA;
    if (medianObsDays === null && histData) {
      const histRows = toRowObjects(histData);
      const stat0 = statRows[0] ?? {};
      const stepRaw = asArray(obsJson.OBSERVATION_LENGTH_HISTOGRAM?.INTERVAL_SIZE)[0]
        ?? getField(stat0, 'INTERVAL_SIZE', 'interval_size')
        ?? 30;
      const minRaw = asArray(obsJson.OBSERVATION_LENGTH_HISTOGRAM?.MIN)[0]
        ?? getField(stat0, 'MIN_VALUE', 'min_value')
        ?? 0;
      const step = Number(stepRaw) || 30;
      const minVal = Number.isFinite(Number(minRaw)) ? Number(minRaw) : 0;
      const pairs = histRows
        .map(row => ({
          val: minVal + (Number(getField(row, 'INTERVAL_INDEX', 'interval_index')) + 0.5) * step,
          c: Number(getField(row, 'COUNT_VALUE', 'count_value')) || 0,
        }))
        .filter(p => Number.isFinite(p.val) && p.c > 0);
      pairs.sort((a, b) => a.val - b.val);
      const tot = pairs.reduce((a, p) => a + p.c, 0);
      if (tot > 0) {
        let cum = 0;
        for (const p of pairs) {
          cum += p.c;
          if (cum >= tot / 2) {
            medianObsDays = p.val;
            break;
          }
        }
      }
    }
    if (medianObsDays === null && obsJson.CUMULATIVE_DURATION) {
      const cumRows = toRowObjects(obsJson.CUMULATIVE_DURATION)
        .map(row => ({
          days: Number(getField(row, 'X_LENGTH_OF_OBSERVATION', 'x_length_of_observation')),
          pct: Number(getField(row, 'Y_PERCENT_PERSONS', 'y_percent_persons')),
        }))
        .filter(r => Number.isFinite(r.days) && Number.isFinite(r.pct))
        .sort((a, b) => a.days - b.days);
      if (cumRows.length) {
        const maxPct = Math.max(...cumRows.map(r => r.pct));
        const half = maxPct > 1.5 ? 50 : 0.5;
        const hit = cumRows.find(r => r.pct <= half);
        if (hit) medianObsDays = hit.days;
      }
    }
  }

  const ddJson = rel.jsons.get('datadensity.json') ?? rel.jsons.get('data_density.json');
  if (ddJson?.TOTAL_RECORDS) {
    for (const row of toRowObjects(ddJson.TOTAL_RECORDS)) {
      const dom = normalizeAresDomainLabel(getField(row, 'SERIES_NAME', 'series_name'));
      const v = parseNonNegativeCount(getField(row, 'Y_RECORD_COUNT', 'y_record_count'));
      if (!dom || v === null) continue;
      domainRecords.set(dom, (domainRecords.get(dom) ?? 0) + v);
    }
  }

  // AresIndexer records-by-domain.csv / datadensity-total.csv (fills domains not supplied by datadensity.json)
  const rbd = rel.tables.get('records-by-domain')
    ?? rel.tables.get('records_by_domain')
    ?? rel.tables.get('datadensity-total')
    ?? rel.tables.get('datadensity_total');
  if (rbd?.rows?.length) {
    const cols = rbd.columns.map(c => c.toLowerCase());
    const idxDom = ['domain', 'domain_id', 'cdm_table_name', 'series_name'].map(n => cols.indexOf(n)).find(i => i >= 0) ?? -1;
    const idxCnt = ['count_records', 'records', 'record_count', 'y_record_count', 'count_value', 'count'].map(n => cols.indexOf(n)).find(i => i >= 0) ?? -1;
    if (idxDom >= 0 && idxCnt >= 0) {
      const rbdRecords = new Map();
      for (const row of rbd.rows) {
        const dom = normalizeAresDomainLabel(row[idxDom]);
        const v = parseNonNegativeCount(row[idxCnt]);
        if (!dom || v === null) continue;
        rbdRecords.set(dom, (rbdRecords.get(dom) ?? 0) + v);
      }
      for (const [dom, v] of rbdRecords.entries()) {
        if (!domainRecords.has(dom)) domainRecords.set(dom, v);
      }
    }
  }

  for (const [domKey, jsonName] of [
    ['Condition', 'condition_treemap.json'],
    ['Drug', 'drug_treemap.json'],
    ['Procedure', 'procedure_treemap.json'],
    ['Measurement', 'measurement_treemap.json'],
  ]) {
    const tm = rel.jsons.get(jsonName);
    if (!tm) continue;
    for (const row of toRowObjects(tm)) {
      const cid = String(getField(row, 'CONCEPT_ID', 'concept_id') ?? '').trim();
      const pCount = Number(getField(row, 'NUM_PERSONS', 'num_persons'));
      const pct = Number(getField(row, 'PERCENT_PERSONS', 'percent_persons'));
      const pathStr = String(getField(row, 'CONCEPT_PATH', 'concept_path', 'CONCEPT_NAME', 'concept_name') ?? '');
      const label = pathStr.split('||').pop() || `Concept ${cid}`;
      if (cid && Number.isFinite(pCount) && pCount > 0) {
        conceptPrevalence.set(`${domKey}:${cid}`, {
          domain: domKey,
          conceptId: cid,
          name: label,
          persons: pCount,
          pct: persons > 0
            ? (pCount / persons) * 100
            : (Number.isFinite(pct) ? (pct <= 1 ? pct * 100 : pct) : null),
        });
      }
    }
  }

  // AresIndexer domain-summary-*.csv tables
  for (const [tblKey, tbl] of rel.tables.entries()) {
    const match = tblKey.match(/^domain[-_]summary[-_](.+)$/i);
    if (!match || !tbl?.rows?.length) continue;
    const domKey = normalizeAresDomainLabel(match[1]);
    const cols = tbl.columns.map(c => c.toLowerCase());
    const idxCid = cols.indexOf('concept_id');
    const idxName = ['concept_name', 'concept_path'].map(n => cols.indexOf(n)).find(i => i >= 0) ?? -1;
    const idxPersons = ['num_persons', 'person_count', 'persons', 'count_value'].map(n => cols.indexOf(n)).find(i => i >= 0) ?? -1;
    const idxPct = ['percent_persons', 'prevalence', 'pct_persons'].map(n => cols.indexOf(n)).find(i => i >= 0) ?? -1;
    if (idxCid < 0 || idxPersons < 0) continue;
    for (const row of tbl.rows) {
      const cid = String(row[idxCid] ?? '').trim();
      const pCount = Number(String(row[idxPersons] ?? '').replace(/,/g, ''));
      if (!cid || !Number.isFinite(pCount) || pCount <= 0) continue;
      const rawLabel = idxName >= 0 ? String(row[idxName] ?? '').trim() : '';
      const label = rawLabel ? rawLabel.split('||').pop() : `Concept ${cid}`;
      const rawPct = idxPct >= 0 ? Number(String(row[idxPct] ?? '').replace(/,/g, '')) : Number.NaN;
      const pct = persons > 0
        ? (pCount / persons) * 100
        : (Number.isFinite(rawPct) ? (rawPct <= 1 ? rawPct * 100 : rawPct) : null);
      if (!conceptPrevalence.has(`${domKey}:${cid}`)) {
        conceptPrevalence.set(`${domKey}:${cid}`, {
          domain: domKey,
          conceptId: cid,
          name: label,
          persons: pCount,
          pct,
        });
      }
    }
  }

  // 2. Parse Achilles CSVs (achilles_results.csv / achilles_results_dist.csv)
  const achRes = rel.tables.get('achilles_results');
  if (achRes?.rows?.length) {
    const cols = achRes.columns.map(c => c.toLowerCase());
    const idxAid = cols.indexOf('analysis_id');
    const idxS1 = cols.indexOf('stratum_1');
    const idxSName = cols.indexOf('stratum_name');
    const idxCnt = cols.indexOf('count_value');
    const idxVal = cols.indexOf('value'); // from omop-core achilles export
    const idxMetric = cols.indexOf('metric');
    const idxDomain = cols.indexOf('domain');

    const achDomainRecords = new Map();
    if (idxAid >= 0 && idxCnt >= 0) {
      for (const row of achRes.rows) {
        const aid = Number(row[idxAid]);
        const s1 = String(row[idxS1] ?? '').trim();
        const sName = idxSName >= 0 ? String(row[idxSName] ?? '').trim() : '';
        const cnt = parseNonNegativeCount(row[idxCnt]);
        if (!Number.isFinite(aid) || cnt === null) continue;
        if (aid === 1) persons = cnt;
        else if (aid === 2 && s1 === '8532') femaleCount = cnt;
        else if (aid === 2 && s1 === '8507') maleCount = cnt;
        else if (aid === 201) achDomainRecords.set('Visit', (achDomainRecords.get('Visit') ?? 0) + cnt);
        else if (aid === 401) achDomainRecords.set('Condition', (achDomainRecords.get('Condition') ?? 0) + cnt);
        else if (aid === 601) achDomainRecords.set('Procedure', (achDomainRecords.get('Procedure') ?? 0) + cnt);
        else if (aid === 701) achDomainRecords.set('Drug', (achDomainRecords.get('Drug') ?? 0) + cnt);
        else if (aid === 1801) achDomainRecords.set('Measurement', (achDomainRecords.get('Measurement') ?? 0) + cnt);
        else if (aid === 400 || aid === 700 || aid === 600 || aid === 1800) {
          const dom = aid === 400 ? 'Condition' : (aid === 700 ? 'Drug' : (aid === 600 ? 'Procedure' : 'Measurement'));
          conceptPrevalence.set(`${dom}:${s1}`, {
            domain: dom,
            conceptId: s1,
            name: sName && sName !== s1 ? sName : `Concept ${s1}`,
            persons: cnt,
            pct: null,
          });
        }
      }
    } else if (idxMetric >= 0 && idxVal >= 0) {
      // Parsed from SciGet Achilles Explorer transfer CSV (analysis_id, domain, metric, stratum, value, ...)
      const idxStratum = cols.indexOf('stratum');
      for (const row of achRes.rows) {
        const aid = Number(row[idxAid]);
        const metric = String(row[idxMetric] ?? '').toLowerCase();
        const dom = idxDomain >= 0 ? normalizeAresDomainLabel(row[idxDomain]) : '';
        const stratum = idxStratum >= 0 ? String(row[idxStratum] ?? '') : '';
        const val = parseNonNegativeCount(row[idxVal]);
        if (val === null) continue;
        if (aid === 1 || metric.includes('total persons')) persons = val;
        else if (aid === 2 && /female|8532/i.test(stratum)) femaleCount = val;
        else if (aid === 2 && /male|8507/i.test(stratum)) maleCount = val;
        else if (aid === 105 && /median/i.test(stratum)) medianObsDays = val;
        else if (aid === 400 || aid === 700 || aid === 600 || aid === 1800) {
          const domKey = aid === 400 ? 'Condition' : (aid === 700 ? 'Drug' : (aid === 600 ? 'Procedure' : 'Measurement'));
          const idMatch = stratum.match(/^(\d+)\s*[-·:]/);
          const cid = idMatch ? idMatch[1] : stratum;
          conceptPrevalence.set(`${domKey}:${cid}`, {
            domain: domKey,
            conceptId: cid,
            name: stratum,
            persons: val,
            pct: null,
          });
        } else if (dom && /record/i.test(metric)) {
          achDomainRecords.set(dom, (achDomainRecords.get(dom) ?? 0) + val);
        }
      }
    }
    for (const [dom, v] of achDomainRecords.entries()) {
      if (!domainRecords.has(dom)) domainRecords.set(dom, v);
    }
  }

  const achDist = rel.tables.get('achilles_results_dist');
  if (achDist?.rows?.length && medianObsDays === null) {
    const cols = achDist.columns.map(c => c.toLowerCase());
    const idxAid = cols.indexOf('analysis_id');
    const idxMed = cols.indexOf('median_value');
    if (idxAid >= 0 && idxMed >= 0) {
      for (const row of achDist.rows) {
        if (Number(row[idxAid]) === 105) {
          const m = Number(row[idxMed]);
          if (Number.isFinite(m)) medianObsDays = m;
        }
      }
    }
  }

  // Recompute concept pct from final known persons count so percent-vs-proportion heuristics
  // are never used when any source (person.json or Achilles analysis 1) supplies the denominator.
  if (persons > 0) {
    for (const c of conceptPrevalence.values()) {
      if (Number.isFinite(c.persons) && c.persons > 0) {
        c.pct = (c.persons / persons) * 100;
      }
    }
  }

  // 3. Parse OHDSI DQD JSON (any *.json with CheckResults or array of checks)
  let dqd = null;
  for (const [jName, jData] of rel.jsons.entries()) {
    if (!/dqd|dq[-_]?result|quality|results_/i.test(jName) && !Array.isArray(jData?.CheckResults)) continue;
    const list = Array.isArray(jData?.CheckResults) ? jData.CheckResults : (Array.isArray(jData) ? jData : null);
    if (!list?.length) continue;
    const meta0 = Array.isArray(jData?.Metadata) ? jData.Metadata[0] : null;
    if (meta0) {
      if (meta0.CDM_SOURCE_NAME && cdmName === rel.id) cdmName = String(meta0.CDM_SOURCE_NAME);
      if (meta0.CDM_VERSION && cdmVersion === '—') cdmVersion = String(meta0.CDM_VERSION).replace(/^v?/i, 'v');
      if (meta0.CDM_RELEASE_DATE && releaseDate === '—') releaseDate = formatReleaseDate(meta0.CDM_RELEASE_DATE);
    }
    let passed = 0;
    let failed = 0;
    let errors = 0;
    let na = 0;
    const byCat = { Conformance: [0, 0], Completeness: [0, 0], Plausibility: [0, 0] };
    const failedChecks = [];
    for (const item of list) {
      const isErr = Number(item.IS_ERROR ?? item.isError ?? 0) === 1;
      const isNa = Number(item.NOT_APPLICABLE ?? item.notApplicable ?? 0) === 1;
      const isFail = isDqdCheckFailed(item);
      const cat = String(item.CATEGORY ?? item.category ?? '');
      if (isErr) errors += 1;
      else if (isNa) na += 1;
      else if (isFail) {
        failed += 1;
        if (cat in byCat) byCat[cat][1] += 1;
        failedChecks.push(String(item.CHECK_NAME ?? item.CHECK_ID ?? item.checkName ?? 'unknown'));
      } else {
        passed += 1;
        if (cat in byCat) byCat[cat][0] += 1;
      }
    }
    const evaluated = passed + failed;
    dqd = {
      total: list.length,
      evaluated,
      passed,
      failed,
      errors,
      na,
      passRatePct: evaluated > 0 ? (passed / evaluated) * 100 : null,
      conformancePct: (byCat.Conformance[0] + byCat.Conformance[1]) > 0
        ? (byCat.Conformance[0] / (byCat.Conformance[0] + byCat.Conformance[1])) * 100 : null,
      completenessPct: (byCat.Completeness[0] + byCat.Completeness[1]) > 0
        ? (byCat.Completeness[0] / (byCat.Completeness[0] + byCat.Completeness[1])) * 100 : null,
      plausibilityPct: (byCat.Plausibility[0] + byCat.Plausibility[1]) > 0
        ? (byCat.Plausibility[0] / (byCat.Plausibility[0] + byCat.Plausibility[1])) * 100 : null,
      failedChecks,
    };
    break;
  }

  const totalDomainRecs = [...domainRecords.values()].reduce((a, b) => a + b, 0);
  const recordsPerPerson = (persons > 0 && domainRecords.size > 0) ? totalDomainRecs / persons : null;
  const hasAresMetrics = Boolean(
    persons !== null
    || femaleCount !== null
    || maleCount !== null
    || medianObsDays !== null
    || domainRecords.size > 0
    || conceptPrevalence.size > 0
    || dqd !== null,
  );

  return {
    releaseId: rel.id,
    cdmName,
    cdmVersion,
    releaseDate,
    vocabVersion,
    persons,
    femaleCount,
    maleCount,
    medianObsDays,
    totalDomainRecs,
    recordsPerPerson,
    domainRecords,
    conceptPrevalence,
    dqd,
    hasAresMetrics,
  };
}

/**
 * OHDSI Ares Multi-Release & Multi-Database Data Quality Explorer.
 * Compares Achilles and DataQualityDashboard outputs across multiple CDM releases or sites,
 * surfacing DQD pass-rate trajectories, data-density shifts, and concept prevalence drift
 * with small-cell suppression.
 */
export function runAresExplorer(bundle, params = {}) {
  const minCellCount = Math.max(0, Number(params.minCellCount ?? 5));
  const metricFocus = String(params.metricFocus ?? 'dqd_pass_rate');

  const rawReleases = bundle.aresReleases ?? [];
  if (!rawReleases.length) {
    throw new Error('Load a multi-release Ares ZIP archive or Achilles/DQD JSON/CSV files.');
  }

  const summaries = rawReleases.map(extractReleaseMetrics);
  const emptyReleases = summaries.filter(s => !s.hasAresMetrics).map(s => s.releaseId);
  const warnings = [];
  if (emptyReleases.length) {
    warnings.push(
      `No recognized Ares, Achilles, or DQD files found in ${emptyReleases.slice(0, 5).join(', ')}${emptyReleases.length > 5 ? ` (+${emptyReleases.length - 5} more)` : ''}. Expected AresIndexer exports (person.json, records-by-domain.csv, domain-summary-*.csv, dqd_results.json) or achilles_results.csv.`,
    );
  }
  const anyPersonsSuppressed = summaries.some(s => s.persons !== null && isSuppressedCount(s.persons, minCellCount));
  const knownPersonCounts = summaries.map(s => s.persons).filter(n => n !== null);
  const networkTotalPersons = knownPersonCounts.reduce((a, b) => a + b, 0);
  const networkPersonsDisplay = knownPersonCounts.length === 0
    ? '—'
    : (anyPersonsSuppressed ? '[suppressed]' : suppressSmallCell(networkTotalPersons, minCellCount));

  // Build release comparison table
  const releaseRows = [];
  const chartItems = [];
  let sumPassRate = 0;
  let passRateCount = 0;

  for (const s of summaries) {
    const pSup = s.persons !== null && isSuppressedCount(s.persons, minCellCount);
    const personsStr = s.persons === null ? '—' : (pSup ? '[suppressed]' : String(s.persons));

    // Female % suppressed if female, male, or total persons is small
    let femalePctStr = '—';
    if (s.persons > 0 && s.femaleCount !== null) {
      const other = s.persons - s.femaleCount;
      if (pSup || isSuppressedCount(s.femaleCount, minCellCount) || isSuppressedCount(other, minCellCount)) {
        femalePctStr = '[suppressed]';
      } else {
        femalePctStr = `${((s.femaleCount / s.persons) * 100).toFixed(1)}%`;
      }
    }

    const rppStr = s.recordsPerPerson !== null
      ? (pSup || isSuppressedCount(s.totalDomainRecs, minCellCount) ? '[suppressed]' : s.recordsPerPerson.toFixed(1))
      : '—';
    const medObsStr = s.medianObsDays !== null
      ? ((pSup || (s.persons === null && minCellCount > 0)) ? '[suppressed]' : `${Math.round(s.medianObsDays)} d`)
      : '—';

    const dqdPassStr = s.dqd?.passRatePct !== null && s.dqd?.passRatePct !== undefined
      ? `${s.dqd.passRatePct.toFixed(1)}%` : '—';
    const dqdFailStr = s.dqd ? `${s.dqd.failed} / ${s.dqd.evaluated}` : '—';
    const confStr = s.dqd?.conformancePct !== null && s.dqd?.conformancePct !== undefined ? `${s.dqd.conformancePct.toFixed(1)}%` : '—';
    const compStr = s.dqd?.completenessPct !== null && s.dqd?.completenessPct !== undefined ? `${s.dqd.completenessPct.toFixed(1)}%` : '—';
    const plauStr = s.dqd?.plausibilityPct !== null && s.dqd?.plausibilityPct !== undefined ? `${s.dqd.plausibilityPct.toFixed(1)}%` : '—';

    if (s.dqd?.passRatePct !== null && s.dqd?.passRatePct !== undefined) {
      sumPassRate += s.dqd.passRatePct;
      passRateCount += 1;
    }

    releaseRows.push([
      s.releaseId,
      s.cdmName,
      s.cdmVersion,
      s.releaseDate,
      personsStr,
      femalePctStr,
      medObsStr,
      rppStr,
      dqdPassStr,
      dqdFailStr,
      `${confStr} / ${compStr} / ${plauStr}`,
    ]);

    if (metricFocus === 'records_per_person') {
      if (s.recordsPerPerson !== null && !pSup && !isSuppressedCount(s.totalDomainRecs, minCellCount)) {
        chartItems.push({ label: s.releaseId, value: Number(s.recordsPerPerson.toFixed(1)) });
      }
    } else if (metricFocus === 'median_obs_days') {
      if (s.medianObsDays !== null && !pSup && !(s.persons === null && minCellCount > 0)) {
        chartItems.push({ label: s.releaseId, value: Math.round(s.medianObsDays) });
      }
    } else if (s.dqd?.passRatePct !== null && s.dqd?.passRatePct !== undefined) {
      chartItems.push({ label: s.releaseId, value: Number(s.dqd.passRatePct.toFixed(1)) });
    }
  }

  // Concept prevalence drift across releases (concepts present in >= 2 releases)
  const conceptIndex = new Map(); // key -> { domain, conceptId, name, entries: [{ releaseId, pct, persons, sup }] }
  for (const s of summaries) {
    const pSup = s.persons !== null && isSuppressedCount(s.persons, minCellCount);
    for (const [key, c] of s.conceptPrevalence.entries()) {
      if (!conceptIndex.has(key)) {
        conceptIndex.set(key, { domain: c.domain, conceptId: c.conceptId, name: c.name, entries: [] });
      }
      const rec = conceptIndex.get(key);
      if (rec.name.startsWith('Concept ') && !c.name.startsWith('Concept ')) rec.name = c.name;
      const cSup = pSup || isSuppressedCount(c.persons, minCellCount) || (s.persons > 0 && isSuppressedCount(s.persons - c.persons, minCellCount));
      rec.entries.push({ releaseId: s.releaseId, pct: cSup ? null : c.pct, sup: cSup });
    }
  }

  const driftRows = [];
  for (const rec of conceptIndex.values()) {
    if (rec.entries.length < 2) continue;
    const validPcts = rec.entries.map(e => e.pct).filter(p => p !== null);
    if (validPcts.length < 2) continue;
    const minP = Math.min(...validPcts);
    const maxP = Math.max(...validPcts);
    const spread = maxP - minP;
    driftRows.push({
      domain: rec.domain,
      conceptId: rec.conceptId,
      name: rec.name,
      releases: rec.entries.length,
      minPct: Number(minP.toFixed(1)),
      maxPct: Number(maxP.toFixed(1)),
      spreadPct: Number(spread.toFixed(1)),
    });
  }
  driftRows.sort((a, b) => b.spreadPct - a.spreadPct);

  // Recurring DQD failure hotspots across releases
  const failFreq = new Map();
  for (const s of summaries) {
    if (!s.dqd) continue;
    const uniqueFails = new Set(s.dqd.failedChecks);
    for (const chk of uniqueFails) {
      failFreq.set(chk, (failFreq.get(chk) ?? 0) + 1);
    }
  }
  const topDqdHotspots = [...failFreq.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 15)
    .map(([checkName, releasesFailed]) => ({ checkName, releasesFailed }));

  const meanPassRate = passRateCount > 0 ? `${(sumPassRate / passRateCount).toFixed(1)}%` : '—';
  const headers = [
    'release_id', 'cdm_source_name', 'cdm_version', 'release_date',
    'persons', 'female_pct', 'median_obs_days', 'records_per_person',
    'dqd_pass_rate', 'dqd_failed_checks', 'conf_comp_plau_pct',
  ];

  const driftHeaders = ['domain', 'concept_id', 'concept_name', 'releases_present', 'min_prevalence_pct', 'max_prevalence_pct', 'prevalence_spread_pp'];
  const driftCsvRows = driftRows.slice(0, 200).map(d => [
    d.domain, d.conceptId, d.name, String(d.releases), `${d.minPct}%`, `${d.maxPct}%`, `${d.spreadPct} pp`,
  ]);

  const aresReport = {
    releasesAnalyzed: summaries.length,
    networkTotalPersons: networkPersonsDisplay,
    meanDqdPassRate: meanPassRate,
    sharedConceptsTracked: driftRows.length,
    topPrevalenceDrift: driftRows.slice(0, 25),
    topDqdHotspots,
    minCellCount,
    warnings,
  };

  const chartTitle = metricFocus === 'records_per_person'
    ? 'Ares data density (records per person across releases)'
    : (metricFocus === 'median_obs_days'
      ? 'Ares median observation duration (days across releases)'
      : 'Ares DataQualityDashboard pass rate (%) across releases');
  const chartXLabel = metricFocus === 'records_per_person'
    ? 'Records / person'
    : (metricFocus === 'median_obs_days' ? 'Median days' : 'DQD pass rate (%)');

  const suppressionNote = minCellCount > 0
    ? ` Small-cell suppression (<${minCellCount}) enforced on person counts, gender shares, data density, and concept prevalences.`
    : ' Small-cell suppression disabled (minCellCount = 0).';
  const warningNote = warnings.length ? ` Warning: ${warnings.join(' ')}` : '';

  return {
    headers,
    rows: releaseRows,
    count: releaseRows.length,
    csv: toCsv(headers, releaseRows, { spreadsheetSafe: true }),
    transferCsv: toCsv(headers, releaseRows, { spreadsheetSafe: false }),
    driftCsv: toCsv(driftHeaders, driftCsvRows, { spreadsheetSafe: true }),
    aresJson: `${JSON.stringify(aresReport, null, 2)}\n`,
    stats: {
      'Releases / Databases': summaries.length,
      'Network Persons': networkPersonsDisplay,
      'Mean DQD Pass Rate': meanPassRate,
      'Shared Concepts Tracked': driftRows.length,
      'Recurring DQD Hotspots': topDqdHotspots.filter(h => h.releasesFailed >= 2).length,
      'Focus Metric': metricFocus.replace(/_/g, ' '),
    },
    details: aresReport,
    plot: chartItems.length
      ? {
          kind: 'hbar',
          title: chartTitle,
          xLabel: chartXLabel,
          items: chartItems,
        }
      : null,
    note: `Compared ${summaries.length} OMOP release/database bundle(s) in OHDSI Ares mode (mean DQD pass rate ${meanPassRate}; ${driftRows.length} shared concept(s) audited for cross-release prevalence drift).${suppressionNote}${warningNote}${summaries.length < 2 ? ' Load a ZIP with 2+ release folders to enable longitudinal/cross-site drift comparisons.' : ''}`,
  };
}
