import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';

function buildWorkspaceDom() {
  const html = `<!doctype html><html><body>
    <header id="controls">
      <details class="nd-sidebar-section" id="inputSection" open>
        <summary class="nd-section-title">Dataset</summary>
        <div class="nd-section-content">
          <div id="exampleControl"></div>
          <label class="nd-file">
            <input type="file" id="datasetInput" data-neurodesk-input="dataset" multiple />
            <span>Choose files</span>
          </label>
          <p class="nd-file-info" id="fileInfo" hidden></p>
        </div>
      </details>
      <details class="nd-sidebar-section" id="taskSection" open>
        <summary class="nd-section-title">Settings</summary>
        <div class="nd-section-content">
          <input id="targetConceptIds" type="text" value="1118084" />
          <input id="comparatorConceptIds" type="text" value="1124300" />
          <input id="priorObsDays" type="number" value="0" />
          <input id="excludePriorOutcome" type="checkbox" />
          <select id="domain">
            <option value="all">All</option>
            <option value="Condition">Condition</option>
          </select>
          <button id="runButton" type="button" disabled>Run</button>
        </div>
      </details>
      <details class="nd-sidebar-section" id="outputSection">
        <summary class="nd-section-title">Output</summary>
        <div class="nd-section-content"><div id="resultList"></div></div>
      </details>
      <button id="privacyBtn" type="button" hidden>Privacy</button>
    </header>
    <main id="viewer">
      <div class="nd-viewer-canvas-wrapper">
        <p class="nd-viewer-empty" id="emptyState">Drop files</p>
        <section class="nd-viewer-report" id="report" hidden></section>
      </div>
      <div class="nd-viewer-info"><span id="viewerInfo"></span></div>
    </main>
    <footer id="status">
      <span class="nd-status-label">Status</span>
      <span id="statusText" class="nd-status-text">Drag and drop files</span>
      <span id="elapsed" class="nd-status-elapsed"></span>
      <progress id="progress" max="1" value="0"></progress>
      <button id="cancelButton" class="nd-btn-cancel" type="button" hidden>×</button>
    </footer>
    <template id="privacyContent"><p>Local only.</p></template>
  </body></html>`;

  const dom = new JSDOM(html, { url: 'https://webapps.neurodesk.org/omop-table1/', pretendToBeVisual: true });
  return dom;
}

const tick = (ms = 25) => new Promise(resolve => setTimeout(resolve, ms));

