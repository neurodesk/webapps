/**
 * QsmInputSet
 *
 * Handles file input management, echo time extraction, and auto-categorization.
 * Uses unified bucket storage with auto-detection and drag-between-bucket support.
 */

import { classifyImageComponent, readSingleImage } from '@neurodesk/webapp-components/file-io';

export class QsmInputSet {
  constructor(options) {
    this.updateOutput = options.updateOutput || (() => {});
    this.onFilesChanged = options.onFilesChanged || (() => {});
    this.onMagnitudeFilesChanged = options.onMagnitudeFilesChanged || (() => {});
    this.onPhaseFilesChanged = options.onPhaseFilesChanged || (() => {});

    // Unified bucket storage
    // Each bucket: array of {file: File, name: string, echoTime?: number, echoNumber?: number}
    this.buckets = {
      magnitude: [],    // optional, multi-file (multi-echo)
      phase: [],        // multi-file, mutually exclusive with totalField/localField
      totalField: [],   // single-file, mutually exclusive with phase/localField
      localField: [],   // single-file, mutually exclusive with phase/totalField
      json: [],         // multi-file (BIDS sidecar JSONs)
      extra: []         // uncategorized files
    };

    // Centralized mask file storage (used by all modes, managed in Masking section)
    this.maskFile = [];

    // Tracks buckets reordered by hand so removing a JSON sidecar does not discard manual order
    this._manualOrderBuckets = new Set();

    // Tagify instance for echo times
    this.echoTagify = null;
  }

  // ==================== Input Mode (Derived) ====================

  /**
   * Derive input mode from bucket contents.
   * Returns 'raw', 'totalField', or 'localField'.
   */
  getInputMode() {
    if (this.buckets.localField.length > 0) return 'localField';
    if (this.buckets.totalField.length > 0) return 'totalField';
    return 'raw';
  }

  // setInputMode is intentionally removed — mode is always derived from bucket contents

  // ==================== Auto-Categorization ====================

  /**
   * Determine the bucket from component metadata, then filename conventions.
   * @param {File} file
   * @param {Object} [metadata] - the file's JSON sidecar
   * @returns {string} bucket key
   */
  categorizeFile(file, metadata) {
    const name = file.name.toLowerCase();

    // JSON sidecar files
    if (name.endsWith('.json')) return 'json';

    // NIfTI files: apply filename heuristics
    if (name.endsWith('.nii') || name.endsWith('.nii.gz')) {
      const component = classifyImageComponent(name, metadata);
      if (component) return component;
      if (/(^|[_\-.])phase([_\-.]|$)|_ph[._]/.test(name)) return 'phase';
      if (/total|b0|fieldmap|field_map/.test(name)) return 'totalField';
      if (/local|chi/.test(name)) return 'localField';
      if (/mag/.test(name)) return 'magnitude';
      return 'extra';
    }

    // Everything else goes to extra
    return 'extra';
  }

  // ==================== File Management ====================

