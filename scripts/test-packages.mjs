#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// SDC used to wait for the entire HMC registration dependency chain. These
// expensive, independent suites can start together on the other runner.
const numerical = ['@neurodesk/sdc', '@neurodesk/elastix', '@neurodesk/fireants', '@neurodesk/derm-compare'];
const components = '@neurodesk/webapp-components';

export function packageSuites(shard = 'all') {
  if (!['general', 'numerical', 'all'].includes(shard)) throw new Error(`Unknown package shard ${shard}`);
  const filters = shard === 'numerical' ? numerical : ['./packages/*', `!${components}`];
  const selected = shard === 'general' ? [...filters, ...numerical.map((name) => `!${name}`)] : filters;
  const suites = [{ filters: selected, script: 'test' }];
  // The components' browser checks belong to site-catalog.
  if (shard !== 'general') suites.push({ filters: [components], script: 'test:unit' });
  return suites;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const { filters, script } of packageSuites(process.env.CI_PACKAGE_SHARD)) {
    const args = filters.flatMap((name) => ['--filter', name]);
    execFileSync('pnpm', [...args, 'run', script], { stdio: 'inherit' });
  }
}
