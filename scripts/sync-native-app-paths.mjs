#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { repoRoot } from './lib/apps-registry.mjs';
import { portableAppPaths } from './lib/portable-app-paths.mjs';

const GATE_JOB_BLOCK = /^ {2}gate:\n(?:(?: {4}[^\n]*|\s*)\n)*/m;
const PORTABLE_JOB_BLOCK = /^ {2}portable:\n(?:(?: {4}[^\n]*|\s*)\n)*/m;

function formatMultilineValue(indent, items) {
  return `|\n${items.map((entry) => `${indent}  ${entry}`).join('\n')}\n`;
}

function setWithMultiline(jobText, key, items, anchorKey) {
  const existing = new RegExp(`(^ {6}${key}: \\|\\n)(?: {8}[^\\n]*\\n)+`, 'm');
  const replacement = `      ${key}: ${formatMultilineValue('      ', items)}`;
  if (existing.test(jobText)) {
    return jobText.replace(existing, replacement);
  }
  const anchor = new RegExp(`(^ {6}${anchorKey}:[^\\n]*\\n(?: {8}[^\\n]*\\n)*)`, 'm');
  if (!anchor.test(jobText)) {
    throw new Error(`missing with.${anchorKey} anchor to insert ${key}`);
  }
  return jobText.replace(anchor, `$1${replacement}`);
}

