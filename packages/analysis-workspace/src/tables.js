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
  // An unquoted tab in the header line always indicates a TSV file.
  if (tabs > 0) return "\t";
  if (semicolons > 0 && semicolons > commas) return ";";
  return ",";
}

function firstUnquotedHeader(text) {
  let quoted = false;
  let start = 0;
  while (start < text.length && (text[start] === "\n" || text[start] === "\r")) start++;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      if (quoted && text[i + 1] === '"') i++;
      else quoted = !quoted;
    } else if (!quoted && (c === "\n" || c === "\r")) {
      return text.slice(start, i);
    }
  }
  return text.slice(start);
}

function preprocessCsvHeader(rawText) {
  let text = rawText.replace(/^\uFEFF/, "");
  let explicitSeparator = null;
  const sepMatch = text.match(/^sep=([;,\t])\r?\n/i);
  if (sepMatch) {
    explicitSeparator = sepMatch[1];
    text = text.slice(sepMatch[0].length);
  }
  const headerSlice = firstUnquotedHeader(text);
  const separator = explicitSeparator ?? detectSeparator(headerSlice);
  return { text, separator };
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

export function parseTable(rawText) {
  const { text, separator } = preprocessCsvHeader(rawText);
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
  const rawText = await file.text();
  const { separator } = preprocessCsvHeader(rawText);
  const sepName = SEPARATOR_NAMES[separator] ?? "comma";
  const rows = parseTable(rawText);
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

const ISO_DATETIME_RE =
  /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(Z|[+-]\d{2}:?\d{2})?)?$/i;
const YEAR_MONTH_RE = /^(\d{4})[-/.](\d{1,2})$/;
const YEAR_QUARTER_RE = /^(\d{4})[ \t]*(?:[-_/][ \t]*)?Q([1-4])$/i;
const DMY_MDY_4_RE = /^(\d{1,2})([-/.])(\d{1,2})\2(\d{4})(?:[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/;
const DMY_MDY_2_RE = /^(\d{1,2})([-/.])(\d{1,2})\2(\d{2})$/;
const MONTH_NAMES = new Map([
  ["jan", 1],
  ["january", 1],
  ["feb", 2],
  ["february", 2],
  ["mar", 3],
  ["march", 3],
  ["apr", 4],
  ["april", 4],
  ["may", 5],
  ["jun", 6],
  ["june", 6],
  ["jul", 7],
  ["july", 7],
  ["aug", 8],
  ["august", 8],
  ["sep", 9],
  ["sept", 9],
  ["september", 9],
  ["oct", 10],
  ["october", 10],
  ["nov", 11],
  ["november", 11],
  ["dec", 12],
  ["december", 12],
]);
const DAY_MONTH_YEAR_RE = /^(\d{1,2})[\s-]+([a-z]+)[\s,-]+(\d{4})$/i;
const MONTH_DAY_YEAR_RE = /^([a-z]+)[\s-]+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/i;

const EMBEDDED_ISO_DATE_RE = /(?:^|[^0-9])(\d{4})([-_.])(\d{1,2})\2(\d{1,2})(?=$|[^0-9])/;
const EMBEDDED_COMPACT_DT_RE = /(?:^|[^0-9])(\d{4})(\d{2})(\d{2})(?:[T_-](\d{2})(\d{2})(?:(\d{2}))?)?(?=$|[^0-9])/;
const EMBEDDED_DMY_4_RE = /(?:^|[^0-9])(\d{1,2})([-_.])(\d{1,2})\2(\d{4})(?=$|[^0-9])/;
const EMBEDDED_DMY_2_RE = /(?:^|[^0-9])(\d{1,2})([-_.])(\d{1,2})\2(\d{2})(?=$|[^0-9])/;

function validCalendarTimestamp(year, month, day, hour = 0, minute = 0, second = 0, ms = 0) {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return null;
  const ts = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  const check = new Date(ts);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    return null;
  }
  return ts;
}

function parseTzOffsetMs(tz) {
  if (!tz || tz.toUpperCase() === "Z") return 0;
  const sign = tz[0] === "-" ? -1 : 1;
  const digits = tz.slice(1).replace(":", "");
  const hours = Number(digits.slice(0, 2));
  const mins = Number(digits.slice(2, 4));
  if (hours > 23 || mins > 59) return null;
  return sign * (hours * 60 + mins) * 60 * 1000;
}

function parseIsoDate(label) {
  const m = label.trim().match(ISO_DATETIME_RE);
  if (!m) return null;
  const fracMs = m[7] ? Math.round(Number("0." + m[7]) * 1000) : 0;
  const base = validCalendarTimestamp(
    Number(m[1]),
    Number(m[2]),
    Number(m[3]),
    m[4] ? Number(m[4]) : 0,
    m[5] ? Number(m[5]) : 0,
    m[6] ? Number(m[6]) : 0,
    fracMs
  );
  if (base === null) return null;
  if (!m[8]) return base;
  const offset = parseTzOffsetMs(m[8]);
  return offset === null ? null : base - offset;
}

function parseNamedMonthDate(label) {
  const trimmed = label.trim();
  const dmy = trimmed.match(DAY_MONTH_YEAR_RE);
  if (dmy) {
    const month = MONTH_NAMES.get(dmy[2].toLowerCase());
    if (month) return validCalendarTimestamp(Number(dmy[3]), month, Number(dmy[1]));
  }
  const mdy = trimmed.match(MONTH_DAY_YEAR_RE);
  if (mdy) {
    const month = MONTH_NAMES.get(mdy[1].toLowerCase());
    if (month) return validCalendarTimestamp(Number(mdy[3]), month, Number(mdy[2]));
  }
  return null;
}

function expandTwoDigitYear(yy) {
  return yy >= 70 ? 1900 + yy : 2000 + yy;
}

function parseSlashDatePair(label) {
  const trimmed = label.trim();
  const m4 = trimmed.match(DMY_MDY_4_RE);
  if (m4) {
    const a = Number(m4[1]);
    const b = Number(m4[3]);
    const year = Number(m4[4]);
    const hour = m4[5] ? Number(m4[5]) : 0;
    const min = m4[6] ? Number(m4[6]) : 0;
    const sec = m4[7] ? Number(m4[7]) : 0;
    return {
      dmy: validCalendarTimestamp(year, b, a, hour, min, sec),
      mdy: validCalendarTimestamp(year, a, b, hour, min, sec),
    };
  }
  const m2 = trimmed.match(DMY_MDY_2_RE);
  if (m2) {
    const a = Number(m2[1]);
    const b = Number(m2[3]);
    const year = expandTwoDigitYear(Number(m2[4]));
    return {
      dmy: validCalendarTimestamp(year, b, a),
      mdy: validCalendarTimestamp(year, a, b),
    };
  }
  return null;
}

// Baseline/pre words that sort before timed follow-up visits.
const BASELINE_WORD_RANKS = new Map([
  ["screening", -2],
  ["screen", -2],
  ["scr", -2],
  ["bl", -1],
  ["baseline", -1],
  ["base", -1],
  ["initial", -1],
  ["init", -1],
  ["intake", -1],
  ["start", -1],
  ["pre", -1],
  ["pretreatment", -1],
  ["preop", -1],
  ["before", -1],
]);

const PHASE_RANKS = new Map([
  ["screening", -1],
  ["screen", -1],
  ["scr", -1],
  ["bl", 0],
  ["baseline", 0],
  ["base", 0],
  ["initial", 0],
  ["init", 0],
  ["intake", 0],
  ["start", 0],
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

const DURATION_UNITS_DAYS = new Map([
  ["min", 1 / 1440],
  ["mins", 1 / 1440],
  ["minute", 1 / 1440],
  ["minutes", 1 / 1440],
  ["h", 1 / 24],
  ["hr", 1 / 24],
  ["hrs", 1 / 24],
  ["hour", 1 / 24],
  ["hours", 1 / 24],
  ["d", 1],
  ["day", 1],
  ["days", 1],
  ["w", 7],
  ["wk", 7],
  ["wks", 7],
  ["week", 7],
  ["weeks", 7],
  ["m", 30.4375],
  ["mo", 30.4375],
  ["mos", 30.4375],
  ["month", 30.4375],
  ["months", 30.4375],
  ["y", 365.25],
  ["yr", 365.25],
  ["yrs", 365.25],
  ["year", 365.25],
  ["years", 365.25],
]);

function baselineWordRank(label) {
  const norm = label
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "");
  return BASELINE_WORD_RANKS.get(norm) ?? null;
}

function phaseRankForText(label) {
  const tokens = label
    .trim()
    .toLowerCase()
    .replace(/follow[\s-]+up/g, "followup")
    .replace(/pre[\s-]+(?:op|treatment)/g, (m) => m.replace(/[\s-]+/g, ""))
    .replace(/post[\s-]+(?:op|treatment)/g, (m) => m.replace(/[\s-]+/g, ""))
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const splitTokens = [];
  for (const token of tokens) {
    splitTokens.push(token);
    const alphaPrefix = token.match(/^([a-z]{2,})\d+$/);
    if (alphaPrefix) splitTokens.push(alphaPrefix[1]);
  }
  const matched = new Set();
  for (const token of splitTokens) {
    const rank = PHASE_RANKS.get(token);
    if (rank !== undefined) matched.add(rank);
  }
  return matched.size === 1 ? [...matched][0] : null;
}

function hyphensAreSeparators(labels) {
  const withDigits = labels.filter((l) => /\d/.test(l));
  if (withDigits.length < 2) return false;
  return withDigits.every((l) => /[a-z]-\d/i.test(l.trim()));
}

function hasNumericDate(text) {
  for (const sep of ["-", "/", "."]) {
    const parts = text.split(sep);
    for (let i = 0; i + 2 < parts.length; i++) {
      if (/\d$/.test(parts[i]) && /^\d+$/.test(parts[i + 1]) && /^\d/.test(parts[i + 2])) {
        return true;
      }
    }
  }
  return false;
}

function parseDurationDays(label, sepHyphen) {
  const trimmed = label.trim().toLowerCase();
  if (hasNumericDate(trimmed)) return null;
  const numUnit = trimmed.match(/^([+-]?(?:\d+(?:\.\d+)?))\s*([a-z]+)$/);
  if (numUnit) {
    const mult = DURATION_UNITS_DAYS.get(numUnit[2]);
    if (mult) return { days: Number(numUnit[1]) * mult, secondary: 0 };
  }
  const unitNum = trimmed.match(/^([a-z]+)(?:(-)|(\s+))?([+-]?(?:\d+(?:\.\d+)?))(?:\s*-\s*(\d+(?:\.\d+)?))?$/);
  if (unitNum) {
    const mult = DURATION_UNITS_DAYS.get(unitNum[1]);
    if (mult) {
      let val = Number(unitNum[4]);
      if (unitNum[2] === "-" && !sepHyphen) val = -Math.abs(val);
      const secondary = unitNum[5] ? Number(unitNum[5]) * mult : 0;
      return { days: val * mult, secondary };
    }
  }
  return null;
}

function normalizePluralWord(word) {
  if (word.length >= 4 && word.endsWith("s") && !word.endsWith("ss")) {
    return word.slice(0, -1);
  }
  return word;
}

function extractStructuredTemplate(label, sepHyphen) {
  const trimmed = label.trim();
  if (hasNumericDate(trimmed)) return null;
  const ordinal = trimmed.match(/^(\d+)(?:st|nd|rd|th)$/i);
  if (ordinal) {
    return { template: "#ord", numbers: [Number(ordinal[1])], suffix: "" };
  }
  const parts = [];
  const numbers = [];
  let suffix = "";
  const re = sepHyphen
    ? /(\d+(?:\.\d+)?)/g
    : /((?:^|(?<=[\s_/(]))[+-]?\d+(?:\.\d+)?|(?<=[a-z])-\d+(?:\.\d+)?|\d+(?:\.\d+)?)/gi;
  let lastIndex = 0;
  let match;
  while ((match = re.exec(trimmed)) !== null) {
    const rawText = trimmed.slice(lastIndex, match.index).toLowerCase();
    parts.push(rawText.replace(/[a-z]+/g, normalizePluralWord));
    numbers.push(Number(match[0]));
    parts.push("#");
    lastIndex = re.lastIndex;
  }
  if (!numbers.length) return null;
  const tail = trimmed.slice(lastIndex).toLowerCase();
  if (/^[a-z]$/.test(tail)) {
    suffix = tail;
  } else {
    parts.push(tail.replace(/[a-z]+/g, normalizePluralWord));
  }
  return { template: parts.join(""), numbers, suffix };
}

function compareNumberTuples(a, b) {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

function mergeSubjectSequences(unique, sequences) {
  const n = unique.length;
  const indexOf = new Map(unique.map((v, i) => [v, i]));
  const adj = Array.from({ length: n }, () => []);
  const seenEdge = Array.from({ length: n }, () => new Set());
  const indeg = new Int32Array(n);
  for (const seq of sequences) {
    for (let i = 0; i + 1 < seq.length; i++) {
      const u = indexOf.get(seq[i]);
      const v = indexOf.get(seq[i + 1]);
      if (u === undefined || v === undefined || u === v) continue;
      if (!seenEdge[u].has(v)) {
        seenEdge[u].add(v);
        adj[u].push(v);
        indeg[v]++;
      }
    }
  }
  // Binary min-heap keyed by original index (0..n-1) for O((V + E) log V) topological merge.
  const heap = [];
  for (let i = 0; i < n; i++) {
    if (indeg[i] === 0) heap.push(i);
  }
  const heapPush = (val) => {
    let i = heap.length;
    heap.push(val);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p] <= heap[i]) break;
      const tmp = heap[p];
      heap[p] = heap[i];
      heap[i] = tmp;
      i = p;
    }
  };
  const heapPop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length) {
      heap[0] = last;
      let i = 0;
      const len = heap.length;
      while (true) {
        const left = i * 2 + 1;
        const right = left + 1;
        let smallest = i;
        if (left < len && heap[left] < heap[smallest]) smallest = left;
        if (right < len && heap[right] < heap[smallest]) smallest = right;
        if (smallest === i) break;
        const tmp = heap[i];
        heap[i] = heap[smallest];
        heap[smallest] = tmp;
        i = smallest;
      }
    }
    return top;
  };
  const result = [];
  while (heap.length) {
    const current = heapPop();
    result.push(unique[current]);
    for (const next of adj[current]) {
      indeg[next]--;
      if (indeg[next] === 0) heapPush(next);
    }
  }
  if (result.length < n) {
    return {
      visits: unique,
      method: "file",
      warning: "Subjects list visits in conflicting orders; kept file order.",
    };
  }
  const changed = result.some((v, i) => v !== unique[i]);
  return { visits: result, method: changed ? "sequence" : "file", warning: null };
}

