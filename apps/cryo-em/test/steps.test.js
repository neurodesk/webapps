import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RELION_COMMANDS, RELION_DEFINITION, validateRelionSpec } from '@neurodesk/cryo-em';
import { INPUT_TEXT, OPTION_TEXT, STEPS, chooseClassesFor, classSelectionInputs, classesFor, defaultInput, finalResultFirst, forgetProjectFiles, globMatches, inputChoices, isClassAverages, parseOption, progressText, shownInput, stepForm, typeLabel } from '../src/steps.js';
import { EXAMPLE_SETTINGS, exampleMovies } from '../src/example.js';

const PROJECT = '0123456789abcdef0123456789abcdef';

const iterations = (numbers, endings) => numbers.flatMap(number => endings.map(ending => `run_it${String(number).padStart(3, '0')}_${ending}`));

// The files of a tutorial project as RELION 5.1.1 names them. The .mrc files are
// all that a 20-iteration initial model and an 18-iteration refinement wrote.
const TUTORIAL_OUTPUTS = {
  'Import/job001': ['movies.star'],
  'MotionCorr/job002': ['corrected_micrographs.star', 'logfile.pdf', 'Movies/20170629_00021_frameImage.star'],
  'CtfFind/job003': ['micrographs_ctf.star', 'logfile.pdf'],
  'AutoPick/job004': ['autopick.star', 'summary.star', 'logfile.pdf', 'Movies/20170629_00021_frameImage_autopick.star'],
  'Extract/job005': ['particles.star', 'Movies/20170629_00021_frameImage.mrcs'],
  'Class2D/job006': iterations([0, 10, 20, 30, 40], ['classes.mrcs', '1moment.mrcs', '2moment.mrcs', 'data.star', 'model.star', 'optimiser.star', 'sampling.star']),
  'Select/job007': ['particles.star', 'class_averages.star', 'rank_optimiser.star'],
  'InitialModel/job008': [
    'initial_model.mrc',
    ...iterations([0, 10, 20], ['1moment001.mrc', '1moment002.mrc', '2moment001.mrc', 'class001.mrc', 'data.star', 'model.star', 'optimiser.star', 'sampling.star']),
  ],
  'Refine3D/job009': [
    'run_class001.mrc', 'run_half1_class001_unfil.mrc', 'run_half2_class001_unfil.mrc', 'run_data.star', 'run_model.star', 'run_optimiser.star',
    ...iterations([...Array(19).keys()], ['half1_class001.mrc', 'half2_class001.mrc', 'data.star', 'half1_model.star', 'half2_model.star', 'optimiser.star']),
  ],
  'MaskCreate/job010': ['mask.mrc'],
};

/** The project's jobs, oldest first, up to and including one directory. */
function tutorialJobs(last = 'MaskCreate/job010') {
  const directories = Object.keys(TUTORIAL_OUTPUTS);
  return directories.slice(0, directories.indexOf(last) + 1).map(directory => ({
    id: directory,
    directory,
    status: 'succeeded',
    outputs: TUTORIAL_OUTPUTS[directory].map(name => ({ name: `${directory}/${name}` })).sort((a, b) => (a.name < b.name ? -1 : 1)),
  }));
}

const formInput = (command, name, options) => stepForm(command, { options }).inputs.find(input => input.name === name);
const choicePaths = (input, jobs) => inputChoices(input, jobs).map(choice => choice.path);

test('the steps are every relion command in pipeline order, each option and input with words', () => {
  assert.deepEqual(STEPS.map(step => step.command), [...RELION_COMMANDS]);
  for (const [command, entry] of Object.entries(RELION_DEFINITION.commands)) {
    for (const name of Object.keys(entry.options)) assert.ok(OPTION_TEXT[command]?.[name]?.label, `${command}.${name} has a label`);
    for (const name of Object.keys(entry.inputs)) assert.ok(INPUT_TEXT[command]?.[name]?.label, `${command}.${name} has a label`);
  }
  for (const text of Object.values(OPTION_TEXT).flatMap(Object.values)) assert.ok(text.help.length <= 90, `${text.label}: visible help stays within 90 characters`);
  assert.equal(typeLabel('Class2D'), '2D classification');
});

