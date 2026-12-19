#!/usr/bin/env node
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { checkInstallation, fit } from '../src/node.js';

const HELP = `Usage: dwi2trx DWI.nii[.gz] [BVAL BVEC] OUTPUT_DIR [--bval FILE] [--bvec FILE] [--mask MASK.nii[.gz] | --no-mask]
       dwi2trx self-check
       dwi2trx download-models [--cache-dir DIR]

Fits the diffusion tensor as the DWI2TRX web app does: niimath --dtifit from
the same dtifit-enabled WebAssembly build, inside a MindGrab brain mask of the
first b0 volume. MindGrab runs on the CPU here (about 3 GB of memory); the web
app runs it on WebGPU. If MindGrab fails, the fit runs unmasked, as in the app.

Writes every dtifit map to OUTPUT_DIR, named after the diffusion image:

  <dwi>_FA, _MD          fractional anisotropy, mean diffusivity
  <dwi>_L1, _L2, _L3     eigenvalues
  <dwi>_V1, _V2, _V3     eigenvectors (V1 is the principal direction)
  <dwi>_S0, _MO          fitted b0 signal, mode of anisotropy
  <dwi>_tensor           the six tensor elements
  <dwi>_mask             the MindGrab brain mask, when one was computed

all as .nii.gz. <dwi>_FA and <dwi>_V1 are the web app's "Save maps" downloads.

Options:
  --bval FILE   Explicit bval file (default: sibling .bval beside DWI when omitted)
  --bvec FILE   Explicit bvec file (default: sibling .bvec beside DWI when omitted)
  --mask FILE   Use this brain mask (on the diffusion grid) instead of MindGrab
  --no-mask     Fit every voxel, without a brain mask
  --report FILE Write a JSON run report for automation / scanner hosts
  -h, --help    Show this help

Tractography is not included: the app tracks streamlines with WebGPU compute
shaders that need the subgroups feature, which Node has no runtime for. Track
in the web app, or from these maps with a native tool such as DIPY or MRtrix3.

bval and bvec are FSL text files listing one entry per volume. Inputs are
NIfTI; convert DICOM with dcm2niix first. OUTPUT_DIR must be new or empty. The
written files go to standard output; progress and the settings that produced
them (mask source, MindGrab version, niimath build) go to standard error.
download-models does nothing: MindGrab's weights are part of the package.`;

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      bval: { type: 'string' },
      bvec: { type: 'string' },
      mask: { type: 'string' },
      'no-mask': { type: 'boolean' },
      'cache-dir': { type: 'string' },
      report: { type: 'string' },
    },
  });
  const [command] = positionals;
  if (values.help || !command) {
    console.log(HELP);
  } else if (command === 'self-check') {
    if (positionals.length !== 1) throw new Error('self-check does not accept arguments.');
    console.log(JSON.stringify(await checkInstallation()));
  } else if (command === 'download-models') {
    if (positionals.length !== 1) throw new Error('download-models does not accept positional arguments.');
    console.log('DWI2TRX needs no model downloads: MindGrab\'s weights are part of the package.');
  } else {
    if (values['cache-dir'] !== undefined) throw new Error('--cache-dir applies only to download-models.');
    let dwi;
    let bval;
    let bvec;
    let output;
    if (positionals.length === 4) {
      [dwi, bval, bvec, output] = positionals;
    } else if (positionals.length === 2) {
      [dwi, output] = positionals;
      const stem = dwi.replace(/\.nii(\.gz)?$/i, '');
      bval = values.bval ?? `${stem}.bval`;
      bvec = values.bvec ?? `${stem}.bvec`;
    } else {
      throw new Error('Provide a diffusion image, its bval and bvec files and a new output directory (or DWI and OUTPUT_DIR with --bval/--bvec). Use --help for details.');
    }
    if (values.mask !== undefined && values['no-mask']) throw new Error('Give --mask or --no-mask, not both.');
    const result = await fit({ dwi, bval, bvec, output, maskFile: values.mask, noMask: values['no-mask'] ?? false, onProgress: (line) => process.stderr.write(`${line}\n`) });
    process.stderr.write(`${JSON.stringify(result.provenance)}\n`);
    if (values.report) {
      const suffixRoles = [
        ['_FA.nii.gz', 'fa'],
        ['_MD.nii.gz', 'md'],
        ['_L1.nii.gz', 'l1'],
        ['_L2.nii.gz', 'l2'],
        ['_L3.nii.gz', 'l3'],
        ['_V1.nii.gz', 'v1'],
        ['_V2.nii.gz', 'v2'],
        ['_V3.nii.gz', 'v3'],
        ['_S0.nii.gz', 's0'],
        ['_MO.nii.gz', 'mo'],
        ['_tensor.nii.gz', 'tensor'],
        ['_mask.nii.gz', 'mask'],
      ];
      const outputs = result.files
        .map((name) => {
          const hit = suffixRoles.find(([suffix]) => name.endsWith(suffix));
          return hit ? { role: hit[1], path: resolve(join(result.output, name)) } : null;
        })
        .filter(Boolean);
      const warnings = result.provenance.maskFailure ? [result.provenance.maskFailure] : [];
      await writeFile(resolve(values.report), `${JSON.stringify({
        schemaVersion: 1,
        app: 'dwi2trx',
        operation: 'fit',
        ok: true,
        outputs,
        metrics: { fitSeconds: result.provenance.fitSeconds, masked: result.provenance.masked },
        warnings,
      }, null, 2)}\n`, 'utf8');
    }
    for (const name of result.files) console.log(join(result.output, name));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
