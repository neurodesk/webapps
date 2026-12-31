import assert from 'node:assert/strict';
import test from 'node:test';
import { createTableRunController } from '../src/runner.js';
import { serveAnalysis } from '../src/worker.js';
import { CLEAR_LAST_EXC, createPythonAnalysis, RUN_WRAPPER } from '../src/python-runtime.js';

function createWarmWorkerFactory() {
  const workers = [];
  function createWorker() {
    const instance = {
      terminated: false,
      terminateCalls: 0,
      onmessage: null,
      onerror: null,
      posted: [],
      postMessage(payload) {
        this.posted.push(payload);
      },
      terminate() {
        this.terminated = true;
        this.terminateCalls += 1;
      },
      sendProgress(id, fraction, message) {
        if (!this.terminated) {
          this.onmessage?.({ data: { id, type: 'progress', fraction, message } });
        }
      },
      sendDone(id, result) {
        if (!this.terminated) {
          this.onmessage?.({ data: { id, type: 'done', result } });
        }
      },
      sendError(id, message, fatal = false) {
        if (!this.terminated) {
          this.onmessage?.({ data: { id, type: 'error', message, fatal } });
        }
      },
      crash(message) {
        if (!this.terminated) {
          this.onerror?.({ message });
        }
      },
    };
    workers.push(instance);
    return instance;
  }
  return { createWorker, workers };
}

test('reuses one warm worker across completed and caught error runs', async () => {
  const { createWorker, workers } = createWarmWorkerFactory();
  const runner = createTableRunController({ createWorker });

  const progressEvents = [];
  const run1 = runner.beginRun();
  const pending1 = run1.executeWorker({ files: ['iris.csv'] }, {
    onProgress: msg => progressEvents.push(msg),
  });
  assert.equal(workers.length, 1);
  assert.equal(runner.isWorkerBusy, true);
  workers[0].sendProgress(run1.runId, 0.25, 'Loading scipy locally…');
  workers[0].sendDone(run1.runId, { count: 150 });
  assert.deepEqual(await pending1, { count: 150 });
  run1.dispose();
  assert.equal(runner.isWorkerBusy, false);
  assert.equal(workers[0].terminated, false);
  assert.deepEqual(progressEvents, [{ id: 1, type: 'progress', fraction: 0.25, message: 'Loading scipy locally…' }]);

  const run2 = runner.beginRun();
  const pending2 = run2.executeWorker({ files: ['iris.csv'], parameters: { k: 1 } });
  workers[0].sendError(run2.runId, 'Choose at least two groups.');
  await assert.rejects(pending2, /Choose at least two groups\./);
  run2.dispose();
  assert.equal(workers.length, 1);
  assert.equal(workers[0].terminated, false);
  assert.equal(runner.isWorkerBusy, false);

  const run3 = runner.beginRun();
  const pending3 = run3.executeWorker({ files: ['iris.csv'], parameters: { k: 3 } });
  workers[0].sendDone(run3.runId, { stats: { Clusters: 3 } });
  assert.deepEqual(await pending3, { stats: { Clusters: 3 } });
  run3.dispose();

  assert.equal(workers.length, 1);
  assert.equal(workers[0].terminated, false);
  assert.deepEqual(workers[0].posted.map(payload => payload.id), [1, 2, 3]);
});

test('keeps an idle warm worker alive across supersedeActive and cancelActive', async () => {
  const { createWorker, workers } = createWarmWorkerFactory();
  const runner = createTableRunController({ createWorker });

  const run1 = runner.beginRun();
  const pending1 = run1.executeWorker({ files: ['data.csv'] });
  workers[0].sendDone(run1.runId, 'warm');
  assert.equal(await pending1, 'warm');
  run1.dispose();

  // Simulates settingsChanged() while worker is idle: ownership advances without killing Pyodide.
  runner.supersedeActive();
  assert.equal(runner.activeRunId, 2);
  assert.equal(workers[0].terminated, false);

  // Simulates clicking footer × during a post-worker async step while worker is idle.
  let releasePostWork;
  const postWork = new Promise(resolve => {
    releasePostWork = resolve;
  });
  const run2 = runner.beginRun();
  const pending2 = run2.executeWorker({ files: ['data.csv'], parameters: { x: 'a' } });
  workers[0].sendDone(run2.runId, 'done-2');
  await pending2;
  assert.equal(runner.isWorkerBusy, false);

  runner.cancelActive();
  releasePostWork();
  await postWork;

  assert.equal(run2.isOwner(), true);
  assert.equal(run2.isActive(), false);
  assert.equal(workers[0].terminated, false);
  run2.dispose();

  // Next run still reuses the original warm worker.
  const run3 = runner.beginRun();
  const pending3 = run3.executeWorker({ files: ['data.csv'], parameters: { x: 'b' } });
  workers[0].sendDone(run3.runId, 'reused');
  assert.equal(await pending3, 'reused');
  assert.equal(workers.length, 1);
  run3.dispose();
});

