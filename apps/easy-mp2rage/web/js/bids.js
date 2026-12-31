// BIDS indexer for MP2RAGE T1-mapping.
//
// Pure ES module (no DOM, no network); shares `normalizeAcqGroup` with
// `@neurodesk/easy-mp2rage` (`outputs.js`).
// The browser app (index.html / app.js) feeds it a flat list of
// { path, file } entries (path with forward slashes, file opaque) and gets back
// a per-subject / per-session index with role matching (UNI / INV1 / INV2 /
// B1SOURCE), a B1 processing "kind", BIDS-compliance status, candidate lists for
// manual override menus, and human-readable warnings.
//
// Matching rules follow BIDS plus this dataset's real Siemens naming (a TB1TFL
// sequence exports BOTH a flip-angle "famp" map AND an "anat" anatomical
// reference, only the former is a usable B1 source).
import { normalizeAcqGroup } from '../vendor/easy-mp2rage/src/outputs.js';

// ---------------------------------------------------------------------------
// parseEntities
// ---------------------------------------------------------------------------

// Parse a BIDS-style path/filename into its entities.
//   path: forward-slash path, e.g.
//         "sub-01/ses-02/anat/sub-01_ses-02_acq-foo_inv-1_MP2RAGE.nii.gz"
// returns { sub, ses, datatype, suffix, ext, base, entities }
//   sub / ses : "sub-01" / "ses-02" (full token) or null
//   datatype  : "anat" | "fmap" | other folder name | null (the containing folder)
//   suffix    : "MP2RAGE" | "UNIT1" | "TB1TFL" | "TB1SRGE" | "TB1map" | "T1w" | ...
//   ext       : ".nii.gz" | ".nii" | ".json" | ...
//   base      : filename with the extension stripped (for pairing sidecars to images)
//   entities  : { acq, run, inv, part, ... }, values are strings, except inv
//               which is a Number when it parses (inv-1 -> 1). sub/ses are NOT
//               duplicated here (they are surfaced as top-level fields).
export function parseEntities(path) {
  const p = path == null ? '' : String(path);
  const segs = p.split('/').filter((s) => s.length);
  const filename = segs.length ? segs[segs.length - 1] : p;
  const parent = segs.length >= 2 ? segs[segs.length - 2] : null;

  // Extension: treat ".nii.gz" as one unit; otherwise the final ".xxx".
  let ext = '';
  let base = filename;
  const lower = filename.toLowerCase();
  if (lower.endsWith('.nii.gz')) {
    ext = filename.slice(-7);
    base = filename.slice(0, -7);
  } else {
    const dot = filename.lastIndexOf('.');
    if (dot > 0) {
      ext = filename.slice(dot);
      base = filename.slice(0, dot);
    }
  }

  // Datatype = the folder that contains the file, unless that folder is the
  // sub-/ses- level (i.e. the file sits directly under a subject/session dir).
  let datatype = null;
  if (parent && !/^sub-/i.test(parent) && !/^ses-/i.test(parent)) datatype = parent;

  // Entity tokens: KEY-VALUE joined by "_", ending in a bare suffix.
  const entities = {};
  let sub = null;
  let ses = null;
  let suffix = null;
  for (const tok of base.split('_')) {
    if (!tok) continue;
    const dash = tok.indexOf('-');
    if (dash > 0) {
      const key = tok.slice(0, dash);
      const val = tok.slice(dash + 1);
      if (key === 'sub') sub = tok;
      else if (key === 'ses') ses = tok;
      else if (key === 'inv') {
        const num = Number(val);
        entities.inv = val !== '' && Number.isFinite(num) ? num : val;
      } else {
        entities[key] = val;
      }
    } else {
      // A bare token is the suffix; keep the last one (BIDS suffix is terminal).
      suffix = tok;
    }
  }

  // Fall back to the folder tree if the filename omitted sub/ses.
  if (!sub) {
    const m = p.match(/(?:^|\/)(sub-[^/_]+)/i);
    if (m) sub = m[1];
  }
  if (!ses) {
    const m = p.match(/(?:^|\/)(ses-[^/_]+)/i);
    if (m) ses = m[1];
  }

  return { sub, ses, datatype, suffix, ext, base, entities };
}