test('required options come first; options that do not apply are left out', () => {
  const imported = stepForm('import');
  assert.deepEqual(imported.required.map(option => option.name), ['angpix', 'kV', 'Cs']);
  assert.ok(imported.settings.some(option => option.name === 'Q0'));
  const byClasses = stepForm('select', { options: { mode: 'classes' } });
  assert.deepEqual(byClasses.inputs.map(input => input.name), ['particles']);
  assert.ok(byClasses.required.some(option => option.name === 'classes'));
  assert.ok(byClasses.controlling.has('mode'));
  const byRanker = stepForm('select', { options: { mode: 'ranker' } });
  assert.deepEqual(byRanker.inputs.map(input => input.name), ['optimiser']);
  assert.ok(byRanker.settings.some(option => option.name === 'minScore'));
});

test('inputs default to the newest succeeded job of an allowed type, files in its own directory', () => {
  const output = name => ({ name, bytes: 1, contentType: 'text/plain', download: true });
  const jobs = [
    { id: 'a', directory: 'CtfFind/job003', status: 'succeeded', outputs: [output('CtfFind/job003/micrographs_ctf.star')] },
    { id: 'b', directory: 'MotionCorr/job004', status: 'succeeded', outputs: [output('MotionCorr/job004/corrected_micrographs.star'), output('MotionCorr/job004/Movies/m.star')] },
    { id: 'c', directory: 'CtfFind/job005', status: 'failed', outputs: [output('CtfFind/job005/micrographs_ctf.star')] },
  ];
  const { inputs } = stepForm('autopick');
  assert.deepEqual(inputChoices(inputs[0], jobs).map(choice => choice.path), ['MotionCorr/job004/corrected_micrographs.star', 'CtfFind/job003/micrographs_ctf.star']);
  const extract = stepForm('extract').inputs.find(input => input.name === 'micrographs');
  assert.equal(defaultInput(extract, jobs), 'CtfFind/job003/micrographs_ctf.star');
  const mask = stepForm('refine3d').inputs.find(input => input.name === 'mask');
  assert.equal(defaultInput(mask, jobs), undefined, 'an optional input starts empty');
  const half = stepForm('postprocess').inputs.find(input => input.name === 'halfMap');
  const refine = [{ id: 'r', directory: 'Refine3D/job009', status: 'succeeded', outputs: ['run_class001.mrc', 'run_half2_class001_unfil.mrc', 'run_half1_class001_unfil.mrc'].map(name => output(`Refine3D/job009/${name}`)) }];
  assert.equal(defaultInput(half, refine), 'Refine3D/job009/run_half1_class001_unfil.mrc');
});

test('every step starts with the final file of the job before it', () => {
  const expected = {
    'motioncorr.movies': 'Import/job001/movies.star',
    'ctffind.micrographs': 'MotionCorr/job002/corrected_micrographs.star',
    'autopick.micrographs': 'CtfFind/job003/micrographs_ctf.star',
    'extract.micrographs': 'CtfFind/job003/micrographs_ctf.star',
    'extract.coordinates': 'AutoPick/job004/autopick.star',
    'class2d.particles': 'Select/job007/particles.star',
    'select.optimiser': 'Class2D/job006/run_it040_optimiser.star',
    'select.particles': 'Class2D/job006/run_it040_data.star',
    'initialmodel.particles': 'Select/job007/particles.star',
    'refine3d.particles': 'Select/job007/particles.star',
    'refine3d.reference': 'InitialModel/job008/initial_model.mrc',
    'maskcreate.map': 'Refine3D/job009/run_class001.mrc',
    'postprocess.halfMap': 'Refine3D/job009/run_half1_class001_unfil.mrc',
    'postprocess.mask': 'MaskCreate/job010/mask.mrc',
  };
  const jobs = tutorialJobs();
  const defaults = {};
  for (const [command, entry] of Object.entries(RELION_DEFINITION.commands)) {
    for (const [name, input] of Object.entries(entry.inputs)) {
      if (input.accept.includes('path') && !input.optional) defaults[`${command}.${name}`] = defaultInput(input, jobs);
    }
  }
  assert.deepEqual(defaults, expected);
});

