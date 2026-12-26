import { readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

const ANALYTICS_HOST = /(?:cloudflareinsights|googletagmanager|google-analytics|analytics\.google)/i;
const SCRIPT_ELEMENT = /<script\b[^>]*>[\s\S]*?<\/script\s*>/gi;
const SCRIPT_OPEN_TAG = /<script\b[^>]*>/gi;
const META_ELEMENT = /[ \t]*<meta\b[^>]*>\r?\n?/gi;
const SCRIPT_SRC_ATTR = /\bsrc=(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const APP_SHELL_ATTR = /\bdata-neurodesk-app-shell(?=[\s=>])/i;
const GA4_META_NAME_ATTR = /\bname=(?:"neurodesk-ga4-measurement-id"|'neurodesk-ga4-measurement-id')/i;
const GA4_MEASUREMENT_ID_ATTR = /\s+data-ga4-measurement-id=(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;
const ANALYTICS_HREF_ATTR = /\bdata-analytics-href=(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;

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

function removeElements(html, pattern, shouldRemove) {
  let current = html;
  for (;;) {
    let next = '';
    let cursor = 0;
    for (const match of current.matchAll(pattern)) {
      if (!shouldRemove(match[0])) continue;
      next += current.slice(cursor, match.index);
      cursor = match.index + match[0].length;
    }
    if (cursor === 0) return current;
    next += current.slice(cursor);
    if (next === current) return current;
    current = next;
  }
}

function stripShellMeasurementIds(html) {
  let current = html;
  for (;;) {
    let next = '';
    let cursor = 0;
    for (const match of current.matchAll(SCRIPT_OPEN_TAG)) {
      const tag = match[0];
      if (!APP_SHELL_ATTR.test(tag)) continue;
      const stripped = tag.replace(GA4_MEASUREMENT_ID_ATTR, '');
      if (stripped === tag) continue;
      next += current.slice(cursor, match.index) + stripped;
      cursor = match.index + tag.length;
    }
    if (cursor === 0) return current;
    next += current.slice(cursor);
    if (next === current) return current;
    current = next;
  }
}

function isExternalAnalyticsScript(element) {
  const openEnd = element.indexOf('>');
  const openTag = openEnd >= 0 ? element.slice(0, openEnd + 1) : element;
  const srcMatch = openTag.match(SCRIPT_SRC_ATTR);
  const src = srcMatch ? (srcMatch[1] ?? srcMatch[2] ?? srcMatch[3] ?? '') : '';
  return ANALYTICS_HOST.test(src);
}

export function stripAnalyticsFromHtml(html) {
  let current = html;
  for (;;) {
    let next = removeElements(current, SCRIPT_ELEMENT, isExternalAnalyticsScript);
    next = stripShellMeasurementIds(next);
    next = removeElements(next, META_ELEMENT, (tag) => GA4_META_NAME_ATTR.test(tag));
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
        for (const [tag] of updated.matchAll(SCRIPT_OPEN_TAG)) {
          if (!APP_SHELL_ATTR.test(tag)) continue;
          const match = tag.match(ANALYTICS_HREF_ATTR);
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
