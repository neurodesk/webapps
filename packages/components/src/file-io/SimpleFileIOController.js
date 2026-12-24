import { DicomController } from './DicomController.js';
import { isNiftiFile } from './detectFiles.js';

/** Single-volume NIfTI/DICOM ingestion shared by the static imaging apps. */
export class SimpleFileIOController {
  constructor(options = {}) {
    this.updateOutput = options.updateOutput || (() => {});
    this.onFileLoaded = options.onFileLoaded || (() => {});
    this.file = null;
    this.dicomController = options.dicomController || new DicomController({
      moduleUrl: options.dcm2niixModuleUrl,
      throwOnError: false,
      requireSingle: true,
      updateOutput: message => this.updateOutput(message),
      onConversionComplete: niftiFile => this._acceptFile(niftiFile)
    });
  }

  getActiveFile() { return this.file; }
  hasValidData() { return this.file !== null; }

  async handleFiles(files) {
    if (!files?.length) return;
    const inputFiles = Array.from(files).filter(file => !/\.(json|bval|bvec)$/i.test(file.name));
    if (!inputFiles.length) return;
    try {
      const niftiFile = inputFiles.find(isNiftiFile);
      if (niftiFile) {
        if (inputFiles.length > 1) throw new Error('Choose one NIfTI image or one DICOM series for this field.');
        return await this._acceptFile(niftiFile, true);
      }
      this.updateOutput(`Detected DICOM input (${inputFiles.length} files)`);
      return await this.dicomController.convertFiles(inputFiles);
    } catch (error) { this.updateOutput(error.message); }
  }

  handleDropItems(items) {
    if (!items?.length) return;
    const files = Array.from(items, item => item.getAsFile?.()).filter(Boolean);
    if (files.some(isNiftiFile)) return this.handleFiles(files);
    this.dicomController.convertDropItems(items);
  }

  clearFiles() {
    this.file = null;
    const dropZone = document.getElementById('inputDropZone');
    const fileList = document.getElementById('fileList');
    if (dropZone) {
      dropZone.classList.remove('has-files');
      const label = dropZone.querySelector('.file-drop-label span');
      if (label) label.textContent = 'Drop NIfTI or DICOM files';
    }
    if (fileList) fileList.innerHTML = '';
    this._resetNativeInput();
  }

  async _acceptFile(file, announce = false) {
    this.file = file;
    this._updateUI(file.name);
    if (announce) this.updateOutput(`Loaded: ${file.name}`);
    await this.onFileLoaded(file);
    this._resetNativeInput();
  }

  _updateUI(filename) {
    const dropZone = document.getElementById('inputDropZone');
    const fileList = document.getElementById('fileList');
    if (dropZone) {
      dropZone.classList.add('has-files');
      const label = dropZone.querySelector('.file-drop-label span');
      if (label) label.textContent = filename;
    }
    if (fileList) {
      fileList.innerHTML = '';
      const fileItem = document.createElement('div');
      fileItem.className = 'file-item';
      const name = document.createElement('span');
      name.textContent = filename;
      const remove = document.createElement('button');
      remove.className = 'file-remove';
      remove.textContent = '\u00d7';
      remove.addEventListener('click', () => this.clearFiles());
      fileItem.append(name, remove);
      fileList.appendChild(fileItem);
    }
  }

  _resetNativeInput() {
    const fileInput = document.getElementById('fileInput');
    if (fileInput) fileInput.value = '';
  }
}
