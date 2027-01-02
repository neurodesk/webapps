import assert from 'node:assert/strict';
import test from 'node:test';
import { rmTreeEmscripten, runEmscriptenMain, runEmscriptenModule } from '../src/emscripten.js';

test('runEmscriptenMain preserves host process.exitCode, copies argv, and handles ExitStatus vs traps', () => {
  const prevExitCode = process.exitCode;
  process.exitCode = 7;
  try {
    const argv = ['in.nii', 'out.nii'];
    const observedArgs = [];
    const mod = {
      callMain(args) {
        // Simulate Emscripten mutating argv via unshift and clobbering process.exitCode
        args.unshift('prog');
        observedArgs.push([...args]);
        process.exitCode = 0;
        return 0;
      },
    };
    assert.equal(runEmscriptenMain(mod, argv), 0);
    assert.deepEqual(argv, ['in.nii', 'out.nii']);
    assert.deepEqual(observedArgs, [['prog', 'in.nii', 'out.nii']]);
    assert.equal(process.exitCode, 7);

    // ExitStatus object with numeric `.status` returns the status without throwing.
    const exitMod = {
      callMain() {
        process.exitCode = 3;
        throw { name: 'ExitStatus', status: 3 };
      },
    };
    assert.equal(runEmscriptenMain(exitMod, []), 3);
    assert.equal(process.exitCode, 7);

    // Non-ExitStatus traps propagate while still restoring process.exitCode.
    const trapMod = {
      callMain() {
        process.exitCode = 99;
        throw new RangeError('memory access out of bounds');
      },
    };
    assert.throws(() => runEmscriptenMain(trapMod, []), /memory access out of bounds/);
    assert.equal(process.exitCode, 7);
  } finally {
    process.exitCode = prevExitCode;
  }
});

test('runEmscriptenMain saves/restores stack and redirects console without leaking on trap', () => {
  const events = [];
  const logged = [];
  const savedLog = console.log;
  const mod = {
    stackSave: () => {
      events.push('save');
      return 1024;
    },
    stackRestore: (sp) => {
      events.push(`restore:${sp}`);
    },
    callMain() {
      console.log('hello', 'kernel');
      return 0;
    },
  };
  const code = runEmscriptenMain(mod, [], {
    saveStack: true,
    redirectConsole: (line) => logged.push(line),
  });
  assert.equal(code, 0);
  assert.deepEqual(events, ['save', 'restore:1024']);
  assert.deepEqual(logged, ['hello kernel']);
  assert.equal(console.log, savedLog);

  // If callMain traps AND stackRestore throws, console is restored and the original trap wins.
  const trapMod = {
    stackSave: () => 2048,
    stackRestore: () => {
      throw new Error('corrupted stack');
    },
    callMain() {
      console.error('about to abort');
      throw new Error('itk abort');
    },
  };
  assert.throws(
    () => runEmscriptenMain(trapMod, [], { saveStack: true, redirectConsole: (line) => logged.push(line) }),
    /itk abort/,
  );
  assert.equal(console.log, savedLog);
  assert.ok(logged.includes('about to abort'));
});

test('runEmscriptenModule stages inputs, passes env via preRun, and harvests outputs', async () => {
  const files = new Map();
  const dirs = new Set(['/']);
  const envSeen = {};
  const createModule = async (cfg) => {
    const mod = {
      ENV: {},
      FS: {
        mkdirTree(dir) { dirs.add(dir); },
        writeFile(path, data) { files.set(path, new Uint8Array(data)); },
        readFile(path) {
          if (!files.has(path)) throw new Error(`ENOENT: ${path}`);
          return files.get(path);
        },
        readdir(dir) {
          const prefix = dir === '/' ? '/' : `${dir}/`;
          const names = new Set(['.', '..']);
          for (const p of [...files.keys(), ...dirs]) {
            if (!p.startsWith(prefix) || p === dir) continue;
            const rest = p.slice(prefix.length);
            names.add(rest.split('/')[0]);
          }
          return [...names];
        },
        stat(path) { return { mode: dirs.has(path) ? 0o040755 : 0o100644 }; },
        isDir(mode) { return (mode & 0o170000) === 0o040000; },
        unlink(path) { files.delete(path); },
        rmdir(dir) { dirs.delete(dir); },
      },
      callMain(args) {
        cfg.print?.(`ran:${args.join(',')}`);
        Object.assign(envSeen, mod.ENV);
        files.set('/work/out.bin', new Uint8Array([9, 8, 7]));
        return 0;
      },
    };
    for (const hook of cfg.preRun ?? []) hook(mod);
    return mod;
  };

  const res = await runEmscriptenModule(createModule, ['-o', '/work/out.bin'], {
    thisProgram: 'demo',
    env: { FSLOUTPUTTYPE: 'NIFTI' },
    inputs: { '/work/sub/in.bin': new Uint8Array([1, 2, 3]) },
    outputs: ['/work/out.bin'],
  });
  assert.equal(res.code, 0);
  assert.equal(envSeen.FSLOUTPUTTYPE, 'NIFTI');
  assert.deepEqual([...res.outputs['/work/out.bin']], [9, 8, 7]);
  assert.deepEqual(res.log, ['ran:-o,/work/out.bin']);

  rmTreeEmscripten(res.module.FS, '/work');
  assert.equal(files.has('/work/out.bin'), false);
  assert.equal(dirs.has('/work'), false);
});
