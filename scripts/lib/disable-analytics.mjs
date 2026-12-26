import { readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const ANALYTICS_HOSTS = [
  'googletagmanager.com',
  'google-analytics.com',
  'analytics.google.com',
  'cloudflareinsights.com',
];
const TAG_NAME_BOUNDARY = /[\s/>]/;

export function disabledAnalyticsModule(reason = 'offline') {
  if (typeof reason !== 'string' || !reason.trim()) {
    throw new Error('reason must be a non-empty string');
  }
  return [
    'export function isTrackingAllowed() {',
    '  return false;',
    '}',
    '',
    'export function initAnalytics() {',
    `  return Object.freeze({ enabled: false, reason: ${JSON.stringify(reason)} });`,
    '}',
    '',
  ].join('\n');
}

function decodeHtmlEntities(value) {
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (full, entity) => {
    const lower = entity.toLowerCase();
    if (lower === 'amp') return '&';
    if (lower === 'lt') return '<';
    if (lower === 'gt') return '>';
    if (lower === 'quot') return '"';
    if (lower === 'apos') return "'";
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    return full;
  });
}

function findTagEnd(html, from) {
  let quote = '';
  for (let i = from; i < html.length; i += 1) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

function parseOpenTagAttributes(openTag) {
  const attrs = [];
  let i = 1;
  while (i < openTag.length && !TAG_NAME_BOUNDARY.test(openTag[i])) i += 1;
  while (i < openTag.length) {
    const rawStart = i;
    while (i < openTag.length && /[\s/]/.test(openTag[i])) i += 1;
    if (i >= openTag.length || openTag[i] === '>') break;
    const nameStart = i;
    while (i < openTag.length && !/[\s=/>]/.test(openTag[i])) i += 1;
    const name = openTag.slice(nameStart, i).toLowerCase();
    while (i < openTag.length && /\s/.test(openTag[i])) i += 1;
    let value = '';
    if (openTag[i] === '=') {
      i += 1;
      while (i < openTag.length && /\s/.test(openTag[i])) i += 1;
      if (openTag[i] === '"' || openTag[i] === "'") {
        const quote = openTag[i];
        i += 1;
        const valStart = i;
        while (i < openTag.length && openTag[i] !== quote) i += 1;
        value = openTag.slice(valStart, i);
        if (openTag[i] === quote) i += 1;
      } else {
        const valStart = i;
        while (i < openTag.length && !/[\s>]/.test(openTag[i])) i += 1;
        value = openTag.slice(valStart, i);
      }
    }
    attrs.push({ name, value, rawStart, end: i });
  }
  return attrs;
}

function stripOpenTagAttribute(openTag, attrName) {
  const attrs = parseOpenTagAttributes(openTag).filter((attr) => attr.name === attrName);
  if (attrs.length === 0) return openTag;
  let next = '';
  let cursor = 0;
  for (const attr of attrs) {
    next += openTag.slice(cursor, attr.rawStart);
    cursor = attr.end;
  }
  return next + openTag.slice(cursor);
}

function isAnalyticsHostname(hostname) {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return ANALYTICS_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function isExternalAnalyticsUrl(rawSrc, baseHref = null) {
  const src = decodeHtmlEntities(rawSrc).trim();
  if (!src) return false;
  let candidate = null;
  if (src.startsWith('//')) {
    candidate = `https:${src}`;
  } else if (/^https?:/i.test(src)) {
    candidate = src;
  } else if (baseHref) {
    const cleanBase = decodeHtmlEntities(baseHref).trim();
    if (cleanBase.startsWith('//') || /^https?:/i.test(cleanBase)) {
      try {
        candidate = new URL(src, cleanBase.startsWith('//') ? `https:${cleanBase}` : cleanBase).href;
      } catch {
        return false;
      }
    }
  }
  if (!candidate) return false;
  try {
    return isAnalyticsHostname(new URL(candidate).hostname);
  } catch {
    return false;
  }
}

function findScriptElements(html) {
  const lower = html.toLowerCase();
  const elements = [];
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt < 0) break;
    if (html.startsWith('<!--', lt)) {
      const commentEnd = html.indexOf('-->', lt + 4);
      if (commentEnd < 0) break;
      i = commentEnd + 3;
      continue;
    }
    if (!lower.startsWith('<script', lt) || (html[lt + 7] && !TAG_NAME_BOUNDARY.test(html[lt + 7]))) {
      i = lt + 1;
      continue;
    }
    const openEnd = findTagEnd(html, lt + 7);
    if (openEnd < 0) break;
    let search = openEnd + 1;
    let end = -1;
    while (search < html.length) {
      const closeStart = lower.indexOf('</script', search);
      if (closeStart < 0) break;
      const afterClose = html[closeStart + 8];
      if (!afterClose || TAG_NAME_BOUNDARY.test(afterClose)) {
        const closeEnd = html.indexOf('>', closeStart + 8);
        if (closeEnd >= 0) end = closeEnd + 1;
        break;
      }
      search = closeStart + 8;
    }
    if (end < 0) {
      elements.push({ start: lt, openEnd: openEnd + 1, end: openEnd + 1, openOnly: true });
      i = openEnd + 1;
      continue;
    }
    elements.push({ start: lt, openEnd: openEnd + 1, end, openOnly: false });
    i = end;
  }
  return elements;
}

