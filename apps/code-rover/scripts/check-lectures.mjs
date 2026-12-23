// Checks every lecture against the format, then runs each code example in
// real Python and compares what it prints with what the lecture claims.
//   node scripts/check-lectures.mjs            every week present
//   node scripts/check-lectures.mjs 3 4        only weeks 3 and 4
// Set PYTHON to an interpreter with numpy and matplotlib for weeks 8 onwards.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { weekProblems } from '../src/lectures/validate.js';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'lectures');
const python = process.env.PYTHON || 'python3';
const asked = process.argv.slice(2).map(Number);
const weeks = asked.length ? asked : [...Array(15).keys()];
// Examples that write files do so in a folder that is removed afterwards.
const scratch = mkdtempSync(join(tmpdir(), 'lectures-'));

function run(code, stdin = '') {
  const result = spawnSync(python, ['-I', '-c', code], {
    input: stdin, encoding: 'utf8', timeout: 30000, cwd: scratch, env: { ...process.env, MPLBACKEND: 'Agg' },
  });
  return { out: (result.stdout || '').trimEnd(), err: result.stderr || '', failed: result.status !== 0 };
}

let problems = 0;
let ran = 0;
const report = (where, message) => {
  problems += 1;
  console.log(where + ': ' + message);
};
for (const week of weeks) {
  const path = join(dir, 'week' + String(week).padStart(2, '0') + '.js');
  if (!existsSync(path)) {
    if (asked.length) report('week ' + week, 'no file at ' + path);
    continue;
  }
  const file = (await import(pathToFileURL(path).href)).default;
  for (const problem of weekProblems(file, week)) report('week ' + week, problem);
  for (const lecture of file.lectures || []) {
    (lecture.blocks || []).forEach((block, i) => {
      if (!block.code || block.type === 'slide') return;
      const where = lecture.id + ' block ' + (i + 1) + ' (' + block.title + ')';
      const { out, err, failed } = run(block.code, block.stdin);
      ran += 1;
      const lastLine = err.trim().split('\n').pop() || '';
      if (block.type === 'question') {
        if (failed && !block.predict) return report(where, 'question code fails: ' + lastLine);
        if (block.predict) {
          // An option may name the exception instead of an output.
          const actual = failed ? lastLine.split(':')[0] : out;
          const chosen = block.options[block.answer];
          if (chosen !== actual && !(failed && chosen.includes(actual))) report(where, 'answer says ' + JSON.stringify(chosen) + ' but Python gives ' + JSON.stringify(actual));
        }
        return;
      }
      if (block.error) {
        if (!failed || !lastLine.startsWith(block.error)) report(where, 'expected ' + block.error + ', got ' + (lastLine || 'no error'));
      } else if (failed) report(where, 'starter fails: ' + lastLine);
      if (out !== block.output) report(where, 'output differs\n  claimed: ' + JSON.stringify(block.output) + '\n  actual:  ' + JSON.stringify(out));
    });
  }
}
rmSync(scratch, { recursive: true, force: true });
console.log(ran + ' code examples run, ' + problems + ' problem' + (problems === 1 ? '' : 's'));
process.exit(problems ? 1 : 0);
