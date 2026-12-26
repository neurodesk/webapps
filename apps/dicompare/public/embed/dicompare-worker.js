/**
 * dicompare Web Worker
 * Runs Pyodide + dicompare Python package in a background thread
 * for DICOM protocol validation.
 *
 * This is a classic (non-module) worker because Pyodide must be loaded
 * via importScripts() from CDN when there's no bundler.
 *
 * Provided by dicompare-web for embedding in third-party tools.
 * See: https://github.com/neurodesk/webapps/tree/main/apps/dicompare
 */

const OFFLINE = navigator.userAgent.includes('NeurodeskOffline/1');
const PYODIDE_CDN = OFFLINE ? new URL('/_offline/python/', self.location.origin).href : 'https://cdn.jsdelivr.net/pyodide/v0.27.0/full/';
// Copied from DICOMPARE_VERSION in src/version.ts by the version-bump GitHub
// Action on release. Bump it there; the action does not check PyPI.
const DICOMPARE_PACKAGE = 'dicompare==0.12.0';

let pyodide = null;

// --- Response helpers ---

function sendResponse(response) {
  self.postMessage(response);
}

function sendSuccess(id, payload) {
  sendResponse({ id, type: 'success', payload });
}

function sendError(id, error) {
  sendResponse({ id, type: 'error', error: { message: error.message || String(error) } });
}

function sendProgress(id, payload) {
  sendResponse({ id, type: 'progress', payload });
}

// --- Initialization ---

