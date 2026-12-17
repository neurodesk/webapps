#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { formatReport, scanTestQuality } from './lib/test-quality.mjs';

export const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      json: { type: 'boolean', default: false },
    },
  });
  try {
    const report = scanTestQuality({
      cwd: root,
      files: positionals.length ? positionals.map((p) => resolve(process.cwd(), p)) : null,
    });
    if (values.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      const output = formatReport(report);
      if (report.findings.length) console.error(output);
      else console.log(output);
    }
    if (report.findings.length) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
