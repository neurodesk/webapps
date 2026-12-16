// Safe relative path, single-component filename validation, and collision-safe naming
// for mounted local folders and result exports.

const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const WINDOWS_FORBIDDEN_CHARS = /[<>:"|?*]/;
const WINDOWS_DRIVE_PREFIX = /^[a-zA-Z]:/;

function hasControlChars(text) {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function stripControlChars(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) out += text[i];
  }
  return out;
}
const COMPOUND_EXTENSIONS = [
  '.nii.gz',
  '.tar.gz',
  '.tar.bz2',
  '.tar.xz',
  '.ome.zarr',
  '.ome.tif',
  '.ome.tiff',
  '.surf.gii',
  '.func.gii',
  '.shape.gii',
  '.label.gii',
];

/**
 * Validates a single filename or directory segment.
 * Rejects path separators, traversal segments, control characters, Windows drive/UNC
 * forms, and Windows reserved device names.
 */
export function validatePathSegment(segment, label = 'Name') {
  if (typeof segment !== 'string') throw new Error(`${label} must be text.`);
  const trimmed = segment.trim();
  if (!trimmed) throw new Error(`${label} cannot be empty.`);
  if (trimmed !== segment) throw new Error(`${label} cannot begin or end with whitespace.`);
  if (trimmed === '.' || trimmed === '..') throw new Error(`${label} cannot be "." or "..".`);
  if (trimmed.includes('/') || trimmed.includes('\\')) {
    throw new Error(`${label} cannot contain path separators.`);
  }
  if (hasControlChars(trimmed)) throw new Error(`${label} contains control characters.`);
  if (WINDOWS_DRIVE_PREFIX.test(trimmed)) throw new Error(`${label} cannot contain a drive prefix.`);
  if (WINDOWS_FORBIDDEN_CHARS.test(trimmed)) {
    throw new Error(`${label} contains characters not allowed in filenames.`);
  }
  if (trimmed.endsWith('.')) throw new Error(`${label} cannot end with a dot.`);
  if (WINDOWS_RESERVED_NAME.test(trimmed)) {
    throw new Error(`${label} uses a reserved filename.`);
  }
  return trimmed;
}

/**
 * Validates a single existing filename or directory segment for read-only browsing.
 * Permits valid POSIX/macOS names (such as colons, question marks, or Windows
 * reserved names like `aux`) while rejecting traversal segments, path separators,
 * and NUL bytes.
 */
export function validateBrowseSegment(segment, label = 'Name') {
  if (typeof segment !== 'string') throw new Error(`${label} must be text.`);
  if (!segment) throw new Error(`${label} cannot be empty.`);
  if (segment === '.' || segment === '..') throw new Error(`${label} cannot be "." or "..".`);
  if (segment.includes('/') || segment.includes('\\')) {
    throw new Error(`${label} cannot contain path separators.`);
  }
  if (segment.includes('\0')) throw new Error(`${label} contains invalid characters.`);
  return segment;
}

/**
 * Validates a relative path for read-only browsing of existing local files/folders.
 */
export function parseBrowseSubpath(raw = '') {
  if (raw == null || raw === '') return [];
  if (typeof raw !== 'string') throw new Error('Path must be text.');
  if (raw.includes('\0')) throw new Error('Path contains invalid characters.');
  if (raw.includes('\\')) throw new Error('Use "/" between folder names.');
  if (raw.startsWith('/')) throw new Error('Path must be relative to the selected folder.');
  const stripped = raw.replace(/\/+$/, '');
  if (!stripped) return [];
  const parts = stripped.split('/');
  const out = [];
  for (const part of parts) {
    if (!part) throw new Error('Path cannot contain empty segments.');
    out.push(validateBrowseSegment(part, 'Path segment'));
  }
  return out;
}

/**
 * Validates an optional relative subdirectory path (using '/' separators) for writing.
 * Returns an array of validated cross-platform segments (empty array for root).
 */
export function parseRelativeSubpath(raw = '') {
  if (raw == null || raw === '') return [];
  if (typeof raw !== 'string') throw new Error('Subfolder path must be text.');
  if (hasControlChars(raw)) throw new Error('Subfolder path contains control characters.');
  if (raw.includes('\\')) throw new Error('Use "/" between subfolder names.');
  if (raw.startsWith('/') || WINDOWS_DRIVE_PREFIX.test(raw)) {
    throw new Error('Subfolder path must be relative to the selected folder.');
  }
  const stripped = raw.replace(/\/+$/, '');
  if (!stripped) return [];
  const parts = stripped.split('/');
  const out = [];
  for (const part of parts) {
    if (!part) throw new Error('Subfolder path cannot contain empty segments.');
    out.push(validatePathSegment(part, 'Subfolder name'));
  }
  return out;
}

/**
 * Sanitizes an untrusted folder label into a readable mount alias.
 */
export function sanitizeMountAlias(raw, existingAliases = new Set()) {
  const cleaned = stripControlChars(String(raw || ''))
    .replace(/[/\\<>:"|?*]+/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .trim()
    .slice(0, 64);
  const base = cleaned && cleaned !== '.' && cleaned !== '..' && !WINDOWS_RESERVED_NAME.test(cleaned)
    ? cleaned
    : 'folder';
  if (!existingAliases.has(base)) return base;
  for (let n = 2; n < 10000; n++) {
    const candidate = `${base}-${n}`;
    if (!existingAliases.has(candidate)) return candidate;
  }
  return `${base}-${Date.now().toString(36)}`;
}

/**
 * Splits a filename into [stem, extension], preserving compound imaging extensions
 * such as .nii.gz and .ome.zarr.
 */
export function splitFilename(name) {
  const lower = name.toLowerCase();
  for (const ext of COMPOUND_EXTENSIONS) {
    if (lower.endsWith(ext) && name.length > ext.length) {
      return [name.slice(0, -ext.length), name.slice(-ext.length)];
    }
  }
  const dot = name.lastIndexOf('.');
  if (dot > 0) return [name.slice(0, dot), name.slice(dot)];
  return [name, ''];
}

/**
 * Picks a case-insensitively unique filename given a set of existing lowercased names.
 */
export function uniqueFilename(desiredName, existingLowerNames) {
  const safe = validatePathSegment(desiredName, 'Filename');
  if (!existingLowerNames.has(safe.toLowerCase())) return safe;
  const [stem, ext] = splitFilename(safe);
  for (let n = 1; n < 10000; n++) {
    const candidate = `${stem}_${n}${ext}`;
    if (!existingLowerNames.has(candidate.toLowerCase())) return candidate;
  }
  return `${stem}_${Date.now().toString(36)}${ext}`;
}

/**
 * Produces a safe single filename from an arbitrary result name (stripping any
 * embedded path separators or forbidden characters while preserving extensions).
 */
export function sanitizeOutputFilename(rawName, fallback = 'output') {
  const leaf = String(rawName || '').split(/[/\\]/).filter(Boolean).at(-1) || fallback;
  const cleaned = stripControlChars(leaf)
    .replace(/[<>:"|?*]+/g, '_')
    .replace(/\.+$/, '')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..' || WINDOWS_RESERVED_NAME.test(cleaned)) {
    return fallback;
  }
  return cleaned;
}

export function formatFileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx++;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[idx]}`;
}
