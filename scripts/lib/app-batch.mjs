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

// The { passed, failed } app ids a batch job's log reports, or null when the
// log does not list the batch. The job prints that list before it runs any
// app, so the first one is its own. A line without its end may be cut short
// and does not count. The output of an app can look like a result, and a job
// that stopped early has none: unless the log holds one result that covers
// exactly the listed apps, every one of them failed.
export function batchResult(log) {
  const lines = (prefix) => [...log.matchAll(new RegExp(`^(?:[\\dT:.-]+Z )?${prefix}: (.*?)\\r?\\n`, 'gm'))].map((match) => match[1]);
  const apps = lines('App batch')[0]?.split(' ');
  if (!apps) return null;
  const results = lines('App batch result');
  try {
    const { passed, failed } = JSON.parse(results[0]);
    if (results.length === 1 && [...passed, ...failed].sort().join(' ') === [...apps].sort().join(' ')) return { passed, failed };
  } catch {
    // Not a result: a line cut short, or the output of an app.
  }
  return { passed: [], failed: apps };
}