// ---------------------------------------------------------------------------
// indexBids
// ---------------------------------------------------------------------------

const NULL_SES = '\x00__none__';

const acqOf = (f) => (f.entities && f.entities.acq != null ? String(f.entities.acq) : '');
const baseName = (p) => String(p).split('/').pop();
const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

function isDenoisedUni(f) {
  const tags = [acqOf(f), f.entities?.desc, f.entities?.proc]
    .filter((v) => v != null && String(v).length > 0)
    .join(' ');
  return /uniden|denois/i.test(tags);
}

// Path from its sub-XX folder on, or null for a file under derivatives/ or sourcedata/.
// The first folder is the one that was picked, so it may have any name.
export function bidsPath(rel) {
  const segs = String(rel).replace(/\\/g, '/').split('/');
  const si = segs.findIndex((s) => /^sub-[A-Za-z0-9]+$/.test(s));
  if (segs.slice(1, si < 0 ? -1 : si).some((s) => /^(derivatives|sourcedata)$/i.test(s))) return null;
  return segs.slice(Math.max(si, 0)).join('/');
}

function groupInfo(entities) {
  const acqRaw = normalizeAcqGroup(entities?.acq);
  const runRaw = entities?.run != null ? String(entities.run).trim() : '';
  const acq = acqRaw.toLowerCase();
  const run = runRaw.toLowerCase();
  const key = acq || run ? `${acq}\x00${run}` : '';
  const label = [acqRaw ? `acq-${acqRaw}` : '', runRaw ? `run-${runRaw}` : ''].filter(Boolean).join('_') || null;
  return { acq, run, acqRaw, runRaw, key, label };
}

const sameGroup = (a, b) => groupInfo(a.entities).key === groupInfo(b.entities).key;

// Match all distinguishing BIDS entities except `inv` (so e.g. part-mag never pairs with part-phase,
// and different echoes, reconstructions or directions stay distinct).
function sameNonInvEntities(a, b) {
  if (!sameGroup(a, b)) return false;
  const ea = a.entities || {};
  const eb = b.entities || {};
  const keys = new Set([...Object.keys(ea), ...Object.keys(eb)]);
  for (const k of keys) {
    if (k === 'inv' || k === 'acq' || k === 'run') continue;
    const va = ea[k] == null ? '' : String(ea[k]).toLowerCase();
    const vb = eb[k] == null ? '' : String(eb[k]).toLowerCase();
    if (va !== vb) return false;
  }
  return true;
}

const isNonMagnitudePart = (f) => {
  const part = f.entities?.part;
  return part != null && String(part).trim() !== '' && !/^mag$/i.test(String(part).trim());
};

function structuralRoleOf(f) {
  if (f.datatype !== 'anat') return null;
  if (f.suffix === 'MP2RAGE' && f.entities.inv === 1) return 'INV1';
  if (f.suffix === 'MP2RAGE' && f.entities.inv === 2) return 'INV2';
  if (f.suffix === 'UNIT1') return 'UNI';
  if (f.suffix === 'T1w' && /uni|unit1|uniden|mp2rage/i.test(acqOf(f))) return 'UNI';
  return null;
}

