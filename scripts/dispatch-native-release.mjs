#!/usr/bin/env node
// Start the native builds for an app release: one per release source, each attaching to the app's tag.
// Usage: node scripts/dispatch-native-release.mjs [--root DIR] APP TAG
import { existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { retryGh, runGh } from './lib/github-release.mjs';
import { nativeReleases, portableSpecs } from './lib/native-releases.mjs';

export async function dispatchNativeRelease({
  app,
  tag,
  root,
  gh = runGh,
  attempts = 5,
  baseDelayMs = 5000,
  sleep,
  log = console.warn,
}) {
  if (!app || !tag) throw new Error('Usage: dispatch-native-release.mjs [--root DIR] APP TAG');
  // External releases are built and published by their own repository.
  const specs = root ? await portableSpecs(root) : await portableSpecs();
  const sources = (nativeReleases(specs).get(app) ?? []).filter((source) => !source.external);
  if (!sources.length) {
    console.log(`${app}: no native command line`);
    return [];
  }
  const dispatched = [];
  for (const source of sources) {
    await retryGh(
      () => gh(['workflow', 'run', source.workflow, '--ref', tag, '-f', `${source.publishInput}=true`]),
      { attempts, baseDelayMs, ...(sleep ? { sleep } : {}), log, label: `gh workflow run ${source.workflow} (${tag})` },
    );
    console.log(`${app}: started ${source.workflow} at ${tag}`);
    dispatched.push(source.workflow);
  }
  return dispatched;
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { root: { type: 'string' } },
  });
  const [app, tag] = positionals;
  try {
    await dispatchNativeRelease({ app, tag, root: values.root });
  } catch (error) {
    if (error?.stderr) process.stderr.write(String(error.stderr));
    console.error(error?.message ?? String(error));
    process.exitCode = 1;
  }
}
