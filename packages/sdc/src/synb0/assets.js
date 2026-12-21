// SPDX-License-Identifier: Apache-2.0
// The Synb0-DisCo files as models/sdc-synb0.manifest.json pins them (test/synb0.test.js checks
// that the two agree), and where the command line downloads them from.

/** SHA-256 and size of each file. */
export const SYNB0_ASSETS = Object.freeze({
  'fold1.onnx': { bytes: 77358051, sha256: '4b9821cc6cf34fe8f27a15b60e6e4d1c17a4131b0b5f04631ef6d7a251c8ef07' },
  'fold2.onnx': { bytes: 77358051, sha256: '775a761bf017ed2eefb3d3ea354052f1f16e25a76de535f2461796811e0bcdbe' },
  'fold3.onnx': { bytes: 77358051, sha256: '820f546139286f89445c065850e9c792ab43a7e22b17905315e8cafba2da9194' },
  'fold4.onnx': { bytes: 77358051, sha256: '51f0fa894e45feba505b5a3d9e1bbc258968b912f873670f2663f1e9142ee956' },
  'fold5.onnx': { bytes: 77358051, sha256: 'd2bef27be97ca77905a87c07b5ad8b7252e677b0f9ab81119bf195f07fe02bc4' },
  'mni_icbm152_t1_tal_nlin_asym_09c_mask.nii.gz': { bytes: 6277876, sha256: 'bfdceba18ba0a7d72eab955253f42502736c1e0abdc04dfa0a04aac3fac6cbf8' },
  'mni_icbm152_t1_tal_nlin_asym_09c_2_5.nii.gz': { bytes: 1926444, sha256: '2b42cad99220f6f37528e3b2906b4a1b6f4e87532c570d656b166d4913858453' },
  'mni_icbm152_t1_tal_nlin_asym_09c_mask_2_5.nii.gz': { bytes: 709140, sha256: '4ab74a441331706ecc923ab412da2b8bf1da5ecc118eb3e19e5530bf18d4a54f' },
});

/**
 * The dataset folder at a pinned commit. The manifest's base_url says the same.
 */
export const SYNB0_BASE_URL = 'https://huggingface.co/datasets/neurodeskorg/webapps/resolve/0ab0b8bdf1ba425681911215fe7c5502ace4a081/sdc/synb0-disco/models/';

/** The error when the files cannot be downloaded yet. */
export const NOT_HOSTED = 'The Synb0-DisCo model files are not hosted yet: give a directory that holds them (models/sdc-synb0.manifest.json lists them).';
