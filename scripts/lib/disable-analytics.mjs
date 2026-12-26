import { readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

const ANALYTICS_HOST = /(?:cloudflareinsights|googletagmanager|google-analytics|analytics\.google)/i;
const SCRIPT_SRC_ATTR = /\bsrc=(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const APP_SHELL_ATTR = /\bdata-neurodesk-app-shell(?=[\s=>])/i;
const GA4_META_NAME_ATTR = /\bname=(?:"neurodesk-ga4-measurement-id"|'neurodesk-ga4-measurement-id')/i;
const GA4_MEASUREMENT_ID_ATTR = /\s+data-ga4-measurement-id=(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;
const ANALYTICS_HREF_ATTR = /\bdata-analytics-href=(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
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

function findMetaElements(html) {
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
    if (!lower.startsWith('<meta', lt) || (html[lt + 5] && !TAG_NAME_BOUNDARY.test(html[lt + 5]))) {
      i = lt + 1;
      continue;
    }
    const tagEnd = findTagEnd(html, lt + 5);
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

function isExternalAnalyticsOpenTag(openTag) {
  const srcMatch = openTag.match(SCRIPT_SRC_ATTR);
  const src = srcMatch ? (srcMatch[1] ?? srcMatch[2] ?? srcMatch[3] ?? '') : '';
  return ANALYTICS_HOST.test(src);
}

function stripAnalyticsPass(html) {
  let next = '';
  let cursor = 0;
  for (const element of findScriptElements(html)) {
    const openTag = html.slice(element.start, element.openEnd);
    if (!element.openOnly && isExternalAnalyticsOpenTag(openTag)) {
      next += html.slice(cursor, element.start);
      cursor = element.end;
      continue;
    }
    if (APP_SHELL_ATTR.test(openTag)) {
      const stripped = openTag.replace(GA4_MEASUREMENT_ID_ATTR, '');
      if (stripped !== openTag) {
        next += html.slice(cursor, element.start) + stripped;
        cursor = element.openEnd;
      }
    }
  }
  const afterScripts = cursor === 0 ? html : next + html.slice(cursor);

  next = '';
  cursor = 0;
  for (const meta of findMetaElements(afterScripts)) {
    const tag = afterScripts.slice(meta.start, meta.end);
    if (!GA4_META_NAME_ATTR.test(tag)) continue;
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

/**
 * Replaces every `analytics.js` under `directory` with a no-op module and strips
 * external analytics script tags and GA4 measurement ids from HTML files.
 * Verifies that every app shell `data-analytics-href` resolves to a stubbed
 * `analytics.js` inside `directory`.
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
        for (const element of findScriptElements(updated)) {
          const openTag = updated.slice(element.start, element.openEnd);
          if (!APP_SHELL_ATTR.test(openTag)) continue;
          const match = openTag.match(ANALYTICS_HREF_ATTR);
          if (!match) {
            throw new Error(`${relative(root, path)}: app shell script tag is missing data-analytics-href`);
          }
          shellAnalyticsRefs.push({ htmlPath: path, href: match[1] ?? match[2] ?? match[3] ?? '' });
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

  for (const { htmlPath, href } of shellAnalyticsRefs) {
    const cleanHref = href.split(/[?#]/)[0];
    if (!cleanHref || /^[a-z][a-z0-9+.-]*:/i.test(cleanHref) || cleanHref.startsWith('//') || cleanHref.startsWith('/')) {
      throw new Error(`${relative(root, htmlPath)}: unsupported data-analytics-href "${href}"`);
    }
    const resolvedTarget = resolve(dirname(htmlPath), cleanHref);
    const rel = relative(root, resolvedTarget);
    if (!rel || rel.startsWith('..') || isAbsolute(rel) || !stubbedAnalytics.has(resolvedTarget)) {
      throw new Error(`${relative(root, htmlPath)}: data-analytics-href "${href}" does not resolve to a disabled analytics.js inside ${root}`);
    }
  }

  return {
    analyticsFiles: stubbedAnalytics.size,
    htmlFiles,
    strippedHtmlFiles,
  };
}