test('terminates a busy worker on cancelActive or supersedeActive and spawns a fresh worker', async () => {
  const { createWorker, workers } = createWarmWorkerFactory();
  const runner = createTableRunController({ createWorker });

  const run1 = runner.beginRun();
  const pending1 = run1.executeWorker({ files: ['slow.csv'], parameters: { n: 1000 } });
  assert.equal(runner.isWorkerBusy, true);
  runner.cancelActive();
  await assert.rejects(pending1, { name: 'AbortError' });
  assert.equal(run1.isOwner(), true);
  assert.equal(run1.isActive(), false);
  assert.equal(workers[0].terminated, true);
  assert.equal(workers[0].terminateCalls, 1);
  assert.equal(runner.isWorkerBusy, false);
  run1.dispose();

  const run2 = runner.beginRun();
  const pending2 = run2.executeWorker({ files: ['slow.csv'], parameters: { n: 2000 } });
  assert.equal(workers.length, 2);
  assert.equal(workers[1].terminated, false);

  // Starting run3 while run2 is busy supersedes run2 and terminates worker 1.
  const run3 = runner.beginRun();
  await assert.rejects(pending2, { name: 'AbortError' });
  assert.equal(run2.isOwner(), false);
  assert.equal(workers[1].terminated, true);
  run2.dispose();

  const pending3 = run3.executeWorker({ files: ['fast.csv'], parameters: { n: 10 } });
  assert.equal(workers.length, 3);
  workers[2].sendDone(run3.runId, 'fresh-ok');
  assert.equal(await pending3, 'fresh-ok');
  assert.equal(workers[2].terminated, false);
  run3.dispose();
});

test('terminates on uncaught worker crash and recovers on the next run', async () => {
  const { createWorker, workers } = createWarmWorkerFactory();
  const runner = createTableRunController({ createWorker });

  const run1 = runner.beginRun();
  const pending1 = run1.executeWorker({ files: ['bad.csv'] });
  workers[0].crash('Out of memory');
  await assert.rejects(pending1, /Out of memory/);
  assert.equal(workers[0].terminated, true);
  assert.equal(runner.isWorkerBusy, false);
  run1.dispose();

  const run2 = runner.beginRun();
  const pending2 = run2.executeWorker({ files: ['good.csv'] });
  assert.equal(workers.length, 2);
  workers[1].sendDone(run2.runId, 'recovered');
  assert.equal(await pending2, 'recovered');
  assert.equal(workers[1].terminated, false);
  run2.dispose();
});

test('destroy terminates both idle and busy workers and aborts active runs', async () => {
  const { createWorker, workers } = createWarmWorkerFactory();
  const runner = createTableRunController({ createWorker });

  const run1 = runner.beginRun();
  const pending1 = run1.executeWorker({ files: ['idle.csv'] });
  workers[0].sendDone(run1.runId, 'ok');
  await pending1;
  run1.dispose();
  assert.equal(workers[0].terminated, false);

  runner.destroy();
  assert.equal(workers[0].terminated, true);

  const run2 = runner.beginRun();
  const pending2 = run2.executeWorker({ files: ['busy.csv'] });
  assert.equal(workers.length, 2);
  assert.equal(runner.isWorkerBusy, true);

  runner.destroy();
  await assert.rejects(pending2, { name: 'AbortError' });
  assert.equal(run2.isOwner(), false);
  assert.equal(workers[1].terminated, true);
  assert.equal(runner.isWorkerBusy, false);
  run2.dispose();
});