export function orderVisits(labels, { sequences = null } = {}) {
  const unique = [...labels];
  if (unique.length <= 1) {
    return { visits: unique, method: "file", warning: null };
  }
  // 1. All finite numbers.
  if (unique.every((v) => PLAIN_NUMBER_RE.test(v) && Number.isFinite(Number(v)))) {
    const visits = [...unique].sort((a, b) => Number(a) - Number(b));
    return { visits, method: "numeric", warning: null };
  }
  // 2a. ISO dates / datetimes.
  const isoTimes = unique.map(parseIsoDate);
  if (isoTimes.every((t) => t !== null)) {
    const visits = unique
      .map((label, index) => ({ label, time: isoTimes[index], index }))
      .sort((a, b) => a.time - b.time || a.index - b.index)
      .map((item) => item.label);
    return { visits, method: "iso-date", warning: null };
  }
  // 2b. Year-Month (YYYY-MM).
  const ymMatches = unique.map((l) => l.trim().match(YEAR_MONTH_RE));
  if (ymMatches.every((m) => m && Number(m[2]) >= 1 && Number(m[2]) <= 12)) {
    const visits = unique
      .map((label, index) => ({ label, key: Number(ymMatches[index][1]) * 12 + Number(ymMatches[index][2]), index }))
      .sort((a, b) => a.key - b.key || a.index - b.index)
      .map((item) => item.label);
    return { visits, method: "iso-date", warning: null };
  }
  // 2c. Year-Quarter (2023 Q1).
  const yqMatches = unique.map((l) => l.trim().match(YEAR_QUARTER_RE));
  if (yqMatches.every(Boolean)) {
    const visits = unique
      .map((label, index) => ({ label, key: Number(yqMatches[index][1]) * 4 + Number(yqMatches[index][2]), index }))
      .sort((a, b) => a.key - b.key || a.index - b.index)
      .map((item) => item.label);
    return { visits, method: "date", warning: null };
  }
  // 2d. Named-month dates (5 Feb 2023, Jan 25, 2023, 05-Feb-2023).
  const namedDates = unique.map(parseNamedMonthDate);
  if (namedDates.every((t) => t !== null)) {
    const visits = unique
      .map((label, index) => ({ label, time: namedDates[index], index }))
      .sort((a, b) => a.time - b.time || a.index - b.index)
      .map((item) => item.label);
    return { visits, method: "date", warning: null };
  }
  // 2e. Slash/dash numeric dates (DD/MM/YYYY, MM/DD/YYYY, DD/MM/YY).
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
      const fallback = sequences ? mergeSubjectSequences(unique, sequences) : { visits: unique, method: "file" };
      return {
        visits: fallback.visits,
        method: fallback.method,
        warning: "Ambiguous date labels (DD/MM/YYYY vs MM/DD/YYYY); kept file order. Use ISO dates (YYYY-MM-DD).",
      };
    }
  }
  // 2f. Standalone English month names (Jan, Feb, ...).
  const monthNums = unique.map((l) => MONTH_NAMES.get(l.trim().toLowerCase()) ?? null);
  if (monthNums.every((m) => m !== null) && new Set(monthNums).size === unique.length) {
    const visits = unique
      .map((label, index) => ({ label, month: monthNums[index], index }))
      .sort((a, b) => a.month - b.month || a.index - b.index)
      .map((item) => item.label);
    return { visits, method: "date", warning: null };
  }
  // 3. Baseline words + duration labels (e.g. screening, baseline, 6 weeks, 3 months, 1 year, bl/m06/m12, Week -2/0/4).
  const sepHyphen = hyphensAreSeparators(unique);
  const durationEntries = unique.map((label, index) => {
    const base = baselineWordRank(label);
    if (base !== null) return { label, index, tier: base, days: 0, secondary: 0 };
    const dur = parseDurationDays(label, sepHyphen);
    if (dur !== null) return { label, index, tier: 0, days: dur.days, secondary: dur.secondary };
    return null;
  });
  if (durationEntries.every(Boolean) && durationEntries.some((e) => e.tier === 0)) {
    const visits = durationEntries
      .sort((a, b) => a.tier - b.tier || a.days - b.days || a.secondary - b.secondary || a.index - b.index)
      .map((e) => e.label);
    return { visits, method: "template", warning: null };
  }
  // 4. Baseline words + shared text/number template (M0/M6/M12, V1/V2/V10, T0/T1, visit1..3, 1st/2nd/3rd, Baseline/Visit 2/Visit 3).
  const templateEntries = unique.map((label, index) => {
    const base = baselineWordRank(label);
    if (base !== null) return { label, index, base, tpl: null };
    const tpl = extractStructuredTemplate(label, sepHyphen);
    if (tpl) return { label, index, base: null, tpl };
    return null;
  });
  const nonBaseTemplates = templateEntries.filter((e) => e && e.tpl);
  if (
    templateEntries.every(Boolean) &&
    nonBaseTemplates.length >= 1 &&
    new Set(nonBaseTemplates.map((e) => e.tpl.template)).size === 1
  ) {
    const visits = templateEntries
      .sort((a, b) => {
        if (a.base !== null && b.base !== null) return a.base - b.base || a.index - b.index;
        if (a.base !== null) return -1;
        if (b.base !== null) return 1;
        return (
          compareNumberTuples(a.tpl.numbers, b.tpl.numbers) ||
          a.tpl.suffix.localeCompare(b.tpl.suffix) ||
          a.index - b.index
        );
      })
      .map((e) => e.label);
    return { visits, method: "template", warning: null };
  }
  // 5. Clinical phase labels (pre/post, screening/baseline/post/followup).
  const phaseRanks = unique.map(phaseRankForText);
  if (phaseRanks.every((r) => r !== null) && new Set(phaseRanks).size === unique.length) {
    const visits = unique
      .map((label, index) => ({ label, rank: phaseRanks[index], index }))
      .sort((a, b) => a.rank - b.rank || a.index - b.index)
      .map((item) => item.label);
    return { visits, method: "phase", warning: null };
  }
  // 6. Merge within-subject/within-lesion row order when available, else file order.
  if (sequences && sequences.length) {
    return mergeSubjectSequences(unique, sequences);
  }
  return { visits: unique, method: "file", warning: null };
}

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
  const compact = stem.match(EMBEDDED_COMPACT_DT_RE);
  if (compact) {
    const year = Number(compact[1]);
    if (year >= 1900 && year <= 2100) {
      const ts = validCalendarTimestamp(
        year,
        Number(compact[2]),
        Number(compact[3]),
        compact[4] ? Number(compact[4]) : 0,
        compact[5] ? Number(compact[5]) : 0,
        compact[6] ? Number(compact[6]) : 0
      );
      if (ts !== null) return { dmy: ts, mdy: ts, iso: true };
    }
  }
  const dmy4 = stem.match(EMBEDDED_DMY_4_RE);
  if (dmy4) {
    const a = Number(dmy4[1]);
    const b = Number(dmy4[3]);
    const year = Number(dmy4[4]);
    const dmyTs = validCalendarTimestamp(year, b, a);
    const mdyTs = validCalendarTimestamp(year, a, b);
    if (dmyTs !== null || mdyTs !== null) {
      return { dmy: dmyTs, mdy: mdyTs, iso: false };
    }
  }
  const dmy2 = stem.match(EMBEDDED_DMY_2_RE);
  if (dmy2) {
    const a = Number(dmy2[1]);
    const b = Number(dmy2[3]);
    const year = expandTwoDigitYear(Number(dmy2[4]));
    const dmyTs = validCalendarTimestamp(year, b, a);
    const mdyTs = validCalendarTimestamp(year, a, b);
    if (dmyTs !== null || mdyTs !== null) {
      return { dmy: dmyTs, mdy: mdyTs, iso: false };
    }
  }
  return null;
}

