import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {chmod,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {gzipSync} from 'node:zlib';
import test from 'node:test';

const check=fileURLToPath(new URL('../validation/package-check.mjs',import.meta.url));

// Synthetic 100x100x100 int16 NIfTI in RAS MNI space (origin at -50,-50,-50, 1 mm isotropic)
// with a textured brain ellipsoid so the release check's correlation, Dice, shift and hemisphere
// verdicts can be tested completely offline without committing a multi-megabyte template binary.
function syntheticTemplate() {
  const [nx,ny,nz]=[100,100,100];
  const header=Buffer.alloc(352);
  header.writeInt32LE(348,0);
  [3,nx,ny,nz,1,1,1,1].forEach((n,i)=>header.writeInt16LE(n,40+i*2));
  header.writeInt16LE(4,70);
  header.writeInt16LE(16,72);
  [1,1,1,1,1,1,1,1].forEach((n,i)=>header.writeFloatLE(n,76+i*4));
  header.writeFloatLE(352,108);
  header.writeFloatLE(1,112);
  header.writeFloatLE(0,116);
  header.writeInt16LE(4,254);
  // RAS sform: x = i - 50, y = j - 50, z = k - 50
  [1,0,0,-50, 0,1,0,-50, 0,0,1,-50].forEach((v,i)=>header.writeFloatLE(v,280+i*4));
  header.write('n+1\0',344);
  const data=new Int16Array(nx*ny*nz);
  for(let k=0;k<nz;k+=1){
    const z=k-50;
    for(let j=0;j<ny;j+=1){
      const y=j-50;
      for(let i=0;i<nx;i+=1){
        const x=i-50;
        const r=(x/42)**2+(y/44)**2+(z/38)**2;
        if(r<=1){
          // High-frequency spatial texture so a 2 mm shift drops correlation well below 0.77.
          const texture=300+250*Math.sin(x*0.9)*Math.cos(y*0.9)+200*Math.cos(z*0.9);
          data[i+nx*(j+ny*k)]=Math.max(10,Math.round(texture));
        }
      }
    }
  }
  return gzipSync(Buffer.concat([header,Buffer.from(data.buffer)]));
}

// A stand-in for the installed command. Its normalisation copies the synthetic MNI152 template
// into every output, draws a 6 mm lesion at MNI (-30, 0, 10) and applies FAKE_SYNCRO_DEFECT.
// --resume reruns nothing while the pathological scan is unchanged and refuses a changed one.
function fakeScript(templatePath) {
  return `#!/usr/bin/env node
import {mkdir,readFile,writeFile,stat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {basename,join} from 'node:path';
import {gunzipSync,gzipSync} from 'node:zlib';
const args=process.argv.slice(2);
const fail=message=>{console.error(message);process.exit(1);};
if(args[0]==='--help'){console.log('usage');process.exit(0);}
if(args[0]==='self-check'){console.log(JSON.stringify({executable:process.execPath}));process.exit(0);}
if(args[0]==='download-models')fail('download-models was removed: the models are built into the tools.');
if(args[args.indexOf('--threads')+1]==='-1')fail('Threads must be 0 (automatic) or a positive integer.');
const [input,output]=args;
const pathological=args.includes('--pathological')?args[args.indexOf('--pathological')+1]:null;
const fingerprint=pathological?createHash('sha256').update(await readFile(pathological)).digest('hex'):'none';
if(await stat(output).catch(()=>null)) {
  if(!args.includes('--resume'))fail('Output directory already exists.');
  const record=await readFile(join(output,'work','syncro.json'),'utf8').catch(()=>null);
  if(record===null)fail(output+' is not an interrupted SYNcro run.');
  if(record!==fingerprint)fail('Checkpoint input, options or software differ.');
  console.log('  skip  everything');
  process.exit(0);
}
const head=await readFile(input);
if(!(head[0]===0x1f&&head[1]===0x8b)&&head.subarray(344,347).toString()!=='n+1')fail('Choose a NIfTI image (.nii or .nii.gz).');
const defect=process.env.FAKE_SYNCRO_DEFECT;
const bytes=gunzipSync(await readFile(${JSON.stringify(templatePath)}));
const header=Buffer.from(bytes.subarray(0,352));
const view=new DataView(header.buffer,header.byteOffset,header.byteLength);
const [nx,ny,nz]=[42,44,46].map(offset=>view.getInt16(offset,true));
const brain=new Int16Array(nx*ny*nz);
for(let i=0;i<brain.length;i+=1)brain[i]=bytes.readInt16LE(352+i*2);
const shifted=new Int16Array(brain.length);
const shift=defect==='shift'?2:0;
for(let i=0;i<brain.length;i+=1){const x=i%nx;if(x+shift<nx)shifted[i+shift]=brain[i];}
const lesion=new Int16Array(brain.length);
const centreX=defect==='lesion-right'?30:-30;
for(let i=0;i<lesion.length;i+=1){
  const voxel=[i%nx,Math.floor(i/nx)%ny,Math.floor(i/(nx*ny))];
  const mm=[voxel[0]-50,voxel[1]-50,voxel[2]-50];
  if(Math.hypot(mm[0]-centreX,mm[1],mm[2]-10)<=6)lesion[i]=1;
}
const nifti=data=>gzipSync(Buffer.concat([header,Buffer.from(data.buffer)]));
await mkdir(join(output,'work'),{recursive:true});
await writeFile(join(output,'work','syncro.json'),fingerprint);
const name=basename(input);
const primary=defect==='garbage'?brain.map((value,i)=>(i*7919)%1000):shifted;
await writeFile(join(output,'wbt1'+name),nifti(shifted));
await writeFile(join(output,'w'+name),nifti(primary));
await writeFile(join(output,'wlesion.nii'),nifti(lesion));
const normalization=defect==='engine'?'greedy':args.includes('--normalization')?args[args.indexOf('--normalization')+1]:'greedy';
if(pathological)await writeFile(join(output,'w'+basename(pathological)),nifti(primary));
await writeFile(join(output,'provenance.json'),JSON.stringify({normalization,brainExtractor:'mindgrab',tools:{'brainchop-mindgrab':{version:'stand-in'}}}));
console.log(output);
`;
}

async function runCheck(defect) {
  const directory=await mkdtemp(join(tmpdir(),'syncro-fake-'));
  try {
    const templatePath=join(directory,'tpl-MNI152NLin2009cAsym_res-01_desc-brain_T1w.nii.gz');
    await writeFile(templatePath,syntheticTemplate());
    const executable=join(directory,'syncro');
    await writeFile(executable,fakeScript(templatePath));
    await chmod(executable,0o755);
    const result=spawnSync(process.execPath,[check,'--executable',executable,'--input',templatePath,'--template',templatePath],{encoding:'utf8',env:{...process.env,FAKE_SYNCRO_DEFECT:defect}});
    return {status:result.status,output:result.stdout+result.stderr};
  } finally {
    await rm(directory,{recursive:true,force:true});
  }
}

const posix={skip:process.platform==='win32'&&'the stand-in command is a shebang script'};

test('the release check passes outputs that match the template and the lesion hemisphere',posix,async()=>{
  const {status,output}=await runCheck('none');
  assert.equal(status,0,output);
  assert.doesNotMatch(output,/^FAIL/m);
  assert.match(output,/^INFO input: .*tpl-MNI152NLin2009cAsym_res-01_desc-brain_T1w\.nii\.gz replaces the pinned sub-01_T1w\.nii\.gz$/m);
});

test('the release check fails a lesion propagated into the wrong hemisphere',posix,async()=>{
  const {status,output}=await runCheck('lesion-right');
  assert.equal(status,1,output);
  for (const engine of ['greedy','ants']) {
    assert.match(output,new RegExp(`^FAIL ${engine}: left lesion stays left`,'m'));
    assert.match(output,new RegExp(`^FAIL ${engine}: lesion centre`,'m'));
  }
});

test('the release check fails a normalisation 2 mm off the template',posix,async()=>{
  const {status,output}=await runCheck('shift');
  assert.equal(status,1,output);
  assert.match(output,/^FAIL greedy: warped brain correlation/m);
});

test('the release check fails a scan that is not the brain it normalised',posix,async()=>{
  const {status,output}=await runCheck('garbage');
  assert.equal(status,1,output);
  assert.match(output,/^FAIL greedy: warped scan correlation/m);
});

test('the release check fails a command that ignores --normalization ants',posix,async()=>{
  const {status,output}=await runCheck('engine');
  assert.equal(status,1,output);
  assert.match(output,/^PASS greedy: provenance records the greedy normalisation/m);
  assert.match(output,/^FAIL ants: provenance records the greedy normalisation/m);
});
