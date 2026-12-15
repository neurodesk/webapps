// Numeric CSV cells round-trip at full precision. Do not interpret input labels as formulas.
function cell(value, protect) {
  if (value == null || (typeof value === "number" && !Number.isFinite(value))) return "";
  const text = protect && typeof value === "string" && /^\s*[=+@-]/.test(value) ? "'" + value : String(value);
  return /[",\n\r]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

export function table(title, columns, rows) {
  return { title, columns, rows };
}

export function csv(result, { protect = true } = {}) {
  return [result.columns, ...result.rows].map((row) => row.map(value => cell(value, protect)).join(",")).join("\n") + "\n";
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
      return file.size <= 16 * 1024 * 1024 && count <= 100000 &&
        table.columns.length <= 256 && count * table.columns.length <= 1000000;
    },
    get handoffFile() {
      return new File([csv(table, { protect: false })], file.name, { type: file.type });
    },
  };
}

export function parseTable(text) {
  text = text.replace(/^\uFEFF/, "");
  const separator = text.split(/\r?\n/, 1)[0].includes("\t") ? "\t" : ",";
  let quoted = false;
  let ended = false;
  let field = "";
  let row = [];
  const rows = [];
  for (let i = 0; i <= text.length; ++i) {
    const c = text[i] ?? "\n";
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') {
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
    } else if (c === '"') quoted = true;
    else field += c;
    if (rows.length > 200000 || row.length > 4096) throw new Error("Table is too large.");
  }
  if (quoted || rows.length < 2) throw new Error("Expected a header and complete rows.");
  const columns = rows.shift();
  if (columns.includes("") || new Set(columns).size !== columns.length)
    throw new Error("Column names must be unique and nonempty.");
  return rows.map((values, index) => {
    if (values.length !== columns.length) throw new Error("Wrong column count on data row " + (index + 1));
    return Object.fromEntries(columns.map((key, i) => [key, values[i]]));
  });
}

export async function records(file, required = []) {
  if (file.size > 16000000) throw new Error("Choose a table under 16 MB.");
  const rows = parseTable(await file.text());
  for (const key of required) {
    if (!Object.hasOwn(rows[0], key)) throw new Error("Missing column " + key + " in " + file.name);
  }
  return rows;
}

export function number(value, name) {
  if (value == null || !String(value).trim() || !Number.isFinite(Number(value)))
    throw new Error("Missing or invalid " + name);
  return Number(value);
}

export function ordered(files) {
  const byName = new Intl.Collator("en", { numeric: true });
  const sorted = [...files].sort((a, b) => byName.compare(a.name, b.name));
  if (sorted.some((f, i) => i && !byName.compare(f.name, sorted[i - 1].name)))
    throw new Error("Give each file a unique sequence number.");
  return sorted;
}
