// RFC-8259 JSON parser for untrusted neuroimaging sidecars.
// Detects duplicate object keys at any depth, records every key/value occurrence
// for identifier and burned-in harvesting, and preserves exact digit lexemes for
// integers outside IEEE-754 safe precision so large numeric IDs never round or merge.

const MAX_DEPTH = 64;
const NUMBER_RE = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

export function parseSidecarJson(text) {
  if (typeof text !== 'string') throw new SyntaxError('Expected JSON string.');
  let pos = 0;
  const len = text.length;
  let hasDuplicates = false;
  const entries = [];

  function skipWs() {
    while (pos < len) {
      const ch = text.charCodeAt(pos);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) pos++;
      else break;
    }
  }

  function parseString() {
    const start = pos;
    let sanitized = '';
    let chunkStart = start;
    pos++; // opening quote
    while (pos < len) {
      const ch = text.charCodeAt(pos);
      if (ch === 0x5c) { // backslash
        pos += 2;
      } else if (ch === 0x22) { // closing quote
        pos++;
        const raw = sanitized ? sanitized + text.slice(chunkStart, pos) : text.slice(start, pos);
        return JSON.parse(raw);
      } else if (ch < 0x20) {
        // dcm2niix copies ISO 2022 escape bytes (e.g. ESC 0x1B) unescaped into sidecar strings.
        // Escape control bytes in-place so the sidecar parses and all identifiers are still harvested.
        sanitized += text.slice(chunkStart, pos) + `\\u${ch.toString(16).padStart(4, '0')}`;
        pos++;
        chunkStart = pos;
      } else {
        pos++;
      }
    }
    throw new SyntaxError('Unterminated JSON string.');
  }

  function parseNumber() {
    NUMBER_RE.lastIndex = pos;
    const match = NUMBER_RE.exec(text);
    if (!match) throw new SyntaxError('Invalid JSON number.');
    const lexeme = match[0];
    pos += lexeme.length;
    const num = Number(lexeme);
    if (!Number.isFinite(num)) throw new SyntaxError('Non-finite JSON number.');
    const parts = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(lexeme);
    if (parts) {
      const [, sign, intPart, fracPart = '', expStr] = parts;
      const exp = expStr ? Number(expStr) : 0;
      if (Number.isSafeInteger(exp)) {
        const digits = intPart + fracPart;
        const shift = exp - fracPart.length;
        if (shift >= 0 && shift <= 1000) {
          const exact = (digits + '0'.repeat(shift)).replace(/^0+/, '') || '0';
          const signed = sign && exact !== '0' ? '-' + exact : exact;
          if (lexeme !== '-0' && (!Number.isSafeInteger(num) || String(num) !== signed)) return signed;
        } else if (shift < 0 && -shift <= digits.length && /^0+$/.test(digits.slice(digits.length + shift))) {
          const exact = digits.slice(0, digits.length + shift).replace(/^0+/, '') || '0';
          const signed = sign && exact !== '0' ? '-' + exact : exact;
          if (lexeme !== '-0' && (!Number.isSafeInteger(num) || String(num) !== signed)) return signed;
        }
      }
    }
    return num;
  }

  const ancestors = [];

  function parseValue(depth) {
    if (depth > MAX_DEPTH) throw new SyntaxError('JSON nesting too deep.');
    skipWs();
    if (pos >= len) throw new SyntaxError('Unexpected end of JSON.');
    const ch = text.charCodeAt(pos);
    if (ch === 0x7b) return parseObject(depth + 1); // '{'
    if (ch === 0x5b) return parseArray(depth + 1);  // '['
    if (ch === 0x22) return parseString();          // '"'
    if (ch === 0x74 && text.startsWith('true', pos)) { pos += 4; return true; }
    if (ch === 0x66 && text.startsWith('false', pos)) { pos += 5; return false; }
    if (ch === 0x6e && text.startsWith('null', pos)) { pos += 4; return null; }
    if (ch === 0x2d || (ch >= 0x30 && ch <= 0x39)) return parseNumber();
    throw new SyntaxError('Unexpected token in JSON.');
  }

  function parseObject(depth) {
    pos++; // '{'
    const obj = {};
    const seen = new Set();
    const nested = depth > 1;
    skipWs();
    if (pos < len && text.charCodeAt(pos) === 0x7d) {
      pos++;
      return obj;
    }
    while (true) {
      skipWs();
      if (pos >= len || text.charCodeAt(pos) !== 0x22) throw new SyntaxError('Expected object key.');
      const key = parseString();
      skipWs();
      if (pos >= len || text.charCodeAt(pos) !== 0x3a) throw new SyntaxError('Expected colon.');
      pos++;
      ancestors.push(key);
      const val = parseValue(depth);
      ancestors.pop();
      if (seen.has(key)) hasDuplicates = true;
      else seen.add(key);
      entries.push({ key, value: val, nested, ancestors: [...ancestors] });
      Object.defineProperty(obj, key, { value: val, enumerable: true, writable: true, configurable: true });
      skipWs();
      if (pos >= len) throw new SyntaxError('Unterminated JSON object.');
      const next = text.charCodeAt(pos);
      if (next === 0x7d) { pos++; return obj; }
      if (next !== 0x2c) throw new SyntaxError('Expected comma or closing brace.');
      pos++;
    }
  }

  function parseArray(depth) {
    pos++; // '['
    const arr = [];
    skipWs();
    if (pos < len && text.charCodeAt(pos) === 0x5d) {
      pos++;
      return arr;
    }
    while (true) {
      arr.push(parseValue(depth));
      skipWs();
      if (pos >= len) throw new SyntaxError('Unterminated JSON array.');
      const next = text.charCodeAt(pos);
      if (next === 0x5d) { pos++; return arr; }
      if (next !== 0x2c) throw new SyntaxError('Expected comma or closing bracket.');
      pos++;
    }
  }

  const value = parseValue(0);
  skipWs();
  if (pos !== len) throw new SyntaxError('Unexpected trailing data in JSON.');
  return { value, hasDuplicates, entries };
}

export function wrapSidecarEntry({ key, value, nested, ancestors = [] }) {
  const mk = (k, v) => Object.defineProperty({}, k, { value: v, enumerable: true, writable: true, configurable: true });
  let node = mk(key, value);
  for (let i = ancestors.length - 1; i >= 0; i--) {
    node = mk(ancestors[i], node);
  }
  return nested && !ancestors.length ? { _: node } : node;
}
