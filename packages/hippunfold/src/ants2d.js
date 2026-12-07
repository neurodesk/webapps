/**
 * Wrapper around the pinned 2D ANTs SyN WASM kernel (`packages/hippunfold/ants2d/wasm/ants2d.{mjs,wasm}`)
 * used for HippUnfold v2.4.1 `unfoldreg_ants` 2D surface-metric registration in unfolded space.
 */

export function createAnts2D({ createModule, wasmBinary, onLog }) {
  let modulePromise = null;
  let runCounter = 0;

  async function getModule() {
    if (!modulePromise) {
      modulePromise = createModule({
        wasmBinary,
        noInitialRun: true,
        print: (line) => onLog?.(String(line)),
        printErr: (line) => onLog?.(String(line)),
      });
    }
    return modulePromise;
  }

  function rmTree(FS, dir) {
    try {
      for (const name of FS.readdir(dir)) {
        if (name === '.' || name === '..') continue;
        const full = `${dir}/${name}`;
        const stat = FS.stat(full);
        if (FS.isDir(stat.mode)) {
          rmTree(FS, full);
        } else {
          FS.unlink(full);
        }
      }
      FS.rmdir(dir);
    } catch {
      // ignore cleanup failures
    }
  }

  async function runUnfoldReg2D({
    fixedImages,
    movingImages,
    convergence = '100x100x70x20',
    shrinkFactors = '6x4x2x1',
    smoothingSigmas = '3x2x1x0vox',
    step = 0.1,
    updateFieldVar = 1.5,
    totalFieldVar = 0.5,
  }) {
    if (!fixedImages?.length || fixedImages.length !== movingImages?.length) {
      throw new Error('runUnfoldReg2D requires matching non-empty fixedImages and movingImages.');
    }
    const mod = await getModule();
    const { FS } = mod;
    const work = `/ants2d-${runCounter++}`;
    FS.mkdir(work);
    try {
      const fixedPaths = [];
      const movingPaths = [];
      for (let i = 0; i < fixedImages.length; i++) {
        const fp = `${work}/fixed_${i}.nii.gz`;
        const mp = `${work}/moving_${i}.nii.gz`;
        FS.writeFile(fp, fixedImages[i] instanceof Uint8Array ? fixedImages[i] : new Uint8Array(fixedImages[i]));
        FS.writeFile(mp, movingImages[i] instanceof Uint8Array ? movingImages[i] : new Uint8Array(movingImages[i]));
        fixedPaths.push(fp);
        movingPaths.push(mp);
      }
      const prefix = `${work}/tmp`;
      const args = [
        '-d', '2',
        '--float', '1',
        '--verbose', '0',
        '-u', '0',
        '-w', '[0.01,0.99]',
        '-z', '1',
        '-o', prefix,
        '-r', `[${fixedPaths[0]},${movingPaths[0]},0]`,
        '-t', `SyN[${step},${updateFieldVar},${totalFieldVar}]`,
      ];
      for (let i = 0; i < fixedPaths.length; i++) {
        args.push('-m', `MI[${fixedPaths[i]},${movingPaths[i]},1,32]`);
      }
      args.push(
        '-c', `[${convergence},1e-9,10]`,
        '-f', shrinkFactors,
        '-s', smoothingSigmas,
      );

      const exitCode = mod.callMain(args);
      if (exitCode !== 0) {
        modulePromise = null;
        throw new Error(`antsRegistration 2D failed with exit code ${exitCode}`);
      }
      const warp = new Uint8Array(FS.readFile(`${prefix}1Warp.nii.gz`));
      const inverseWarp = new Uint8Array(FS.readFile(`${prefix}1InverseWarp.nii.gz`));
      return { warp, inverseWarp };
    } catch (err) {
      modulePromise = null;
      throw err;
    } finally {
      rmTree(FS, work);
    }
  }

  return { runUnfoldReg2D };
}