test('ignores stale worker messages whose id does not match the active run', async () => {
  const { createWorker, workers } = createWarmWorkerFactory();
  const runner = createTableRunController({ createWorker });
  const progressEvents = [];
  let settled = false;

  const run = runner.beginRun();
  const pending = run.executeWorker({ files: ['data.csv'] }, {
    onProgress: msg => progressEvents.push(msg),
  }).then(result => {
    settled = true;
    return result;
  });

  workers[0].sendProgress(999, 0.4, 'Stale progress');
  workers[0].sendError(999, 'Stale failure');
  workers[0].sendDone(999, 'stale-result');
  workers[0].onmessage?.({ data: { type: 'done', result: 'missing-id' } });
  await Promise.resolve();
  assert.equal(settled, false);
  assert.deepEqual(progressEvents, []);

  workers[0].sendProgress(run.runId, 0.55, 'Analysing observations…');
  workers[0].sendDone(run.runId, 'current-result');
  assert.equal(await pending, 'current-result');
  assert.deepEqual(progressEvents, [{ id: run.runId, type: 'progress', fraction: 0.55, message: 'Analysing observations…' }]);
  run.dispose();
});

test('external AbortSignal cancels a busy worker while preserving run ownership', async () => {
  const { createWorker, workers } = createWarmWorkerFactory();
  const runner = createTableRunController({ createWorker });
  const external = new AbortController();

  const run = runner.beginRun(external.signal);
  const pending = run.executeWorker({ files: ['ext.csv'] });
  external.abort();

  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(run.isOwner(), true);
  assert.equal(run.isActive(), false);
  assert.equal(workers[0].terminated, true);
  run.dispose();
});

test('announces committed files via nd-files CustomEvent for Undo support', () => {
  const dispatched = [];
  const fileInput = {
    dispatchEvent(event) {
      dispatched.push(event);
    },
  };
  const runner = createTableRunController({ fileInput });
  const first = new File(['x\n1\n'], 'first.csv');
  const second = new File(['y\n2\n'], 'second.csv');

  runner.announceFiles([first, second]);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].type, 'nd-files');
  assert.equal(dispatched[0].bubbles, true);
  assert.deepEqual(dispatched[0].detail.files, [first, second]);
});

test('serveAnalysis tags every message with request id and returns previews for all tables', async () => {
  const originalSelf = globalThis.self;
  const posted = [];
  const fakeSelf = {
    onmessage: null,
    postMessage(msg) {
      posted.push(msg);
    },
  };
  globalThis.self = fakeSelf;
  try {
    serveAnalysis(async (table, parameters, others, reportProgress) => {
      reportProgress(0.55, 'Analysing observations…');
      if (parameters.fail) throw new Error('Bad model setting.');
      return {
        headers: ['left_rows', 'right_rows'],
        rows: [[table.rows.length, others[0]?.rows.length ?? 0]],
        stats: { Tables: 1 + others.length },
        note: 'Combined two tables.',
      };
    });

    const left = new File(['id,x\n1,10\n2,20\n'], 'left.csv');
    const right = new File(['id,y\n1,30\n'], 'right.csv');

    await fakeSelf.onmessage({ data: { id: 7, files: [left, right] } });
    assert.equal(posted.length, 1);
    assert.equal(posted[0].id, 7);
    assert.equal(posted[0].type, 'done');
    assert.equal(posted[0].result.previews.length, 2);
    assert.deepEqual(posted[0].result.previews[0].headers, ['id', 'x']);
    assert.deepEqual(posted[0].result.previews[1].headers, ['id', 'y']);
    assert.deepEqual(posted[0].result.counts, [2, 1]);

    posted.length = 0;
    await fakeSelf.onmessage({ data: { id: 8, files: [left, right], parameters: { fail: false }, transfer: false } });
    assert.deepEqual(
      posted.map(msg => [msg.id, msg.type, msg.fraction ?? null, msg.message ?? null]),
      [
        [8, 'progress', 0.2, null],
        [8, 'progress', 0.55, 'Analysing observations…'],
        [8, 'progress', 0.85, null],
        [8, 'done', null, null],
      ],
    );

    posted.length = 0;
    await fakeSelf.onmessage({ data: { id: 9, files: [left, right], parameters: { fail: true }, transfer: false } });
    assert.deepEqual(posted, [
      { id: 9, type: 'progress', fraction: 0.2 },
      { id: 9, type: 'progress', fraction: 0.55, message: 'Analysing observations…' },
      { id: 9, type: 'error', message: 'Bad model setting.', fatal: false },
    ]);
  } finally {
    globalThis.self = originalSelf;
  }
});

