// Fixed service bindings only. No student data, public URLs supplied by callers or test seats.
const target = 'https://engg1001.sciget.org';
const interval = 15 * 60 * 1000;
export async function inspectCourse(env) {
  const checks = { page: false, python: false, rooms: false };
  try {
    const page = await env.ASSETS.fetch(new Request(target + '/'));
    checks.page = page.ok && (await page.text()).includes('id="voyage"');
    const py = await env.ASSETS.fetch(
      new Request(target + '/kernel/pyodide.asm.wasm', { headers: { Range: 'bytes=0-3' } }),
    );
    checks.python = py.status === 206 && new Uint8Array(await py.arrayBuffer()).join(',') === '0,97,115,109';
    if (py.status !== 206) {
      checks.python = py.ok && py.headers.get('content-type')?.includes('application/wasm') === true;
      await py.body?.cancel();
    }
  } catch {
    /* report the failed check below */
  }
  return checks;
}
export async function monitor(env) {
  const result = await inspectCourse(env);
  const service = env.CLASSROOMS.get(env.CLASSROOMS.idFromName('service:health'));
  const response = await service.fetch('https://internal/health', {
    method: 'POST',
    body: JSON.stringify(result),
  });
  if (!response.ok || !result.page || !result.python)
    throw new Error('Course health check failed. Inspect /api/health.');
}
export function healthResult(last) {
  const overdue = !!last && Date.now() - last.at > interval * 3;
  return { ok: !!(last?.page && last?.python && last?.rooms) && !overdue, overdue, last: last || null };
}
export async function healthStorage(sql, request) {
  sql.exec('CREATE TABLE IF NOT EXISTS health (id INTEGER PRIMARY KEY, sample TEXT)');
  if (request.method === 'POST') {
    const { page, python } = await request.json();
    sql.exec(
      'INSERT OR REPLACE INTO health (id,sample) VALUES (1,?)',
      JSON.stringify({ at: Date.now(), page: page === true, python: python === true, rooms: true }),
    );
  }
  const row = sql.exec('SELECT sample FROM health WHERE id=1').toArray()[0];
  const data = healthResult(row ? JSON.parse(row.sample) : null);
  return Response.json(data, { status: !data.ok && row ? 503 : 200, headers: { 'Cache-Control': 'no-store' } });
}
