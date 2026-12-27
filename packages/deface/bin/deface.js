#!/usr/bin/env node
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_METHOD, METHODS, checkInstallation, defaceImage, downloadModels } from '../src/node.js';

const HELP = `Usage: deface IMAGE.nii[.gz] OUTPUT_DIR [options]
       deface download-models [--cache-dir DIR]
       deface self-check

Removes the face from one head NIfTI image on the CPU, with the Deface web
app's methods, and writes defaced.nii, the file the web app downloads. It keeps
the input's grid, unless a robustfov method crops the neck. The MindGrab methods
also write brain-mask.nii, the mask the image was multiplied by.

Options:
  --method NAME      ${DEFAULT_METHOD} (default): niimath registers the MNI template
                     and zeroes the voxels under its face mask (fast engine)
                     allineate_robustfov: crop the neck first
                     allineate_hel: exhaustive Hellinger registration, slower
                     allineate_hel_robustfov: neck crop and Hellinger
                     mindgrab: keep only the brain (MindGrab brain extraction)
                     mindgrab_robust: neck crop, then MindGrab
                     mindgrab8: MindGrab with an 8 mm border around the brain
                     mindgrab_robust8: neck crop, MindGrab and an 8 mm border
  --cache-dir DIR    Template directory (default NEURODESK_DEFACE_MODEL_DIR or
                     ~/.cache/neurodesk/deface/<template set>)
  --offline          Never download; fail if the template is missing
  --skip-face-check  Write the result without the check below
  -h, --help         Show this help

Every result is checked with a registration and with the brain that MindGrab
finds. The command fails and writes nothing if the template does not fit the
head, an eye, a slice or the brain, if the scan ends less than 2 cm below the
eyes, or if a part of the face is left. This is an estimate, tested on T1w, T2w
and PD heads of adults. It can miss a face, for example after movement: look at
every image before you share it. The check adds one to two minutes.

OUTPUT_DIR must be new or empty. The check and the allineate methods need the
MNI template, which downloads once and is SHA-256 checked on every load.
MindGrab's weights are part of its WebAssembly module; it runs the web app's
CPU backend on all logical cores and needs 3 to 4 GB of memory. The check runs
it too. Prints a JSON report with the provenance. NIfTI input only: convert
DICOM with dcm2niix first, or use the Deface web app.`;

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      method: { type: 'string' },
      'cache-dir': { type: 'string' },
      offline: { type: 'boolean' },
      'skip-face-check': { type: 'boolean' },
      report: { type: 'string' },
    },
  });
  const [command] = positionals;
  const allowOnly = (allowed) => {
    const ignored = Object.keys(values).find((name) => !allowed.includes(name));
    if (ignored) throw new Error(`${command} does not accept --${ignored}.`);
  };
  if (values.help) {
    console.log(HELP);
  } else if (command === 'self-check') {
    if (positionals.length !== 1) throw new Error('self-check does not accept arguments.');
    allowOnly([]);
    console.log(JSON.stringify(await checkInstallation()));
  } else if (command === 'download-models') {
    if (positionals.length !== 1) throw new Error('download-models does not accept positional arguments.');
    allowOnly(['cache-dir', 'offline']);
    const models = await downloadModels({
      cacheDir: values['cache-dir'],
      offline: values.offline,
      onProgress: (message) => process.stderr.write(`${message}\n`),
    });
    console.log(`${models.count} template files verified in ${models.directory}`);
  } else {
    if (positionals.length !== 2) throw new Error('Give one NIfTI image and a new output directory. Use --help for options.');
    const method = values.method ?? DEFAULT_METHOD;
    if (!Object.hasOwn(METHODS, method)) throw new Error(`--method must be one of ${Object.keys(METHODS).join(', ')}, not "${method}".`);
    const result = await defaceImage({
      input: positionals[0],
      output: positionals[1],
      method,
      cacheDir: values['cache-dir'],
      offline: values.offline,
      faceCheck: !values['skip-face-check'],
      onProgress: (message) => process.stderr.write(`${message}\n`),
    });
    if (values.report) {
      const artifacts = [];
      for (const name of result.files ?? []) {
        if (name === 'defaced.nii' || name === 'defaced.nii.gz') {
          artifacts.push({ role: 'image', path: join(result.output, name) });
        } else if (name === 'brain-mask.nii' || name === 'brain-mask.nii.gz') {
          artifacts.push({ role: 'brainMask', path: join(result.output, name) });
        }
      }
      await writeFile(resolve(values.report), `${JSON.stringify({
        schemaVersion: 1,
        app: 'deface',
        operation: 'deface',
        artifacts,
        metrics: result.provenance,
      }, null, 2)}\n`);
    }
    console.log(JSON.stringify(result));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