test('terminates worker on fatal error message and spawns a clean worker on retry', async () => {
  const { createWorker, workers } = createWarmWorkerFactory();
  const runner = createTableRunController({ createWorker });

  const run1 = runner.beginRun();
  const pending1 = run1.executeWorker({ files: ['km.csv'] });
  workers[0].sendError(run1.runId, 'Pyodide fatally failed.', true);
  await assert.rejects(pending1, /Pyodide fatally failed\./);
  assert.equal(workers[0].terminated, true);
  assert.equal(runner.isWorkerBusy, false);
  run1.dispose();

  const run2 = runner.beginRun();
  const pending2 = run2.executeWorker({ files: ['km.csv'] });
  assert.equal(workers.length, 2);
  assert.equal(workers[1].terminated, false);
  workers[1].sendDone(run2.runId, 'recovered-after-fatal');
  assert.equal(await pending2, 'recovered-after-fatal');
  run2.dispose();
});

test('createPythonAnalysis caches runtime/packages, isolates errors, and flags fatal failures for recovery', async () => {
  let bootCount = 0;
  let loadAttempts = 0;
  const loadedByBoot = [];
  const clearedProxies = [];
  let mode = 'ok';
  const cleanupRuns = [];

  function makeFakeRuntime(bootId) {
    const loaded = [];
    loadedByBoot.push(loaded);
    return {
      async loadPackage(pkg) {
        loadAttempts += 1;
        if (mode === 'pkg-fail') {
          throw new Error('wheel fetch failed');
        }
        loaded.push(pkg);
      },
      toPy(obj) {
        if (mode === 'topy-fatal') {
          const err = new Error('toPy failed fatally');
          err.pyodide_fatal_error = true;
          throw err;
        }
        const proxy = {
          data: obj,
          cleared: false,
          destroyed: false,
          clear() {
            if (mode === 'clear-fatal') {
              throw new Error('proxy clear aborted');
            }
            this.cleared = true;
          },
          destroy() {
            if (mode === 'destroy-fatal') {
              throw new Error('proxy destroy aborted');
            }
            this.destroyed = true;
            clearedProxies.push({ bootId, cleared: this.cleared, destroyed: this.destroyed });
          },
        };
        return proxy;
      },
      runPython(code, options) {
        if (code === CLEAR_LAST_EXC) {
          cleanupRuns.push(bootId);
          return;
        }
        const { globals } = options;
        assert.equal(code, RUN_WRAPPER);
        assert.match(code, /with _warnings\.catch_warnings\(\):/);
        assert.match(code, /_scope\.clear\(\)/);
        assert.match(code, /last_traceback/);
        assert.equal(typeof globals.data._payload, 'string');
        if (mode === 'py-error') {
          const err = new Error('Traceback...\nValueError: Choose distinct columns.');
          err.name = 'PythonError';
          throw err;
        }
        if (mode === 'fatal') {
          const err = new Error('Pyodide already fatally failed');
          err.pyodide_fatal_error = true;
          throw err;
        }
        const parsed = JSON.parse(globals.data._payload);
        return JSON.stringify({ stats: { Boot: bootId, Cox: Boolean(parsed.parameters.cox) } });
      },
    };
  }

  const analyze = createPythonAnalysis(
    'common_code',
    params => (params.cox ? 'statsmodels' : 'numpy'),
    'app_code',
    {
      loadRuntime: async () => {
        bootCount += 1;
        return makeFakeRuntime(bootCount);
      },
    },
  );
  const tbl = { headers: ['t', 'e'], rows: [['1', '1']] };
  const progress = [];
  const report = (fraction, message) => progress.push([fraction, message]);

  // Run 1 (KM): boots runtime 1 and loads numpy.
  const r1 = await analyze(tbl, { cox: false }, [], report);
  assert.deepEqual(r1, { stats: { Boot: 1, Cox: false } });
  assert.equal(bootCount, 1);
  assert.deepEqual(loadedByBoot[0], ['numpy']);

  // Run 2 (Cox): reuses runtime 1 and incrementally loads statsmodels.
  const r2 = await analyze(tbl, { cox: true }, [], report);
  assert.deepEqual(r2, { stats: { Boot: 1, Cox: true } });
  assert.equal(bootCount, 1);
  assert.deepEqual(loadedByBoot[0], ['numpy', 'statsmodels']);

  // Run 3 (KM again): zero package loads.
  const beforeLoads = loadAttempts;
  const r3 = await analyze(tbl, { cox: false }, [], report);
  assert.deepEqual(r3, { stats: { Boot: 1, Cox: false } });
  assert.equal(loadAttempts, beforeLoads);

  // Ordinary PythonError preserves warm runtime, clears sys.last_*, and frees globals.
  mode = 'py-error';
  await assert.rejects(
    analyze(tbl, { cox: false }, [], report),
    err => err.message === 'Choose distinct columns.' && !err.fatal,
  );
  assert.deepEqual(cleanupRuns, [1]);
  mode = 'ok';
  const r4 = await analyze(tbl, { cox: false }, [], report);
  assert.deepEqual(r4, { stats: { Boot: 1, Cox: false } });
  assert.equal(bootCount, 1);

  // Fatal failures in runPython, toPy, clear, destroy, and loadPackage all reset runtime with fatal=true.
  const fatalModes = [
    ['fatal', /fatally failed/, false, 2],
    ['topy-fatal', /toPy failed fatally/, false, 3],
    ['clear-fatal', /proxy clear aborted/, false, 4],
    ['destroy-fatal', /proxy destroy aborted/, false, 5],
    ['pkg-fail', /wheel fetch failed/, true, 6],
  ];
  for (const [faultMode, pattern, cox, expectedBoot] of fatalModes) {
    mode = faultMode;
    await assert.rejects(
      analyze(tbl, { cox }, [], report),
      err => err.fatal === true && pattern.test(err.message),
    );
    mode = 'ok';
    const recovered = await analyze(tbl, { cox }, [], report);
    assert.deepEqual(recovered, { stats: { Boot: expectedBoot, Cox: cox } });
    assert.equal(bootCount, expectedBoot);
  }
  assert.ok(clearedProxies.every(entry => entry.cleared && entry.destroyed));
});