test('the reference map is the initial model; its iterations stay selectable and gradient moments are no maps', () => {
  assert.deepEqual(choicePaths(formInput('refine3d', 'reference'), tutorialJobs()), [
    'InitialModel/job008/initial_model.mrc',
    'InitialModel/job008/run_it020_class001.mrc',
    'InitialModel/job008/run_it010_class001.mrc',
    'InitialModel/job008/run_it000_class001.mrc',
  ]);
});

test('the map to mask is the final map; half maps, iterations and initial models stay selectable', () => {
  const map = formInput('maskcreate', 'map');
  const paths = choicePaths(map, tutorialJobs());
  assert.deepEqual(paths.slice(0, 5), [
    'Refine3D/job009/run_class001.mrc',
    'Refine3D/job009/run_half1_class001_unfil.mrc',
    'Refine3D/job009/run_half2_class001_unfil.mrc',
    'Refine3D/job009/run_it018_half1_class001.mrc',
    'Refine3D/job009/run_it018_half2_class001.mrc',
  ]);
  assert.equal(paths.length, 3 + 2 * 19 + 4);
  assert.deepEqual(paths.filter(path => /moment/.test(path)), []);
  assert.equal(defaultInput(map, tutorialJobs('InitialModel/job008')), 'InitialModel/job008/initial_model.mrc');
});

test('a mask uploaded for a refinement is not offered as a map', () => {
  const refine = { id: 'r', directory: 'Refine3D/job009', status: 'succeeded', outputs: [{ name: 'Refine3D/job009/mask.mrc' }, { name: 'Refine3D/job009/run_class001.mrc' }] };
  assert.deepEqual(choicePaths(formInput('maskcreate', 'map'), [refine]), ['Refine3D/job009/run_class001.mrc']);
});

test('post-processing takes the final half maps over the ones a solvent-corrected FSC writes every iteration', () => {
  const names = ['run_half1_class001_unfil.mrc', 'run_half2_class001_unfil.mrc', ...iterations([0, 12], ['half1_class001_unfil.mrc', 'half2_class001_unfil.mrc'])];
  const refine = { id: 'r', directory: 'Refine3D/job009', status: 'succeeded', outputs: names.map(name => ({ name: `Refine3D/job009/${name}` })) };
  const halfMap = formInput('postprocess', 'halfMap');
  assert.equal(defaultInput(halfMap, [refine]), 'Refine3D/job009/run_half1_class001_unfil.mrc');
  assert.deepEqual(choicePaths(halfMap, [refine]), [
    'Refine3D/job009/run_half1_class001_unfil.mrc',
    'Refine3D/job009/run_half2_class001_unfil.mrc',
    'Refine3D/job009/run_it012_half1_class001_unfil.mrc',
    'Refine3D/job009/run_it012_half2_class001_unfil.mrc',
    'Refine3D/job009/run_it000_half1_class001_unfil.mrc',
    'Refine3D/job009/run_it000_half2_class001_unfil.mrc',
  ]);
  assert.deepEqual(choicePaths(formInput('maskcreate', 'map'), [refine]), choicePaths(halfMap, [refine]), 'a mask can be made from any of them');
});

test('picking is not offered the imported movies', () => {
  const jobs = tutorialJobs('MotionCorr/job002');
  assert.deepEqual(choicePaths(formInput('autopick', 'micrographs'), jobs), ['MotionCorr/job002/corrected_micrographs.star']);
  const imported = { id: 'i', directory: 'Import/job003', status: 'succeeded', outputs: [{ name: 'Import/job003/micrographs.star' }] };
  assert.equal(defaultInput(formInput('autopick', 'micrographs'), [...jobs, imported]), 'Import/job003/micrographs.star');
});

