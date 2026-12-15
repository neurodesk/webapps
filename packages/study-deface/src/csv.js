const formula = /^\s*[=+\-@\t\r]/;

function unguard(value) {
  if (value.startsWith("'") && (value[1] === "'" || formula.test(value.slice(1)))) return value.slice(1);
  return value;
}

function quote(cell) {
  let value = String(cell ?? '');
  if (value.startsWith("'") || formula.test(value)) value = "'" + value;
  return /[",\r\n]|^\s*#/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value;
}

export function toCsv(header, rows) {
  return [header, ...rows].map(row => {
    const cells = Array.isArray(row) ? row : header.map(key => row[key]);
    return cells.map(quote).join(',');
  }).join('\r\n') + '\r\n';
}

export function parseDelimited(textOrBytes) {
  const warnings = [];
  let encoding = 'utf-8';
  let text = textOrBytes;
  if (typeof text !== 'string') {
    try {
      text = new TextDecoder(encoding, { fatal: true }).decode(textOrBytes);
    } catch {
      encoding = 'windows-1252';
      warnings.push('Invalid UTF-8. Read as Windows-1252.');
      text = new TextDecoder(encoding).decode(textOrBytes);
    }
  }
  text = text.replace(/^\uFEFF/, '');
  const first = text.split(/\r?\n/).find(line => line.trim() && !line.trimStart().startsWith('#')) ?? '';
  const visible = first.replace(/"(?:[^"]|"")*"/g, '');
  const count = separator => visible.split(separator).length;
  const delimiter = [',', ';', '\t', '|'].sort((a, b) => count(b) - count(a))[0];
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  let closed = false;
  for (let i = 0; i <= text.length; i++) {
    const c = text[i] ?? '\n';
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') {
        field += '"';
        i++;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (!closed && !row.length && !field.trim() && c === '#') {
      while (i < text.length && !/[\r\n]/.test(text[i])) i++;
      field = '';
    } else if (c === delimiter || c === '\r' || c === '\n') {
      row.push(unguard(field));
      if (c !== delimiter) {
        if (row.length > 1 || field.trim()) rows.push(row);
        row = [];
      }
      field = '';
      closed = false;
    } else if (closed) {
      if (!/\s/.test(c)) throw new Error('Unexpected text after a quoted CSV field.');
    } else if (c === '"') {
      if (field.trim()) throw new Error('Unexpected quote in CSV field.');
      field = '';
      quoted = true;
    } else field += c;
  }
  if (quoted) throw new Error('Unterminated quoted CSV field.');
  return { delimiter, header: rows.shift() ?? [], rows, warnings, encoding };
}