test('createPythonAnalysis collects multi-line loadPackage errorCallback messages and advises retrying', async () => {
  let attempt = 0;
  const analyze = createPythonAnalysis('common', 'scikit-learn', 'app', {
    loadRuntime: async () => ({
      async loadPackage(_pkg, { errorCallback } = {}) {
        attempt += 1;
        if (attempt === 1) {
          errorCallback?.('The following error occurred while loading threadpoolctl:');
          errorCallback?.('TypeError: Failed to fetch\n    at load (pyodide.mjs:1:1)');
          throw new Error('Failed to fetch');
        }
      },
      toPy: obj => ({ data: obj, clear() {}, destroy() {} }),
      runPython: () => JSON.stringify({ stats: { Attempt: attempt } }),
    }),
  });
  const tbl = { headers: ['x'], rows: [['1']] };

  await assert.rejects(
    analyze(tbl, {}, [], () => {}),
    err => err.fatal === true
      && /Check the connection and run again\./.test(err.message)
      && /threadpoolctl/.test(err.message)
      && /Failed to fetch/.test(err.message)
      && !err.message.trim().endsWith(':'),
  );
  const recovered = await analyze(tbl, {}, [], () => {});
  assert.deepEqual(recovered, { stats: { Attempt: 2 } });
});

test('serveAnalysis reports sharedKeyMatches on preview and names the worst-missing column on complete-row errors', async () => {
  const originalSelf = globalThis.self;
  const posted = [];
  const fakeSelf = {
    onmessage: null,
    postMessage(msg) {
      posted.push(msg);
    },
  };
  globalThis.self = fakeSelf;
  try {
    serveAnalysis(async () => {
      throw new Error('Choose at most one cluster per complete observation.');
    });

    const left = new File(['iso,name,a,b\nUS,Airport1,1,NA\nAU,Airport2,2,NA\nCA,Airport3,3,4\n'], 'left.csv');
    const right = new File(['iso,name\nUS,United States\nAU,Australia\n'], 'right.csv');
    await fakeSelf.onmessage({ data: { id: 1, files: [left, right] } });
    assert.deepEqual(posted[0].result.sharedKeyMatches, { iso: 2, name: 0 });

    posted.length = 0;
    await fakeSelf.onmessage({ data: { id: 2, files: [left], parameters: { features: ['a', 'b'] } } });
    const err = posted.at(-1);
    assert.equal(err.type, 'error');
    assert.match(err.message, /Only 1 of 3 rows are complete/);
    assert.match(err.message, /Most missing: b \(2 missing\)/);
  } finally {
    globalThis.self = originalSelf;
  }
});