// Partition a (subject, session) bucket into separate (acq, run) groups when it
// contains multiple distinct MP2RAGE acquisitions or runs so UNI, INV1, INV2, B1
// and JSON sidecars never leak across acquisitions.
function partitionAcquisitionGroups(bucket) {
  const groupRoles = new Map(); // key -> { info, roles: Set<string>, images: [] }
  for (const f of bucket.images) {
    const role = structuralRoleOf(f);
    if (!role) continue;
    const info = groupInfo(f.entities);
    let entry = groupRoles.get(info.key);
    if (!entry) {
      entry = { info, roles: new Set(), images: [] };
      groupRoles.set(info.key, entry);
    }
    entry.roles.add(role);
    entry.images.push(f);
  }

  // A group holding only denoised UNI copies (uniden / denoised) must not form its own entry.
  const isDenoisedOnlyGroup = (entry) =>
    entry.roles.size === 1 && entry.roles.has('UNI') && entry.images.every(isDenoisedUni);

  const namedGroups = [...groupRoles.entries()]
    .filter(([key, entry]) => key !== '' && !isDenoisedOnlyGroup(entry))
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const ungrouped = groupRoles.get('') || null;

  // Shared ungrouped INV images (e.g. run-01_UNIT1 + run-02_UNIT1 with one ungrouped INV pair)
  // belong to the session as a whole and must not be split into orphaned entries.
  const hasSharedUngroupedInvs = Boolean(
    ungrouped
    && (ungrouped.roles.has('INV1') || ungrouped.roles.has('INV2'))
    && namedGroups.some(([, g]) => !g.roles.has('INV1') && !g.roles.has('INV2')),
  );

  const substantiveNamed = namedGroups.filter(
    ([, g]) => g.roles.has('UNI') || g.roles.has('INV1') || g.roles.size >= 2,
  );
  const shouldSplit =
    !hasSharedUngroupedInvs
    && (
      (namedGroups.length >= 2 && (!ungrouped || substantiveNamed.length >= 2))
      || (Boolean(ungrouped?.roles.has('UNI')) && substantiveNamed.some(([, g]) => g.roles.has('UNI')))
    );

  if (!shouldSplit) {
    return [{ id: bucket.id, group: null, images: bucket.images, sidecars: bucket.sidecars }];
  }

  const groups = [];
  if (ungrouped) groups.push({ key: '', info: ungrouped.info });
  for (const [key, entry] of namedGroups) groups.push({ key, info: entry.info });

  const structuralAcqs = new Set(groups.map((g) => g.info.acq).filter(Boolean));
  // An fmap without a run entity whose acq does not name one of the MP2RAGE groups is
  // session-level and shared across all groups (e.g. acq-siemens_TB1map, acq-famp_TB1TFL).
  const isSharedSessionFmap = (f) => {
    const info = groupInfo(f.entities);
    if (info.run) return false;
    if (!info.acq) return true;
    return !structuralAcqs.has(info.acq);
  };
  const fmapMatchesGroup = (f, g) => {
    const info = groupInfo(f.entities);
    if (info.key === g.key) return true;
    if (g.info.run && info.run === g.info.run && (!info.acq || !structuralAcqs.has(info.acq))) {
      return true;
    }
    return false;
  };

  return groups.map((g) => {
    const groupAnat = bucket.images
      .filter((f) => f.datatype === 'anat' && groupInfo(f.entities).key === g.key)
      .map((f) => ({ ...f, role: null }));
    const groupSpecificFmap = bucket.images
      .filter((f) => f.datatype === 'fmap' && fmapMatchesGroup(f, g))
      .map((f) => ({ ...f, role: null }));
    const sharedFmap = groupSpecificFmap.length
      ? []
      : bucket.images
        .filter((f) => f.datatype === 'fmap' && isSharedSessionFmap(f))
        .map((f) => ({ ...f, role: null }));
    const images = [...groupAnat, ...groupSpecificFmap, ...sharedFmap];
    const imageBases = new Set(images.map((f) => parseEntities(f.path).base));

    const sidecars = bucket.sidecars.filter((sc) => {
      if (imageBases.has(sc.base)) return true;
      const scInfo = groupInfo(sc.entities);
      if (!scInfo.acq && !scInfo.run) {
        return sc.datatype !== 'fmap';
      }
      return scInfo.key === g.key;
    });

    return {
      id: bucket.id,
      group: g.info.label,
      images,
      sidecars,
    };
  });
}

