// What an app batch job of ci.yml runs for each of its apps, and the lines of
// its log that say which apps it holds and which of them failed. The job is
// named by its batch, not by an app, so a later run on main reads them.

// The package scripts of each suite, in order. An app stops at its first
// failure, except for an `always` script, which reports independently.
const BUILD = { script: 'build' };
const BROWSER = { script: 'test:e2e', env: { NEURODESK_E2E_PREBUILT: '1' } };
export const BATCH_SUITES = Object.freeze({
  unit: [{ script: 'test' }, BUILD],
  browser: [BUILD, BROWSER],
  // Unit tests run last so they cannot change the build the browser tests load.
  'browser-and-unit': [BUILD, BROWSER, { script: 'test', always: true }],
});

export const resultLine = ({ passed, failed }) => `App batch result: ${JSON.stringify({ passed, failed })}`;

// The { passed, failed } app ids a batch job's log reports. A job that stopped
// before its result passed nothing: every app it listed first counts as failed.
// Null when the log holds neither line, or more than one.
export function batchResult(log) {
  const lines = (prefix) => [...log.matchAll(new RegExp(`^(?:[\\dT:.-]+Z )?${prefix}: (.*?)\\r?$`, 'gm'))].map((match) => match[1]);
  const results = lines('App batch result');
  if (results.length === 1) {
    try {
      return JSON.parse(results[0]);
    } catch {
      return null;
    }
  }
  const listed = lines('App batch');
  return results.length === 0 && listed.length === 1 ? { passed: [], failed: listed[0].split(' ') } : null;
}
