#!/usr/bin/env node
// Runs the commands relionCommand() generates for a whole chain, import to
// postprocess, in the relion container, the way the compute server
// runs a job: one container per step, the project mounted at /project as the
// working directory, the data root read-only at /data/<root>, MPI steps under
// `mpirun --bind-to none -np N`, `then` steps after the main program, stopping
// at the first failure. After each job it checks RELION_JOB_EXIT_SUCCESS and
// every required output of relionOutputs(), and feeds the outputs to the next
// job as the app would.
//
// The default CPU smoke test uses a subset. --gpu runs all 24 movies and
// checks the shape and FSC of the reconstruction. See the package README.
//
//   node packages/cryo-em/validation/container-chain.mjs \
//     --movies <dir holding Movies/ of the RELION tutorial> --project <empty dir>
//
// Options: --image (relion:5.1.1), --pattern (20170629_0002?_frameImage.tiff),
// --cpus (all cores), --record <file> (JSON of the run), --apptainer (SIF
// instead of Docker), --reference <file> (compare a GPU run with RELION).

import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync } from 'node:fs';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { RELION_DEFINITION, jobTypeDirectory, relionCommand, relionOutputs, validateRelionSpec } from '../src/spec.js';
import { compareReference } from './compare-reference.mjs';
import { checkTutorialFsc, checkTutorialMap, tutorialMotion } from './tutorial.mjs';

const { values: args } = parseArgs({
  options: {
    image: { type: 'string', default: 'relion:5.1.1' },
    movies: { type: 'string' },
    project: { type: 'string' },
    pattern: { type: 'string' },
    gpu: { type: 'boolean' },
    apptainer: { type: 'boolean' },
    cpus: { type: 'string', default: String(availableParallelism()) },
    record: { type: 'string' },
    reference: { type: 'string' },
  },
});
if (!args.movies || !args.project) throw new Error('--movies and --project are required');
if (args.gpu && args.pattern !== undefined) throw new Error('--gpu requires the full tutorial, omit --pattern');
if (args.reference && !args.gpu) throw new Error('--reference requires --gpu');
const reference = args.reference ? JSON.parse(readFileSync(args.reference, 'utf8')) : null;
args.pattern ??= args.gpu ? '*.tiff' : '20170629_0002?_frameImage.tiff';

const PROJECT_ID = '0123456789abcdef0123456789abcdef';
const ROOT = 'examples';
// The tutorial directory is the data root's `relion-tutorial`.
const ROOT_MOUNT = `/data/${ROOT}/relion-tutorial`;
const profile = { cpus: Number(args.cpus), gpus: args.gpu ? 1 : 0 };
const project = resolve(args.project);
const moviesParent = resolve(args.movies);

// STAR helpers: the rows of a data block's loop, as objects keyed by label.
function starTable(path, block) {
  const lines = readFileSync(path, 'utf8').split('\n');
  const start = lines.findIndex(line => line.trim() === `data_${block}`);
  if (start < 0) return null;
  const labels = [];
  const rows = [];
  let index = start + 1;
  while (index < lines.length && !lines[index].trim().startsWith('_') && !lines[index].trim().startsWith('data_')) index += 1;
  for (; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (line.startsWith('data_')) break;
    if (line.startsWith('_')) {
      labels.push(line.split(/\s+/)[0].slice(1));
    } else if (line !== '' && !line.startsWith('#') && line !== 'loop_') {
      const words = line.split(/\s+/);
      rows.push(Object.fromEntries(labels.map((label, at) => [label, words[at]])));
    }
  }
  return { labels, rows };
}

// A data block of label/value pairs (no loop).
function starPairs(path, block) {
  const table = starTable(path, block);
  if (table === null) return null;
  const text = readFileSync(path, 'utf8');
  const section = text.split(`data_${block}`)[1].split(/\ndata_/)[0];
  return Object.fromEntries(section.split('\n').map(line => line.trim()).filter(line => line.startsWith('_')).map(line => {
    const [label, ...value] = line.split(/\s+/);
    return [label.slice(1), value.join(' ')];
  }));
}

const counts = {};
const records = [];
let jobCounter = 0;