function findVoidElements(html, tagName) {
  const lower = html.toLowerCase();
  const prefix = `<${tagName}`;
  const elements = [];
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt < 0) break;
    if (html.startsWith('<!--', lt)) {
      const commentEnd = html.indexOf('-->', lt + 4);
      if (commentEnd < 0) break;
      i = commentEnd + 3;
      continue;
    }
    if (!lower.startsWith(prefix, lt) || (html[lt + prefix.length] && !TAG_NAME_BOUNDARY.test(html[lt + prefix.length]))) {
      i = lt + 1;
      continue;
    }
    const tagEnd = findTagEnd(html, lt + prefix.length);
    if (tagEnd < 0) break;
    let lineStart = lt;
    while (lineStart > 0 && (html[lineStart - 1] === ' ' || html[lineStart - 1] === '\t')) {
      lineStart -= 1;
    }
    let afterEnd = tagEnd + 1;
    if (html[afterEnd] === '\r' && html[afterEnd + 1] === '\n') afterEnd += 2;
    else if (html[afterEnd] === '\n') afterEnd += 1;
    elements.push({ start: lt, end: tagEnd + 1, lineStart, afterEnd });
    i = tagEnd + 1;
  }
  return elements;
}

function firstDocumentBaseHref(html) {
  for (const base of findVoidElements(html, 'base')) {
    const tag = html.slice(base.start, base.end);
    const hrefAttr = parseOpenTagAttributes(tag).find((attr) => attr.name === 'href');
    if (hrefAttr) return hrefAttr.value;
  }
  return null;
}

function stripAnalyticsPass(html) {
  const baseHref = firstDocumentBaseHref(html);
  let next = '';
  let cursor = 0;
  for (const element of findScriptElements(html)) {
    const openTag = html.slice(element.start, element.openEnd);
    const attrs = parseOpenTagAttributes(openTag);
    const isExternalAnalytics = !element.openOnly
      && attrs.some((attr) => attr.name === 'src' && isExternalAnalyticsUrl(attr.value, baseHref));
    if (isExternalAnalytics) {
      next += html.slice(cursor, element.start);
      cursor = element.end;
      continue;
    }
    if (attrs.some((attr) => attr.name === 'data-neurodesk-app-shell')) {
      const stripped = stripOpenTagAttribute(openTag, 'data-ga4-measurement-id');
      if (stripped !== openTag) {
        next += html.slice(cursor, element.start) + stripped;
        cursor = element.openEnd;
      }
    }
  }
  const afterScripts = cursor === 0 ? html : next + html.slice(cursor);

  next = '';
  cursor = 0;
  for (const meta of findVoidElements(afterScripts, 'meta')) {
    const tag = afterScripts.slice(meta.start, meta.end);
    const nameAttr = parseOpenTagAttributes(tag).find((attr) => attr.name === 'name');
    if (!nameAttr || decodeHtmlEntities(nameAttr.value).trim().toLowerCase() !== 'neurodesk-ga4-measurement-id') {
      continue;
    }
    next += afterScripts.slice(cursor, meta.lineStart);
    cursor = meta.afterEnd;
  }
  return cursor === 0 ? afterScripts : next + afterScripts.slice(cursor);
}

