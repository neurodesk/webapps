import { unzipSync } from 'fflate';
import { parseDelimited } from './loader.js';
import {
  isSuppressedCount,
  suppressSmallCell,
  toCsv,
} from './privacy.js';

const MAX_INPUT_BYTES = 256 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 1024;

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

const ARES_INTERNAL_SUBDIR_RE = /^(?:achilles|2_achilles_json|3_data_quality_dashboard_files|dqd|data_quality|conditions|condition_occurrences|conditioneras|condition_eras|drugs|drug_exposures|drugeras|drug_eras|measurements|observations|procedures|procedure_occurrences|visits|visit_occurrences|devices|device_exposures|specimens|person|death|observationperiod|observation_period|datadensity|data_density|reports|drilldowns|concepts|metadata)$/i;
const ARES_DRILLDOWN_SUBDIR_RE = /^(?:conditions|condition_occurrences|conditioneras|condition_eras|drugs|drug_exposures|drugeras|drug_eras|measurements|observations|procedures|procedure_occurrences|visits|visit_occurrences|devices|device_exposures|specimens|drilldowns|concepts)$/i;
const ARES_INDEX_FILE_RE = /^(?:index\.json|.*[-_]index\.json|network[-_].*\.(?:json|csv|tsv))$/i;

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
      const entries = unzipSync(new Uint8Array(ab));
      const names = Object.keys(entries).filter(k => {
        if (k.endsWith('/') || isJunkEntry(k)) return false;
        const base = stripDirPrefix(k).split('/').pop().toLowerCase();
        // Skip OHDSI Ares root/network index metadata files (e.g. data/index.json, network-*.csv) so they never spawn phantom releases
        return !ARES_INDEX_FILE_RE.test(base);
      });
      if (names.length > MAX_ZIP_ENTRIES) {
        throw new Error(`Archive contains too many entries (${names.length}; max ${MAX_ZIP_ENTRIES}).`);
      }
      const rawZipBase = name.replace(/\.zip$/i, '').trim() || `archive_${i + 1}`;
      const dupCount = (seenZipPrefixes.get(rawZipBase) ?? 0) + 1;
      seenZipPrefixes.set(rawZipBase, dupCount);
      const zipPrefix = dupCount === 1 ? rawZipBase : `${rawZipBase}_${dupCount}`;

      // M7: Derive releaseId from parent folder of achilles/dqd/domain subfolders so data/<source>/<release>/ stays distinct,
      // AchillesWeb domain subfolders (conditions/, drugs/, ...) stay inside their release, and separate ZIP uploads never collide.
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
        const isDrilldown = internalIdx >= 0 && ARES_DRILLDOWN_SUBDIR_RE.test(relParts[internalIdx]);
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
        addEntry(releaseId, clean, decoder.decode(bytes), { isDrilldown });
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

  // 1. Parse AchillesWeb JSONs (cdm_source.json, person.json, datadensity.json, observationperiod.json, *_treemap.json)
  const cdmSrcJson = rel.jsons.get('cdm_source.json');
  if (cdmSrcJson) {
    const m = cdmSrcJson.MESSAGES ?? cdmSrcJson;
    if (m.CDM_SOURCE_NAME) cdmName = String(m.CDM_SOURCE_NAME);
    if (m.CDM_VERSION) cdmVersion = String(m.CDM_VERSION).replace(/^v?/i, 'v');
    if (m.CDM_RELEASE_DATE !== undefined) releaseDate = formatReleaseDate(m.CDM_RELEASE_DATE);
    if (m.VOCABULARY_VERSION) vocabVersion = String(m.VOCABULARY_VERSION);
  }

  const personJson = rel.jsons.get('person.json');
  if (personJson) {
    const attrNames = asArray(personJson.SUMMARY?.ATTRIBUTE_NAME);
    const attrVals = asArray(personJson.SUMMARY?.ATTRIBUTE_VALUE);
    for (let i = 0; i < attrNames.length; i += 1) {
      if (/number of persons/i.test(String(attrNames[i]))) {
        const n = Number(String(attrVals[i]).replace(/,/g, ''));
        if (Number.isFinite(n)) persons = n;
      }
    }
    const gIds = asArray(personJson.GENDER_DATA?.CONCEPT_ID);
    const gCounts = asArray(personJson.GENDER_DATA?.COUNT_VALUE);
    for (let i = 0; i < gIds.length; i += 1) {
      if (Number(gIds[i]) === 8532) femaleCount = Number(gCounts[i]);
      if (Number(gIds[i]) === 8507) maleCount = Number(gCounts[i]);
    }
  }

  const obsJson = rel.jsons.get('observationperiod.json');
  if (obsJson) {
    const stats = obsJson.OBSERVATION_LENGTH_STATS;
    if (stats?.MEDIAN_VALUE !== undefined) {
      const m = Number(asArray(stats.MEDIAN_VALUE)[0]);
      if (Number.isFinite(m)) medianObsDays = m;
    } else if (obsJson.OBSERVATION_LENGTH_HISTOGRAM?.DATA) {
      const idxs = asArray(obsJson.OBSERVATION_LENGTH_HISTOGRAM.DATA.INTERVAL_INDEX).map(Number);
      const cnts = asArray(obsJson.OBSERVATION_LENGTH_HISTOGRAM.DATA.COUNT_VALUE).map(Number);
      const step = Number(obsJson.OBSERVATION_LENGTH_HISTOGRAM.INTERVAL_SIZE ?? 30);
      const pairs = idxs
        .map((ix, i) => ({ val: (ix + 0.5) * step, c: cnts[i] || 0 }))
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
  }

  const ddJson = rel.jsons.get('datadensity.json');
  if (ddJson?.TOTAL_RECORDS) {
    const names = asArray(ddJson.TOTAL_RECORDS.SERIES_NAME);
    const vals = asArray(ddJson.TOTAL_RECORDS.Y_RECORD_COUNT);
    for (let i = 0; i < names.length; i += 1) {
      const dom = String(names[i]).trim();
      const v = Number(vals[i]);
      if (!dom || !Number.isFinite(v)) continue;
      domainRecords.set(dom, (domainRecords.get(dom) ?? 0) + v);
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
    const cids = asArray(tm.CONCEPT_ID);
    const paths = asArray(tm.CONCEPT_PATH);
    const numP = asArray(tm.NUM_PERSONS);
    const pctP = asArray(tm.PERCENT_PERSONS);
    for (let i = 0; i < cids.length; i += 1) {
      const cid = String(cids[i]);
      const pCount = Number(numP[i]);
      const pct = Number(pctP[i]);
      const pathStr = String(paths[i] ?? '');
      const label = pathStr.split('||').pop() || `Concept ${cid}`;
      if (Number.isFinite(pCount) && pCount > 0) {
        conceptPrevalence.set(`${domKey}:${cid}`, {
          domain: domKey,
          conceptId: cid,
          name: label,
          persons: pCount,
          pct: Number.isFinite(pct) ? pct * 100 : (persons > 0 ? (pCount / persons) * 100 : null),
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

    if (idxAid >= 0 && idxCnt >= 0) {
      for (const row of achRes.rows) {
        const aid = Number(row[idxAid]);
        const s1 = String(row[idxS1] ?? '').trim();
        const sName = idxSName >= 0 ? String(row[idxSName] ?? '').trim() : '';
        const cnt = Number(row[idxCnt]);
        if (!Number.isFinite(aid) || !Number.isFinite(cnt)) continue;
        if (aid === 1) persons = cnt;
        else if (aid === 2 && s1 === '8532') femaleCount = cnt;
        else if (aid === 2 && s1 === '8507') maleCount = cnt;
        else if (aid === 201) domainRecords.set('Visit occurrence', (domainRecords.get('Visit occurrence') ?? 0) + cnt);
        else if (aid === 401) domainRecords.set('Condition occurrence', (domainRecords.get('Condition occurrence') ?? 0) + cnt);
        else if (aid === 601) domainRecords.set('Procedure occurrence', (domainRecords.get('Procedure occurrence') ?? 0) + cnt);
        else if (aid === 701) domainRecords.set('Drug exposure', (domainRecords.get('Drug exposure') ?? 0) + cnt);
        else if (aid === 1801) domainRecords.set('Measurement', (domainRecords.get('Measurement') ?? 0) + cnt);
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
        const dom = idxDomain >= 0 ? String(row[idxDomain] ?? '') : '';
        const stratum = idxStratum >= 0 ? String(row[idxStratum] ?? '') : '';
        const val = Number(String(row[idxVal] ?? '').replace(/,/g, ''));
        if (!Number.isFinite(val)) continue;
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
          domainRecords.set(dom, (domainRecords.get(dom) ?? 0) + val);
        }
      }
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

  // Recompute missing concept pct once persons is known
  if (persons > 0) {
    for (const c of conceptPrevalence.values()) {
      if (c.pct === null) c.pct = (c.persons / persons) * 100;
    }
  }

  // 3. Parse OHDSI DQD JSON (any *.json with CheckResults or array of checks)
  let dqd = null;
  for (const [jName, jData] of rel.jsons.entries()) {
    if (!/dqd|quality|results_/i.test(jName) && !Array.isArray(jData?.CheckResults)) continue;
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
      const isFail = Number(item.FAILED ?? item.failed ?? 0) === 1
        || item.PASSED === 0
        || item.passed === 0;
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
  const recordsPerPerson = (persons > 0 && totalDomainRecs > 0) ? totalDomainRecs / persons : null;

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
  const anyPersonsSuppressed = summaries.some(s => s.persons !== null && isSuppressedCount(s.persons, minCellCount));
  const knownPersonCounts = summaries.map(s => s.persons).filter(n => n !== null);
  const networkTotalPersons = knownPersonCounts.reduce((a, b) => a + b, 0);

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
    networkTotalPersons: anyPersonsSuppressed ? '[suppressed]' : suppressSmallCell(networkTotalPersons, minCellCount),
    meanDqdPassRate: meanPassRate,
    sharedConceptsTracked: driftRows.length,
    topPrevalenceDrift: driftRows.slice(0, 25),
    topDqdHotspots,
    minCellCount,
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
      'Network Persons': anyPersonsSuppressed ? '[suppressed]' : suppressSmallCell(networkTotalPersons, minCellCount),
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
    note: `Compared ${summaries.length} OMOP release/database bundle(s) in OHDSI Ares mode (mean DQD pass rate ${meanPassRate}; ${driftRows.length} shared concept(s) audited for cross-release prevalence drift).${suppressionNote}${summaries.length < 2 ? ' Load a ZIP with 2+ release folders to enable longitudinal/cross-site drift comparisons.' : ''}`,
  };
}