  /**
   * Add files to buckets via auto-categorization.
   * Enforces single-file and mutual exclusivity constraints.
   * @param {File[]} files - Array of File objects
   * @returns {Promise<Object>} categorization results {added: [{entry, bucket}]}
   */
  async addFiles(files) {
    const metadata = new Map();
    const sidecars = [...this.buckets.json.map(entry => entry.file), ...files]
      .filter(file => file.name.toLowerCase().endsWith('.json'));
    for (const file of sidecars) {
      try {
        metadata.set(file.name.replace(/\.json$/i, ''), JSON.parse(await file.text()));
      } catch (error) {
        this.updateOutput(`Could not read sidecar ${file.name}: ${error.message}`);
      }
    }
    const results = { added: [] };

    for (const file of files) {
      const json = metadata.get(file.name.replace(/\.nii(\.gz)?$/i, ''));
      const bucket = this.categorizeFile(file, json);
      const entry = { file, name: file.name };
      const echoTime = this._extractEchoTimeMs(json);
      if (echoTime != null) entry.echoTime = echoTime;
      if (json?.EchoNumber != null) entry.echoNumber = Number(json.EchoNumber);

      this._addToBucket(bucket, entry);
      results.added.push({ entry, bucket });
    }

    // A sidecar dropped after its image reclassifies that image.
    const arrived = new Set(files
      .filter(file => file.name.toLowerCase().endsWith('.json'))
      .map(file => file.name.replace(/\.json$/i, '')));
    for (const [bucket, entries] of Object.entries(this.buckets)) {
      if (bucket === 'json') continue;
      for (const entry of [...entries]) {
        const stem = entry.name.replace(/\.nii(\.gz)?$/i, '');
        const json = metadata.get(stem);
        if (files.includes(entry.file) || !arrived.has(stem) || !json) continue;
        this.buckets[bucket].splice(this.buckets[bucket].indexOf(entry), 1);
        const echoTime = this._extractEchoTimeMs(json);
        if (echoTime != null) entry.echoTime = echoTime;
        if (json.EchoNumber != null) entry.echoNumber = Number(json.EchoNumber);
        this._addToBucket(this.categorizeFile(entry.file, json), entry);
      }
    }

    // Sort all buckets (adding files resets manual order, as upstream re-sorts on add)
    this._manualOrderBuckets.clear();
    this._sortAllBuckets();

    // Fire callbacks
    this._fireCallbacks();

    return results;
  }

  /**
   * Add a pre-categorized entry to a specific bucket.
   * @param {string} bucket - Target bucket key
   * @param {Object} entry - {file, name, echoTime?, echoNumber?}
   */
  _addToBucket(bucket, entry) {
    // Enforce single-file for totalField/localField
    if (bucket === 'totalField' || bucket === 'localField') {
      if (this.buckets[bucket].length > 0) {
        this.buckets.extra.push(...this.buckets[bucket]);
        this.buckets[bucket] = [];
      }
    }

    this.buckets[bucket].push(entry);

    // Enforce mutual exclusivity among primary buckets
    this._enforceExclusivity(bucket);
  }

  _extractEchoTimeMs(json) {
    if (!json || typeof json !== 'object') return null;
    if (Number.isFinite(Number(json.EchoTime)) && Number(json.EchoTime) > 0) return Number(json.EchoTime) * 1000;
    if (Number.isFinite(Number(json.echo_time)) && Number(json.echo_time) > 0) return Number(json.echo_time) * 1000;
    if (Number.isFinite(Number(json.TE)) && Number(json.TE) > 0) return Number(json.TE);
    return null;
  }

  /**
   * Sort `magnitude` and `phase` together so both always share the same ordering basis:
   * ascending by sidecar echo time only when every entry in both buckets has one (then by
   * echo number when every entry in both buckets has one), otherwise by natural filename.
   * When `respectManualOrder` is true, any bucket the user reordered by hand is left alone.
   */
  _sortEchoBuckets({ respectManualOrder = false } = {}) {
    const mag = this.buckets.magnitude;
    const phase = this.buckets.phase;
    const hasAllTe = (arr) => arr.every(e => Number.isFinite(e.echoTime));
    const hasAllNum = (arr) => arr.every(e => Number.isFinite(e.echoNumber));
    const useTe = (mag.length > 0 || phase.length > 0) && hasAllTe(mag) && hasAllTe(phase);
    const useNum = !useTe && (mag.length > 0 || phase.length > 0) && hasAllNum(mag) && hasAllNum(phase);
    for (const [key, entries] of [['magnitude', mag], ['phase', phase]]) {
      if (respectManualOrder && this._manualOrderBuckets.has(key)) continue;
      if (!entries || entries.length <= 1) continue;
      if (useTe) {
        entries.sort((a, b) =>
          (a.echoTime - b.echoTime)
          || (Number.isFinite(a.echoNumber) && Number.isFinite(b.echoNumber) ? a.echoNumber - b.echoNumber : 0)
          || a.name.localeCompare(b.name, undefined, { numeric: true }),
        );
      } else if (useNum) {
        entries.sort((a, b) =>
          (a.echoNumber - b.echoNumber)
          || a.name.localeCompare(b.name, undefined, { numeric: true }),
        );
      } else {
        entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
      }
    }
  }

