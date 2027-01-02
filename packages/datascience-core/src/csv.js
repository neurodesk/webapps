import { serializeDelimited } from '@neurodesk/webapp-components/table';

function transferRow(row) {
  return row.map(value => '"' + String(value ?? '').replaceAll('"', '""') + '"').join(',') + '\n';
}

// Downloads defend against spreadsheet formulas. The same-origin transfer
// is input to another parser and must preserve the original text, even for
// labels such as "+/-". Never expose the transfer blob as a download.
export function csvFiles(headers, rows, transfer) {
  const options = { type: 'text/csv' };
  const text = serializeDelimited(headers, rows);
  const csv = new Blob([text], options);
  // A protective prefix always includes an apostrophe. Most results can reuse
  // the download blob without serialising the rows twice.
  if (!transfer || !text.includes("'")) return { csv };
  const parts = [transferRow(headers)];
  for (let i = 0; i < rows.length; i += 1024) {
    parts.push(rows.slice(i, i + 1024).map(transferRow).join(''));
  }
  return { csv, transferCsv: new Blob(parts, options) };
}
