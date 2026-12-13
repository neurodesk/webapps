// Run after the build so the interpreter, NumPy and Matplotlib use the shipped wheel set.
import { loadPyodide } from 'pyodide';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { traceCard, writing, versions, quizzes, quiz } from '../src/study-bank.js';
import { testProgram, testCases } from '../src/study-tools.js';
import { fieldwork, simulate } from '../src/fieldwork.js';

const indexURL = fileURLToPath(new URL('../public/kernel/', import.meta.url));
const py = await loadPyodide({ indexURL, stdout() {}, stderr() {} });
await py.loadPackage(['numpy', 'matplotlib']);
py.runPython(`import contextlib, io, json, matplotlib
matplotlib.use('Agg')
def evaluate(code, expr='None'):
    ns = {}
    output = io.StringIO()
    with contextlib.redirect_stdout(output):
        exec(code, ns)
        result = eval(expr, ns)
    return json.dumps([output.getvalue().strip(), result])
`);
const run = (code, expr) => JSON.parse(py.runPython(`evaluate(${JSON.stringify(code)}, ${JSON.stringify(expr || 'None')})`));
for (let v = 1; v <= versions; v++) {
  quizzes.forEach((_, i) => {
    for (const q of quiz(i + 1, v)) assert.equal(run(q.code)[0], q.answer, 'Quiz ' + (i + 1) + ', version ' + v);
  });
  for (let w = 1; w <= 16; w++) {
    const q = traceCard(w, v);
    assert.equal(run(q.code)[0], q.answer, 'Trace ' + w + ', set ' + v);
    if (w > 14) continue;
    const n = v + 3;
    const examples = [
      ['cost(2)', 2 * n + 2 + v % 4], ['decode("35")', 35 - n], ['panels(3*' + n + '+1)', 3],
      ['drain(2*' + n + ')', 0], ['tail(list(range(' + n + '+1)))', [n]], ['total([" 2 ", "3"])', 5 + n * 2],
      ['(lambda d: (credit(d, 1), d[1])[1])({1:3})', 3 + n],
      ['convert(__import__("numpy").array([[1,' + n + ']])).tolist()', [1]],
      ['hot(__import__("numpy").array([0,' + n + '])).tolist()', [n]],
      ['error(0)', 100], ['velocity(0,' + n + ')', 1],
      ['(lambda p: (p.step(), p.x)[1])(Probe())', n + 1],
      ['hits([0,1])', 1], ['remaining([2,100,1])', n - 2],
    ];
    const [expr, expected] = examples[w - 1];
    assert.deepEqual(run(writing(w, v).code, expr)[1], expected, 'Writing ' + w + ', set ' + v);
  }
}
for (const [i, [, , , input, expected]] of testCases.entries()) {
  const witness = 'assert solve(' + input + ') == ' + expected;
  assert.deepEqual(run(testProgram(i, witness), '[valid, exposed]')[1], [true, true]);
  assert.throws(() => run(testProgram(i, 'assert False')));
}
for (const { week, starter, solution } of fieldwork) {
  for (const code of [starter, solution]) {
    const [, samples] = run(code, 'list(map(float, samples))');
    assert.equal(simulate(week, samples, week === 9).ok, code === solution, 'Field stop ' + week);
  }
}
console.log('Python verified 1,000 quiz items, 320 tracing answers, 280 written functions, eight counterexamples and 14 pairs of field programs.');
