// What an app batch job of ci.yml runs for each of its apps, and the lines of
// its log that say which apps it holds and which of them failed. The job is
// named by its batch, not by an app, so a later run on main reads them.

// The scripts of each suite, in order: package scripts, or a root script that
// takes the app. An app stops at its first failure, except for an `always`
// script, which reports independently. An `optional` script needs its flag.
const BUILD = { script: 'build' };
const BROWSER = { script: 'test:e2e', env: { NEURODESK_E2E_PREBUILT: '1' } };
const DESKTOP = { script: 'desktop-check', root: 'scripts/desktop-check.mjs', optional: true };
export const BATCH_SUITES = Object.freeze({
  unit: [{ script: 'test' }, BUILD],
  browser: [BUILD, BROWSER, DESKTOP],
  // Unit tests run last so they cannot change the build the browser tests load.
  'browser-and-unit': [BUILD, BROWSER, DESKTOP, { script: 'test', always: true }],
});

// The runner prints a random key before it starts any app and repeats it in its
// result, so the output of an app cannot pass for one.
export const keyLine = (key) => `App batch key: ${key}`;
export const resultLine = (key, { passed, failed }) => `App batch result ${key}: ${JSON.stringify({ passed, failed })}`;

// The { passed, failed } app ids a batch job's log reports. A job that stopped
// before its result passed nothing: every app it listed first counts as failed.
// Null when the log does not list the apps. A line without its end may be cut
// short and does not count.
export function batchResult(log) {
  const first = (label) => log.match(new RegExp(`^(?:[\\dT:.-]+Z )?${label}: (.*?)\\r?\\n`, 'm'))?.[1];
  const apps = first('App batch')?.split(' ');
  if (!apps) return null;
  const key = first('App batch key');
  const result = key && first(`App batch result ${key}`);
  return result ? JSON.parse(result) : { passed: [], failed: apps };
}
