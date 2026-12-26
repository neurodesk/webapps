import { readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

const ANALYTICS_SCRIPT_TAG = /<script\b[^>]*\bsrc=(?:["'][^"']*(?:cloudflareinsights|googletagmanager|google-analytics|analytics\.google)[^"']*["']|[^\s>]*(?:cloudflareinsights|googletagmanager|google-analytics|analytics\.google)[^\s>]*)[^>]*>[\s\S]*?<\/script>/gi;
const APP_SHELL_SCRIPT_TAG = /<script\b[^>]*\bdata-neurodesk-app-shell(?=[\s=>])[^>]*>/gi;
const GA4_MEASUREMENT_ID_ATTR = /\s+data-ga4-measurement-id=(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;
const GA4_META_TAG = /[ \t]*<meta\b[^>]*\bname=["']neurodesk-ga4-measurement-id["'][^>]*>\r?\n?/gi;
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

export function stripAnalyticsFromHtml(html) {
  return html
    .replace(ANALYTICS_SCRIPT_TAG, '')
    .replace(APP_SHELL_SCRIPT_TAG, (tag) => tag.replace(GA4_MEASUREMENT_ID_ATTR, ''))
    .replace(GA4_META_TAG, '');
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
        for (const [tag] of html.matchAll(APP_SHELL_SCRIPT_TAG)) {
          const match = tag.match(ANALYTICS_HREF_ATTR);
          if (!match) {
            throw new Error(`${relative(root, path)}: app shell script tag is missing data-analytics-href`);
          }
          shellAnalyticsRefs.push({ htmlPath: path, href: match[1] ?? match[2] ?? match[3] ?? '' });
        }
        const updated = stripAnalyticsFromHtml(html);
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