// Build the subject/session index with role matching + compliance.
//   entries: Array<{ path: string, file: any }>   (file passed through unchanged)
export function indexBids(entries) {
  const list = Array.isArray(entries) ? entries : [];

  // Group image / sidecar files by (subject, session).
  const subMap = new Map(); // subId -> Map(sesKey -> { id, images:[], sidecars:[] })
  const shared = []; // sidecars at the dataset's top level, inherited by every session
  for (const entry of list) {
    if (!entry || entry.path == null) continue;
    const meta = parseEntities(entry.path);
    const extL = meta.ext.toLowerCase();
    if (!meta.sub) {
      if (
        extL === '.json'
        && /^(mp2rage|unit1|t1w|tb1\w+)$/i.test(meta.suffix)
        && String(entry.path).split('/').length <= 2
      )
        shared.push({ ...meta, path: entry.path, file: entry.file });
      continue; // not subject-scoped data
    }

    const isImage =
      (meta.datatype === 'anat' || meta.datatype === 'fmap') &&
      (extL === '.nii' || extL === '.nii.gz');
    const isSidecar = extL === '.json';
    if (!isImage && !isSidecar) continue;

    const sesId = meta.ses || null;
    const sesKey = sesId === null ? NULL_SES : sesId;
    if (!subMap.has(meta.sub)) subMap.set(meta.sub, new Map());
    const sesMap = subMap.get(meta.sub);
    if (!sesMap.has(sesKey)) sesMap.set(sesKey, { id: sesId, images: [], sidecars: [] });
    const bucket = sesMap.get(sesKey);

    if (isImage) {
      bucket.images.push({
        path: entry.path,
        file: entry.file,
        datatype: meta.datatype,
        suffix: meta.suffix,
        entities: meta.entities,
        role: null,
      });
    } else {
      bucket.sidecars.push({
        path: entry.path,
        file: entry.file,
        base: meta.base,
        datatype: meta.datatype,
        suffix: meta.suffix,
        entities: meta.entities,
      });
    }
  }

  const subjects = [];
  let nSessions = 0;
  for (const subId of [...subMap.keys()].sort()) {
    const sesMap = subMap.get(subId);
    // Sidecars beside the ses-XX folders belong to all of them.
    const top = sesMap.get(NULL_SES);
    const inherited = [...shared];
    if (top && !top.images.length && sesMap.size > 1) {
      inherited.push(...top.sidecars);
      sesMap.delete(NULL_SES);
    }
    const sessions = [...sesMap.values()].sort((a, b) =>
      (a.id || '') < (b.id || '') ? -1 : (a.id || '') > (b.id || '') ? 1 : 0
    );
    const outSessions = [];
    for (const s of sessions) {
      s.sidecars = [...inherited, ...s.sidecars.sort(byPath)]; // the nearest last, its values win
      for (const part of partitionAcquisitionGroups(s)) {
        outSessions.push(buildSession(subId, part));
      }
    }
    nSessions += outSessions.length;
    subjects.push({ id: subId, sessions: outSessions });
  }

  return { subjects, nSubjects: subjects.length, nSessions };
}

