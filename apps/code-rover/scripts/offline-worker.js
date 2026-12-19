// Inserted only inside the course build of the existing isolation worker.
// The manifest is compiled into the worker so a modified cache cannot supply
// its own integrity data. The shell remains network-first when connected.
function practiceCache(files, version) {
  const prefix = 'engg1001-practice-';
  const name = prefix + version;
  const marker = '/.engg1001-ready';
  const size = Object.values(files).reduce((n, file) => n + file.bytes, 0);
  let downloading;
  const ours = async () => (await caches.keys()).filter(key => key.startsWith(prefix));
  async function complete(key) {
    return (await caches.has(key)) && Boolean(await (await caches.open(key)).match(marker));
  }
  async function digest(response, expected) {
    if (!response?.ok || response.redirected) throw new Error('Course download unavailable');
    const body = await response.arrayBuffer();
    const raw = await crypto.subtle.digest('SHA-256', body);
    const hash = Array.from(new Uint8Array(raw), n => n.toString(16).padStart(2, '0')).join('');
    if (hash !== expected.hash) throw new Error('Course file validation failed');
    return new Response(body, { headers: { 'Content-Type': expected.mime } });
  }
  async function install(report) {
    if (await complete(name)) return;
    const cache = await caches.open(name);
    const queue = Object.entries(files);
    let bytes = 0, failed;
    async function worker() {
      while (queue.length && !failed) {
        const [path, file] = queue.pop();
        try {
          const res = await fetch(path, { cache: 'reload', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(120000) });
          await cache.put(path, await digest(res, file));
          bytes += file.bytes;
          report?.({ bytes, size });
        } catch (error) {
          failed = new Error('Could not save ' + path + '. ' + error.message);
        }
      }
    }
    try {
      await Promise.all(Array.from({ length: 4 }, worker));
      if (failed) throw failed;
      await cache.put(marker, new Response(version));
    } catch (error) {
      await caches.delete(name);
      throw error;
    }
  }
  const save = report => downloading ??= install(report).finally(() => { downloading = null; });
  self.addEventListener('install', e => e.waitUntil((async () => {
    for (const key of await ours()) {
      if (key !== name && await complete(key)) {
        await save();
        break;
      }
    }
  })()));
  self.addEventListener('activate', e => e.waitUntil((async () => {
    if (await complete(name)) for (const key of await ours()) if (key !== name) await caches.delete(key);
  })()));
  self.addEventListener('message', e => {
    const action = e.data?.practice;
    if (!['info', 'save', 'remove', 'verify'].includes(action) || !e.ports[0]) return;
    const reply = data => e.ports[0].postMessage(data);
    let cancelled = false;
    if (action === 'verify') e.ports[0].onmessage = event => { cancelled = event.data === 'cancel'; };
    e.waitUntil((async () => {
      try {
        if (action === 'verify' && await complete(name)) {
          const cache = await caches.open(name);
          for (const [path, expected] of Object.entries(files)) {
            if (cancelled) return;
            await digest(await cache.match(path), expected);
          }
          if (!cancelled) reply({ verified: true, done: true });
          return;
        }
        if (action === 'save') await save(reply);
        if (action === 'remove') {
          await downloading?.catch(() => {});
          for (const key of await ours()) await caches.delete(key);
        }
        reply({ size, ready: await complete(name), done: true });
      } catch (error) { if (!cancelled) reply({ error: error.message, done: true }); }
      finally { if (action === 'verify') e.ports[0].close(); }
    })());
  });
  return async function fallback(request, next) {
    const url = new URL(request.url);
    const page = request.mode === 'navigate' && url.pathname === '/';
    if (request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/') ||
        (!page && url.search) || (page && ['room', 'live', 'display'].some(k => url.searchParams.has(k)))) return next();
    const path = url.pathname;
    if (!files[path] && path !== '/coi-serviceworker.js') return next();
    // Runtime files in the completed pack are pinned to this worker by digest.
    // Prefer that copy on a slow lecture link. Keep navigation network-first.
    if (path.startsWith('/kernel/') && await complete(name)) {
      try {
        return await digest(await (await caches.open(name)).match(path), files[path]);
      } catch {
        return digest(await next(), files[path]);
      }
    }
    try {
      const response = await next();
      if (response.status < 500 && response.status !== 404) return response;
      if (!(await complete(name))) return response;
    } catch (error) {
      if (!(await complete(name))) throw error;
    }
    if (path === '/coi-serviceworker.js') {
      return new Response('window.coiWillReload = Promise.resolve(false);', { headers: { 'Content-Type': 'application/javascript' } });
    }
    const cache = await caches.open(name);
    return digest(await cache.match(path), files[path]);
  };
}