async function initializePyodide(requestId) {
  console.log('[dicompare Worker] Initializing Pyodide...');
  const startTime = Date.now();

  sendProgress(requestId, { percentage: 5, currentOperation: 'Loading Python runtime...' });

  importScripts(PYODIDE_CDN + 'pyodide.js');

  sendProgress(requestId, { percentage: 10, currentOperation: 'Starting Python...' });

  pyodide = await loadPyodide({ indexURL: PYODIDE_CDN });

  const loadTime = Date.now() - startTime;
  console.log(`[dicompare Worker] Pyodide loaded in ${loadTime}ms`);

  sendProgress(requestId, { percentage: 30, currentOperation: 'Installing packages...' });
  await pyodide.loadPackage(['micropip', 'sqlite3']);

  sendProgress(requestId, { percentage: 50, currentOperation: 'Installing DICOM analysis tools...' });

  const config = OFFLINE ? await fetch(new URL('/_offline/python.json', self.location.origin)).then(response => response.json()) : null;
  if (config) await pyodide.loadPackage(config.packages);
  const installation = config
    ? `await micropip.install(${JSON.stringify(config.wheels.map(url => new URL('/_offline/python/wheels/' + url.split('/').pop(), self.location.origin).href))})`
    : `await micropip.install('${DICOMPARE_PACKAGE}')`;
  await pyodide.runPythonAsync(`
import micropip
${installation}

import dicompare
import dicompare.interface
import dicompare.validation
import dicompare.io.dicom as _dc_dicom
import pydicom as _pydicom
from pydicom.multival import MultiValue as _MultiValue
import json
from typing import List, Dict, Any

# Patch dicompare 0.12.0 Enhanced DICOM SharedFunctionalGroupsSequence extraction so
# shared groups (MRTimingAndRelatedParametersSequence, MRImagingModifierSequence,
# MREchoSequence, PixelMeasuresSequence, etc.) are flattened with per-frame values winning.
if not getattr(_dc_dicom, '_neurodesk_shared_fg_patched', False):
    _orig_extract_shared = _dc_dicom._extract_shared_functional_groups
    _COIL_SEQS = {'MRReceiveCoilSequence', 'MRTransmitCoilSequence'}

    def _convert_fg_dataset(ds_item):
        out = {}
        for sub_key in ds_item.dir():
            sub_val = ds_item.get(sub_key)
            if isinstance(sub_val, _pydicom.sequence.Sequence):
                if len(sub_val) == 1:
                    out[sub_key] = _convert_fg_dataset(sub_val[0])
                else:
                    out[sub_key] = [_convert_fg_dataset(entry) for entry in sub_val]
            elif isinstance(sub_val, (list, _MultiValue)):
                out[sub_key] = tuple(sub_val)
            else:
                out[sub_key] = sub_val
        return out

    def _extract_shared_functional_groups_full(shared_seq):
        result = _orig_extract_shared(shared_seq)
        for key in shared_seq.dir():
            if key in _COIL_SEQS:
                continue
            value = shared_seq.get(key)
            if isinstance(value, _pydicom.sequence.Sequence):
                if len(value) == 1:
                    result[key] = _convert_fg_dataset(value[0])
                else:
                    result[key] = [_convert_fg_dataset(item) for item in value]
            elif isinstance(value, (list, _MultiValue)):
                result[key] = tuple(value)
            else:
                result[key] = value
        return result

    def _process_enhanced_dicom_full(ds, skip_pixel_data=True):
        common = {}
        for element in ds:
            if element.keyword == "PerFrameFunctionalGroupsSequence":
                continue
            if element.keyword == "SharedFunctionalGroupsSequence":
                continue
            if element.tag == 0x7FE00010 and skip_pixel_data:
                continue
            value = _dc_dicom._process_dicom_element(
                element, recurses=0, skip_pixel_data=skip_pixel_data
            )
            if value is not None:
                key = (
                    element.keyword
                    if element.keyword
                    else f"({element.tag.group:04X},{element.tag.element:04X})"
                )
                common[key] = value

        shared_data = {}
        if hasattr(ds, 'SharedFunctionalGroupsSequence') and ds.SharedFunctionalGroupsSequence:
            shared_data = _extract_shared_functional_groups_full(ds.SharedFunctionalGroupsSequence[0])

        enhanced_rows = []
        for frame_index, frame in enumerate(ds.PerFrameFunctionalGroupsSequence):
            frame_data = {}
            for key in frame.dir():
                value = frame.get(key)
                if isinstance(value, _pydicom.sequence.Sequence):
                    if len(value) == 1:
                        frame_data[key] = _convert_fg_dataset(value[0])
                    else:
                        frame_data[key] = [_convert_fg_dataset(item) for item in value]
                elif isinstance(value, (list, _MultiValue)):
                    frame_data[key] = tuple(value)
                else:
                    frame_data[key] = value
            frame_data["FrameIndex"] = frame_index
            merged = common.copy()
            merged.update(frame_data)
            for sk, sv in shared_data.items():
                if sk not in merged:
                    merged[sk] = sv
            plain_merged = _dc_dicom._process_dicom_metadata(merged)
            enhanced_rows.append(plain_merged)
        return enhanced_rows

    _dc_dicom._extract_shared_functional_groups = _extract_shared_functional_groups_full
    _dc_dicom._process_enhanced_dicom = _process_enhanced_dicom_full
    _dc_dicom._neurodesk_shared_fg_patched = True

print("[dicompare Worker] dicompare modules imported successfully")
  `);

  // Get versions
  const versionResult = await pyodide.runPython(`
import json, sys, dicompare
json.dumps({
    'pyodide': '.'.join(map(str, sys.version_info[:3])),
    'dicompare': getattr(dicompare, '__version__', 'unknown')
})
  `);

  const versions = JSON.parse(versionResult);
  console.log(`[dicompare Worker] Ready - Python ${versions.pyodide}, dicompare ${versions.dicompare}`);

  sendProgress(requestId, { percentage: 100, currentOperation: 'Ready' });
  sendSuccess(requestId, versions);
}

// --- DICOM Analysis ---

