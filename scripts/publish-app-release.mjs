#!/usr/bin/env node
// Create or update an app GitHub release with transient-5xx retries and draft recovery.
// Usage: node scripts/publish-app-release.mjs --tag TAG --target SHA --title TITLE --archive PATH
import { existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { publishAppRelease } from './lib/github-release.mjs';

async function runPublishAppReleaseCli(argv = process.argv.slice(2), options = {}) {
  const { values } = parseArgs({
    args: argv,
    options: {
      tag: { type: 'string' },
      target: { type: 'string' },
      title: { type: 'string' },
      archive: { type: 'string' },
    },
  });
  if (!values.tag || !values.target || !values.title || !values.archive) {
    throw new Error('Usage: node scripts/publish-app-release.mjs --tag TAG --target SHA --title TITLE --archive PATH');
  }
  const result = await publishAppRelease({
    tag: values.tag,
    target: values.target,
    title: values.title,
    archive: values.archive,
    ...options,
  });
  console.log(`${result.tag}: ${result.action}`);
  return result;
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    await runPublishAppReleaseCli();
  } catch (error) {
    if (error?.stderr) process.stderr.write(String(error.stderr));
    console.error(error?.message ?? String(error));
    process.exitCode = 1;
  }
}
