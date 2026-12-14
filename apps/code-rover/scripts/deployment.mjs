// Course-only release guard. Never change bindings, secrets, migrations or another Worker.
import { appendFileSync, readFileSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
const check = (id) => {
  if (typeof id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id))
    throw Error('Missing Worker version ID.');
  return id;
};
export function deployed(log) {
  return check(/Current Version ID:\s*([a-f0-9-]+)/i.exec(stripVTControlCharacters(log))?.[1]);
}
export function single(deployment) {
  const versions = deployment?.versions;
  if (versions?.length !== 1 || versions[0].percentage !== 100) throw Error('Expected one active Worker at 100%.');
  return check(versions[0].version_id);
}
export async function restore(previous, candidate, request) {
  check(previous);
  check(candidate);
  const { deployments } = await request();
  const active = single(deployments[0]);
  if (active === previous) return;
  if (active !== candidate || single(deployments[1]) !== previous)
    throw Error('A different deployment is active or intervened. No rollback performed.');
  await request({ strategy: 'percentage', versions: [{ version_id: previous, percentage: 100 }] });
  for (let i = 0; i < 6; i++) {
    if (single((await request()).deployments[0]) === previous) return;
    await delay(3000);
  }
  throw Error('Could not verify the restored version.');
}
// Wrangler can activate the code and then fail configuring a trigger, before
// printing a version ID. Identify this run by its own plain-text marker. A
// change in the current id alone isn't sufficient authority to roll it back.
export async function recoverRelease(previous, candidate, release, api) {
  check(previous);
  if (!candidate) {
    const { deployments } = await api();
    const active = single(deployments[0]);
    if (active === previous) return;
    if (single(deployments[1]) !== previous || !release)
      throw Error('Unknown deployment. Check the active version.');
    const version = await api(undefined, active);
    const marker = version.resources?.bindings?.find(
      (b) => b.type === 'plain_text' && b.name === 'ENGG1001_RELEASE',
    );
    if (marker?.text !== release) throw Error('Active version belongs to a different release.');
    candidate = active;
  }
  return restore(previous, candidate, api);
}
async function request(body, version) {
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = process.env;
  if (!account || !token) throw Error('Missing Cloudflare deployment credentials.');
  const response = await fetch(
    'https://api.cloudflare.com/client/v4/accounts/' +
      encodeURIComponent(account) +
      '/workers/scripts/engg1001-sciget-org/' +
      (version ? 'versions/' + check(version) : 'deployments'),
    {
      method: body ? 'POST' : 'GET',
      signal: AbortSignal.timeout(20000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    },
  );
  if (!response.ok) throw Error('Cloudflare deployment request failed (HTTP ' + response.status + ').');
  const data = await response.json();
  if (!data.success) throw Error('Cloudflare rejected the deployment request.');
  return data.result;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv[2];
  if (mode === 'restore') {
    await recoverRelease(process.env.PREVIOUS, process.env.CANDIDATE, process.env.RELEASE_TAG, request);
    console.log('Previous Worker version verified.');
  } else {
    if (!['previous', 'candidate'].includes(mode)) throw Error('Unknown operation.');
    const id =
      mode === 'previous'
        ? single((await request()).deployments[0])
        : deployed(readFileSync(process.argv[3], 'utf8'));
    appendFileSync(process.env.GITHUB_OUTPUT, 'version=' + id + '\n');
  }
}
