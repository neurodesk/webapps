#!/usr/bin/env node
// Checks that every link the Standalone dialogs offer still resolves: release
// downloads, Apptainer images, container registry tags and OpenRecon recipes in
// registry/standalone.json, and the container records in
// registry/neurocontainers.json they are copied from. Neurocontainers removes a superseded .simg when it
// rebuilds a version, so these links break without any change here; the nightly
// standalone-links workflow runs this rather than pull requests, because the
// result depends on the network, not on the change.
//
//   node scripts/check-standalone-links.mjs [catalog.json ...]
import { existsSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const CONCURRENCY = 8;
const ATTEMPTS = 4;
const TIMEOUT_MS = 30_000;
const USER_AGENT = 'neurodesk-webapps-link-check (+https://github.com/neurodesk/webapps)';
const DOCKER_HUB_HOSTS = new Set(['docker.io', 'index.docker.io', 'registry-1.docker.io']);
const OCI_MANIFEST_URL = /^https:\/\/[^/]+\/v2\/.+\/manifests\/[^/]+$/;
const OCI_MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

function encodeDigest(digest) {
  const colon = digest.indexOf(':');
  if (colon < 0) return encodeURIComponent(digest);
  return `${encodeURIComponent(digest.slice(0, colon))}:${encodeURIComponent(digest.slice(colon + 1))}`;
}

// The registry API URL that exists only while `image` (`[registry/]repo[:tag][@digest]`)
// is published. Docker Hub tag references use the unauthenticated Hub v2 tag endpoint;
// digest-pinned references and other OCI registries (such as ghcr.io or quay.io) use
// the OCI Distribution v2 manifest endpoint.
export function dockerImageUrl(image) {
  const at = image.indexOf('@');
  const name = at >= 0 ? image.slice(0, at) : image;
  const digest = at >= 0 ? image.slice(at + 1) : null;
  const colon = name.lastIndexOf(':');
  const hasTag = colon > name.lastIndexOf('/');
  const fullRepository = hasTag ? name.slice(0, colon) : name;
  const tag = hasTag ? name.slice(colon + 1) : null;
  const slash = fullRepository.indexOf('/');
  const first = slash >= 0 ? fullRepository.slice(0, slash) : '';
  const hasRegistry = slash >= 0 && (first.includes('.') || first.includes(':') || first === 'localhost');
  const registry = hasRegistry ? first : null;
  const repository = hasRegistry ? fullRepository.slice(slash + 1) : fullRepository;
  if (!registry || DOCKER_HUB_HOSTS.has(registry.toLowerCase())) {
    const path = repository.includes('/') ? repository : `library/${repository}`;
    if (digest) {
      return `https://registry-1.docker.io/v2/${path}/manifests/${encodeDigest(digest)}`;
    }
    return `https://hub.docker.com/v2/repositories/${path}/tags/${encodeURIComponent(tag ?? 'latest')}`;
  }
  const reference = digest ? encodeDigest(digest) : encodeURIComponent(tag ?? 'latest');
  return `https://${registry}/v2/${repository}/manifests/${reference}`;
}

// Adds every remote link in `catalog` to `links`, a map from URL to the paths
// (below `root`) that name it, and returns the map. Any https string value counts, so a new URL field is checked without
// changing this; Docker images and OpenRecon recipes are names, so they are
// turned into the URLs that prove they exist.
export function standaloneLinks(catalog, links = new Map(), root = '$') {
  const add = (url, where) => {
    if (!links.has(url)) links.set(url, []);
    links.get(url).push(where);
  };
  const walk = (value, path) => {
    if (typeof value === 'string') {
      if (/^https:\/\//.test(value)) add(value, path);
      return;
    }
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      const where = Array.isArray(value) ? `${path}[${key}]` : `${path}.${key}`;
      if (key === 'dockerImage' && typeof child === 'string') add(dockerImageUrl(child), where);
      else if (key === 'openrecon' && child?.recipe) add(`https://github.com/neurodesk/openrecon/tree/main/recipes/${child.recipe}`, `${where}.recipe`);
      walk(child, where);
    }
  };
  walk(catalog, root);
  return links;
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const transient = (status) => status === 408 || status === 429 || status >= 500;

export function parseBearerChallenge(header) {
  if (typeof header !== 'string' || !header.trim()) return null;
  // Walk RFC 9110 challenges: <scheme> [token68 | auth-param *(, auth-param)]
  // without splitting on commas inside quoted-strings or leaking parameters
  // across adjacent schemes (e.g. a trailing Basic challenge).
  const token = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+/;
  let pos = 0;
  const skipWs = () => {
    while (pos < header.length && (header[pos] === ' ' || header[pos] === '\t')) pos += 1;
  };
  const readQuoted = () => {
    pos += 1; // opening "
    let out = '';
    while (pos < header.length) {
      const ch = header[pos++];
      if (ch === '\\' && pos < header.length) out += header[pos++];
      else if (ch === '"') return out;
      else out += ch;
    }
    return null;
  };
  const readToken = () => {
    const match = token.exec(header.slice(pos));
    if (!match) return null;
    pos += match[0].length;
    return match[0];
  };
  while (pos < header.length) {
    while (pos < header.length && (header[pos] === ' ' || header[pos] === '\t' || header[pos] === ',')) pos += 1;
    if (pos >= header.length) break;
    const scheme = readToken();
    if (!scheme) return null;
    const params = {};
    skipWs();
    if (header[pos] !== ',') {
      while (pos < header.length) {
        while (pos < header.length && (header[pos] === ' ' || header[pos] === '\t' || header[pos] === ',')) pos += 1;
        if (pos >= header.length) break;
        const saved = pos;
        const key = readToken();
        if (!key) break;
        skipWs();
        if (header[pos] !== '=') {
          if (Object.keys(params).length === 0 && (pos >= header.length || header[pos] === ',')) {
            break;
          }
          pos = saved;
          break;
        }
        pos += 1; // '='
        skipWs();
        const value = header[pos] === '"' ? readQuoted() : readToken();
        if (value === null) return null;
        params[key.toLowerCase()] = value;
        skipWs();
      }
    }
    if (scheme.toLowerCase() === 'bearer') {
      if (!params.realm || !/^https:\/\//i.test(params.realm)) continue;
      try {
        const tokenUrl = new URL(params.realm);
        if (params.service) tokenUrl.searchParams.set('service', params.service);
        if (params.scope) tokenUrl.searchParams.set('scope', params.scope);
        return tokenUrl.href;
      } catch {
        continue;
      }
    }
  }
  return null;
}

async function fetchBearerToken(tokenUrl, fetcher) {
  const response = await fetcher(tokenUrl, {
    method: 'GET',
    headers: { 'user-agent': USER_AGENT },
    redirect: 'follow',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (response.status < 200 || response.status >= 300) {
    await response.body?.cancel();
    return { ok: false, status: response.status };
  }
  const body = await response.json();
  const token = typeof body?.token === 'string' && body.token
    ? body.token
    : typeof body?.access_token === 'string' && body.access_token
      ? body.access_token
      : null;
  if (!token) return { ok: false, status: 401 };
  return { ok: true, token };
}

async function request(url, method, fetcher, extraHeaders = {}, oci = OCI_MANIFEST_URL.test(url)) {
  const headers = {
    'user-agent': USER_AGENT,
    ...(oci ? { accept: OCI_MANIFEST_ACCEPT } : {}),
    ...(method === 'GET' && !oci ? { range: 'bytes=0-0' } : {}),
    ...extraHeaders,
  };
  const response = await fetcher(url, { method, headers, redirect: 'follow', signal: AbortSignal.timeout(TIMEOUT_MS) });
  await response.body?.cancel();
  return {
    status: response.status,
    authenticate: response.headers?.get?.('www-authenticate') ?? null,
    finalUrl: typeof response.url === 'string' && /^https:\/\//i.test(response.url) ? response.url : url,
  };
}

async function sendWithOciAuth(url, method, fetcher, oci, extraHeaders) {
  let response = await request(url, method, fetcher, extraHeaders, oci);
  if (oci && response.status === 401 && !extraHeaders.authorization) {
    const tokenUrl = parseBearerChallenge(response.authenticate);
    if (tokenUrl) {
      const auth = await fetchBearerToken(tokenUrl, fetcher);
      if (!auth.ok) return { status: auth.status, headers: extraHeaders, finalUrl: response.finalUrl, authFailed: true };
      const authedHeaders = { ...extraHeaders, authorization: `Bearer ${auth.token}` };
      response = await request(response.finalUrl, method, fetcher, authedHeaders, oci);
      return { status: response.status, headers: authedHeaders, finalUrl: response.finalUrl, authFailed: false };
    }
  }
  return { status: response.status, headers: extraHeaders, finalUrl: response.finalUrl, authFailed: false };
}

// The final status of `url`: HEAD, exchanging an anonymous OCI Bearer token when
// a registry manifest endpoint responds with 401, falling back to a one-byte GET
// for servers that refuse HEAD, and retrying network errors and transient statuses.
export async function checkLink(url, { fetcher = fetch, attempts = ATTEMPTS, backoffMs = 5000 } = {}) {
  let result;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const oci = OCI_MANIFEST_URL.test(url);
      let step = await sendWithOciAuth(url, 'HEAD', fetcher, oci, {});
      if (!step.authFailed && [403, 405, 501].includes(step.status)) {
        step = await sendWithOciAuth(step.finalUrl, 'GET', fetcher, oci, step.headers);
      }
      result = { ok: step.status >= 200 && step.status < 300, status: step.status };
      if (result.ok || !transient(step.status)) return result;
    } catch (error) {
      result = { ok: false, status: error.cause?.code || error.name || 'error' };
    }
    if (attempt < attempts) await sleep(backoffMs * 2 ** (attempt - 1));
  }
  return result;
}

export async function checkLinks(links, { concurrency = CONCURRENCY, ...options } = {}) {
  const results = new Array(links.length);
  let next = 0;
  const worker = async () => {
    while (next < links.length) {
      const index = next++;
      results[index] = { ...links[index], ...(await checkLink(links[index].url, options)) };
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, links.length) }, worker));
  return results;
}

async function main() {
  const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const files = process.argv.length > 2 ? process.argv.slice(2) : ['registry/standalone.json', 'registry/neurocontainers.json'];
  const found = new Map();
  for (const file of files) standaloneLinks(JSON.parse(await readFile(resolve(repoRoot, file), 'utf8')), found, file);
  const links = [...found].map(([url, where]) => ({ url, where }));
  const results = await checkLinks(links);
  for (const result of results) console.log(`${result.ok ? 'ok  ' : 'FAIL'} ${result.status} ${result.url}`);
  const failed = results.filter((result) => !result.ok);
  if (!failed.length) {
    console.log(`\nAll ${results.length} Standalone links resolve.`);
    return;
  }
  console.error(`\n${failed.length} of ${results.length} Standalone links do not resolve:`);
  for (const result of failed) {
    console.error(`- ${result.url} (${result.status})`);
    for (const where of result.where) console.error(`    ${where}`);
  }
  process.exitCode = 1;
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) await main();