function shellQuote(word) {
  return /^[A-Za-z0-9_./=:@%+-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}

function container(argv, options) {
  const mounts = [`${project}:/project:rw`, `${moviesParent}:${ROOT_MOUNT}:ro`];
  if (args.apptainer) {
    const gpu = args.gpu ? ['--nv', '--env', `CUDA_VISIBLE_DEVICES=${process.env.CUDA_VISIBLE_DEVICES ?? '0'}`] : [];
    return spawnSync('apptainer', [
      'exec', '--containall', '--no-mount', 'hostfs,bind-paths', ...gpu,
      '--bind', mounts.join(','), '--pwd', '/project', args.image, ...argv,
    ], options);
  }
  return spawnSync('docker', [
    'run', '--rm', '-u', `${process.getuid()}:${process.getgid()}`, '-e', 'HOME=/tmp', '--shm-size', '8g',
    ...(args.gpu ? ['--gpus', '1'] : []), '-v', mounts[0], '-v', mounts[1], '-w', '/project',
    args.image, ...argv,
  ], options);
}

function containerStep(argv, ranks, directory) {
  const launcher = ranks > 1 ? ['mpirun', '--bind-to', 'none', '-np', String(ranks)] : [];
  const out = openSync(join(project, directory, 'run.out'), 'a');
  const err = openSync(join(project, directory, 'run.err'), 'a');
  const started = Date.now();
  const result = container([...launcher, ...argv], { stdio: ['ignore', out, err] });
  closeSync(out);
  closeSync(err);
  if (result.error) throw result.error;
  return { argv, line: [...launcher, ...argv].map(shellQuote).join(' '), status: result.status, seconds: (Date.now() - started) / 1000 };
}

async function runJob(label, command, inputs, options = {}) {
  jobCounter += 1;
  const spec = { tool: 'relion', command, project: PROJECT_ID, inputs, options };
  const validated = validateRelionSpec(spec, { parts: [], profile });
  const directory = `${jobTypeDirectory(command)}/job${String(jobCounter).padStart(3, '0')}`;
  const result = relionCommand(validated, { directory, profile });
  const outputs = relionOutputs(validated);
  const required = outputs.filter(output => output.required).map(output => `${directory}/${output.path}`);
  const done = () => existsSync(join(project, directory, 'RELION_JOB_EXIT_SUCCESS')) && required.every(path => existsSync(join(project, path)));
  const steps = [{ argv: [result.program, ...result.args], ranks: result.mpiRanks }, ...result.then.map(step => ({ argv: [step.program, ...step.args], ranks: 1 }))];
  const record = { label, command, directory, spec, launch: { mpiRanks: result.mpiRanks, threads: result.threads, gpus: result.gpus }, steps: [], seconds: 0, reused: false };
  if (done()) {
    record.reused = true;
    record.steps = steps.map(step => ({ line: [...(step.ranks > 1 ? ['mpirun', '--bind-to', 'none', '-np', String(step.ranks)] : []), ...step.argv].map(shellQuote).join(' ') }));
    console.log(`= ${label}: ${directory} already succeeded`);
  } else {
    await mkdir(join(project, directory), { recursive: true });
    console.log(`> ${label}: ${directory} (${result.mpiRanks} rank(s) x ${result.threads} thread(s))`);
    for (const step of steps) {
      console.log(`  $ ${step.argv[0]} ...`);
      const ran = containerStep(step.argv, step.ranks, directory);
      record.steps.push(ran);
      record.seconds += ran.seconds;
      if (ran.status !== 0) {
        records.push(record);
        throw new Error(`${label}: ${step.argv[0]} exited with ${ran.status} after ${ran.seconds.toFixed(0)} s; see ${join(project, directory, 'run.err')}`);
      }
    }
    console.log(`  ${record.seconds.toFixed(0)} s`);
  }
  if (!existsSync(join(project, directory, 'RELION_JOB_EXIT_SUCCESS'))) throw new Error(`${label}: no RELION_JOB_EXIT_SUCCESS in ${directory}`);
  const missing = required.filter(path => !existsSync(join(project, path)));
  if (missing.length > 0) throw new Error(`${label}: required outputs missing: ${missing.join(', ')}`);
  record.outputs = outputs.map(output => ({ ...output, exists: existsSync(join(project, directory, output.path)) }));
  records.push(record);
  return { directory, validated };
}

function rowCount(path, block) {
  const table = starTable(join(project, path), block);
  if (table === null) throw new Error(`${path} has no data_${block}`);
  return table.rows.length;
}

async function main() {
  await mkdir(project, { recursive: true });
  // Old successful jobs may have used the inverted gain, including all
  // downstream stacks. Never silently resume those or reuse a GPU result.
  const marker = join(project, '.tutorial-unflipped');
  if ((await readdir(project)).length && (args.gpu || !existsSync(marker))) {
    throw new Error('Use an empty project to avoid reusing a previous reconstruction');
  }
  if (!args.gpu) await writeFile(marker, '');
  const started = Date.now();

  // Only the CPU smoke test reduces the movie count and Class2D settings.
  const imp = await runJob('Import', 'import', { movies: { root: ROOT, path: 'relion-tutorial/Movies', pattern: args.pattern } }, { angpix: 0.885, kV: 200, Cs: 1.4 });
  counts.movies = rowCount(`${imp.directory}/movies.star`, 'movies');
  if (args.gpu && counts.movies !== 24) throw new Error(`Expected 24 tutorial movies, found ${counts.movies}`);

  const mc = await runJob('MotionCorr', 'motioncorr', { movies: `${imp.directory}/movies.star`, ...tutorialMotion.inputs }, tutorialMotion.options);
  counts.micrographs = rowCount(`${mc.directory}/corrected_micrographs.star`, 'micrographs');

  const ctf = await runJob('CtfFind', 'ctffind', { micrographs: `${mc.directory}/corrected_micrographs.star` });
  counts.ctfMicrographs = rowCount(`${ctf.directory}/micrographs_ctf.star`, 'micrographs');
  if (counts.micrographs !== counts.movies || counts.ctfMicrographs !== counts.movies) throw new Error('Lost movies during motion correction or CTF estimation');

  const pick = await runJob('AutoPick (LoG)', 'autopick', { micrographs: `${ctf.directory}/micrographs_ctf.star` }, { logDiamMin: 150, logDiamMax: 180, logUpperThreshold: 5 });

  const ext = await runJob('Extract', 'extract', { micrographs: `${ctf.directory}/micrographs_ctf.star`, coordinates: `${pick.directory}/autopick.star` }, { extractSize: 256, doRescale: true, rescale: 64 });
  counts.extracted = rowCount(`${ext.directory}/particles.star`, 'particles');
  if (!counts.extracted) throw new Error('Extraction produced no particles');

  const class2dOptions = { nrClasses: args.gpu ? 50 : 20, nrIterGrad: args.gpu ? 200 : 100, particleDiameter: 200 };
  const c2d = await runJob('Class2D (VDAM)', 'class2d', { particles: `${ext.directory}/particles.star` }, class2dOptions);
  const iteration = String(class2dOptions.nrIterGrad).padStart(3, '0');

  const ranker = await runJob('Select (class ranker)', 'select', { optimiser: `${c2d.directory}/run_it${iteration}_optimiser.star` }, { mode: 'ranker', minScore: 0.25 });
  counts.rankerParticles = rowCount(`${ranker.directory}/particles.star`, 'particles');
  if (!counts.rankerParticles) throw new Error('Class selection produced no particles');

  // The classes the ranker kept, selected again by number: the same particles.
  const averages = starTable(join(project, ranker.directory, 'class_averages.star'), 'model_classes') ?? starTable(join(project, ranker.directory, 'class_averages.star'), '');
  const classes = [...new Set(averages.rows.map(row => Number(row.rlnReferenceImage.split('@')[0])))].sort((a, b) => a - b);
  counts.rankerClasses = classes;
  const byNumber = await runJob('Select (classes)', 'select', { particles: `${c2d.directory}/run_it${iteration}_data.star` }, { mode: 'classes', classes });
  counts.classesParticles = rowCount(`${byNumber.directory}/particles.star`, 'particles');
  const names = path => starTable(join(project, path), 'particles').rows.map(row => row.rlnImageName).sort();
  const sameParticles = JSON.stringify(names(`${ranker.directory}/particles.star`)) === JSON.stringify(names(`${byNumber.directory}/particles.star`));
  if (!sameParticles) throw new Error('classes mode did not select the particles of the ranker\'s classes');
  counts.classesModeMatchesRanker = sameParticles;

  const ini = await runJob('InitialModel (VDAM)', 'initialmodel', { particles: `${ranker.directory}/particles.star` }, { nrIter: 50, sym: 'D2', particleDiameter: 200 });
  if (args.gpu) counts.initialSpreadRatio = checkTutorialMap(readFileSync(join(project, ini.directory, 'initial_model.mrc')).buffer);

  const ref = await runJob('Refine3D', 'refine3d', { particles: `${ranker.directory}/particles.star`, reference: `${ini.directory}/initial_model.mrc` }, { sym: 'D2', particleDiameter: 200 });
  if (args.gpu) counts.refinedSpreadRatio = checkTutorialMap(readFileSync(join(project, ref.directory, 'run_class001.mrc')).buffer);
  const model = starPairs(join(project, ref.directory, 'run_model.star'), 'model_general');
  counts.refineResolution = Number(model.rlnCurrentResolution);
  const iterations = readFileSync(join(project, ref.directory, 'run.out'), 'utf8').match(/Auto-refine: Iteration= *\d+/g) ?? [];
  counts.refineIterations = iterations.length;

  const mask = await runJob('MaskCreate', 'maskcreate', { map: `${ref.directory}/run_class001.mrc` }, { inimaskThreshold: 0.01, extendInimask: 2, widthMaskEdge: args.gpu ? 8 : 3, lowpassFilter: args.gpu ? 25 : 15 });

  const post = await runJob('PostProcess', 'postprocess', { halfMap: `${ref.directory}/run_half1_class001_unfil.mrc`, mask: `${mask.directory}/mask.mrc` }, { doAutoBfac: !args.gpu });
  const general = starPairs(join(project, post.directory, 'postprocess.star'), 'general');
  counts.finalResolution = Number(general.rlnFinalResolution);
  counts.bfactor = Number(general.rlnBfactorUsedForSharpening);

  if (args.gpu) {
    counts.fsc = checkTutorialFsc(readFileSync(join(project, post.directory, 'postprocess.star'), 'utf8'));
    console.log('Tutorial map checks', counts.initialSpreadRatio, counts.refinedSpreadRatio, counts.fsc);
  }
  const probe = container(['relion_refine', '--version'], { encoding: 'utf8' });
  if (probe.error) throw probe.error;
  if (probe.status !== 0) throw new Error(`Could not read the RELION version: ${probe.stderr}`);
  const version = (probe.stdout.trim() || probe.stderr.trim()).split('\n')[0];
  const summary = {
    relion: version,
    table: RELION_DEFINITION.version,
    image: args.image,
    profile,
    pattern: args.pattern,
    totalSeconds: records.reduce((sum, record) => sum + record.seconds, 0),
    wallSeconds: (Date.now() - started) / 1000,
    counts,
    jobs: records,
  };
  if (args.record) await writeFile(args.record, `${JSON.stringify(summary, null, 2)}\n`);
  if (reference) {
    compareReference(summary, reference);
    console.log('PASS: RELION commands, front-end counts and reconstruction match the reference');
  }
  console.log(`\n${version}`);
  for (const record of records) console.log(`${record.label.padEnd(24)} ${record.directory.padEnd(20)} ${record.reused ? 'reused' : `${record.seconds.toFixed(0)} s`}`);
  console.log(`\nMovies ${counts.movies}, micrographs ${counts.micrographs}, extracted particles ${counts.extracted}`);
  console.log(`Ranker kept classes ${classes.join(', ')}: ${counts.rankerParticles} particles (classes mode: ${counts.classesParticles}, same particles: ${sameParticles})`);
  console.log(`Refine3D: ${counts.refineIterations} iterations, ${counts.refineResolution} A`);
  console.log(`PostProcess final resolution: ${counts.finalResolution} A (B-factor ${counts.bfactor})`);
}

await main();