export function stripAnalyticsFromHtml(html) {
  let current = html;
  for (;;) {
    const next = stripAnalyticsPass(current);
    if (next === current) return current;
    current = next;
  }
}

function isWithinRoot(root, candidate) {
  const rel = relative(root, candidate);
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
}

function resolveShellAnalyticsTarget({ root, htmlPath, href, baseHref }) {
  const label = relative(root, htmlPath);
  const decodedHref = decodeHtmlEntities(href).trim();
  const cleanHref = decodedHref.split(/[?#]/)[0];
  if (
    !cleanHref
    || /^[a-z][a-z0-9+.-]*:/i.test(decodedHref)
    || decodedHref.startsWith('//')
    || decodedHref.startsWith('/')
    || cleanHref.includes('\\')
  ) {
    throw new Error(`${label}: unsupported data-analytics-href "${href}"`);
  }

  if (baseHref === null) {
    const target = resolve(dirname(htmlPath), cleanHref);
    if (!isWithinRoot(root, target)) {
      throw new Error(`${label}: data-analytics-href "${href}" escapes ${root}`);
    }
    return target;
  }

  const decodedBase = decodeHtmlEntities(baseHref).trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(decodedBase) || decodedBase.startsWith('//') || decodedBase.includes('\\')) {
    throw new Error(`${label}: unsupported <base href="${baseHref}"> for data-analytics-href "${href}"`);
  }

  const cleanBase = decodedBase.split(/[?#]/)[0];
  if (!cleanBase) {
    const target = resolve(dirname(htmlPath), cleanHref);
    if (!isWithinRoot(root, target)) {
      throw new Error(`${label}: data-analytics-href "${href}" escapes ${root}`);
    }
    return target;
  }

  if (!cleanBase.startsWith('/')) {
    const resolvedBase = resolve(dirname(htmlPath), cleanBase);
    const baseDir = cleanBase.endsWith('/') ? resolvedBase : dirname(resolvedBase);
    if (baseDir !== root && !isWithinRoot(root, baseDir)) {
      throw new Error(`${label}: <base href="${baseHref}"> escapes ${root}`);
    }
    const target = resolve(baseDir, cleanHref);
    if (!isWithinRoot(root, target)) {
      throw new Error(`${label}: data-analytics-href "${href}" with <base href="${baseHref}"> escapes ${root}`);
    }
    return target;
  }

  // Root-relative <base href="/..."> (e.g. DICOMpare's <base href="/dicompare/">).
  let decodedBasePath;
  try {
    decodedBasePath = decodeURIComponent(cleanBase);
  } catch {
    throw new Error(`${label}: malformed <base href="${baseHref}">`);
  }
  if (cleanBase.split('/').includes('..') || decodedBasePath.split('/').includes('..')) {
    throw new Error(`${label}: unsupported <base href="${baseHref}"> containing parent traversal`);
  }
  const baseUrl = new URL(decodedBase, 'https://bundle.invalid/');
  const resolvedUrl = new URL(decodedHref, baseUrl);
  const baseDirPath = baseUrl.pathname.endsWith('/')
    ? baseUrl.pathname
    : baseUrl.pathname.slice(0, baseUrl.pathname.lastIndexOf('/') + 1);
  const htmlRelDir = relative(root, dirname(htmlPath)).split(sep).filter(Boolean).join('/');
  const htmlDirPath = htmlRelDir ? `/${htmlRelDir}/` : '/';

  // Multi-app site (e.g. desktop suite site/dicompare/index.html with base "/dicompare/")
  // or root-mounted bundle (base "/"): resolve relative to bundle root.
  if (baseDirPath === htmlDirPath) {
    const target = resolve(root, decodeURIComponent(resolvedUrl.pathname.slice(1)));
    if (!isWithinRoot(root, target)) {
      throw new Error(`${label}: data-analytics-href "${href}" with <base href="${baseHref}"> escapes ${root}`);
    }
    return target;
  }

  // Standalone single-app bundle mounted at a subpath (e.g. apps/dicompare/dist/index.html
  // with <base href="/dicompare/">): the resolved analytics URL must stay inside that mount.
  if (!htmlRelDir && resolvedUrl.pathname.startsWith(baseDirPath)) {
    const relWithinMount = decodeURIComponent(resolvedUrl.pathname.slice(baseDirPath.length));
    const target = resolve(root, relWithinMount);
    if (!isWithinRoot(root, target)) {
      throw new Error(`${label}: data-analytics-href "${href}" with <base href="${baseHref}"> escapes ${root}`);
    }
    return target;
  }

  throw new Error(`${label}: data-analytics-href "${href}" with <base href="${baseHref}"> resolves outside the bundle`);
}

/**
 * Replaces every `analytics.js` under `directory` with a no-op module and strips
 * external analytics script tags and GA4 measurement ids from HTML files.
 * Verifies that every app shell `data-analytics-href` resolves (respecting any
 * document `<base href>`) to a stubbed `analytics.js` inside `directory`.
 */
export async function disableAnalytics(directory, { reason = 'offline', requireAnalyticsFile = false } = {}) {
  const root = resolve(directory);
  const stub = disabledAnalyticsModule(reason);
  const stubbedAnalytics = new Set();
  const shellAnalyticsRefs = [];
  let htmlFiles = 0;
  let strippedHtmlFiles = 0;

  async function walk(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isSymbolicLink()) {
        if (entry.name.toLowerCase() === 'analytics.js' || /\.html?$/i.test(entry.name)) {
          throw new Error(`Refusing to follow symlink while disabling analytics: ${relative(root, path)}`);
        }
        continue;
      }
      if (entry.isDirectory()) {
        await walk(path);
      } else if (entry.isFile() && /\.html?$/i.test(entry.name)) {
        htmlFiles += 1;
        const html = await readFile(path, 'utf8');
        const updated = stripAnalyticsFromHtml(html);
        const baseHref = firstDocumentBaseHref(updated);
        for (const element of findScriptElements(updated)) {
          const openTag = updated.slice(element.start, element.openEnd);
          const attrs = parseOpenTagAttributes(openTag);
          if (!attrs.some((attr) => attr.name === 'data-neurodesk-app-shell')) continue;
          const hrefAttr = attrs.find((attr) => attr.name === 'data-analytics-href');
          if (!hrefAttr) {
            throw new Error(`${relative(root, path)}: app shell script tag is missing data-analytics-href`);
          }
          shellAnalyticsRefs.push({ htmlPath: path, href: hrefAttr.value, baseHref });
        }
        if (updated !== html) {
          await writeFile(path, updated);
          strippedHtmlFiles += 1;
        }
      } else if (entry.isFile() && entry.name.toLowerCase() === 'analytics.js') {
        await writeFile(path, stub);
        stubbedAnalytics.add(resolve(path));
      }
    }
  }

  await walk(root);

  if (requireAnalyticsFile && stubbedAnalytics.size === 0) {
    throw new Error(`No analytics.js found under ${root}`);
  }

  for (const ref of shellAnalyticsRefs) {
    const resolvedTarget = resolveShellAnalyticsTarget({ root, ...ref });
    if (!stubbedAnalytics.has(resolvedTarget)) {
      throw new Error(
        `${relative(root, ref.htmlPath)}: data-analytics-href "${ref.href}" does not resolve to a disabled analytics.js inside ${root}`,
      );
    }
  }

  return {
    analyticsFiles: stubbedAnalytics.size,
    htmlFiles,
    strippedHtmlFiles,
  };
}
