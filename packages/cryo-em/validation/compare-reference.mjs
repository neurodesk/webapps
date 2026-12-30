import assert from 'node:assert/strict';
import { shellWords } from '../test/gui-cases.js';
import { PACKAGE_ONLY_PROGRAMS } from './relion-gui.mjs';

// Compare the actual argument vectors passed to Apptainer, before mpirun
// and shell quoting. Keep the job graph intact when renumbering: the app
// does an extra selection by class number after the automatic ranker.
export function compareReference(run, reference) {
  assert.equal(run.relion.trim(), reference.relion);
  assert.deepEqual(run.profile, reference.profile);
  const jobs = run.jobs.filter(job => !(job.command === 'select' && job.spec.options.mode === 'classes'));
  assert.deepEqual(jobs.map(job => job.command), reference.jobs.map(job => job.command));
  const directories = new Map(jobs.map((job, i) => [job.directory, reference.jobs[i].directory]));
  function renumber(word) {
    const directory = word.split('/').slice(0, 2).join('/');
    return directories.has(directory) ? directories.get(directory) + word.slice(directory.length) : word;
  }
  for (const [index, job] of jobs.entries()) {
    const { mpiRanks, threads, gpus, lines } = reference.jobs[index];
    assert.deepEqual(job.launch, { mpiRanks, threads, gpus }, job.directory);
    assert.equal(job.reused, false, job.directory);
    const extra = PACKAGE_ONLY_PROGRAMS[job.command] ?? [];
    const commands = job.steps.filter(step => !extra.includes(step.argv[0]));
    assert.deepEqual(commands.map(step => step.argv.map(renumber)), lines.map(shellWords), job.directory);
  }

  const { counts } = run;
  const { frontEnd, tolerances, reconstruction } = reference;
  for (const key of ['movies', 'micrographs', 'ctfMicrographs', 'extracted']) {
    const tolerance = frontEnd[0][key] === frontEnd[1][key] ? 0 : tolerances[key];
    assert.ok(Math.abs(counts[key] - frontEnd[0][key]) <= tolerance,
      `${key}: ${counts[key]}, expected ${frontEnd[0][key]} ± ${tolerance}`);
  }
  const ranker = jobs.find(job => job.command === 'select');
  assert.equal(ranker.spec.options.minScore, reconstruction.rankerThreshold);
  assert.equal(counts.classesModeMatchesRanker, true);
  // The chain has already validated both volumes and every FSC shell.
  assert.ok(Math.abs(counts.fsc.finalResolution - reconstruction.finalResolution) <= tolerances.resolutionAngstrom,
    `PostProcess: ${counts.fsc.finalResolution} Å, expected ${reconstruction.finalResolution} ± ${tolerances.resolutionAngstrom} Å`);
}