function replaceAppGlobInSection(source, eventKey, app, paths) {
  const sectionPattern = new RegExp(`(^ {2}${eventKey}:\\n(?: {4}[^\\n]*\\n|\\s*\\n)*? {4}paths:\\n)((?: {6}- [^\\n]*\\n)+)`, 'm');
  const match = sectionPattern.exec(source);
  if (!match) return source;
  const lines = match[2].split('\n').filter(Boolean);
  const ownPrefix = new RegExp(`^\\s*- ['"]?apps/${app}/`);
  const firstOwnIdx = lines.findIndex((line) => ownPrefix.test(line));
  if (firstOwnIdx < 0) return source;
  // Replace only the owning app's lines (and deduplicate any path already listed);
  // preserve manually declared cross-app triggers that are not in the generated list.
  const entrySet = new Set(paths);
  const lineValue = (line) => line.replace(/^\s*-\s*['"]?/, '').replace(/['"]?\s*$/, '');
  const kept = lines.filter((line) => !ownPrefix.test(line) && !entrySet.has(lineValue(line)));
  const before = lines.slice(0, firstOwnIdx).filter((line) => !ownPrefix.test(line) && !entrySet.has(lineValue(line)));
  const after = kept.slice(before.length);
  const inserted = paths.map((entry) => `      - '${entry}'`);
  const nextLines = [...before, ...inserted, ...after];
  const replacedList = `${nextLines.join('\n')}\n`;
  return source.slice(0, match.index) + match[1] + replacedList + source.slice(match.index + match[0].length);
}

function ensurePortableAppOnlyGate(portableText) {
  let updated = portableText;
  // Ensure `gate` is listed in `needs`.
  const needsLine = /^ {4}needs: ([^\n]+)\n/m.exec(updated);
  if (!needsLine) {
    throw new Error('portable job missing needs');
  }
  const rawNeeds = needsLine[1].trim();
  const list = rawNeeds.startsWith('[')
    ? rawNeeds.slice(1, -1).split(',').map((s) => s.trim()).filter(Boolean)
    : [rawNeeds];
  if (!list.includes('gate')) {
    const nextNeeds = `[gate, ${list.join(', ')}]`;
    updated = updated.replace(needsLine[0], `    needs: ${nextNeeds}\n`);
  }
  // Ensure `if` skips portable when gate reports `app_only == 'true'`.
  const clause = "needs.gate.outputs.app_only != 'true'";
  const ifLine = /^ {4}if: ([^\n]+)\n/m.exec(updated);
  if (ifLine) {
    if (!ifLine[1].includes('app_only')) {
      const expr = ifLine[1].trim();
      const nextExpr = expr.startsWith('${{')
        ? `\${{ ${expr.slice(3, -2).trim()} && ${clause} }}`
        : `${expr} && ${clause}`;
      updated = updated.replace(ifLine[0], `    if: ${nextExpr}\n`);
    }
  } else {
    updated = updated.replace(/^ {4}needs: [^\n]+\n/m, `$&    if: ${clause}\n`);
  }
  return updated;
}

export function classifyNativePortableWorkflow(flow, appInfo) {
  const pkg = flow?.jobs?.portable?.with?.package;
  if (!pkg) return { kind: 'skip' };
  if (flow.jobs.portable.with.validation_app) return { kind: 'validation_app' };
  if (appInfo.computed || !appInfo.paths.length) return { kind: 'computed' };
  const prPaths = flow.on?.pull_request?.paths ?? [];
  const hasAppGlob = prPaths.some((p) => /^apps\/[^/*]+\/\*\*$/.test(p));
  const otherJobs = Object.keys(flow.jobs ?? {}).filter((id) => id !== 'gate' && id !== 'portable');
  if (otherJobs.length === 0) {
    // Portable-only workflow: narrow trigger paths directly (whether currently apps/<id>/** or already narrowed).
    const hasAnyAppPath = prPaths.some((p) => p.startsWith('apps/'));
    if (!hasAnyAppPath) return { kind: 'no_app_paths' };
    return { kind: 'portable_only', appGlob: `apps/${appInfo.app}/**` };
  }
  if (!hasAppGlob) return { kind: 'no_app_glob' };
  return { kind: 'mixed', appGlob: `apps/${appInfo.app}/**` };
}

function restoreOwnAppGlobInSection(source, eventKey, app) {
  const sectionPattern = new RegExp(`(^ {2}${eventKey}:\\n(?: {4}[^\\n]*\\n|\\s*\\n)*? {4}paths:\\n)((?: {6}- [^\\n]*\\n)+)`, 'm');
  const match = sectionPattern.exec(source);
  if (!match) return source;
  const lines = match[2].split('\n').filter(Boolean);
  const ownPrefix = new RegExp(`^\\s*- ['"]?apps/${app}/`);
  const firstOwnIdx = lines.findIndex((line) => ownPrefix.test(line));
  if (firstOwnIdx < 0) return source;
  const kept = lines.filter((line) => !ownPrefix.test(line));
  const nextLines = [...kept.slice(0, firstOwnIdx), `      - 'apps/${app}/**'`, ...kept.slice(firstOwnIdx)];
  const replacedList = `${nextLines.join('\n')}\n`;
  return source.slice(0, match.index) + match[1] + replacedList + source.slice(match.index + match[0].length);
}

function removeWithMultiline(jobText, key) {
  const existing = new RegExp(`^ {6}${key}: \\|\\n(?: {8}[^\\n]*\\n)+`, 'm');
  return jobText.replace(existing, '');
}

function removePortableAppOnlyGate(portableText) {
  let updated = portableText;
  updated = updated.replace(/^ {4}if: needs\.gate\.outputs\.app_only != 'true'\n/m, '');
  updated = updated.replace(/ && needs\.gate\.outputs\.app_only != 'true'/g, '');
  return updated;
}

export function syncNativeAppPathsInSource(file, source, appInfo) {
  const flow = YAML.parse(source);
  const cls = classifyNativePortableWorkflow(flow, appInfo);
  if (cls.kind === 'computed') {
    const hasAllowed = typeof flow?.jobs?.portable?.with?.allowed_app_paths === 'string';
    const hasPortableGate = typeof flow?.jobs?.gate?.with?.portable_app_paths === 'string';
    const hasAppOnly = String(flow?.jobs?.portable?.if ?? '').includes('app_only');
    if (!hasAllowed && !hasPortableGate && !hasAppOnly) return source;
    let updated = source;
    const otherJobs = Object.keys(flow.jobs ?? {}).filter((id) => id !== 'gate' && id !== 'portable');
    if (otherJobs.length === 0 && hasAllowed && appInfo.app) {
      updated = restoreOwnAppGlobInSection(updated, 'pull_request', appInfo.app);
      updated = restoreOwnAppGlobInSection(updated, 'push', appInfo.app);
    }
    if (hasPortableGate) {
      const gateMatch = GATE_JOB_BLOCK.exec(updated);
      if (gateMatch) {
        const nextGate = removeWithMultiline(gateMatch[0], 'portable_app_paths');
        updated = updated.slice(0, gateMatch.index) + nextGate + updated.slice(gateMatch.index + gateMatch[0].length);
      }
    }
    const portableMatch = PORTABLE_JOB_BLOCK.exec(updated);
    if (portableMatch) {
      let nextPortable = removeWithMultiline(portableMatch[0], 'allowed_app_paths');
      if (hasAppOnly) nextPortable = removePortableAppOnlyGate(nextPortable);
      updated = updated.slice(0, portableMatch.index) + nextPortable + updated.slice(portableMatch.index + portableMatch[0].length);
    }
    return updated;
  }
  if (cls.kind !== 'portable_only' && cls.kind !== 'mixed') return source;

  let updated = source;

  if (cls.kind === 'portable_only') {
    updated = replaceAppGlobInSection(updated, 'pull_request', appInfo.app, appInfo.paths);
    updated = replaceAppGlobInSection(updated, 'push', appInfo.app, appInfo.paths);
  } else {
    // Mixed workflow: keep apps/<id>/** in triggers for browser/reference jobs,
    // declare portable_app_paths in gate, and gate portable on app_only != 'true'.
    const gateMatch = GATE_JOB_BLOCK.exec(updated);
    if (!gateMatch) throw new Error(`${file}: missing gate job block`);
    const nextGate = setWithMultiline(gateMatch[0], 'portable_app_paths', appInfo.paths, 'workflow');
    updated = updated.slice(0, gateMatch.index) + nextGate + updated.slice(gateMatch.index + gateMatch[0].length);
  }

  const portableMatch = PORTABLE_JOB_BLOCK.exec(updated);
  if (!portableMatch) throw new Error(`${file}: missing portable job block`);
  let nextPortable = setWithMultiline(portableMatch[0], 'allowed_app_paths', appInfo.paths, 'package');
  if (cls.kind === 'mixed') {
    nextPortable = ensurePortableAppOnlyGate(nextPortable);
  }
  updated = updated.slice(0, portableMatch.index) + nextPortable + updated.slice(portableMatch.index + portableMatch[0].length);

  return updated;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const check = process.argv.includes('--check');
  const dir = `${repoRoot}/.github/workflows`;
  let touched = 0;
  for (const file of (await readdir(dir)).sort()) {
    if (!file.endsWith('-native.yml')) continue;
    const path = `${dir}/${file}`;
    const source = await readFile(path, 'utf8');
    const flow = YAML.parse(source);
    const pkg = flow.jobs?.portable?.with?.package;
    if (!pkg) continue;
    const appInfo = portableAppPaths(repoRoot, pkg);
    const updated = syncNativeAppPathsInSource(file, source, appInfo);
    if (updated === source) continue;
    if (check) throw new Error(`${file}: run node scripts/sync-native-app-paths.mjs`);
    await writeFile(path, updated);
    touched += 1;
  }
  console.log(check ? 'All native portable app paths are in sync.' : `Synced ${touched} native workflow file(s).`);
}
