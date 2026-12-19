#!/usr/bin/env node
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { checkInstallation, operationList, presetOperations, runCommandLine } from '../src/node.js';

const HELP = `Usage: niimath [-dt float|double] INPUT [OPERATION ...] OUTPUT [-odt TYPE] [--report FILE]
       niimath INPUT OUTPUT --preset NAME [--report FILE]
       niimath self-check
       niimath download-models [--cache-dir DIR]

Runs a niimath (fslmaths-style) command line with the WebAssembly build the
NiiMath web app uses, so OUTPUT is the file the app would download for the
same image and command. Operations run left to right, as in the app's
command field:

  niimath T1.nii.gz -s 2 smooth.nii.gz
  niimath T1.nii.gz smooth.nii.gz --preset smooth-2mm --report report.json
  niimath T1.nii.gz -mesh -i m -b brain.mz3
  niimath T1.nii.gz -bitmap -o 0.5 -c inferno slice.png

OUTPUT is a gzipped NIfTI image (.nii.gz), a mesh (.mz3, with -mesh) or a PNG
(.png, with -bitmap). Output voxels are float unless -odt sets char, short,
int, float, double or input. An operation argument that names an existing
file, such as -mas mask.nii.gz, is read from disk; give it with its
extension. Only OUTPUT is written; -save is not supported.

The written file goes to standard output. niimath's own messages and the
argv that produced the file, as JSON, go to standard error. download-models
does nothing: niimath uses no model files. Native niimath (container
vnmd/niimath) runs faster; its output differs from this build's by
floating-point rounding.

Operations:`;

function extractWrapperFlags(argv) {
  const remaining = [];
  let preset = null;
  let report = null;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--preset') {
      if (preset !== null) throw new Error('Repeated option --preset.');
      if (i + 1 >= argv.length) throw new Error('--preset requires a preset name.');
      preset = argv[++i];
    } else if (token === '--report') {
      if (report !== null) throw new Error('Repeated option --report.');
      if (i + 1 >= argv.length) throw new Error('--report requires a file path.');
      report = argv[++i];
    } else {
      remaining.push(token);
    }
  }
  return { remaining, preset, report };
}

const rawArgs = process.argv.slice(2);
try {
  if (!rawArgs.length || rawArgs[0] === '-h' || rawArgs[0] === '--help') {
    console.log([HELP, ...await operationList()].join('\n'));
  } else if (rawArgs[0] === 'self-check') {
    if (rawArgs.length > 1) throw new Error('self-check does not accept arguments.');
    console.log(JSON.stringify(await checkInstallation()));
  } else if (rawArgs[0] === 'download-models') {
    const rest = rawArgs.slice(1);
    if (rest.length && !(rest.length === 2 && rest[0] === '--cache-dir')) throw new Error('download-models accepts only --cache-dir DIR.');
    console.log('niimath needs no model files; nothing to download.');
  } else {
    const { remaining, preset, report } = extractWrapperFlags(rawArgs);
    let cliArgs = remaining;
    if (preset !== null) {
      const ops = presetOperations(preset);
      if (remaining.length !== 2) {
        throw new Error('--preset takes exactly INPUT and OUTPUT without inline operations.');
      }
      cliArgs = [remaining[0], ...ops, remaining[1]];
    }
    const result = await runCommandLine(cliArgs);
    if (report !== null) {
      const reportPath = resolve(report);
      await mkdir(dirname(reportPath), { recursive: true });
      await writeFile(
        reportPath,
        `${JSON.stringify({ schemaVersion: 1, app: 'niimath', operation: 'process', artifacts: [{ role: 'result', path: result.output }] }, null, 2)}\n`,
        'utf8',
      );
    }
    for (const line of result.log) process.stderr.write(`${line}\n`);
    process.stderr.write(`${JSON.stringify(result.provenance)}\n`);
    console.log(result.output);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
