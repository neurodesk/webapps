import test from 'node:test';
import assert from 'node:assert/strict';
import { errorText, resultFor } from '../src/player/blocks.js';
import { createRunner } from '../src/player/runner.js';

test('a result is shown only beside the code and input that produced it', () => {
  const result = { text: 'Ada', code: 'print(input())', stdin: 'Ada' };
  assert.equal(resultFor(result, 'print(input())', 'Ada'), result);
  assert.equal(resultFor(result, 'print(input()) ', 'Ada'), undefined);
  assert.equal(resultFor(result, 'print(input())', 'Bo'), undefined);
  assert.equal(resultFor(undefined, 'print(input())', 'Ada'), undefined);
  assert.equal(resultFor(undefined, undefined, undefined), undefined);
});

test('an error names its line once and keeps what Python said', () => {
  const cell = '(<ipython-input-11-882ab55c39be>, line 3)';
  assert.equal(errorText({ error: 'SyntaxError: invalid syntax ' + cell, traceback: 'Cell In[11], line 3' }),
    'Line 3 · SyntaxError: invalid syntax');
  // The message names another line first.
  const block = "IndentationError: expected an indented block after 'for' statement on line 2";
  assert.equal(errorText({ error: block + ' ' + cell, traceback: block + ' ' + cell }), 'Line 3 · ' + block);
  assert.equal(errorText({ error: "NameError: name 'x' is not defined", traceback: 'Cell In[2], line 4' }),
    "Line 4 · NameError: name 'x' is not defined");
  assert.equal(errorText({ error: 'ValueError: use (a, line 3)' }), 'ValueError: use (a, line 3)');
  assert.equal(errorText({ error: 'Stopped.' }), 'Stopped.');
});

test('finished, failed and stopped runs all keep the code and input they started with', async t => {
  const replies = [
    { type: 'result', output: { text: 'done' } },
    { type: 'failure', message: 'Python broke' },
  ];
  class FakeWorker {
    postMessage() {
      const data = replies.shift();
      if (data) queueMicrotask(() => this.onmessage({ data }));
    }
    terminate() {}
  }
  const { Worker, document } = globalThis;
  Object.assign(globalThis, { Worker: FakeWorker, document: { baseURI: 'http://localhost/' } });
  t.after(() => Object.assign(globalThis, { Worker, document }));
  const silent = { begin() {}, end() {}, setIndeterminate() {} };
  const runner = createRunner({ progress: silent, log: { log() {} }, changed() {} });

  await runner.run(2, 'a', '1');
  assert.deepEqual(runner.result(2), { text: 'done', code: 'a', stdin: '1' });
  await runner.run(2, 'b', '2');
  assert.deepEqual(runner.result(2), { error: 'Python broke', code: 'b', stdin: '2' });
  const stopped = runner.run(2, 'c', '3');
  assert.equal(runner.result(2), undefined);
  runner.stop();
  await stopped;
  assert.deepEqual(runner.result(2), { error: 'Stopped.', code: 'c', stdin: '3' });
});
