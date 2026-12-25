const PLAIN_NUMBER_RE = /^\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?\s*$/;
const DECIMAL_COMMA_RE = /^\s*[+-]?\d+,\d+(?:[eE][+-]?\d+)?\s*$/;
const MISSING_TOKEN_RE = /^(?:|na|n\/a|nan|null|none|\.|—|-)$/i;

const SEPARATOR_NAMES = {
  ",": "comma",
  "\t": "tab",
  ";": "semicolon",
};

// Numeric CSV cells round-trip at full precision. Do not interpret non-numeric labels as formulas.
function cell(value, protect) {
  if (value == null || (typeof value === "number" && !Number.isFinite(value))) {
    return "";
  }
  const formulaStart = typeof value === "string" && /^\s*[=+@-]/.test(value) && !PLAIN_NUMBER_RE.test(value);
  const text = protect && formulaStart ? "'" + value : String(value);
  return /[",\n\r]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

export function table(title, columns, rows) {
  return { title, columns, rows };
}

export function csv(result, { protect = true } = {}) {
  return [result.columns, ...result.rows].map((row) => row.map((value) => cell(value, protect)).join(",")).join("\n") + "\n";
}

// Only the in-browser transfer uses the original labels. Downloads keep spreadsheet protection.
export function withTableHandoff(result) {
  const { table, file } = result;
  if (!table) return result;
  const count = table.rows.length;
  return {
    ...result,
    canOpenIn(path) {
      if (!count) return false;
      if (path === "cohort-explorer") return file.size <= 16000000;
      if (path === "histogram" && count < 2) return false;
      return (
        file.size <= 16 * 1024 * 1024 &&
        count <= 100000 &&
        table.columns.length <= 256 &&
        count * table.columns.length <= 1000000
      );
    },
    get handoffFile() {
      return new File([csv(table, { protect: false })], file.name, { type: file.type });
    },
  };
}

export function detectSeparator(headerLine) {
  let quoted = false;
  let tabs = 0;
  let commas = 0;
  let semicolons = 0;
  for (let i = 0; i < headerLine.length; i++) {
    const c = headerLine[i];
    if (c === '"') {
      if (quoted && headerLine[i + 1] === '"') {
        i++;
      } else {
        quoted = !quoted;
      }
    } else if (!quoted) {
      if (c === "\t") tabs++;
      else if (c === ",") commas++;
      else if (c === ";") semicolons++;
    }
  }
  if (tabs > 0 && tabs >= commas && tabs >= semicolons) return "\t";
  if (semicolons > 0 && semicolons > commas) return ";";
  return ",";
}

function normalizeDecimalCommaColumns(columns, rows) {
  for (let c = 0; c < columns.length; c++) {
    let sawDecimalComma = false;
    let allCompatible = true;
    for (const values of rows) {
      const raw = values[c];
      if (MISSING_TOKEN_RE.test(raw)) continue;
      if (DECIMAL_COMMA_RE.test(raw)) {
        sawDecimalComma = true;
      } else if (!PLAIN_NUMBER_RE.test(raw) || raw.includes(".")) {
        allCompatible = false;
        break;
      }
    }
    if (!sawDecimalComma || !allCompatible) continue;
    for (const values of rows) {
      if (DECIMAL_COMMA_RE.test(values[c])) {
        values[c] = values[c].replace(",", ".");
      }
    }
  }
}

export function parseTable(text) {
  text = text.replace(/^\uFEFF/, "");
  const headerLine = text.split(/\r?\n/, 1)[0] ?? "";
  const separator = detectSeparator(headerLine);
  const sepName = SEPARATOR_NAMES[separator] ?? separator;
  let quoted = false;
  let ended = false;
  let field = "";
  let row = [];
  const rows = [];
  for (let i = 0; i <= text.length; ++i) {
    const c = text[i] ?? "\n";
    if (quoted) {
      if (c !== '"') {
        field += c;
      } else if (text[i + 1] === '"') {
        ++i;
        field += '"';
      } else {
        quoted = false;
        ended = true;
      }
    } else if (c === separator || c === "\n" || c === "\r") {
      row.push(field.trim());
      field = "";
      ended = false;
      if (c !== separator) {
        if (row.some(Boolean)) rows.push(row);
        row = [];
      }
    } else if (ended || (c === '"' && field)) {
      throw new Error("Invalid quoted field in the table.");
    } else if (c === '"') {
      quoted = true;
    } else {
      field += c;
    }
    if (rows.length > 200000 || row.length > 4096) {
      throw new Error("Table is too large.");
    }
  }
  if (quoted || rows.length < 2) {
    throw new Error("Expected a header and complete rows.");
  }
  const columns = rows.shift();
  // R's write.csv writes an empty first column header for row names.
  if (columns.length > 1 && columns[0] === "") {
    columns[0] = columns.includes("row") ? "row_index" : "row";
  }
  if (columns.includes("") || new Set(columns).size !== columns.length) {
    throw new Error("Column names must be unique and nonempty.");
  }
  for (let index = 0; index < rows.length; index++) {
    if (rows[index].length !== columns.length) {
      throw new Error(
        "Wrong column count on data row " +
          (index + 1) +
          " (expected " +
          columns.length +
          ", got " +
          rows[index].length +
          " with " +
          sepName +
          " delimiter)."
      );
    }
  }
  if (separator === ";") {
    normalizeDecimalCommaColumns(columns, rows);
  }
  return rows.map((values) => Object.fromEntries(columns.map((key, i) => [key, values[i]])));
}

export async function records(file, required = []) {
  if (file.size > 16000000) throw new Error("Choose a table under 16 MB.");
  const text = await file.text();
  const headerLine = text.replace(/^\uFEFF/, "").split(/\r?\n/, 1)[0] ?? "";
  const sepName = SEPARATOR_NAMES[detectSeparator(headerLine)] ?? "comma";
  const rows = parseTable(text);
  const found = Object.keys(rows[0]);
  for (const key of required) {
    if (!Object.hasOwn(rows[0], key)) {
      const preview = found.slice(0, 6).join(", ") + (found.length > 6 ? ", …" : "");
      throw new Error(
        "Missing column " +
          key +
          " in " +
          file.name +
          " (parsed with " +
          sepName +
          " delimiter; found: " +
          preview +
          ")."
      );
    }
  }
  return rows;
}

export function number(value, name) {
  if (value == null || !String(value).trim() || !Number.isFinite(Number(value))) {
    throw new Error("Missing or invalid " + name);
  }
  return Number(value);
}

export function ordered(files) {
  const byName = new Intl.Collator("en", { numeric: true });
  const sorted = [...files].sort((a, b) => byName.compare(a.name, b.name));
  if (sorted.some((f, i) => i && !byName.compare(f.name, sorted[i - 1].name))) {
    throw new Error("Give each file a unique sequence number.");
  }
  return sorted;
}

const ISO_DATE_RE = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/;
const DMY_MDY_DATE_RE = /^(\d{1,2})([-/.])(\d{1,2})\2(\d{4})$/;
const EMBEDDED_ISO_DATE_RE = /(?:^|[^0-9])(\d{4})([-_.])(\d{1,2})\2(\d{1,2})(?=$|[^0-9])/;
const EMBEDDED_DMY_DATE_RE = /(?:^|[^0-9])(\d{1,2})([-_.])(\d{1,2})\2(\d{4})(?=$|[^0-9])/;

function validCalendarTimestamp(year, month, day, hour = 0, minute = 0, second = 0) {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return null;
  const ms = Date.UTC(year, month - 1, day, hour, minute, second);
  const check = new Date(ms);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    return null;
  }
  return ms;
}

function parseIsoDate(label) {
  const m = label.trim().match(ISO_DATE_RE);
  if (!m) return null;
  return validCalendarTimestamp(
    Number(m[1]),
    Number(m[2]),
    Number(m[3]),
    m[4] ? Number(m[4]) : 0,
    m[5] ? Number(m[5]) : 0,
    m[6] ? Number(m[6]) : 0
  );
}

function parseSlashDatePair(label) {
  const m = label.trim().match(DMY_MDY_DATE_RE);
  if (!m) return null;
  const a = Number(m[1]);
  const b = Number(m[3]);
  const year = Number(m[4]);
  return {
    dmy: validCalendarTimestamp(year, b, a),
    mdy: validCalendarTimestamp(year, a, b),
  };
}

function extractNumericTemplate(label) {
  const trimmed = label.trim();
  if (/\d+[-/.]\d+[-/.]\d+/.test(trimmed)) return null;
  const numbers = [];
  const template = trimmed.toLowerCase().replace(/(?<![a-z0-9.])[-+]?(?:\d+(?:\.\d+)?)(?![a-z0-9.])/g, (match) => {
    const val = Number(match);
    if (!Number.isFinite(val)) return match;
    numbers.push(val);
    return "#";
  });
  if (!numbers.length) return null;
  return { template, numbers };
}

function compareNumberTuples(a, b) {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

export function orderVisits(labels) {
  const unique = [...labels];
  if (unique.length <= 1) {
    return { visits: unique, method: "file", warning: null };
  }
  if (unique.every((v) => PLAIN_NUMBER_RE.test(v) && Number.isFinite(Number(v)))) {
    const visits = [...unique].sort((a, b) => Number(a) - Number(b));
    return { visits, method: "numeric", warning: null };
  }
  const isoTimes = unique.map(parseIsoDate);
  if (isoTimes.every((t) => t !== null)) {
    const visits = unique
      .map((label, index) => ({ label, time: isoTimes[index], index }))
      .sort((a, b) => a.time - b.time || a.index - b.index)
      .map((item) => item.label);
    return { visits, method: "iso-date", warning: null };
  }
  const slashPairs = unique.map(parseSlashDatePair);
  if (slashPairs.every((p) => p !== null)) {
    const allDmy = slashPairs.every((p) => p.dmy !== null);
    const allMdy = slashPairs.every((p) => p.mdy !== null);
    if (allDmy && !allMdy) {
      const visits = unique
        .map((label, index) => ({ label, time: slashPairs[index].dmy, index }))
        .sort((a, b) => a.time - b.time || a.index - b.index)
        .map((item) => item.label);
      return { visits, method: "date", warning: null };
    }
    if (allMdy && !allDmy) {
      const visits = unique
        .map((label, index) => ({ label, time: slashPairs[index].mdy, index }))
        .sort((a, b) => a.time - b.time || a.index - b.index)
        .map((item) => item.label);
      return { visits, method: "date", warning: null };
    }
    if (allDmy && allMdy) {
      const dmyOrder = unique
        .map((label, index) => ({ label, time: slashPairs[index].dmy, index }))
        .sort((a, b) => a.time - b.time || a.index - b.index)
        .map((item) => item.label);
      const mdyOrder = unique
        .map((label, index) => ({ label, time: slashPairs[index].mdy, index }))
        .sort((a, b) => a.time - b.time || a.index - b.index)
        .map((item) => item.label);
      if (dmyOrder.every((label, i) => label === mdyOrder[i])) {
        return { visits: dmyOrder, method: "date", warning: null };
      }
      return {
        visits: unique,
        method: "file",
        warning: "Ambiguous date labels (DD/MM/YYYY vs MM/DD/YYYY); kept file order. Use ISO dates (YYYY-MM-DD).",
      };
    }
  }
  const templates = unique.map(extractNumericTemplate);
  if (templates.every((t) => t !== null) && new Set(templates.map((t) => t.template)).size === 1) {
    const visits = unique
      .map((label, index) => ({ label, numbers: templates[index].numbers, index }))
      .sort((a, b) => compareNumberTuples(a.numbers, b.numbers) || a.index - b.index)
      .map((item) => item.label);
    return { visits, method: "template", warning: null };
  }
  return { visits: unique, method: "file", warning: null };
}

const PHASE_RANKS = new Map([
  ["baseline", 0],
  ["base", 0],
  ["initial", 0],
  ["init", 0],
  ["intake", 0],
  ["start", 0],
  ["screening", 0],
  ["pre", 0],
  ["pretreatment", 0],
  ["preop", 0],
  ["before", 0],
  ["t0", 0],
  ["mid", 1],
  ["midtreatment", 1],
  ["interim", 1],
  ["progress", 1],
  ["during", 1],
  ["post", 2],
  ["posttreatment", 2],
  ["postop", 2],
  ["after", 2],
  ["final", 2],
  ["end", 2],
  ["debond", 2],
  ["finish", 2],
  ["completion", 2],
  ["followup", 3],
  ["retention", 3],
  ["relapse", 3],
  ["late", 3],
]);

function stemOf(name) {
  return name.replace(/\.[^.]+$/, "");
}

function extractFilenameDate(name) {
  const stem = stemOf(name);
  const iso = stem.match(EMBEDDED_ISO_DATE_RE);
  if (iso) {
    const ts = validCalendarTimestamp(Number(iso[1]), Number(iso[3]), Number(iso[4]));
    if (ts !== null) return { dmy: ts, mdy: ts, iso: true };
  }
  const dmy = stem.match(EMBEDDED_DMY_DATE_RE);
  if (dmy) {
    const a = Number(dmy[1]);
    const b = Number(dmy[3]);
    const year = Number(dmy[4]);
    const dmyTs = validCalendarTimestamp(year, b, a);
    const mdyTs = validCalendarTimestamp(year, a, b);
    if (dmyTs !== null || mdyTs !== null) {
      return { dmy: dmyTs, mdy: mdyTs, iso: false };
    }
  }
  return null;
}

function extractPhaseRank(name) {
  const tokens = stemOf(name)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const ranks = tokens.map((token) => PHASE_RANKS.get(token)).filter((r) => r !== undefined);
  return ranks.length === 1 ? ranks[0] : null;
}

export function orderVisitFiles(files) {
  const list = [...files];
  const byName = new Intl.Collator("en", { numeric: true });
  const duplicateCheck = [...list].sort((a, b) => byName.compare(a.name, b.name));
  if (duplicateCheck.some((f, i) => i && !byName.compare(f.name, duplicateCheck[i - 1].name))) {
    throw new Error("Give each file a unique sequence number.");
  }
  if (list.length <= 1) {
    return { files: list, method: "name", warning: null };
  }
  // 1. Dates in filenames (ISO YYYY-MM-DD or day-first DD-MM-YYYY).
  const dates = list.map((f) => extractFilenameDate(f.name));
  if (dates.every((d) => d !== null)) {
    const allIso = dates.every((d) => d.iso);
    const allDmy = dates.every((d) => d.dmy !== null);
    const allMdy = dates.every((d) => d.mdy !== null);
    if (allIso) {
      const sorted = list
        .map((file, i) => ({ file, time: dates[i].dmy }))
        .sort((a, b) => a.time - b.time || byName.compare(a.file.name, b.file.name))
        .map((item) => item.file);
      return { files: sorted, method: "date", warning: null };
    }
    if (allDmy) {
      const dmySorted = list
        .map((file, i) => ({ file, time: dates[i].dmy }))
        .sort((a, b) => a.time - b.time || byName.compare(a.file.name, b.file.name))
        .map((item) => item.file);
      let warning = null;
      if (allMdy) {
        const mdySorted = list
          .map((file, i) => ({ file, time: dates[i].mdy }))
          .sort((a, b) => a.time - b.time || byName.compare(a.file.name, b.file.name))
          .map((item) => item.file);
        if (!dmySorted.every((f, i) => f === mdySorted[i])) {
          warning = "Assumed day-first (DD-MM-YYYY) dates in filenames. Use ISO dates (YYYY-MM-DD) or reorder visits.";
        }
      }
      return { files: dmySorted, method: "date", warning };
    }
    if (allMdy) {
      const mdySorted = list
        .map((file, i) => ({ file, time: dates[i].mdy }))
        .sort((a, b) => a.time - b.time || byName.compare(a.file.name, b.file.name))
        .map((item) => item.file);
      return { files: mdySorted, method: "date", warning: null };
    }
  }
  // 2. Leading numbers (e.g. 01-pretreatment, 02-posttreatment) or shared numeric template (T1/T2, visit-1/visit-12).
  const leadingNums = list.map((f) => {
    const m = stemOf(f.name).match(/^(\d+)(?:[^0-9]|$)/);
    return m ? Number(m[1]) : null;
  });
  if (leadingNums.every((n) => n !== null) && new Set(leadingNums).size === list.length) {
    const sorted = list
      .map((file, i) => ({ file, n: leadingNums[i] }))
      .sort((a, b) => a.n - b.n)
      .map((item) => item.file);
    return { files: sorted, method: "number", warning: null };
  }
  const templates = list.map((f) => extractNumericTemplate(stemOf(f.name)));
  if (templates.every((t) => t !== null) && new Set(templates.map((t) => t.template)).size === 1) {
    const sorted = list
      .map((file, i) => ({ file, numbers: templates[i].numbers }))
      .sort((a, b) => compareNumberTuples(a.numbers, b.numbers) || byName.compare(a.file.name, b.file.name))
      .map((item) => item.file);
    return { files: sorted, method: "number", warning: null };
  }
  // 3. Clinical phase tokens (before/after, pre/post, baseline/followup).
  const phases = list.map((f) => extractPhaseRank(f.name));
  if (phases.every((r) => r !== null) && new Set(phases).size === list.length) {
    const sorted = list
      .map((file, i) => ({ file, rank: phases[i] }))
      .sort((a, b) => a.rank - b.rank)
      .map((item) => item.file);
    return { files: sorted, method: "phase", warning: null };
  }
  // 4. Fallback to natural filename order.
  return { files: duplicateCheck, method: "name", warning: null };
}