async function handleAnalyzeFiles(id, payload) {
  if (!pyodide) throw new Error('Pyodide not initialized');

  const { fileNames, fileContents } = payload;
  console.log(`[dicompare Worker] Analyzing ${fileNames.length} files...`);

  // Set up progress callback
  pyodide.globals.set('progress_callback', (progress) => {
    const p = progress.toJs ? progress.toJs() : progress;
    sendProgress(id, {
      percentage: p.percentage || 0,
      currentOperation: p.currentOperation || 'Processing...',
      totalFiles: p.totalFiles || fileNames.length,
      totalProcessed: p.totalProcessed || 0
    });
  });

  // Convert ArrayBuffers to Uint8Arrays for Pyodide
  const contents = fileContents.map(buf => new Uint8Array(buf));

  pyodide.globals.set('dicom_file_names', fileNames);
  pyodide.globals.set('dicom_file_contents', contents);

  const result = await pyodide.runPythonAsync(`
import json
from dicompare.interface import analyze_dicom_files_for_ui

names = list(dicom_file_names)
total_files = len(names)
print(f"[dicompare Worker] Processing {total_files} files...")

dicom_bytes = {}
for i, name in enumerate(names):
    content = dicom_file_contents[i]
    if hasattr(content, 'getBuffer'):
        buf = content.getBuffer()
        dicom_bytes[name] = bytes(buf.data)
        buf.release()
    elif hasattr(content, 'to_py'):
        dicom_bytes[name] = bytes(content.to_py())
    else:
        dicom_bytes[name] = bytes(content)

print(f"[dicompare Worker] Converted {len(dicom_bytes)} files, analyzing...")
acquisitions = await analyze_dicom_files_for_ui(dicom_bytes, progress_callback)
json.dumps(acquisitions, default=str)
  `);

  sendSuccess(id, JSON.parse(result));
}

// --- Validation ---

async function handleValidateAcquisition(id, payload) {
  if (!pyodide) throw new Error('Pyodide not initialized');

  const { acquisition, schemaContent, acquisitionIndex } = payload;

  pyodide.globals.set('acquisition_data', acquisition);
  pyodide.globals.set('schema_content', schemaContent);
  pyodide.globals.set('schema_acquisition_index', acquisitionIndex ?? null);

  const result = await pyodide.runPython(`
import json
from dicompare.interface import validate_acquisition_direct

acq_data = acquisition_data if not hasattr(acquisition_data, 'to_py') else acquisition_data.to_py()
schema_str = schema_content if not hasattr(schema_content, 'to_py') else schema_content.to_py()
acq_index = schema_acquisition_index if not hasattr(schema_acquisition_index, 'to_py') else schema_acquisition_index.to_py()

results = validate_acquisition_direct(acq_data, schema_str, acq_index)
json.dumps(results, default=str)
  `);

  sendSuccess(id, JSON.parse(result));
}

// --- Diffusion gradient binding ---

async function handleAttachGradientFiles(id, payload) {
  if (!pyodide) throw new Error('Pyodide not initialized');

  const { acquisitions, files } = payload;
  console.log(`[dicompare Worker] Binding ${files.length} gradient file(s) to ${acquisitions.length} acquisition(s)`);

  pyodide.globals.set('grad_acquisitions_json', JSON.stringify(acquisitions));
  pyodide.globals.set('grad_files_json', JSON.stringify(files));

  await pyodide.runPython(`
import json
from dicompare.interface import attach_gradient_files_to_acquisitions

_aj = grad_acquisitions_json if isinstance(grad_acquisitions_json, str) else grad_acquisitions_json.to_py()
_fj = grad_files_json if isinstance(grad_files_json, str) else grad_files_json.to_py()
_grad_result_json = json.dumps(
    attach_gradient_files_to_acquisitions(json.loads(_aj), json.loads(_fj)),
    default=str,
)
  `);

  const result = pyodide.globals.get('_grad_result_json');
  sendSuccess(id, JSON.parse(result));
}

// --- Message Router ---

self.onmessage = async (event) => {
  const { id, type, payload } = event.data;

  try {
    switch (type) {
      case 'initialize':
        await initializePyodide(id);
        break;
      case 'analyzeFiles':
        await handleAnalyzeFiles(id, payload);
        break;
      case 'validateAcquisition':
        await handleValidateAcquisition(id, payload);
        break;
      case 'attachGradientFiles':
        await handleAttachGradientFiles(id, payload);
        break;
      default:
        sendError(id, new Error(`Unknown message type: ${type}`));
    }
  } catch (error) {
    sendError(id, error instanceof Error ? error : new Error(String(error)));
  }
};

console.log('[dicompare Worker] Script loaded, waiting for initialize message...');
