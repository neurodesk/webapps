import { copyFileSync, linkSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

// One copy of Node per test file, which its stand-ins link to: a copy takes 100 MB.
let nodeCopy;
function linkNode(path) {
  if (!nodeCopy) {
    const directory = mkdtempSync(join(tmpdir(), 'stub-command-node-'));
    process.on('exit', () => rmSync(directory, { recursive: true, force: true }));
    nodeCopy = join(directory, 'node.exe');
    copyFileSync(process.execPath, nodeCopy);
  }
  linkSync(nodeCopy, path);
}

/**
 * Puts a stand-in for the command `name` in `directory` and returns the environment that makes
 * child processes run it instead of the real one. `source` is CommonJS; it reads its arguments
 * from `process.argv.slice(2)`, and the first one must not be a flag: on Windows Node reads that
 * itself, and starts nothing when there are no arguments.
 *
 * The environment also signs gh out, so that a test that misses its stand-in fails instead of
 * acting as the developer.
 *
 * Windows starts only .exe files by a bare name. It passes over a script called `gh` and runs the
 * installed gh, signed in as the developer, so there the stand-in is a copy of Node that a
 * preload turns into `source`.
 */
export function stubCommand(directory, name, source) {
  // PATH has no way to quote its separator, so the installed command would run.
  if (directory.includes(delimiter)) throw new Error(`Cannot put ${directory} on PATH: it contains "${delimiter}"`);
  const script = join(directory, `${name}.cjs`);
  writeFileSync(script, source);
  const env = {
    PATH: `${directory}${delimiter}${process.env.PATH}`,
    GH_CONFIG_DIR: directory,
    GH_HOST: 'invalid.localhost',
    GH_TOKEN: '',
    GITHUB_TOKEN: '',
  };
  if (process.platform !== 'win32') {
    writeFileSync(join(directory, name), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
    return env;
  }
  linkNode(join(directory, `${name}.exe`));
  const preload = join(directory, `${name}-preload.cjs`);
  // Node resolves the first argument as its entry file; undo that and run `source` instead.
  writeFileSync(preload, `const { basename, relative, sep } = require('node:path');
if (basename(process.execPath).toLowerCase() === ${JSON.stringify(`${name}.exe`.toLowerCase())}) {
  const [node, first, ...rest] = process.argv;
  process.argv = [node, ${JSON.stringify(script)}, ...(first === undefined ? [] : [relative(process.cwd(), first).split(sep).join('/')]), ...rest];
  require('node:module').runMain = () => require(${JSON.stringify(script)});
}
`);
  env.NODE_OPTIONS = [process.env.NODE_OPTIONS, `--require ${JSON.stringify(preload)}`].filter(Boolean).join(' ');
  return env;
}