  /**
   * Sort a bucket's contents. Multi-echo buckets (`magnitude`, `phase`) are coordinated
   * through `_sortEchoBuckets()`; other buckets sort by natural filename.
   */
  _sortBucket(bucket) {
    if (bucket === 'magnitude' || bucket === 'phase') {
      this._sortEchoBuckets();
      return;
    }
    const entries = this.buckets[bucket];
    if (!entries || entries.length <= 1) return;
    entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  }

  /**
   * Verify that per-file sidecar echo times match between magnitude/phase pairs
   * and agree with the active echo-time list (within 0.05 ms for 2-decimal rounding).
   * Checks every individual file that carries a sidecar echo time, even when some
   * sidecars are missing. Returns an error message on mismatch, or null when consistent.
   */
  validateEchoOrder(echoTimes, { magnitudeOnly = false, toleranceMs = 0.05 } = {}) {
    const mag = this.buckets.magnitude;
    const phase = this.buckets.phase;
    if (!magnitudeOnly && mag.length === phase.length) {
      for (let i = 0; i < mag.length; i += 1) {
        if (Number.isFinite(mag[i].echoTime) && Number.isFinite(phase[i].echoTime)) {
          if (Math.abs(mag[i].echoTime - phase[i].echoTime) > toleranceMs) {
            return `Echo pairing mismatch at echo ${i + 1}: ${mag[i].name} (TE ${mag[i].echoTime.toFixed(2)} ms) is paired with ${phase[i].name} (TE ${phase[i].echoTime.toFixed(2)} ms). Reorder the files, or remove the JSON sidecar(s) if their echo times are wrong.`;
          }
        }
      }
    }
    const bucketsToCheck = magnitudeOnly ? [['magnitude', mag]] : [['magnitude', mag], ['phase', phase]];
    for (const [label, entries] of bucketsToCheck) {
      if (entries.length === 0 || echoTimes.length !== entries.length) continue;
      for (let i = 0; i < entries.length; i += 1) {
        if (!Number.isFinite(entries[i].echoTime)) continue;
        if (Math.abs(entries[i].echoTime - echoTimes[i]) > toleranceMs) {
          return `Echo time mismatch in ${label}: ${entries[i].name} has sidecar TE ${entries[i].echoTime.toFixed(2)} ms, but echo ${i + 1} is set to ${echoTimes[i].toFixed(2)} ms. Reorder the files, update Echo Times, or remove the JSON sidecar(s) to use typed echo times.`;
        }
      }
    }
    return null;
  }

  /**
   * Sort all buckets.
   */
  _sortAllBuckets() {
    this._sortEchoBuckets();
    for (const key of Object.keys(this.buckets)) {
      if (key === 'magnitude' || key === 'phase') continue;
      this._sortBucket(key);
    }
  }

  /**
   * Reorder a file within the same bucket (drag to new position).
   * @param {string} bucket - Bucket key
   * @param {number} fromIndex - Current index
   * @param {number} toIndex - Target index
   */
  reorderFile(bucket, fromIndex, toIndex) {
    const arr = this.buckets[bucket];
    if (!arr || fromIndex < 0 || fromIndex >= arr.length) return;
    toIndex = Math.max(0, Math.min(toIndex, arr.length - 1));
    if (fromIndex === toIndex) return;

    const [item] = arr.splice(fromIndex, 1);
    arr.splice(toIndex, 0, item);
    this._manualOrderBuckets.add(bucket);

    this._fireCallbacks();
  }