test('Class2D outputs default to the final iteration; clicked classes take their own iteration\'s files', () => {
  const names = ['000', '025', '100'].flatMap(it => ['classes.mrcs', 'data.star', 'optimiser.star'].map(end => `Class2D/job006/run_it${it}_${end}`));
  const outputs = names.map(name => ({ name }));
  const jobs = [{ id: 'c', status: 'succeeded', directory: 'Class2D/job006', outputs }];
  const select = stepForm('select', { options: { mode: 'classes' } }).inputs[0];
  const ranker = stepForm('select', { options: { mode: 'ranker' } }).inputs[0];
  assert.equal(defaultInput(select, jobs), 'Class2D/job006/run_it100_data.star');
  assert.equal(defaultInput(ranker, jobs), 'Class2D/job006/run_it100_optimiser.star');
  assert.equal([...names].sort(finalResultFirst).find(name => name.endsWith('_classes.mrcs')), 'Class2D/job006/run_it100_classes.mrcs');
  assert.deepEqual(classSelectionInputs('Class2D/job006/run_it025_classes.mrcs', outputs), {
    particles: 'Class2D/job006/run_it025_data.star',
    optimiser: 'Class2D/job006/run_it025_optimiser.star',
  });
  assert.deepEqual(classSelectionInputs('Class2D/job006/run_it100_classes.mrcs', outputs.filter(output => !output.name.includes('_it100_data'))), {
    optimiser: 'Class2D/job006/run_it100_optimiser.star',
  });
});

test('only the averages a 2D classification wrote are class averages', () => {
  assert.equal(isClassAverages('Class2D/job006/run_it025_classes.mrcs'), true);
  assert.equal(isClassAverages('Class2D/job006/run_it025_1moment.mrcs'), false);
  assert.equal(isClassAverages('Extract/job005/Movies/m_classes.mrcs'), false);
  assert.equal(isClassAverages('run_it025_classes.mrcs'), false, 'a local file belongs to no job');
});

test('an input shows the chosen file while it can be chosen, else the default', () => {
  const particles = formInput('select', 'particles', { mode: 'classes' });
  const jobs = tutorialJobs();
  assert.equal(shownInput(particles, undefined, jobs), 'Class2D/job006/run_it040_data.star');
  assert.equal(shownInput(particles, 'Class2D/job006/run_it010_data.star', jobs), 'Class2D/job006/run_it010_data.star');
  assert.equal(shownInput(particles, 'Class2D/job099/run_it010_data.star', jobs), 'Class2D/job006/run_it040_data.star');
  assert.equal(shownInput(particles, 'Class2D/job006/run_it010_data.star', []), undefined);
  const upload = { part: 'mask' };
  assert.equal(shownInput(formInput('postprocess', 'mask'), upload, jobs), upload);
  assert.equal(shownInput(formInput('postprocess', 'mask'), null, jobs), 'MaskCreate/job010/mask.mrc', 'a required input takes the first mask made');
  assert.equal(shownInput(formInput('refine3d', 'mask'), null, jobs), null, 'None stays None');
});

test('another project keeps settings, data roots and uploads but no chosen project file', () => {
  const values = {
    import: { inputs: { movies: { root: 'examples', path: 'Movies', pattern: '*.tiff' } }, options: { angpix: 0.885 } },
    refine3d: { inputs: { reference: 'InitialModel/job008/run_it010_class001.mrc', mask: { part: 'mask' } }, options: { sym: 'D2' } },
  };
  const expected = structuredClone(values);
  delete expected.refine3d.inputs.reference;
  forgetProjectFiles(values);
  assert.deepEqual(values, expected);
});

test('classes belong to the particle file they were chosen for and to no other', () => {
  const select = { inputs: {}, options: { mode: 'classes' } };
  const file = { project: 'a', particles: 'Class2D/job006/run_it040_data.star', optimiser: 'Class2D/job006/run_it040_optimiser.star' };
  assert.deepEqual(classesFor(select, file), [], 'nothing chosen contradicts no file');
  chooseClassesFor(select, file, [1, 3]);
  assert.deepEqual(select.inputs, { particles: file.particles, optimiser: file.optimiser });
  assert.deepEqual(classesFor(select, file), [1, 3]);
  assert.equal(classesFor(select, { ...file, particles: 'Class2D/job006/run_it010_data.star' }), null, 'another iteration');
  assert.equal(classesFor(select, { ...file, particles: 'Class2D/job007/run_it040_data.star' }), null, 'another job');
  assert.equal(classesFor(select, { ...file, project: 'b' }), null, 'the same path in another project');

  chooseClassesFor(select, { project: 'a' }, [2]);
  assert.equal(classesFor(select, { project: 'a' }), null, 'no particle file');
  assert.equal(classesFor(select, file), null, 'a file that came later');
});