test('omop-2-10 & omop-1-06: workspace preserves user settings on file load and surfaces loader warnings visibly', async () => {
  const dom = buildWorkspaceDom();
  const { window } = dom;
  const savedGlobals = {};
  const globalsToInstall = {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLSelectElement: window.HTMLSelectElement,
    HTMLButtonElement: window.HTMLButtonElement,
    CustomEvent: window.CustomEvent,
    Event: window.Event,
    Node: window.Node,
    MutationObserver: window.MutationObserver,
    Option: window.Option,
    DOMException: window.DOMException,
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
  };
  for (const [k, v] of Object.entries(globalsToInstall)) {
    savedGlobals[k] = Object.getOwnPropertyDescriptor(globalThis, k);
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  }

  let nextPreviewWarnings = [];
  let nextAvailableDomains = ['Condition', 'Drug'];
  const analyzedParams = [];
  const prevWorker = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  const prevFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    writable: true,
    value: async () => new Response('person_id,gender_concept_id,year_of_birth\n1,8532,1970\n', {
      status: 200,
      headers: { 'content-type': 'text/csv' },
    }),
  });
  Object.defineProperty(globalThis, 'Worker', {
    configurable: true,
    writable: true,
    value: class FakeWorker {
      postMessage(msg) {
        queueMicrotask(() => {
          if (msg.action === 'load') {
            this.onmessage?.({
              data: {
                id: msg.id,
                type: 'done',
                result: {
                  headers: ['table_name', 'rows', 'columns', 'format'],
                  rows: [['person', 100, 5, 'csv']],
                  count: 1,
                  cdmVersion: 'v5.3',
                  cdmVersionSource: 'cdm_source',
                  inputFormat: 'OMOP Tabular',
                  showCdmVersion: true,
                  tableNames: ['person'],
                  totalRows: 100,
                  jsonArtifacts: [],
                  warnings: [...nextPreviewWarnings],
                  availableDomains: [...nextAvailableDomains],
                },
              },
            });
          } else if (msg.action === 'analyze') {
            analyzedParams.push(msg.parameters);
            this.onmessage?.({
              data: {
                id: msg.id,
                type: 'done',
                result: {
                  headers: ['metric', 'value'],
                  rows: [['Target', msg.parameters.targetConceptIds]],
                  count: 1,
                  csv: `metric,value\nTarget,${msg.parameters.targetConceptIds}\n`,
                  stats: { Target: msg.parameters.targetConceptIds },
                  note: `Ran target ${msg.parameters.targetConceptIds}`,
                },
              },
            });
          }
        });
      }
      terminate() {}
    },
  });

  try {
    const { createConsole, createInfoDialog, createViewerToolbar } = await import('../packages/components/src/index.js');
    const { mountOmopWorkspace, omopToolbar } = await import('../packages/omop-core/src/workspace.js');

    const contract = {
      app: 'omop-table1',
      title: 'Cohort Table 1',
      defaultOperation: 'analyze',
      operations: {
        analyze: {
          parameters: {
            targetConceptIds: { type: 'string', default: '1118084' },
            comparatorConceptIds: { type: 'string', default: '1124300' },
            priorObsDays: { type: 'integer', default: 0 },
            excludePriorOutcome: { type: 'boolean', default: false },
            domain: { type: 'string', default: 'all' },
          },
        },
      },
    };

    const examples = [
      {
        id: 'sample-ex',
        label: 'Sample OMOP dataset',
        description: 'Demo dataset',
        expectedResult: 'Table 1',
        files: [{ role: 'dataset', name: 'sample.csv', url: 'https://example.test/sample.csv' }],
        automation: {
          parameters: {
            targetConceptIds: '222222',
            priorObsDays: 90,
          },
        },
      },
    ];

    const logEl = createConsole({ id: 'technicalLog', resizable: true });
    mountOmopWorkspace({
      contract,
      version: '0.1.20260101',
      examples,
      workerUrl: 'data:text/javascript,',
      toolbar: createViewerToolbar(omopToolbar(false)),
      log: logEl,
      info: createInfoDialog(),
      onPreviewLoaded: preview => {
        const select = window.document.getElementById('domain');
        select.replaceChildren(
          new window.Option('All', 'all'),
          ...preview.availableDomains.map(d => new window.Option(d, d)),
        );
      },
    });

    // User types custom settings BEFORE loading a file
    const doc = window.document;
    doc.getElementById('targetConceptIds').value = '1177480';
    doc.getElementById('comparatorConceptIds').value = '1125315';
    doc.getElementById('priorObsDays').value = '365';
    doc.getElementById('excludePriorOutcome').checked = true;
    doc.getElementById('domain').value = 'Condition';

    // 1. Clean user file load (no actionable warnings): settings must stay intact
    nextPreviewWarnings = [];
    const input = doc.getElementById('datasetInput');
    const file1 = new window.File(['a'], 'gibleed.zip', { type: 'application/zip' });
    Object.defineProperty(input, 'files', { value: [file1], configurable: true });
    input.dispatchEvent(new window.Event('change'));
    await tick();

    assert.equal(doc.getElementById('targetConceptIds').value, '1177480');
    assert.equal(doc.getElementById('comparatorConceptIds').value, '1125315');
    assert.equal(doc.getElementById('priorObsDays').value, '365');
    assert.equal(doc.getElementById('excludePriorOutcome').checked, true);
    assert.equal(doc.getElementById('domain').value, 'Condition');
    assert.equal(doc.getElementById('statusText').textContent, 'Ready');
    assert.equal(doc.querySelectorAll('#report .nd-message.warning').length, 0);

    // Run sends the user's typed parameters, not defaults
    doc.getElementById('runButton').click();
    await tick();
    assert.equal(analyzedParams.length, 1);
    assert.equal(analyzedParams[0].targetConceptIds, '1177480');
    assert.equal(analyzedParams[0].comparatorConceptIds, '1125315');
    assert.equal(analyzedParams[0].priorObsDays, 365);
    assert.equal(analyzedParams[0].excludePriorOutcome, true);
    assert.equal(doc.getElementById('statusText').textContent, 'Analysis complete');

    // 2. Loading a second file with a loader warning preserves settings AND displays warning in UI, log, status, and summary
    nextPreviewWarnings = [
      'Duplicate table "condition_occurrence" found in 2 files; appended rows with identical columns (2,222 total rows).',
    ];
    const file2 = new window.File(['b'], 'dup_parts.zip', { type: 'application/zip' });
    Object.defineProperty(input, 'files', { value: [file2], configurable: true });
    input.dispatchEvent(new window.Event('change'));
    await tick();

    assert.equal(doc.getElementById('targetConceptIds').value, '1177480');
    assert.equal(doc.getElementById('statusText').textContent, 'Ready (1 warning)');
    assert.match(doc.querySelector('#report .nd-message.warning')?.textContent ?? '', /Duplicate table "condition_occurrence"/);
    assert.match(logEl.getText(), /Warning: Duplicate table "condition_occurrence"/);

    doc.getElementById('runButton').click();
    await tick();
    assert.equal(doc.getElementById('statusText').textContent, 'Analysis complete (1 warning)');
    assert.match(doc.querySelector('#report .nd-message.warning')?.textContent ?? '', /Duplicate table "condition_occurrence"/);

    // Summary view includes warnings in exported provenance JSON
    doc.querySelector('[data-view="summary"]').click();
    assert.match(doc.getElementById('report').textContent, /"warnings"/);
    assert.match(doc.getElementById('report').textContent, /Duplicate table/);

    // 3. Loading a new dataset that no longer offers the previously selected option resets that <select>
    nextPreviewWarnings = [];
    nextAvailableDomains = ['Drug', 'Measurement'];
    const file3 = new window.File(['c'], 'no_condition.zip', { type: 'application/zip' });
    Object.defineProperty(input, 'files', { value: [file3], configurable: true });
    input.dispatchEvent(new window.Event('change'));
    await tick();

    assert.equal(doc.getElementById('domain').value, 'all');
    assert.equal(doc.getElementById('targetConceptIds').value, '1177480');
    doc.getElementById('runButton').click();
    await tick();
    assert.equal(analyzedParams.at(-1).domain, 'all');

    // 4. Choosing an example applies the example's own parameters and resets other fields to defaults
    const exampleSelect = doc.querySelector('select[data-neurodesk-example]');
    assert.ok(exampleSelect, 'Expected example selector');
    exampleSelect.value = 'sample-ex';
    exampleSelect.dispatchEvent(new window.Event('change'));
    await tick(60);

    assert.equal(doc.getElementById('targetConceptIds').value, '222222');
    assert.equal(doc.getElementById('priorObsDays').value, '90');
    assert.equal(doc.getElementById('comparatorConceptIds').value, '1124300');
    assert.equal(doc.getElementById('excludePriorOutcome').checked, false);
  } finally {
    if (prevFetch) Object.defineProperty(globalThis, 'fetch', prevFetch);
    else delete globalThis.fetch;
    if (prevWorker) Object.defineProperty(globalThis, 'Worker', prevWorker);
    else delete globalThis.Worker;
    for (const [k, desc] of Object.entries(savedGlobals)) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
    dom.window.close();
  }
});