  /**
   * Enforce mutual exclusivity: phase, totalField, localField are exclusive.
   * When one receives files, the others are moved to extra.
   */
  _enforceExclusivity(justAddedTo) {
    const exclusiveGroup = ['phase', 'totalField', 'localField'];
    if (!exclusiveGroup.includes(justAddedTo)) return;

    for (const bucket of exclusiveGroup) {
      if (bucket !== justAddedTo && this.buckets[bucket].length > 0) {
        this.buckets.extra.push(...this.buckets[bucket]);
        this.buckets[bucket] = [];
      }
    }
  }

  /**
   * Move a file from one bucket to another.
   * Enforces constraints and fires callbacks.
   */
  moveFile(sourceBucket, index, targetBucket) {
    if (!this.buckets[sourceBucket] || index < 0 || index >= this.buckets[sourceBucket].length) return;

    const [item] = this.buckets[sourceBucket].splice(index, 1);

    // Enforce single-file for totalField/localField
    if (targetBucket === 'totalField' || targetBucket === 'localField') {
      if (this.buckets[targetBucket].length > 0) {
        this.buckets.extra.push(...this.buckets[targetBucket]);
        this.buckets[targetBucket] = [];
      }
    }

    this.buckets[targetBucket].push(item);

    // Enforce mutual exclusivity
    this._enforceExclusivity(targetBucket);

    // Sort the target bucket (without disturbing any other manually reordered echo bucket)
    this._manualOrderBuckets.delete(targetBucket);
    if (targetBucket === 'magnitude' || targetBucket === 'phase') {
      this._sortEchoBuckets({ respectManualOrder: true });
    } else {
      this._sortBucket(targetBucket);
    }

    // Fire callbacks
    this._fireCallbacks();
  }

  /**
   * Remove a file from a bucket by index.
   * Removing an image file preserves any manual echo order. Removing a JSON sidecar clears
   * cached echo time and echo number on matching images and re-sorts only buckets not
   * reordered by hand.
   */
  removeFile(bucket, index) {
    if (bucket === 'mask') {
      this.maskFile.splice(index, 1);
      this.updateFileList('mask', this.maskFile);
      this.onFilesChanged('mask', []);
      return;
    }

    if (!this.buckets[bucket] || index < 0 || index >= this.buckets[bucket].length) return;
    const [removed] = this.buckets[bucket].splice(index, 1);
    if (this.buckets[bucket].length === 0) {
      this._manualOrderBuckets.delete(bucket);
    }
    if (bucket === 'json' && removed) {
      const removedStem = removed.name.replace(/\.json$/i, '').toLowerCase();
      const hasReplacement = this.buckets.json.some(
        entry => entry.name.replace(/\.json$/i, '').toLowerCase() === removedStem,
      );
      if (!hasReplacement) {
        for (const key of ['magnitude', 'phase', 'totalField', 'localField', 'extra']) {
          for (const entry of this.buckets[key]) {
            if (entry.name.replace(/\.nii(\.gz)?$/i, '').toLowerCase() === removedStem) {
              delete entry.echoTime;
              delete entry.echoNumber;
            }
          }
        }
        this._sortEchoBuckets({ respectManualOrder: true });
      }
    }

    this._fireCallbacks();
  }

  /**
   * Clear all files from all buckets.
   */
  clearAllFiles() {
    for (const key of Object.keys(this.buckets)) {
      this.buckets[key] = [];
    }
    this._manualOrderBuckets.clear();
    this.maskFile = [];
    this.updateFileList('mask', []);
    this._fireCallbacks();
  }

  /**
   * Fire all file-change callbacks.
   */
  _fireCallbacks() {
    this.onMagnitudeFilesChanged(this.buckets.magnitude);
    this.onPhaseFilesChanged(this.buckets.phase);
    this.onFilesChanged('buckets', null);
  }

  // ==================== State Accessors ====================