function trailingNumberOf(stem) {
  const m = stem.match(/(\d+)(?!.*\d)/);
  return m ? Number(m[1]) : 0;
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
  const stems = list.map((f) => stemOf(f.name));

  // 1. Dates in filenames (ISO, compact YYYYMMDD[THHMM], DD-MM-YYYY, DD-MM-YY), optionally with a baseline file.
  const dateEntries = list.map((file, i) => {
    const date = extractFilenameDate(file.name);
    if (date) return { file, date, base: null, phase: phaseRankForText(stems[i]) };
    const base = baselineWordRank(stems[i]);
    if (base !== null) return { file, date: null, base, phase: phaseRankForText(stems[i]) };
    return null;
  });
  const datedOnly = dateEntries.filter((e) => e && e.date);
  if (dateEntries.every(Boolean) && datedOnly.length >= 1) {
    const allIso = datedOnly.every((e) => e.date.iso);
    const allDmy = datedOnly.every((e) => e.date.dmy !== null);
    const allMdy = datedOnly.every((e) => e.date.mdy !== null);
    const cmpBy = (field) => (a, b) => {
      if (a.base !== null && b.base !== null) return a.base - b.base || byName.compare(a.file.name, b.file.name);
      if (a.base !== null) return -1;
      if (b.base !== null) return 1;
      const diff = a.date[field] - b.date[field];
      if (diff !== 0) return diff;
      if (a.phase !== null && b.phase !== null && a.phase !== b.phase) {
        return a.phase - b.phase;
      }
      return byName.compare(a.file.name, b.file.name);
    };
    const sameDateWarning = (sortedEntries, field) => {
      const tied = [];
      const seen = new Set();
      for (let i = 1; i < sortedEntries.length; i++) {
        const prev = sortedEntries[i - 1];
        const curr = sortedEntries[i];
        if (!prev.date || !curr.date || prev.date[field] !== curr.date[field]) continue;
        if (prev.phase !== null && curr.phase !== null && prev.phase !== curr.phase) continue;
        if (!seen.has(prev.file.name)) {
          seen.add(prev.file.name);
          tied.push(prev.file.name);
        }
        if (!seen.has(curr.file.name)) {
          seen.add(curr.file.name);
          tied.push(curr.file.name);
        }
      }
      if (!tied.length) return null;
      return "Same date in " + tied.join(", ") + "; ordered by filename. Verify or reorder visits.";
    };
    if (allIso) {
      const sorted = [...dateEntries].sort(cmpBy("dmy"));
      return { files: sorted.map((e) => e.file), method: "date", warning: sameDateWarning(sorted, "dmy") };
    }
    if (allDmy) {
      const dmySortedEntries = [...dateEntries].sort(cmpBy("dmy"));
      const dmySorted = dmySortedEntries.map((e) => e.file);
      const warnings = [];
      if (allMdy) {
        const mdySorted = [...dateEntries].sort(cmpBy("mdy")).map((e) => e.file);
        if (!dmySorted.every((f, i) => f === mdySorted[i])) {
          warnings.push("Assumed day-first (DD-MM-YYYY) dates in filenames. Use ISO dates (YYYY-MM-DD) or reorder visits.");
        }
      }
      const tieWarn = sameDateWarning(dmySortedEntries, "dmy");
      if (tieWarn) warnings.push(tieWarn);
      return { files: dmySorted, method: "date", warning: warnings.length ? warnings.join(" ") : null };
    }
    if (allMdy) {
      const sorted = [...dateEntries].sort(cmpBy("mdy"));
      return { files: sorted.map((e) => e.file), method: "date", warning: sameDateWarning(sorted, "mdy") };
    }
  }

  // 2. Baseline words + duration stems (baseline/6 months, 6 weeks/3 months/1 year, 6weeks/12months).
  const sepHyphen = hyphensAreSeparators(stems);
  const durEntries = list.map((file, i) => {
    const base = baselineWordRank(stems[i]);
    if (base !== null) return { file, tier: base, days: 0, secondary: 0 };
    const dur = parseDurationDays(stems[i], sepHyphen);
    if (dur !== null) return { file, tier: 0, days: dur.days, secondary: dur.secondary };
    return null;
  });
  if (durEntries.every(Boolean) && durEntries.some((e) => e.tier === 0)) {
    const sorted = durEntries
      .sort((a, b) => a.tier - b.tier || a.days - b.days || a.secondary - b.secondary || byName.compare(a.file.name, b.file.name))
      .map((e) => e.file);
    return { files: sorted, method: "duration", warning: null };
  }

  // 3. Leading sequence numbers (e.g. 01-pretreatment, 02-posttreatment). Warn if phase labels disagree.
  const leadingNums = stems.map((s) => {
    const m = s.match(/^(\d+)(?:[^0-9]|$)/);
    return m ? Number(m[1]) : null;
  });
  if (leadingNums.every((n) => n !== null) && new Set(leadingNums).size === list.length) {
    const sortedEntries = list
      .map((file, i) => ({ file, n: leadingNums[i], phase: phaseRankForText(stems[i]) }))
      .sort((a, b) => a.n - b.n);
    let warning = null;
    if (sortedEntries.every((e) => e.phase !== null)) {
      const reversed = sortedEntries.some((e, i) => i > 0 && e.phase < sortedEntries[i - 1].phase);
      if (reversed) {
        warning = "Filename numbers and clinical stage labels disagree; verify or reorder visits.";
      }
    }
    return { files: sortedEntries.map((e) => e.file), method: "number", warning };
  }

  // 4. Shared text+number template (T1/T2/T10, visit1/visit2/visit10, P012_T1/T2, week -2/0/4, ceph (1)/(2)), optionally with baseline.
  const tplEntries = list.map((file, i) => {
    const base = baselineWordRank(stems[i]);
    if (base !== null) return { file, base, tpl: null };
    const tpl = extractStructuredTemplate(stems[i], sepHyphen);
    if (tpl) return { file, base: null, tpl };
    return null;
  });
  const nonBaseTpls = tplEntries.filter((e) => e && e.tpl);
  if (
    tplEntries.every(Boolean) &&
    nonBaseTpls.length >= 1 &&
    new Set(nonBaseTpls.map((e) => e.tpl.template)).size === 1
  ) {
    const sorted = tplEntries
      .sort((a, b) => {
        if (a.base !== null && b.base !== null) return a.base - b.base || byName.compare(a.file.name, b.file.name);
        if (a.base !== null) return -1;
        if (b.base !== null) return 1;
        return (
          compareNumberTuples(a.tpl.numbers, b.tpl.numbers) ||
          a.tpl.suffix.localeCompare(b.tpl.suffix) ||
          byName.compare(a.file.name, b.file.name)
        );
      })
      .map((e) => e.file);
    return { files: sorted, method: "number", warning: null };
  }

  // 5. Clinical phase tokens (before/after, before1/after, pre-op/post-op, baseline/followup1/followup2).
  const phaseEntries = list.map((file, i) => {
    const rank = phaseRankForText(stems[i]);
    return rank !== null ? { file, rank, num: trailingNumberOf(stems[i]) } : null;
  });
  if (phaseEntries.every(Boolean)) {
    const distinctKeys = new Set(phaseEntries.map((e) => e.rank + ":" + e.num));
    if (distinctKeys.size === list.length) {
      const sorted = phaseEntries
        .sort((a, b) => a.rank - b.rank || a.num - b.num || byName.compare(a.file.name, b.file.name))
        .map((e) => e.file);
      return { files: sorted, method: "phase", warning: null };
    }
  }

  // 6. Fallback to natural filename order with a warning.
  return {
    files: duplicateCheck,
    method: "name",
    warning: "Could not infer visit order from filenames; ordered by name. Verify or reorder visits.",
  };
}
