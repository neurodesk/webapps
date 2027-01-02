/** Shared SQL identifier, literal, comment, and control-character sanitization helpers. */

export function stripControlChars(text, replacement = ' ') {
  return Array.from(String(text ?? ''), (ch) => {
    const code = ch.charCodeAt(0);
    return (code <= 31 || code === 127 || code === 0x2028 || code === 0x2029) ? replacement : ch;
  }).join('');
}

export function sanitizeJinja(text) {
  return stripControlChars(text, ' ').replace(/[{}%]/g, '');
}

export function sqlIdent(name, { replacement = '', jinjaSafe = false, fallback = '' } = {}) {
  const cleaned = jinjaSafe ? sanitizeJinja(name) : stripControlChars(name, replacement);
  const escaped = cleaned.replaceAll('"', '""');
  const inner = fallback ? (escaped.trim() || fallback) : escaped;
  return `"${inner}"`;
}

export function sqlStringLiteral(value) {
  return `'${stripControlChars(value, '').replaceAll("'", "''")}'`;
}

export function sqlCommentSafe(text, { jinjaSafe = false, collapseWhitespace = true } = {}) {
  const cleaned = jinjaSafe ? sanitizeJinja(text) : stripControlChars(text, ' ');
  return collapseWhitespace ? cleaned.replace(/\s+/g, ' ').trim() : cleaned;
}