  /**
   * Check if we have valid data for the current (derived) input mode.
   */
  hasValidData() {
    const mode = this.getInputMode();
    switch (mode) {
      case 'raw': {
        const magCount = this.buckets.magnitude.length;
        const phaseCount = this.buckets.phase.length;
        return magCount === phaseCount && magCount > 0;
      }
      case 'totalField':
        return this.buckets.totalField.length > 0;
      case 'localField':
        return this.buckets.localField.length > 0;
      default:
        return false;
    }
  }

  hasEchoTimes() {
    return this.getEchoTimesFromInputs().length > 0;
  }

  /** Each phase echo's BIDS sidecar, in the same order as the phase buffers. */
  async getPhaseSidecars() {
    const byName = new Map(this.buckets.json.map(entry => [entry.file.name.replace(/\.json$/i, ''), entry.file]));
    return Promise.all(this.buckets.phase.map(async entry => {
      const file = byName.get(entry.name.replace(/\.nii(\.gz)?$/i, ''));
      if (!file) return {};
      try {
        return JSON.parse(await file.text());
      } catch {
        return {};
      }
    }));
  }

  getMultiEchoFiles() {
    return {
      magnitude: this.buckets.magnitude,
      phase: this.buckets.phase,
      json: this.buckets.json
    };
  }

  // Field map mode accessors (unified — magnitude bucket serves all modes)

  getTotalFieldFile() {
    return this.buckets.totalField[0]?.file || null;
  }

  getLocalFieldFile() {
    return this.buckets.localField[0]?.file || null;
  }

  getFieldMapMagnitudeFile() {
    return this.buckets.magnitude[0]?.file || null;
  }

  hasFieldMapMagnitude() {
    return this.buckets.magnitude.length > 0;
  }

  // Mask accessors (unchanged — mask is managed in Masking section)

  getMaskFile() {
    return this.maskFile[0]?.file || null;
  }

  hasMask() {
    return this.getMaskFile() !== null;
  }

  getFieldMapUnits() {
    const select = document.getElementById('fieldMapUnits');
    return select ? select.value : 'hz';
  }

  getFieldStrength() {
    const fieldInput = document.getElementById('magField');
    return fieldInput ? parseFloat(fieldInput.value) : null;
  }

  // ==================== Mask File Handling ====================

  /**
   * Handle mask file input (kept separate from unified buckets).
   */
  async handleMaskInput(event) {
    let file;
    try {
      file = await readSingleImage(event.target.files, {
        moduleUrl: new URL('../../dcm2niix/index.jpeg.js', import.meta.url).href,
        updateOutput: message => this.updateOutput(message)
      });
    } catch (error) { this.updateOutput(error.message); return; }
    if (!file) return;
    const files = [file];
    this.maskFile = files.map(file => ({
      file: file,
      name: file.name
    }));
    this.updateFileList('mask', this.maskFile);
    this.onFilesChanged('mask', files);
  }

  // ==================== File List UI (mask only) ====================

  updateFileList(type, fileList) {
    const listElement = document.getElementById(`${type}List`);
    const fileDrop = listElement?.closest('.upload-group')?.querySelector('.file-drop');

    if (!listElement) return;

    listElement.innerHTML = '';

    if (fileList.length > 0) {
      fileDrop?.classList.add('has-files');
      fileList.forEach((fileData, index) => {
        const fileItem = document.createElement('div');
        fileItem.className = 'file-item';
        const name = document.createElement('span');
        name.textContent = fileData.name;
        const remove = document.createElement('button');
        remove.className = 'file-remove';
        remove.dataset.type = type;
        remove.dataset.index = index;
        remove.textContent = '×';
        fileItem.append(name, remove);
        listElement.appendChild(fileItem);
      });

      const label = fileDrop?.querySelector('.file-drop-label span');
      if (label) {
        label.textContent = `${fileList.length} file${fileList.length > 1 ? 's' : ''} selected`;
      }
    } else {
      fileDrop?.classList.remove('has-files');
      const label = fileDrop?.querySelector('.file-drop-label span');
      if (label) {
        label.textContent = 'Drop or click';
      }
    }
  }

