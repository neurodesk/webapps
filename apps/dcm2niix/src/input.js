// Input adapters preserve nested scanner paths and keep archives in memory.
// Header reading is delegated to the same DICOM reader used by DICOM View.
import { unzip } from 'fflate';
import { parseDicomHeader } from '@neurodesk/mri2vid/readers/dicom.js';

const MAX_BYTES = 2 * 1024 ** 3;
const HEADER_BYTES = 8 * 1024 ** 2;

function safePath(name) {
  const path = name.replaceAll('\\', '/');
  if (path.startsWith('/') || /^[a-z]:/i.test(path) || path.split('/').some((part) => part === '..')) {
    throw new Error('Archive contains an unsafe file path.');
  }
  return path;
}

function unpack(bytes, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    let total = 0;
    let problem = null;
    const abort = () => {
      terminate();
      reject(signal.reason);
    };
    const terminate = unzip(bytes, {
      filter(entry) {
        try {
          const path = safePath(entry.name);
          if (path.endsWith('/') || /(^|\/)(__MACOSX|\.[^/]+)/.test(path)) return false;
          total += entry.originalSize;
          if (total > MAX_BYTES) throw new Error('Expanded input exceeds the 2 GiB browser limit.');
          return true;
        } catch (error) {
          problem = error;
          return false;
        }
      },
    }, (error, files) => {
      signal?.removeEventListener('abort', abort);
      if (problem || error) reject(problem || error);
      else resolve(files);
    });
    signal?.addEventListener('abort', abort, { once: true });
  });
}

export async function expandInputs(inputs, { signal, onProgress = () => {} } = {}) {
  const files = [];
  let total = 0;
  const append = (file, path) => {
    total += file.size;
    if (total > MAX_BYTES) throw new Error('Input exceeds the 2 GiB browser limit. Use a smaller examination.');
    // Do not stamp the user's File itself: retrying must not repeatedly prepend
    // our staging directory to the original scanner path.
    const staged = new File([file], file.name, { type: file.type, lastModified: file.lastModified });
    Object.defineProperty(staged, '_webkitRelativePath', { value: safePath(path) });
    files.push(staged);
  };
  for (const [index, file] of Array.from(inputs).entries()) {
    signal?.throwIfAborted();
    if (/\.zip$/i.test(file.name)) {
      const archive = await unpack(new Uint8Array(await file.arrayBuffer()), signal);
      for (const [path, data] of Object.entries(archive)) {
        append(new File([data], path.split('/').at(-1)), `input${index}/${path}`);
      }
    } else {
      append(file, `input${index}/${file.webkitRelativePath || file._webkitRelativePath || file.name}`);
    }
    onProgress((index + 1) / inputs.length);
  }
  signal?.throwIfAborted();
  if (!files.length) throw new Error('Choose nonempty DICOM files, a folder or a ZIP archive.');
  return files;
}

function text(map, tag) {
  const element = map.get(tag);
  if (element?.str !== undefined) return element.str.trim();
  if (element?.bytes) return new TextDecoder().decode(element.bytes).replaceAll('\0', '').trim();
  return '';
}

function displayPath(file) {
  const raw = file._webkitRelativePath || file.webkitRelativePath || file.name;
  return raw.replace(/^input\d+\//, '');
}

const MR_IMAGE_SOP_CLASSES = new Set([
  '1.2.840.10008.5.1.4.1.1.4',
  '1.2.840.10008.5.1.4.1.1.4.1',
  '1.2.840.10008.5.1.4.1.1.4.3',
]);

/** Reject mixed examinations before feeding their image files to dcm2niix. */
export async function examinationFiles(files, { signal } = {}) {
  const studies = new Set();
  const patients = new Set();
  const images = [];
  const skippedDetails = [];
  let skipped = 0;
  let unreadableCount = 0;
  let nonMr = 0;
  for (const file of files) {
    signal?.throwIfAborted();
    const prefix = await file.slice(0, HEADER_BYTES).arrayBuffer();
    signal?.throwIfAborted();
    const bytes = new Uint8Array(prefix);
    const preamble = bytes.length >= 132 && new TextDecoder().decode(bytes.subarray(128, 132)) === 'DICM';
    const group = bytes.length >= 2 ? bytes[0] | bytes[1] << 8 : 0;
    const truncatedPreamble = bytes.length > 0 && bytes.length < 132 && bytes.every((b) => b === 0);
    if (!preamble && !truncatedPreamble && group !== 2 && group !== 8 && !/\.(dcm|ima)$/i.test(file.name)) {
      skipped++;
      skippedDetails.push({ path: displayPath(file), reason: 'not a DICOM file', kind: 'non-dicom' });
      continue;
    }
    let meta;
    let map;
    let complete;
    let truncated;
    try {
      ({ meta, map, complete, truncated } = await parseDicomHeader(prefix));
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') throw error;
      skipped++;
      unreadableCount++;
      skippedDetails.push({ path: displayPath(file), reason: error?.message || 'unreadable DICOM header', kind: 'unreadable' });
      continue;
    }
    if (!map.has(0x00280010) || !map.has(0x00280011)) {
      if (!complete && file.size > HEADER_BYTES) throw new Error('A DICOM header exceeds the supported 8 MiB prefix.');
      skipped++;
      // Count as unreadable only when truncated, header is empty, or an MR image SOP class
      // is missing Rows/Columns. Complete non-image MR objects (Siemens CSA Non-Image Storage,
      // Raw Data Storage / CMRR physio logs, DICOMDIR, SR, PR) stay non-dicom.
      const sopClass = text(map, 0x00080016) || text(meta, 0x00020002);
      if (truncated || map.size === 0 || MR_IMAGE_SOP_CLASSES.has(sopClass)) {
        unreadableCount++;
        skippedDetails.push({ path: displayPath(file), reason: 'truncated or unreadable DICOM header', kind: 'unreadable' });
      } else {
        skippedDetails.push({ path: displayPath(file), reason: 'no image pixel rows or columns', kind: 'non-dicom' });
      }
      continue;
    }
    const modality = text(map, 0x00080060);
    if (modality && modality !== 'MR') {
      nonMr++;
      skipped++;
      skippedDetails.push({ path: displayPath(file), reason: `non-MR modality (${modality})`, kind: 'non-mr' });
      continue;
    }
    const study = text(map, 0x0020000d);
    const patient = text(map, 0x00100020);
    if (!study) throw new Error('A DICOM image is missing its StudyInstanceUID.');
    studies.add(study);
    if (patient) patients.add(patient);
    if (studies.size > 1 || patients.size > 1) throw new Error('Choose one patient and one examination per import.');
    images.push(file);
  }
  if (!images.length) {
    if (nonMr > 0) throw new Error('This converter accepts MRI examinations only.');
    const first = skippedDetails.find((entry) => entry.reason !== 'not a DICOM file');
    if (first) throw new Error(`No MRI DICOM images found (${first.path}: ${first.reason}).`);
    throw new Error('No MRI DICOM images found in the selected input.');
  }
  return { files: images, skipped, unreadableCount, totalFiles: files.length, skippedDetails };
}