test('createPythonAnalysis prewarm shares in-flight runtime/package loads, skips dynamic wheels, and retries after failure', async () => {
  let bootCount = 0;
  let packageLoads = 0;
  let finishRuntime;
  let finishPackage;

  const analyze = createPythonAnalysis('common', 'scipy', 'app', {
    loadRuntime: () => new Promise(resolve => {
      bootCount += 1;
      finishRuntime = () => resolve({
        loadPackage: () => new Promise(resolvePkg => {
          packageLoads += 1;
          finishPackage = resolvePkg;
        }),
        toPy: obj => ({ data: obj, clear() {}, destroy() {} }),
        runPython: () => JSON.stringify({ stats: { Ready: true } }),
      });
    }),
  });

  // Start prewarm and immediately invoke analyze() while runtime and wheel are still loading.
  const prewarmPromise = analyze.prewarm();
  const progress = [];
  const runPromise = analyze(
    { headers: ['x'], rows: [['1']] },
    { alpha: 0.05 },
    [],
    (fraction, message) => progress.push([fraction, message]),
  );
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(bootCount, 1, 'prewarm and analyze share a single runtime boot');
  assert.deepEqual(progress, [[0.25, 'Loading scipy locally…']]);

  finishRuntime();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(packageLoads, 1, 'prewarm and analyze share a single package download');

  finishPackage();
  await prewarmPromise;
  assert.deepEqual(await runPromise, { stats: { Ready: true } });
  assert.equal(bootCount, 1);
  assert.equal(packageLoads, 1);

  // Subsequent run skips the loading progress step completely because runtime + wheel are warm.
  progress.length = 0;
  await analyze({ headers: ['x'], rows: [['1']] }, {}, [], (fraction, message) => progress.push([fraction, message]));
  assert.deepEqual(progress, [[0.55, 'Analysing observations…']]);

  // Dynamic package selector warms only the base runtime and never guesses a wheel.
  let dynamicBoots = 0;
  const dynamicPackages = [];
  const dynamicAnalyze = createPythonAnalysis(
    'common',
    params => (params.cox ? 'statsmodels' : 'numpy'),
    'app',
    {
      loadRuntime: async () => {
        dynamicBoots += 1;
        return {
          async loadPackage(pkg) { dynamicPackages.push(pkg); },
          toPy: obj => ({ data: obj, clear() {}, destroy() {} }),
          runPython: () => JSON.stringify({ stats: { Ok: true } }),
        };
      },
    },
  );
  await dynamicAnalyze.prewarm();
  assert.equal(dynamicBoots, 1);
  assert.deepEqual(dynamicPackages, []);

  // A failed prewarm stays silent and resets state so a subsequent analyze() retries cleanly.
  let retryAttempts = 0;
  const flakyAnalyze = createPythonAnalysis('common', 'numpy', 'app', {
    loadRuntime: async () => {
      retryAttempts += 1;
      if (retryAttempts === 1) throw new Error('offline during preview');
      return {
        async loadPackage() {},
        toPy: obj => ({ data: obj, clear() {}, destroy() {} }),
        runPython: () => JSON.stringify({ stats: { Attempt: retryAttempts } }),
      };
    },
  });
  await assert.doesNotReject(() => flakyAnalyze.prewarm());
  assert.deepEqual(
    await flakyAnalyze({ headers: ['x'], rows: [['1']] }, {}, [], () => {}),
    { stats: { Attempt: 2 } },
  );
});

test('serveAnalysis triggers analyze.prewarm after posting preview without delaying the preview response', async () => {
  const originalSelf = globalThis.self;
  const events = [];
  let releasePrewarm;
  const fakeSelf = {
    onmessage: null,
    postMessage(msg) {
      events.push(`post:${msg.type}`);
    },
  };
  globalThis.self = fakeSelf;
  try {
    const analyze = async () => ({ headers: ['x'], rows: [[1]], stats: {} });
    analyze.prewarm = () => {
      events.push('prewarm:start');
      return new Promise(resolve => {
        releasePrewarm = () => {
          events.push('prewarm:done');
          resolve();
        };
      });
    };
    serveAnalysis(analyze);

    const file = new File(['x\n1\n2\n'], 'sample.csv');
    await fakeSelf.onmessage({ data: { id: 1, files: [file] } });
    assert.deepEqual(events, ['post:done', 'prewarm:start']);
    releasePrewarm();
  } finally {
    globalThis.self = originalSelf;
  }
});
