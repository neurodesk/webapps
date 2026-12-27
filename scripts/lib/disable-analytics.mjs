import { readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const ANALYTICS_HOSTS = [
  'googletagmanager.com',
  'google-analytics.com',
  'analytics.google.com',
  'cloudflareinsights.com',
];
const TAG_NAME_BOUNDARY = /[\s/>]/;
const BUNDLE_ORIGIN = 'https://bundle.invalid';
// Case-sensitive HTML references for URL punctuation, whitespace and characters
// ignored by hostname normalization.
// Catch-up releases run this file without installing the workspace.
const URL_ENTITIES = {
  amp: '&', AMP: '&', lt: '<', LT: '<', gt: '>', GT: '>', quot: '"', QUOT: '"', apos: "'",
  colon: ':', sol: '/', bsol: '\\', period: '.', quest: '?', num: '#', percnt: '%',
  commat: '@', equals: '=', semi: ';', plus: '+', lowbar: '_', UnderBar: '_',
  Tab: '\t', NewLine: '\n', shy: '\u00ad', ZeroWidthSpace: '\u200b',
  NegativeMediumSpace: '\u200b', NegativeThickSpace: '\u200b',
  NegativeThinSpace: '\u200b', NegativeVeryThinSpace: '\u200b',
};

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
  return value.replace(/&(?:#x([0-9a-f]+);?|#(\d+);?|([a-z]+);)/gi, (full, hex, decimal, name) => {
    if (name) return Object.hasOwn(URL_ENTITIES, name) ? URL_ENTITIES[name] : full;
    const code = hex ? Number.parseInt(hex, 16) : Number.parseInt(decimal, 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '\uFFFD';
  });
}

function asciiLowerCase(value) {
  // The scanners slice the original HTML at these offsets. Unicode lowercasing can expand İ.
  return value.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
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

function isExternalAnalyticsUrl(rawSrc, baseUrls) {
  const src = decodeHtmlEntities(rawSrc);
  if (!src) return false;
  return baseUrls.some((baseUrl) => {
    const url = URL.parse(src, baseUrl);
    return url !== null && isAnalyticsHostname(url.hostname);
  });
}

function findScriptElements(html) {
  const lower = asciiLowerCase(html);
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
  const lower = asciiLowerCase(html);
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
  // A URL like "https:host/path" is relative on HTTPS but absolute on HTTP.
  // A standalone bundle may be served over either scheme.
  const baseHref = decodeHtmlEntities(firstDocumentBaseHref(html) ?? '');
  const baseUrls = [BUNDLE_ORIGIN, 'http://bundle.invalid'].map((origin) => {
    const base = URL.parse(baseHref, origin);
    return base?.protocol === 'http:' || base?.protocol === 'https:' ? base : origin;
  });
  let next = '';
  let cursor = 0;
  for (const element of findScriptElements(html)) {
    const openTag = html.slice(element.start, element.openEnd);
    const attrs = parseOpenTagAttributes(openTag);
    const isExternalAnalytics = !element.openOnly
      && attrs.some((attr) => attr.name === 'src' && isExternalAnalyticsUrl(attr.value, baseUrls));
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
  const htmlRelDir = relative(root, dirname(htmlPath)).split(sep).filter(Boolean).map(encodeURIComponent).join('/');
  const htmlDirPath = htmlRelDir ? `/${htmlRelDir}/` : '/';
  const decodedBase = decodeHtmlEntities(baseHref ?? '');
  const decodedHref = decodeHtmlEntities(href);

  // WHATWG parsing strips tabs and newlines, potentially turning a path into a
  // network reference. Reject them even at the edges and check both origins.
  const baseUrl = URL.parse(decodedBase, BUNDLE_ORIGIN + htmlDirPath);
  const cleanBase = decodedBase.trim().split(/[?#]/)[0];
  if (
    /[\t\n\r]/.test(decodedBase)
    || baseUrl?.origin !== BUNDLE_ORIGIN
    || /^[a-z][a-z0-9+.-]*:/i.test(cleanBase)
    || cleanBase.startsWith('//')
    || decodedBase.includes('\\')
  ) {
    throw new Error(`${label}: unsupported <base href="${baseHref}"> for data-analytics-href "${href}"`);
  }

  const resolvedUrl = URL.parse(decodedHref, baseUrl);
  const cleanHref = decodedHref.trim().split(/[?#]/)[0];
  if (
    /[\t\n\r]/.test(decodedHref)
    || resolvedUrl?.origin !== BUNDLE_ORIGIN
    || !cleanHref
    || /^[a-z][a-z0-9+.-]*:/i.test(cleanHref)
    || cleanHref.startsWith('/')
    || cleanHref.includes('\\')
  ) {
    throw new Error(`${label}: unsupported data-analytics-href "${href}"`);
  }

  if (!cleanBase.startsWith('/')) {
    // Keep the filesystem escape check because URL parsing clamps excess ".." at /.
    const resolvedBase = resolve(dirname(htmlPath), cleanBase);
    const baseDir = baseUrl.pathname.endsWith('/') ? resolvedBase : dirname(resolvedBase);
    if (baseDir !== root && !isWithinRoot(root, baseDir)) {
      throw new Error(`${label}: <base href="${baseHref}"> escapes ${root}`);
    }
    const target = resolve(baseDir, cleanHref);
    if (!isWithinRoot(root, target)) {
      const context = baseHref === null ? '' : ` with <base href="${baseHref}">`;
      throw new Error(`${label}: data-analytics-href "${href}"${context} escapes ${root}`);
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
  const baseDirPath = new URL('.', baseUrl).pathname;

  // Multi-app site (e.g. desktop suite site/dicompare/index.html with base "/dicompare/")
  // or root-mounted bundle (base "/"): resolve relative to bundle root.
  if (decodeURIComponent(baseDirPath) === decodeURIComponent(htmlDirPath)) {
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