// Match roles for one (subject, session[, acq/run group]) bucket and assemble its record.
function buildSession(subId, bucket) {
  const files = bucket.images.slice().sort(byPath);
  const sidecars = bucket.sidecars;
  const prefix = [subId, bucket.id, bucket.group].filter(Boolean).join('/');
  const warnings = [];

  // ---- candidate pools -----------------------------------------------------
  const inv1 = files.filter((f) => f.datatype === 'anat' && f.suffix === 'MP2RAGE' && f.entities.inv === 1);
  const inv2 = files.filter((f) => f.datatype === 'anat' && f.suffix === 'MP2RAGE' && f.entities.inv === 2);

  const uniPrimary = files.filter((f) => f.datatype === 'anat' && f.suffix === 'UNIT1');
  const uniFallback = files.filter(
    (f) => f.datatype === 'anat' && f.suffix === 'T1w' && /uni|unit1|uniden|mp2rage/i.test(acqOf(f))
  );
  const uniAll = uniPrimary.concat(uniFallback);

  // B1 source: classify every plausible fmap file. The TB1TFL "anat" export is
  // the sequence's anatomical reference and is deliberately NOT usable.
  const b1all = [];
  for (const f of files) {
    if (f.datatype !== 'fmap') continue;
    const s = f.suffix;
    if (s === 'TB1SRGE') {
      // BIDS keeps the two SA2RAGE magnitude images in two files: pair only matching magnitude images.
      if (isNonMagnitudePart(f)) {
        warnings.push(`${prefix}: ${baseName(f.path)} is a ${f.entities.part} SA2RAGE image, not a magnitude image; not used.`);
        continue;
      }
      const counterparts = (inv) =>
        files.filter((g) => g.datatype === 'fmap' && g.suffix === s && !isNonMagnitudePart(g) && g.entities.inv === inv && sameNonInvEntities(f, g));
      if (f.entities.inv === 2) {
        if (counterparts(1).length >= 1) continue;
        warnings.push(`${prefix}: ${baseName(f.path)} is one of two SA2RAGE images and the other was not found; not used.`);
        b1all.push({ f, kind: 'sa2rage', usable: false, anatRef: false });
        continue;
      }
      if (f.entities.inv === 1) {
        const seconds = counterparts(2);
        f.second = seconds.length === 1 ? seconds[0] : null;
        const usable = seconds.length === 1;
        if (seconds.length === 0) {
          warnings.push(`${prefix}: ${baseName(f.path)} is one of two SA2RAGE images and the other was not found; not used.`);
        } else if (seconds.length > 1) {
          warnings.push(`${prefix}: ${baseName(f.path)} matched ${seconds.length} second SA2RAGE images; not used automatically.`);
        }
        b1all.push({ f, kind: 'sa2rage', usable, anatRef: false });
        continue;
      }
      f.second = null;
      b1all.push({ f, kind: 'sa2rage', usable: true, anatRef: false });
    } else if (s === 'TB1map') {
      b1all.push({ f, kind: 'b1map', usable: true, anatRef: false });
    } else if (s === 'RB1COR') {
      warnings.push(`${prefix}: ${baseName(f.path)} is a receive field map, not a transmit B1 map; not used.`);
    } else if (s === 'TB1TFL') {
      if (/anat/i.test(acqOf(f))) b1all.push({ f, kind: null, usable: false, anatRef: true });
      else b1all.push({ f, kind: 'b1map', usable: true, anatRef: false }); // famp / lone / other
    }
  }
  const b1usable = b1all.filter((x) => x.usable);

  // ---- selection -----------------------------------------------------------
  const ambReason = (n, chosen) =>
    `${n} candidates matched; using ${baseName(chosen.path)}. Override manually if the wrong one was picked.`;

  // UNI: prefer non-denoised _UNIT1, then non-denoised MP2RAGE _T1w, falling back to
  // denoised copies (uniden / denoised) only when no other UNI exists.
  const uniPrimaryRaw = uniPrimary.filter((f) => !isDenoisedUni(f));
  const uniFallbackRaw = uniFallback.filter((f) => !isDenoisedUni(f));
  let uniChosen = null;
  let uniState;
  let uniReason = '';
  if (uniPrimaryRaw.length) {
    uniChosen = uniPrimaryRaw[0];
    if (uniPrimaryRaw.length > 1) {
      uniState = 'ambiguous';
      uniReason = ambReason(uniPrimaryRaw.length, uniChosen);
    } else {
      uniState = 'ok';
    }
  } else if (uniFallbackRaw.length) {
    uniChosen = uniFallbackRaw[0];
    if (uniFallbackRaw.length > 1) {
      uniState = 'ambiguous';
      uniReason = ambReason(uniFallbackRaw.length, uniChosen);
    } else {
      uniState = 'nonstandard';
      uniReason = 'UNI stored as _T1w; BIDS-preferred suffix is _UNIT1';
    }
  } else if (uniPrimary.length) {
    uniChosen = uniPrimary[0];
    if (uniPrimary.length > 1) {
      uniState = 'ambiguous';
      uniReason = ambReason(uniPrimary.length, uniChosen);
    } else {
      uniState = 'ok';
    }
  } else if (uniFallback.length) {
    uniChosen = uniFallback[0];
    if (uniFallback.length > 1) {
      uniState = 'ambiguous';
      uniReason = ambReason(uniFallback.length, uniChosen);
    } else {
      uniState = 'nonstandard';
      uniReason = 'UNI stored as _T1w; BIDS-preferred suffix is _UNIT1';
    }
  } else {
    uniState = 'missing';
    uniReason = 'no UNI image found (expected _UNIT1, or an MP2RAGE-derived _T1w)';
  }

  // INV1 / INV2: the first of the UNI's own acquisition, else the first.
  const ofUni = (arr) => (uniChosen && arr.find((f) => sameGroup(f, uniChosen))) || arr[0] || null;
  const inv1Chosen = ofUni(inv1);
  const inv2Chosen = ofUni(inv2);

  // B1SOURCE: choose first usable; the b1kind drives downstream processing.
  let b1Chosen = null;
  let b1kind = null;
  let b1State;
  let b1Reason = '';
  if (b1usable.length === 0) {
    b1State = 'missing';
    b1Reason = 'no B1 source found (expected an fmap TB1TFL / TB1SRGE / TB1map)';
  } else {
    b1Chosen = b1usable[0].f;
    b1kind = b1usable[0].kind;
    if (b1usable.length > 1) {
      b1State = 'ambiguous';
      b1Reason = ambReason(b1usable.length, b1Chosen);
    } else {
      b1State = 'ok';
    }
  }

  const invStatus = (arr, chosen, missingReason) => {
    if (!chosen) return { state: 'missing', reason: missingReason };
    if (arr.length > 1) return { state: 'ambiguous', reason: ambReason(arr.length, chosen) };
    return { state: 'ok', reason: '' };
  };
  const inv1Status = invStatus(inv1, inv1Chosen, 'no MP2RAGE inv-1 image found');
  const inv2Status = invStatus(inv2, inv2Chosen, 'no MP2RAGE inv-2 image found');

  // Tag the chosen files with their role (others stay null).
  if (uniChosen) uniChosen.role = 'UNI';
  if (inv1Chosen) inv1Chosen.role = 'INV1';
  if (inv2Chosen) inv2Chosen.role = 'INV2';
  if (b1Chosen) b1Chosen.role = 'B1SOURCE';

  const status = {
    UNI: { state: uniState, reason: uniReason },
    INV1: inv1Status,
    INV2: inv2Status,
    B1SOURCE: { state: b1State, reason: b1Reason },
  };

  // ---- warnings (human-readable, mirroring the app's existing style) --------
  if (uniState === 'missing')
    warnings.push(
      `${prefix}: no UNI found (expected _UNIT1 or MP2RAGE _T1w); assign it manually.`
    );
  else if (uniState === 'nonstandard')
    warnings.push(
      `${prefix}: using _T1w ${baseName(uniChosen.path)} as UNI (BIDS prefers _UNIT1).`
    );
  else if (uniState === 'ambiguous')
    warnings.push(
      `${prefix}: ${uniAll.length} UNI candidates found; using ${baseName(uniChosen.path)}. Override manually if wrong.`
    );

  if (inv1Status.state === 'missing')
    warnings.push(`${prefix}: no INV1 (MP2RAGE inv-1) found, needed to denoise UNI → UNI-DEN.`);
  else if (inv1Status.state === 'ambiguous')
    warnings.push(`${prefix}: ${inv1.length} INV1 candidates found; using ${baseName(inv1Chosen.path)}. Override manually if wrong.`);

  if (inv2Status.state === 'missing')
    warnings.push(`${prefix}: no INV2 (MP2RAGE inv-2) found, needed for T1 mapping and denoising.`);
  else if (inv2Status.state === 'ambiguous')
    warnings.push(`${prefix}: ${inv2.length} INV2 candidates found; using ${baseName(inv2Chosen.path)}. Override manually if wrong.`);

  if (b1State === 'missing')
    warnings.push(
      `${prefix}: no B1 source found (fmap TB1TFL / TB1SRGE / TB1map); assign it manually.`
    );
  else if (b1State === 'ambiguous')
    warnings.push(
      `${prefix}: ${b1usable.length} B1 sources found; using ${baseName(b1Chosen.path)}. Set the others aside or override.`
    );

  for (const x of b1all)
    if (x.anatRef)
      warnings.push(
        `${prefix}: ${baseName(x.f.path)} is the TB1TFL anatomical reference, not the B1 map; not used.`
      );

  // ---- assemble ------------------------------------------------------------
  return {
    id: bucket.id,
    group: bucket.group ?? null,
    roles: {
      UNI: uniChosen,
      INV1: inv1Chosen,
      INV2: inv2Chosen,
      B1SOURCE: b1Chosen,
    },
    b1kind,
    candidates: {
      UNI: uniAll,
      INV1: inv1,
      INV2: inv2,
      B1SOURCE: b1all.map((x) => x.f),
    },
    files,
    sidecars,
    status,
    runnable: {
      t1: !!(uniChosen && inv2Chosen && b1Chosen),
      denoise: !!(uniChosen && inv1Chosen && inv2Chosen),
      b1only: !!(uniChosen && inv2Chosen && b1Chosen && b1kind === 'sa2rage'),
    },
    warnings,
  };
}