test('typed values parse to what the spec validation expects', () => {
  assert.equal(parseOption({ type: 'number' }, ' 0.885 '), 0.885);
  assert.equal(parseOption({ type: 'int' }, ''), undefined);
  assert.deepEqual(parseOption({ type: 'int-list' }, '1, 3 7'), [1, 3, 7]);
  assert.equal(parseOption({ type: 'bool' }, true), true);
  assert.equal(parseOption({ type: 'string' }, 'D2'), 'D2');
});

test('the tutorial settings pass the servers\' validation', () => {
  const sum = 'a'.repeat(64);
  assert.deepEqual(exampleMovies({ 'Movies/b.tiff': sum, 'Movies/a.tiff': sum, 'Movies/gain.mrc': sum, 'Movies/NOTES': sum }), ['a.tiff', 'b.tiff']);
  assert.throws(() => exampleMovies({ 'Movies/a.tiff': sum }), /gain reference/);
  const spec = command => ({ tool: 'relion', command, project: PROJECT, inputs: {}, options: {}, ...EXAMPLE_SETTINGS[command] });
  assert.doesNotThrow(() => validateRelionSpec(spec('import')));
  assert.doesNotThrow(() => validateRelionSpec({ ...spec('motioncorr'), inputs: { ...EXAMPLE_SETTINGS.motioncorr.inputs, movies: 'Import/job001/movies.star' } }));
  for (const command of ['autopick', 'extract', 'class2d', 'initialmodel']) {
    const inputs = Object.fromEntries(stepForm(command).inputs.filter(input => !input.optional).map(input => [input.name, defaultInput(input, tutorialJobs())]));
    assert.doesNotThrow(() => validateRelionSpec({ ...spec(command), inputs }), command);
  }
});

test('progressText shows the step name once when the stage already begins with it', () => {
  assert.equal(progressText('Motion correction', 'Motion correction'), 'Motion correction');
  assert.equal(progressText('Motion correction (MotionCorr/job002)', 'Motion correction'), 'Motion correction (MotionCorr/job002)');
  assert.equal(progressText('2D classification', '2D classification: iteration 20 of 40'), '2D classification: iteration 20 of 40');
  assert.equal(progressText('2D classification (Class2D/job001)', '2D classification: iteration 20 of 40'), '2D classification (Class2D/job001): iteration 20 of 40');
  assert.equal(progressText('3D refinement', '3D refinement: final iteration'), '3D refinement: final iteration');
  assert.equal(progressText('2D classification', 'iteration 20 of 40'), '2D classification: iteration 20 of 40');
  assert.equal(progressText('Import movies', 'Simulating'), 'Import movies: Simulating');
  assert.equal(progressText('Motion correction', ''), 'Motion correction');
});

test('globMatches follows the server wildcard rules without regular expressions', () => {
  assert.equal(globMatches('*', 'anything'), true);
  assert.equal(globMatches('*.tiff', '20170629_00021_frameImage.tiff'), true);
  assert.equal(globMatches('*.tiff', '.tiff'), true);
  assert.equal(globMatches('a*b?c', 'aXXbYc'), true);
  assert.equal(globMatches('a*b', 'acd'), false);
  assert.equal(globMatches('?', ''), false);
  assert.equal(globMatches('[x](a)+.$', '[x](a)+.$'), true);
  assert.equal(globMatches('a?b', 'a😀b'), true);
  assert.equal(globMatches(`${'*a'.repeat(40)}*b`, 'a'.repeat(80)), false);
  assert.equal(globMatches('x'.repeat(50000), 'x'.repeat(50000)), true);
  assert.equal(globMatches('*'.repeat(50000), 'file.tiff'), true);
});
