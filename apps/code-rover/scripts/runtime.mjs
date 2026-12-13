// Assemble the browser kernel at build time. Only the npm-locked interpreter
// and this small, checksum-verified subset of the Pyodide distribution ship.
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const readJSON = async file => JSON.parse(await readFile(file, 'utf8'));
const python = 'node_modules/pyodide';
const lite = 'node_modules/@jupyterlite/pyodide-kernel/pypi';
const dest = 'public/kernel';
const { version } = await readJSON(join(python, 'package.json'));
const { info, packages: upstream } = await readJSON(join(python, 'pyodide-lock.json'));
const wheels = await readJSON(join(lite, 'all.json'));
const packages = {};
await mkdir(dest, { recursive: true });
for (const file of ['pyodide.mjs', 'pyodide.asm.mjs', 'pyodide.asm.wasm', 'python_stdlib.zip']) {
  await copyFile(join(python, file), join(dest, file));
}

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
async function stage({ file_name: name, sha256 }, url) {
  const path = join(dest, name);
  const cached = await readFile(path).catch(() => null);
  if (cached && digest(cached) === sha256) return;
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(60000) });
      if (!response.ok) throw new Error(name + ' returned ' + response.status);
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (digest(bytes) !== sha256) throw new Error('Checksum mismatch for ' + name);
      await writeFile(path, bytes);
      return;
    } catch (error) {
      if (attempt >= 3) throw error;
      await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
    }
  }
}

// JupyterLite supplies its own kernel wheels. Adding them to the same local
// lock lets the normal PyodideRemoteKernel startup run without contacting PyPI.
const comm = 'comm-0.2.3-py3-none-any.whl';
packages.comm = {
  name: 'comm', version: '0.2.3', file_name: comm, depends: [], imports: ['comm'],
  install_dir: 'site', package_type: 'package',
  sha256: 'c615d91d75f7f04f095b30d1c1711babd43bdc6419c1be9886a85f2f4e489417',
};
await stage(packages.comm, 'https://files.pythonhosted.org/packages/60/97/891a0971e1e4a8c5d2b20bbe0e524dc04548d2307fee33cdeba148fd4fc7/' + comm);
for (const name of ['ipykernel', 'piplite', 'pyodide-kernel']) {
  const [[release, [wheel]]] = Object.entries(wheels[name].releases);
  packages[name] = {
    name, version: release, file_name: wheel.filename, sha256: wheel.digests.sha256,
    imports: [name.replaceAll('-', '_')], depends: [], install_dir: 'site', package_type: 'package',
  };
  await copyFile(join(lite, wheel.filename), join(dest, wheel.filename));
}

const required = new Set(['micropip', 'ipython', 'jedi', 'numpy', 'matplotlib']);
for (const name of required) {
  const pkg = upstream[name];
  packages[name] = pkg;
  for (const dep of pkg.depends) required.add(dep.replaceAll('_', '-'));
}
const queue = Array.from(required);
async function downloadWheels() {
  while (queue.length) {
    const pkg = packages[queue.pop()];
    await stage(pkg, 'https://cdn.jsdelivr.net/pyodide/v' + version + '/full/' + pkg.file_name);
  }
}
await Promise.all(Array.from({ length: 6 }, downloadWheels));
await writeFile(join(dest, 'pyodide-lock.json'), JSON.stringify({ info, packages }));