  // ==================== JSON Processing ====================

  async processJsonFiles(files) {
    const echoTimes = [];
    let fieldStrength = null;

    for (const file of files) {
      try {
        const f = file instanceof File ? file : file.file || file;
        const text = await f.text();
        const json = JSON.parse(text);

        // Extract echo time (in ms)
        const echoTime = this._extractEchoTimeMs(json);

        // Extract field strength (in Tesla)
        if (fieldStrength === null) {
          if (json.MagneticFieldStrength) {
            fieldStrength = json.MagneticFieldStrength;
          } else if (json.FieldStrength) {
            fieldStrength = json.FieldStrength;
          } else if (json.field_strength) {
            fieldStrength = json.field_strength;
          }
        }

        if (echoTime !== null) {
          echoTimes.push({
            file: f.name || file.name,
            echoTime: echoTime,
            json: json
          });
        }
      } catch (error) {
        console.error(`Error parsing JSON file ${file.name}:`, error);
      }
    }

    // Sort by echo time and populate inputs
    echoTimes.sort((a, b) => a.echoTime - b.echoTime);
    this.populateEchoTimeInputs([...new Set(echoTimes.map(et => et.echoTime))]);

    // Populate field strength if found
    if (fieldStrength !== null) {
      const fieldInput = document.getElementById('magField');
      if (fieldInput) {
        fieldInput.value = fieldStrength;
        this.updateOutput(`Field strength: ${fieldStrength}T`);
      }
    }
  }

  // ==================== Echo Time Management ====================

  setupEchoTagify() {
    const input = document.getElementById('echoTimesTagify');
    if (!input || this.echoTagify) return;

    this.echoTagify = new Tagify(input, {
      delimiters: ',| ',
      pattern: /^[\d.]+$/,
      transformTag: (tagData) => {
        const num = parseFloat(tagData.value);
        if (!isNaN(num) && num > 0) {
          tagData.value = num.toFixed(2);
        }
      },
      validate: (tagData) => {
        const num = parseFloat(tagData.value);
        return !isNaN(num) && num > 0;
      },
      editTags: 1,
      placeholder: 'Type values...'
    });

    this.echoTagify.on('change', () => this.onFilesChanged('echoTimes', null));
  }

  populateEchoTimeInputs(echoTimes) {
    if (!this.echoTagify) return;

    const tags = echoTimes.map(t => ({ value: t.toFixed(2) }));
    this.echoTagify.removeAllTags();
    this.echoTagify.addTags(tags);
  }

  getEchoTimesFromInputs() {
    if (!this.echoTagify) return [];

    return this.echoTagify.value
      .map(tag => parseFloat(tag.value))
      .filter(n => !isNaN(n) && n > 0)
      .sort((a, b) => a - b);
  }

  // ==================== DICOM Integration ====================

  /**
   * Set files programmatically from DICOM conversion results.
   * Adds to unified buckets and triggers callbacks.
   */
  setFilesFromDicom(magnitudeFileData, phaseFileData, jsonFiles) {
    // Add DICOM results directly to buckets
    this.buckets.magnitude.push(...magnitudeFileData);
    this.buckets.phase.push(...phaseFileData);

    // DICOM always produces phase data, enforce exclusivity
    this._enforceExclusivity('phase');

    // Sort echo buckets (fresh DICOM import resets any previous manual order)
    this._manualOrderBuckets.delete('magnitude');
    this._manualOrderBuckets.delete('phase');
    this._sortEchoBuckets();

    this.onMagnitudeFilesChanged(this.buckets.magnitude);
    this.onPhaseFilesChanged(this.buckets.phase);

    if (jsonFiles && jsonFiles.length > 0) {
      // Add JSON files to bucket
      for (const f of jsonFiles) {
        this.buckets.json.push({ file: f, name: f.name });
      }
      this._sortBucket('json');
      this.processJsonFiles(jsonFiles);
    }
  }
}
