import { formatKernelError, prepareNiftiForItk } from './nifti.js';

// ANTsPy 0.6.1 type_of_transform='SyN', with explicit seed and float precision.
export function synArguments(fixed, moving, prefix, seed=42) {
  if(!Number.isSafeInteger(seed)||seed<1)throw new Error('Registration seed must be a positive integer.');
  return ['--dimensionality','3','--float','1','--random-seed',String(seed),
    '-r',`[${fixed},${moving},1]`,
    '--metric',`mattes[${fixed},${moving},1,32,regular,0.2]`,
    '--transform','Affine[0.25]','--convergence','2100x1200x1200x0',
    '--smoothing-sigmas','3x2x1x0','--shrink-factors','4x2x2x1',
    '--metric',`mattes[${fixed},${moving},1,32]`,
    '--transform','SyN[0.2,3,0]','--convergence','[40x20x0,1e-7,8]',
    '--smoothing-sigmas','2x1x0','--shrink-factors','4x2x1',
    '-u','0','-z','1','--output',`[${prefix},${prefix}brain.nii.gz]`,'--verbose','1'];
}

// register() writes its inputs as .nii because ANTs picks the reader by file name, so gzipped
// NIfTI is inflated first. Works wherever DecompressionStream exists: browsers, workers, Node 18+.
export async function inflateNifti(bytes) {
  const input = new Uint8Array(bytes);
  if (input.length < 2 || input[0] !== 0x1f || input[1] !== 0x8b) return input;
  const stream = new Blob([input]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

const MAX_THREADS = 128;

function checkThreads(threads) {
  if (!Number.isSafeInteger(threads) || threads < 1 || threads > MAX_THREADS) {
    throw new RangeError(`Registration threads must be an integer from 1 to ${MAX_THREADS}.`);
  }
  return threads;
}

export async function createRegistration({createModule,wasmBinary,onLog=()=>{},threads=1}) {
  const threadCount = checkThreads(threads);
  const module=await createModule({
    noInitialRun:true,
    wasmBinary,
    pthreadPoolSize: threadCount > 1 ? threadCount : 0,
    preRun: [(mod) => {
      if (mod.ENV) mod.ENV.ITK_GLOBAL_DEFAULT_NUMBER_OF_THREADS = String(threadCount);
    }],
    print:onLog,
    printErr:onLog,
  });
  if (typeof module.stackSave !== 'function' || typeof module.stackRestore !== 'function') {
    throw new Error('The registration kernel does not export stackSave and stackRestore.');
  }
  let terminated = false;
  function terminateThreads() {
    try {
      module.PThread?.terminateAllThreads?.();
    } catch {
      // Ignore teardown errors after an abort.
    }
  }
  function prepareImage(bytes, label, { allowConstant = true } = {}) {
    const prepared = prepareNiftiForItk(new Uint8Array(bytes), { label, allowConstant, sanitizeNonFinite: true });
    for (const notice of prepared.notices) onLog(notice);
    return prepared;
  }
  function call(args) {
    if (terminated) throw new Error('The registration kernel has been terminated; create a new instance.');
    const exitCode = globalThis.process?.exitCode;
    const stack = module.stackSave();
    let code;
    let trapped = false;
    let failure;
    try {
      code = module.callMain(args);
    } catch (error) {
      if (globalThis.process) {
        globalThis.process.exitCode = exitCode;
      }
      trapped = true;
      failure = formatKernelError(error, module);
      if (threadCount > 1) {
        terminated = true;
        terminateThreads();
      }
    }
    try {
      module.stackRestore(stack);
    } catch (error) {
      if (!trapped) throw error;
    }
    if (trapped) throw failure;
    if(code!==0)throw new Error(`ANTs failed (exit ${code}). See processing log.`);
  }
  let next=0;
  const jobs=new Set();
  function cleanupDir(dir, suppress) {
    try {
      for(const name of module.FS.readdir(dir))if(!['.','..'].includes(name))module.FS.unlink(dir+'/'+name);
      module.FS.rmdir(dir);
    } catch (error) {
      if (!suppress) throw error;
    } finally {
      jobs.delete(dir);
    }
  }
  return {
    importTransforms({fixed,transforms}) {
      const fixedPrep = prepareImage(fixed, 'The fixed image');
      const dir=`/job-${next++}`,prefix=dir+'/result-',fixedPath=dir+'/fixed.nii';
      for(const name of ['0GenericAffine.mat','1Warp.nii.gz','1InverseWarp.nii.gz'])if(!transforms[name])throw new Error('Missing transform: '+name);
      module.FS.mkdir(dir);jobs.add(dir);module.FS.writeFile(fixedPath,fixedPrep.bytes);
      for(const name of ['0GenericAffine.mat','1Warp.nii.gz','1InverseWarp.nii.gz'])module.FS.writeFile(prefix+name,new Uint8Array(transforms[name]));
      return {dir,prefix,fixedPath,transforms,notices:fixedPrep.notices};
    },
    register({fixed,moving,seed=42}) {
      const fixedPrep = prepareImage(fixed, 'The fixed image', { allowConstant: false });
      const movingPrep = prepareImage(moving, 'The moving image', { allowConstant: false });
      const notices = [...fixedPrep.notices, ...movingPrep.notices];
      const dir=`/job-${next++}`;module.FS.mkdir(dir);jobs.add(dir);
      const fixedPath=dir+'/fixed.nii',movingPath=dir+'/moving.nii',prefix=dir+'/result-';
      module.FS.writeFile(fixedPath,fixedPrep.bytes);module.FS.writeFile(movingPath,movingPrep.bytes);
      call(synArguments(fixedPath,movingPath,prefix,seed));
      const names=['0GenericAffine.mat','1Warp.nii.gz','1InverseWarp.nii.gz'];
      const transforms=Object.fromEntries(names.map(name=>[name,module.FS.readFile(prefix+name)]));
      const warped=module.FS.readFile(prefix+'brain.nii.gz');
      return {warped,transforms,dir,prefix,fixedPath,seed,notices};
    },
    registerWithArgs({fixed,moving,buildArgs,transformNames=['0GenericAffine.mat']}) {
      const fixedPrep = prepareImage(fixed, 'The fixed image', { allowConstant: false });
      const movingPrep = prepareImage(moving, 'The moving image', { allowConstant: false });
      const notices = [...fixedPrep.notices, ...movingPrep.notices];
      const dir=`/job-${next++}`;
      const fixedPath=dir+'/fixed.nii',movingPath=dir+'/moving.nii',prefix=dir+'/result-',outPath=prefix+'warped.nii';
      let created=false,failed=false;
      try {
        module.FS.mkdir(dir);jobs.add(dir);created=true;
        module.FS.writeFile(fixedPath,fixedPrep.bytes);module.FS.writeFile(movingPath,movingPrep.bytes);
        call(buildArgs(fixedPath,movingPath,prefix,outPath));
        const transforms={};
        for(const name of transformNames){
          try { transforms[name]=module.FS.readFile(prefix+name).slice(); } catch { /* optional transform */ }
        }
        const warped=module.FS.readFile(outPath).slice();
        return {warped,transforms,notices};
      } catch (error) {
        failed=true;
        throw error;
      } finally {
        if (created) cleanupDir(dir, failed);
      }
    },
    applyTransforms({fixed,moving,transforms,interpolation='linear',fill=0}) {
      if(!['linear','nearest'].includes(interpolation)||!Number.isFinite(fill))throw new Error('Invalid resampling settings.');
      if(!Array.isArray(transforms)||!transforms.length)throw new Error('At least one transform is required.');
      const fixedPrep = prepareImage(fixed, 'The fixed image');
      const movingPrep = prepareImage(moving, 'The moving image');
      const dir=`/job-${next++}`;
      const fixedPath=dir+'/fixed.nii',movingPath=dir+'/moving.nii',outPath=dir+'/warped.nii.gz';
      let created=false,failed=false;
      try {
        module.FS.mkdir(dir);jobs.add(dir);created=true;
        module.FS.writeFile(fixedPath,fixedPrep.bytes);module.FS.writeFile(movingPath,movingPrep.bytes);
        const specs=[];
        for(let i=0;i<transforms.length;i++){
          const item=transforms[i];
          const path=`${dir}/t${i}-${item.name}`;
          module.FS.writeFile(path,new Uint8Array(item.bytes));
          specs.push(item.invert?`inverse:${path}`:path);
        }
        call(['--apply',fixedPath,movingPath,outPath,interpolation,String(fill),...specs]);
        return module.FS.readFile(outPath).slice();
      } catch (error) {
        failed=true;
        throw error;
      } finally {
        if (created) cleanupDir(dir, failed);
      }
    },
    apply({registration,moving,interpolation='linear',fill=0}) {
      if(!['linear','nearest'].includes(interpolation)||!Number.isFinite(fill))throw new Error('Invalid resampling settings.');
      const movingPrep = prepareImage(moving, 'The moving image');
      const path=registration.dir+'/additional.nii',out=registration.dir+'/warped.nii.gz';
      module.FS.writeFile(path,movingPrep.bytes);
      try {
        call(['--apply',registration.fixedPath,path,out,interpolation,String(fill),
          registration.prefix+'1Warp.nii.gz',registration.prefix+'0GenericAffine.mat']);
        return module.FS.readFile(out);
      } finally {
        for(const file of [path,out])try{module.FS.unlink(file);}catch { /* ANTs may not create output on failure; cleanup must preserve its original error. */ }
      }
    },
    release(registration) {
      if(!jobs.has(registration.dir))return;
      for(const name of module.FS.readdir(registration.dir))if(!['.','..'].includes(name))module.FS.unlink(registration.dir+'/'+name);
      module.FS.rmdir(registration.dir);jobs.delete(registration.dir);
    },
    terminate() {
      if (terminated) return;
      terminated = true;
      terminateThreads();
    },
    memoryBytes:()=>module.HEAPU8?.byteLength ?? null,
    // The raw kernel for argv drivers (@neurodesk/pipeline-drivers antsDrivers): its antsRegistration argv or
    // --apply, over its in-memory filesystem.
    call,
    FS:module.FS,
  };
}
