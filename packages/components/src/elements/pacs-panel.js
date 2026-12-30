import { defineElement, upgradeProperties } from './define.js';
import { createComputeConnection } from './compute-connection.js';
import { hasDicomCapability } from '../compute/client.js';
import { createInfoDialog, renderCommand } from '../ui/renderInfoDialog.js';
import { buildSourceContext } from '../pacs/source-context.js';
import { computeResultDigest, serializeDerivedMrSeries } from '../pacs/derived-mr-exporter.js';
import { SOP_COMPREHENSIVE_SR_STORAGE, SOP_ENHANCED_SR_STORAGE } from '../pacs/dicom-io.js';
import { computeSegResultDigest, serializeDicomSeg } from '../pacs/seg-exporter.js';
import { computeSrResultDigest, serializeMeasurementSr } from '../pacs/sr-exporter.js';

let nextPanelId = 0;

function hasMeaningfulFilter(filters) {
  return Object.values(filters).some(v => typeof v === 'string' && v.replace(/[*?\s]/g, '').length > 0);
}

function defaultGuessSeriesRole(series, roleIds) {
  const desc = `${series.seriesDescription || ''} ${series.modality || ''}`.toLowerCase();
  if (roleIds.includes('sa2rage') && /sa2rage|sa2/.test(desc)) return 'sa2rage';
  if (roleIds.includes('b1') && /famp|flip.?angle|b1.?map|tb1tfl/.test(desc)) return 'b1';
  if (roleIds.includes('inv2') && /inv-?2|inv2/.test(desc)) return 'inv2';
  if (roleIds.includes('inv1') && /inv-?1|inv1/.test(desc)) return 'inv1';
  if (roleIds.includes('uni') && /(?:^|[^a-z])uni(?:t1|den|_images|\b)/.test(desc)) return 'uni';
  if (roleIds.length === 1 && roleIds[0] === 'image' && String(series.modality || '').toUpperCase() === 'MR') {
    return 'image';
  }
  return '';
}

/**
 * Shared PACS archive panel for paired `neurodesk-compute` gateways.
 *
 * Uses only shared `.nd-*` design-system vocabulary and secondary buttons.
 * Archive operations stay hidden and disabled unless authenticated discovery
 * explicitly reports `ownership: "pairing"` and non-empty `dicom.nodes`.
 */
const TERMINAL_DELIVERY_STATES = new Set(['accepted', 'partial', 'failed', 'cancelled', 'unknown']);
const PACS_SETUP = 'Set up PACS gateway';

function isAmbiguousTransportError(err) {
  return err?.status == null || err.status >= 500;
}

export function definePacsPanel(view = globalThis.window) {
  return defineElement('nd-pacs-panel', window => class extends window.HTMLElement {
    static observedAttributes = ['disabled'];

    #connection;
    #ownerField;
    #ownerCode;
    #capabilityNote;
    #unresolvedWarning;
    #refreshPermsBtn;
    #setupBtn;
    #workspace;
    #nodeSelect;
    #patientIdInput;
    #patientNameInput;
    #accessionInput;
    #studyDateInput;
    #modalityInput;
    #searchBtn;
    #resultsWrap;
    #resultsBody;
    #loadBtn;
    #discardBtn;
    #deliveryStatus;
    #retryDeliveryBtn;
    #checkDeliveryBtn;
    #reviewDialog;

    #client = null;
    #info = null;
    #ownerId = '';
    #refreshError = null;
    #lastSearch = null;
    #roleSelections = new Map(); // seriesId -> roleId
    #activeRetrieval = null; // { retrievalId, transferId, sourceContext }
    #activeDelivery = null; // { exportId, transferId, manifestDigest, profileRevision, nodeId, state, snapshot }
    #unresolvedAfterInvalidation = null; // { transferId }
    #deliveryInFlight = false;
    #busy = false;
    #abortController = null;
    #sessionGen = 0;

    #roles = [
      { id: 'uni', label: 'UNI' },
      { id: 'inv2', label: 'INV2' },
      { id: 'inv1', label: 'INV1' },
      { id: 'sa2rage', label: 'SA2RAGE' },
      { id: 'b1', label: 'B1 map' },
    ];
    #guessRole = defaultGuessSeriesRole;
    #storageKey = 'nd-pacs-connection';
    #createClient = null;
    #fetch = null;
    #onLog = null;
    #onStatus = null;
    #onProgress = null;
    #onCancelHandler = null;
    #onRetrieved = null;
    #onDiscarded = null;
    #onCapabilityChange = null;
    #onDeliveryState = null;
    #onBusyChange = null;

    connectedCallback() {
      upgradeProperties(this, ['disabled']);
      this.#initialize();
      if (!this.#unresolvedAfterInvalidation) {
        this.#unresolvedAfterInvalidation = this.#readUnresolvedMarker();
      }
      this.#sync();
    }

    disconnectedCallback() {
      this.#abortController?.abort();
      this.#reviewDialog?.root?.remove();
    }

    attributeChangedCallback() {
      if (this.#connection) this.#sync();
    }

    configure(options = {}) {
      if (Array.isArray(options.roles) && options.roles.length) this.#roles = options.roles;
      if (typeof options.guessRole === 'function') this.#guessRole = options.guessRole;
      if (options.storageKey) {
        this.#storageKey = options.storageKey;
        if (!this.#unresolvedAfterInvalidation) {
          this.#unresolvedAfterInvalidation = this.#readUnresolvedMarker();
        }
      }
      if (options.createClient) this.#createClient = options.createClient;
      if (options.fetch) this.#fetch = options.fetch;
      if (typeof options.onLog === 'function') this.#onLog = options.onLog;
      if (typeof options.onStatus === 'function') this.#onStatus = options.onStatus;
      if (typeof options.onProgress === 'function') this.#onProgress = options.onProgress;
      if (typeof options.onCancelHandler === 'function') this.#onCancelHandler = options.onCancelHandler;
      if (typeof options.onRetrieved === 'function') this.#onRetrieved = options.onRetrieved;
      if (typeof options.onDiscarded === 'function') this.#onDiscarded = options.onDiscarded;
      if (typeof options.onCapabilityChange === 'function') this.#onCapabilityChange = options.onCapabilityChange;
      if (typeof options.onDeliveryState === 'function') this.#onDeliveryState = options.onDeliveryState;
      if (typeof options.onBusyChange === 'function') this.#onBusyChange = options.onBusyChange;
      if (this.#connection) {
        this.#connection.setAttribute('storage-key', this.#storageKey);
        this.#connection.configure({
          createClient: this.#createClient || undefined,
          fetch: this.#fetch || undefined,
          autodetect: false,
          beforeDisconnect: () => this.#confirmDisconnect(),
        });
        this.#sync();
      }
      return this;
    }

    get disabled() {
      return this.hasAttribute('disabled');
    }

    set disabled(value) {
      this.toggleAttribute('disabled', Boolean(value));
    }

    get connection() {
      this.#initialize();
      return this.#connection;
    }

    get client() {
      return this.#client;
    }

    get info() {
      return this.#info;
    }

    get ownerId() {
      return this.#ownerId;
    }

    get archiveEnabled() {
      return Boolean(this.#client && hasDicomCapability(this.#info));
    }

    #hasUsableArchiveNode() {
      if (!this.archiveEnabled) return false;
      return this.#info.dicom.nodes.some(
        node => Array.isArray(node.operations)
          && node.operations.includes('search')
          && node.operations.includes('retrieve'),
      );
    }

    get activeRetrieval() {
      return this.#activeRetrieval;
    }

    get activeDelivery() {
      return this.#activeDelivery;
    }

    get busy() {
      return this.#busy;
    }

    get hasUnresolvedDelivery() {
      return this.#hasUnresolvedDelivery();
    }

    #hasActiveUnresolvedDelivery() {
      return this.#deliveryInFlight
        || Boolean(this.#activeDelivery && !TERMINAL_DELIVERY_STATES.has(this.#activeDelivery.state));
    }

    #hasUnresolvedDelivery() {
      return this.#hasActiveUnresolvedDelivery() || Boolean(this.#unresolvedAfterInvalidation);
    }

    #unresolvedStorageKey() {
      return `${this.#storageKey}.unresolved`;
    }

    #readUnresolvedMarker() {
      try {
        const raw = this.ownerDocument.defaultView?.sessionStorage?.getItem(this.#unresolvedStorageKey());
        if (!raw) return null;
        return { transferId: raw === '1' ? null : raw };
      } catch {
        return null;
      }
    }

    #writeUnresolvedMarker(marker) {
      try {
        const storage = this.ownerDocument.defaultView?.sessionStorage;
        if (!storage) return;
        if (marker) storage.setItem(this.#unresolvedStorageKey(), marker.transferId || '1');
        else storage.removeItem(this.#unresolvedStorageKey());
      } catch {
        // Storage may be unavailable in restricted contexts.
      }
    }

    #confirmAfterInvalidatedDelivery() {
      if (!this.#unresolvedAfterInvalidation) return true;
      const ref = this.#unresolvedAfterInvalidation.transferId
        ? ` (${this.#unresolvedAfterInvalidation.transferId})`
        : '';
      const ask = this.ownerDocument.defaultView?.confirm;
      const ok = typeof ask === 'function' && ask(
        `An earlier PACS delivery${ref} has an unknown result because the pairing ended, and the archive may already hold part of the series. Confirm that the operator has checked it before sending again?`,
      );
      if (!ok) return false;
      this.#unresolvedAfterInvalidation = null;
      this.#writeUnresolvedMarker(null);
      this.#onLog?.('PACS: user confirmed operator check of earlier unresolved delivery before sending again');
      this.#sync();
      return true;
    }

    canSendToNode(nodeId, family = 'derivedMR') {
      if (!this.archiveEnabled || !nodeId) return false;
      const node = this.#info.dicom.nodes.find(n => n.id === nodeId);
      return Boolean(
        node
        && Array.isArray(node.operations)
        && node.operations.includes('store')
        && Array.isArray(node.outputFamilies)
        && node.outputFamilies.includes(family),
      );
    }

    clearSessionState() {
      this.#sessionGen += 1;
      this.#abortController?.abort();
      this.#abortController = null;
      this.#busy = false;
      this.#deliveryInFlight = false;
      this.#refreshError = null;
      this.#reviewDialog?.close?.();
      this.#activeRetrieval = null;
      this.#activeDelivery = null;
      this.#renderDeliveryStatus(null);
      this.#onCancelHandler?.(null);
      this.#onProgress?.(0);
      this.#onBusyChange?.(false);
      this.#sync();
    }

    /**
     * Prepare, validate, upload, seal, and open the explicit review dialog for
     * sending a derived MR result series back to PACS.
     */
    async openSendReview({
      data,
      dims,
      affine,
      sourceContext,
      spatialReferenceRole = 'uni',
      contributingRoles = [],
      method = { app: 'easy-mp2rage', version: '0.8' },
      seriesDescription = 'T1 map (ms) - Easy-MP2RAGE',
      seriesNumber = 9001,
      rescaleSlope = 1,
      rescaleIntercept = 0,
      rescaleType = 'ms',
      windowCenter = 1500,
      windowWidth = 2500,
    }) {
      this.#initialize();
      if (!this.archiveEnabled) {
        throw new Error('Connect to a paired PACS gateway before sending results.');
      }
      if (!sourceContext?.retrievalId || !sourceContext?.roles?.[spatialReferenceRole]) {
        throw new Error('Archive return requires a validated PACS source context.');
      }
      const node = this.#info.dicom.nodes.find(n => n.id === sourceContext.nodeId);
      if (!node || !node.operations?.includes('store') || !node.outputFamilies?.includes('derivedMR')) {
        throw new Error(`Destination node '${sourceContext.nodeId}' is not authorized for derivedMR store.`);
      }
      if (this.#busy) {
        throw new Error('Another PACS operation is currently in progress.');
      }
      if (!this.#confirmAfterInvalidatedDelivery()) {
        throw new Error('Sending cancelled: have the operator check the earlier delivery with an unknown result before sending again.');
      }

      const gen = this.#sessionGen;
      const controller = new AbortController();
      this.#setBusy(true, controller);
      this.#onCancelHandler?.(() => controller.abort());
      this.#onStatus?.('Preparing derived DICOM export…');
      this.#onProgress?.(0.05);

      try {
        const refSlices = sourceContext.roles[spatialReferenceRole].slices;
        const resultDigest = await computeResultDigest({
          data,
          dims,
          affine,
          unit: rescaleType,
          rescaleSlope,
          rescaleIntercept,
        });
        const mapping = {
          spatialReferenceRole,
          contributingRoles: contributingRoles.filter(r => r && r !== spatialReferenceRole && sourceContext.roles[r]),
        };

        this.#onLog?.(`PACS: reserving derivedMR export (${refSlices.length} slices) on node '${node.id}' (${node.profileRevision})`);
        const reservation = await this.#client.dicomCreateExport({
          retrievalId: sourceContext.retrievalId,
          nodeId: node.id,
          profileRevision: node.profileRevision,
          family: 'derivedMR',
          method,
          resultDigest,
          mapping,
          objectCount: refSlices.length,
        }, { signal: controller.signal });

        if (
          this.#hasUnresolvedDelivery()
          && this.#activeDelivery?.exportId
          && this.#activeDelivery.exportId !== reservation.exportId
        ) {
          throw new Error(
            'An earlier PACS delivery is still in progress or unresolved. Check its status before sending a different series.',
          );
        }

        this.#onStatus?.('Serializing and verifying derived DICOM slices…');
        this.#onProgress?.(0.25);

        const serialized = await serializeDerivedMrSeries({
          data,
          dims,
          affine,
          sourceContext,
          spatialReferenceRole,
          contributingRoles: mapping.contributingRoles,
          reservation,
          method,
          seriesDescription,
          seriesNumber,
          rescaleSlope,
          rescaleIntercept,
          rescaleType,
          windowCenter,
          windowWidth,
        });
        this.#onLog?.(
          `PACS: verified ${serialized.slots.length} serialized derived MR slices (max pixel error ${serialized.worstPixelError.toFixed(4)} ${rescaleType})`,
        );

        if (reservation.status !== 'sealed') {
          for (let i = 0; i < serialized.slots.length; i += 1) {
            const slotObj = serialized.slots[i];
            this.#onStatus?.(`Uploading slice ${i + 1}/${serialized.slots.length} to gateway…`);
            this.#onProgress?.(0.3 + 0.55 * ((i + 1) / serialized.slots.length));
            await this.#client.dicomUploadExportObject(
              reservation.exportId,
              slotObj.slot,
              slotObj.bytes,
              { signal: controller.signal },
            );
          }
        } else {
          this.#onLog?.(`PACS: export ${reservation.exportId} is already sealed; skipping slice re-upload`);
        }

        this.#onStatus?.('Sealing export manifest…');
        this.#onProgress?.(0.92);
        const sealed = await this.#client.dicomSealExport(reservation.exportId, { signal: controller.signal });
        if (gen !== this.#sessionGen || controller.signal.aborted) {
          this.#onProgress?.(0);
          return null;
        }
        this.#onStatus?.('Review export details before sending to PACS.');
        this.#onProgress?.(1);
        this.#setBusy(false, null);
        this.#onCancelHandler?.(null);

        this.#showReviewModal({
          sealed,
          sourceContext,
          node,
          dialogTitle: 'Review & send derived series to PACS',
          sectionTitle: 'Result series',
          resultRows: [
            ['Series description', serialized.seriesDescription],
            ['Series UID', sealed.seriesInstanceUid],
            ['Slices / Units', `${sealed.objectCount} slices (${rescaleType})`],
            ['Manifest digest', sealed.manifestDigest],
          ],
        });
        return sealed;
      } catch (error) {
        if (gen === this.#sessionGen) {
          this.#setBusy(false, null);
          this.#onCancelHandler?.(null);
          this.#onProgress?.(0);
          const msg = error?.name === 'AbortError' ? 'PACS export preparation cancelled.' : `PACS export preparation failed: ${error.message}`;
          this.#onStatus?.(msg);
          this.#onLog?.(`PACS: ${msg}`);
        }
        throw error;
      } finally {
        if (gen === this.#sessionGen) {
          this.#onCancelHandler?.(null);
        }
      }
    }

    /**
     * Prepare, validate, upload, seal, and open the explicit review dialog for
     * sending a source-frame BINARY DICOM SEG mask back to PACS.
     */
    async openSendSegReview({
      data,
      dims,
      affine,
      sourceContext,
      spatialReferenceRole = 'image',
      segments,
      method = { app: 'neurodesk', version: '1' },
      seriesDescription = 'Brain Segmentation - Neurodesk',
      seriesNumber = 9010,
      contentLabel = 'BRAIN_MASK',
      contentDescription = 'Derived binary segmentation mask',
      contentCreatorName = 'Neurodesk',
      omitEmptyFrames = true,
    }) {
      this.#initialize();
      if (!this.archiveEnabled) {
        throw new Error('Connect to a paired PACS gateway before sending results.');
      }
      if (!sourceContext?.retrievalId || !sourceContext?.roles?.[spatialReferenceRole]) {
        throw new Error('Archive return requires a validated PACS source context.');
      }
      const node = this.#info.dicom.nodes.find(n => n.id === sourceContext.nodeId);
      if (!node || !node.operations?.includes('store') || !node.outputFamilies?.includes('seg')) {
        throw new Error(`Destination node '${sourceContext.nodeId}' is not authorized for seg store.`);
      }
      if (this.#busy) {
        throw new Error('Another PACS operation is currently in progress.');
      }
      if (!this.#confirmAfterInvalidatedDelivery()) {
        throw new Error('Sending cancelled: have the operator check the earlier delivery with an unknown result before sending again.');
      }

      const gen = this.#sessionGen;
      const controller = new AbortController();
      this.#setBusy(true, controller);
      this.#onCancelHandler?.(() => controller.abort());
      this.#onStatus?.('Preparing DICOM SEG export…');
      this.#onProgress?.(0.05);

      try {
        const resultDigest = await computeSegResultDigest({ data, dims, affine, segments });
        const mapping = { spatialReferenceRole };
        this.#onLog?.(`PACS: reserving seg export on node '${node.id}' (${node.profileRevision})`);
        const reservation = await this.#client.dicomCreateExport({
          retrievalId: sourceContext.retrievalId,
          nodeId: node.id,
          profileRevision: node.profileRevision,
          family: 'seg',
          method,
          resultDigest,
          mapping,
          objectCount: 1,
        }, { signal: controller.signal });

        if (
          this.#hasUnresolvedDelivery()
          && this.#activeDelivery?.exportId
          && this.#activeDelivery.exportId !== reservation.exportId
        ) {
          throw new Error(
            'An earlier PACS delivery is still in progress or unresolved. Check its status before sending another object.',
          );
        }

        this.#onStatus?.('Serializing and verifying DICOM SEG…');
        this.#onProgress?.(0.3);
        const serialized = await serializeDicomSeg({
          data,
          dims,
          affine,
          sourceContext,
          spatialReferenceRole,
          reservation,
          segments,
          method,
          seriesDescription,
          seriesNumber,
          contentLabel,
          contentDescription,
          contentCreatorName,
          omitEmptyFrames,
        });
        this.#onLog?.(
          `PACS: verified DICOM SEG (${serialized.frameCount} active frames, ${serialized.totalForegroundVoxels} foreground voxels)`,
        );

        if (reservation.status !== 'sealed') {
          this.#onStatus?.('Uploading DICOM SEG to gateway…');
          this.#onProgress?.(0.65);
          await this.#client.dicomUploadExportObject(
            reservation.exportId,
            0,
            serialized.slots[0].bytes,
            { signal: controller.signal },
          );
        }

        this.#onStatus?.('Sealing DICOM SEG export manifest…');
        this.#onProgress?.(0.9);
        const sealed = await this.#client.dicomSealExport(reservation.exportId, { signal: controller.signal });
        if (gen !== this.#sessionGen || controller.signal.aborted) {
          this.#onProgress?.(0);
          return null;
        }
        this.#onStatus?.('Review DICOM SEG details before sending to PACS.');
        this.#onProgress?.(1);
        this.#setBusy(false, null);
        this.#onCancelHandler?.(null);

        const segSummary = serialized.segments
          .map(s => `${s.label} (${s.volumeCm3.toFixed(2)} cm³ / ${s.voxelCount} vox)`)
          .join('; ');
        this.#showReviewModal({
          sealed,
          sourceContext,
          node,
          dialogTitle: 'Review & send DICOM SEG to PACS',
          sectionTitle: 'Segmentation (DICOM SEG)',
          resultRows: [
            ['Series description', serialized.seriesDescription],
            ['Segments', segSummary],
            ['Active frames', `${serialized.frameCount} binary frame(s)`],
            ['Series UID', sealed.seriesInstanceUid],
            ['SOP Instance UID', serialized.sopInstanceUid],
            ['Manifest digest', sealed.manifestDigest],
          ],
        });
        return {
          sealed,
          serialized: {
            exportId: sealed.exportId,
            seriesInstanceUid: serialized.seriesInstanceUid,
            sopInstanceUid: serialized.sopInstanceUid,
            frameCount: serialized.frameCount,
            segments: serialized.segments,
          },
        };
      } catch (error) {
        if (gen === this.#sessionGen) {
          this.#setBusy(false, null);
          this.#onCancelHandler?.(null);
          this.#onProgress?.(0);
          const msg = error?.name === 'AbortError' ? 'PACS SEG export preparation cancelled.' : `PACS SEG export preparation failed: ${error.message}`;
          this.#onStatus?.(msg);
          this.#onLog?.(`PACS: ${msg}`);
        }
        throw error;
      } finally {
        if (gen === this.#sessionGen) {
          this.#onCancelHandler?.(null);
        }
      }
    }

    /**
     * Prepare, validate, upload, seal, and open the explicit review dialog for
     * sending a coded TID 1500 Measurement Report DICOM SR back to PACS.
     */
    async openSendSrReview({
      sourceContext,
      spatialReferenceRole = 'image',
      measurementGroups,
      referencedSeg = null,
      referencedExportId = null,
      method = { app: 'neurodesk', version: '1', algorithmName: 'Neurodesk' },
      sopClassUid = undefined,
      seriesDescription = 'Quantitative Measurements (TID 1500 SR) - Neurodesk',
      seriesNumber = 9020,
    }) {
      this.#initialize();
      if (!this.archiveEnabled) {
        throw new Error('Connect to a paired PACS gateway before sending results.');
      }
      if (!sourceContext?.retrievalId || !sourceContext?.roles?.[spatialReferenceRole]) {
        throw new Error('Archive return requires a validated PACS source context.');
      }
      const node = this.#info.dicom.nodes.find(n => n.id === sourceContext.nodeId);
      if (!node || !node.operations?.includes('store') || !node.outputFamilies?.includes('sr')) {
        throw new Error(`Destination node '${sourceContext.nodeId}' is not authorized for sr store.`);
      }
      if (this.#busy) {
        throw new Error('Another PACS operation is currently in progress.');
      }
      if (!this.#confirmAfterInvalidatedDelivery()) {
        throw new Error('Sending cancelled: have the operator check the earlier delivery with an unknown result before sending again.');
      }

      const gen = this.#sessionGen;
      const controller = new AbortController();
      this.#setBusy(true, controller);
      this.#onCancelHandler?.(() => controller.abort());
      this.#onStatus?.('Preparing DICOM SR measurement report…');
      this.#onProgress?.(0.05);

      try {
        let effectiveSopClassUid = sopClassUid;
        if (!effectiveSopClassUid) {
          const accepted = Array.isArray(node.acceptedSopClasses) ? node.acceptedSopClasses : [];
          if (!accepted.length || accepted.includes(SOP_COMPREHENSIVE_SR_STORAGE)) {
            effectiveSopClassUid = SOP_COMPREHENSIVE_SR_STORAGE;
          } else if (accepted.includes(SOP_ENHANCED_SR_STORAGE)) {
            effectiveSopClassUid = SOP_ENHANCED_SR_STORAGE;
          } else {
            throw new Error(`Destination node '${node.id}' does not accept Comprehensive SR or Enhanced SR SOP classes.`);
          }
        }
        const resultDigest = await computeSrResultDigest({
          measurementGroups,
          method,
          referencedSeg,
          sopClassUid: effectiveSopClassUid,
        });
        const mapping = {
          spatialReferenceRole,
          ...(referencedExportId ? { referencedExportId } : {}),
        };
        this.#onLog?.(`PACS: reserving sr export on node '${node.id}' (${node.profileRevision})`);
        const reservation = await this.#client.dicomCreateExport({
          retrievalId: sourceContext.retrievalId,
          nodeId: node.id,
          profileRevision: node.profileRevision,
          family: 'sr',
          method,
          resultDigest,
          mapping,
          objectCount: 1,
        }, { signal: controller.signal });

        if (
          this.#hasUnresolvedDelivery()
          && this.#activeDelivery?.exportId
          && this.#activeDelivery.exportId !== reservation.exportId
        ) {
          throw new Error(
            'An earlier PACS delivery is still in progress or unresolved. Check its status before sending another object.',
          );
        }

        this.#onStatus?.('Serializing and verifying DICOM TID 1500 SR…');
        this.#onProgress?.(0.35);
        const serialized = await serializeMeasurementSr({
          sourceContext,
          spatialReferenceRole,
          reservation,
          measurementGroups,
          referencedSeg,
          method,
          sopClassUid: effectiveSopClassUid,
          seriesDescription,
          seriesNumber,
        });
        this.#onLog?.(
          `PACS: verified DICOM TID 1500 SR (${serialized.measurementCount} coded measurements, ${serialized.evidenceCount} evidence refs)`,
        );

        if (reservation.status !== 'sealed') {
          this.#onStatus?.('Uploading DICOM SR to gateway…');
          this.#onProgress?.(0.65);
          await this.#client.dicomUploadExportObject(
            reservation.exportId,
            0,
            serialized.slots[0].bytes,
            { signal: controller.signal },
          );
        }

        this.#onStatus?.('Sealing DICOM SR export manifest…');
        this.#onProgress?.(0.9);
        const sealed = await this.#client.dicomSealExport(reservation.exportId, { signal: controller.signal });
        if (gen !== this.#sessionGen || controller.signal.aborted) {
          this.#onProgress?.(0);
          return null;
        }
        this.#onStatus?.('Review DICOM SR details before sending to PACS.');
        this.#onProgress?.(1);
        this.#setBusy(false, null);
        this.#onCancelHandler?.(null);

        const measurementSummary = serialized.measurementGroups
          .flatMap(g => g.measurements.map(m => `${g.trackingId} ${m.quantity.codeMeaning}: ${Number(m.value.toPrecision(6))} ${m.unit.codeValue}`))
          .join('; ');
        this.#showReviewModal({
          sealed,
          sourceContext,
          node,
          dialogTitle: 'Review & send measurement SR to PACS',
          sectionTitle: 'Measurement report (TID 1500 SR)',
          resultRows: [
            ['Series description', serialized.seriesDescription],
            ['Measurements', measurementSummary],
            ['Linked DICOM SEG', referencedSeg?.sopInstanceUid || 'None (source MR evidence only)'],
            ['Series UID', sealed.seriesInstanceUid],
            ['SOP Instance UID', serialized.sopInstanceUid],
            ['Manifest digest', sealed.manifestDigest],
          ],
        });
        return { sealed, serialized };
      } catch (error) {
        if (gen === this.#sessionGen) {
          this.#setBusy(false, null);
          this.#onCancelHandler?.(null);
          this.#onProgress?.(0);
          const msg = error?.name === 'AbortError' ? 'PACS SR export preparation cancelled.' : `PACS SR export preparation failed: ${error.message}`;
          this.#onStatus?.(msg);
          this.#onLog?.(`PACS: ${msg}`);
        }
        throw error;
      } finally {
        if (gen === this.#sessionGen) {
          this.#onCancelHandler?.(null);
        }
      }
    }

    async #confirmDisconnect() {
      if (!this.#hasActiveUnresolvedDelivery()) return true;
      const ask = this.ownerDocument.defaultView?.confirm;
      if (typeof ask !== 'function') return true;
      return ask(
        'A PACS delivery is in progress or unresolved. Disconnecting halts monitoring and may leave a partial series in the archive. Disconnect anyway?',
      );
    }

    #showReviewModal({
      sealed,
      sourceContext,
      node,
      dialogTitle = 'Review & send derived series to PACS',
      sectionTitle = 'Result series',
      resultRows = [],
    }) {
      const doc = this.ownerDocument;
      if (!this.#reviewDialog) {
        this.#reviewDialog = createInfoDialog({ id: `${this.id || 'pacs'}-review-dialog` }, doc);
      }
      const container = doc.createElement('div');

      const section = (heading, rows) => {
        const box = doc.createElement('div');
        box.className = 'nd-dialog-section';
        const h4 = doc.createElement('h4');
        h4.textContent = heading;
        box.append(h4);
        const table = doc.createElement('table');
        table.className = 'nd-data-table';
        const tbody = doc.createElement('tbody');
        for (const [label, value] of rows) {
          const tr = doc.createElement('tr');
          const th = doc.createElement('th');
          th.scope = 'row';
          th.textContent = label;
          const td = doc.createElement('td');
          td.textContent = value || '—';
          tr.append(th, td);
          tbody.append(tr);
        }
        table.append(tbody);
        box.append(table);
        return box;
      };

      const rm = sealed.reviewMetadata || {};
      const roleSummary = Object.values(sourceContext.roles)
        .map(r => `${r.role} (${r.allSopInstanceUids.length})`)
        .join(', ');

      container.append(
        section('Patient', [
          ['Patient name', rm.patientName || sourceContext.originalAttributes.patientName],
          ['Patient ID', rm.patientId || sourceContext.patientId],
          ['Issuer', rm.issuerOfPatientId || sourceContext.issuerOfPatientId],
          ['Birth date / Sex', `${rm.patientBirthDate || '—'} / ${rm.patientSex || '—'}`],
        ]),
        section('Source study', [
          ['Study UID', rm.studyInstanceUid || sourceContext.studyInstanceUid],
          ['Accession', rm.accessionNumber || sourceContext.originalAttributes.accessionNumber],
          ['Input roles', roleSummary],
        ]),
        section(sectionTitle, resultRows),
        section('Destination', [
          ['Node', sealed.nodeId],
          ['Profile revision', sealed.profileRevision],
          ['Destination', sourceContext.destinationIdentity || node.id],
        ]),
      );

      if (Array.isArray(sealed.priorDeliveries) && sealed.priorDeliveries.length > 0) {
        const warn = doc.createElement('p');
        warn.className = 'nd-message warning';
        warn.textContent = `${sealed.priorDeliveries.length} prior delivery record(s) exist for this source inventory and destination. Confirm before sending another series.`;
        container.append(warn);
      }

      const actions = doc.createElement('div');
      actions.className = 'nd-dialog-actions';
      const cancelBtn = doc.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'nd-btn nd-btn-secondary';
      cancelBtn.textContent = 'Cancel';
      cancelBtn.addEventListener('click', () => this.#reviewDialog.close());

      const confirmBtn = doc.createElement('button');
      confirmBtn.type = 'button';
      confirmBtn.className = 'nd-btn nd-btn-secondary';
      confirmBtn.dataset.pacsConfirmSend = 'true';
      confirmBtn.textContent = 'Confirm & send to PACS';
      confirmBtn.addEventListener('click', () => {
        this.#reviewDialog.close();
        void this.#startDelivery(sealed);
      });

      actions.append(cancelBtn, confirmBtn);
      container.append(actions);

      this.#reviewDialog.open(dialogTitle, container, { wide: true });
    }

    async #startDelivery(sealed) {
      if (!this.archiveEnabled || this.#busy) return;
      if (!this.#confirmAfterInvalidatedDelivery()) {
        this.#handleDeliveryError(
          new Error('Sending cancelled: have the operator check the earlier delivery with an unknown result before sending again.'),
        );
        return;
      }
      if (this.#hasUnresolvedDelivery() && this.#activeDelivery?.exportId) {
        if (this.#activeDelivery.exportId === sealed.exportId) {
          await this.#checkDeliveryStatus();
          return;
        }
        this.#handleDeliveryError(
          new Error('An earlier PACS delivery is still in progress or unresolved. Check its status before sending a different series.'),
        );
        return;
      }
      const gen = this.#sessionGen;
      const client = this.#client;
      const retrievalId = sealed.retrievalId || this.#activeRetrieval?.retrievalId || null;
      const watchController = new AbortController();
      this.#deliveryInFlight = true;
      this.#setBusy(true, watchController);
      let transferId = null;
      let cancelRequested = false;
      let cancelInFlight = false;
      let cancelAccepted = false;
      const idempotencyKey = globalThis.crypto?.randomUUID
        ? globalThis.crypto.randomUUID()
        : `tx-${Date.now()}-${Math.random().toString(16).slice(2)}`;

      const sendServerCancel = async id => {
        if (!id || cancelInFlight || cancelAccepted) return;
        cancelInFlight = true;
        if (gen === this.#sessionGen) {
          this.#onStatus?.('Cancelling PACS delivery (waiting for settled slice counts)…');
          this.#onLog?.(`PACS: requesting cancellation for delivery ${id}`);
        }
        try {
          await client.dicomCancelTransfer(id);
          cancelAccepted = true;
          cancelRequested = false;
          if (this.#activeDelivery && this.#activeDelivery.exportId === sealed.exportId) {
            this.#activeDelivery.cancelRequested = false;
          }
        } catch (err) {
          if (gen === this.#sessionGen) {
            this.#onStatus?.(`PACS cancel request failed (${err.message}) — click Stop to retry.`);
            this.#onLog?.(`PACS: cancel request failed: ${err.message}`);
          }
        } finally {
          cancelInFlight = false;
        }
      };

      this.#onCancelHandler?.(async () => {
        cancelRequested = true;
        if (this.#activeDelivery && this.#activeDelivery.exportId === sealed.exportId) {
          this.#activeDelivery.cancelRequested = true;
        }
        if (transferId) {
          await sendServerCancel(transferId);
        } else if (gen === this.#sessionGen) {
          this.#onStatus?.('Cancellation queued — waiting for transfer ID from gateway…');
        }
      });

      this.#onStatus?.('Starting PACS delivery…');
      this.#onProgress?.(0.05);
      const createSpec = {
        exportId: sealed.exportId,
        manifestDigest: sealed.manifestDigest,
        profileRevision: sealed.profileRevision,
      };
      const recordUnresolved = () => {
        if (gen !== this.#sessionGen) return;
        this.#activeDelivery = {
          exportId: sealed.exportId,
          retrievalId,
          transferId: null,
          manifestDigest: sealed.manifestDigest,
          profileRevision: sealed.profileRevision,
          nodeId: sealed.nodeId,
          idempotencyKey,
          createSpec,
          cancelRequested,
          state: 'unresolved',
          snapshot: null,
        };
      };
      try {
        let created;
        try {
          // Never abort POST /transfers on user cancel; wait for the authoritative
          // transferId so we can track or cancel it cleanly on the gateway.
          created = await client.dicomCreateTransfer(createSpec, { idempotencyKey });
        } catch (createErr) {
          if (isAmbiguousTransportError(createErr)) {
            // Only replay after a generation change when a user cancel is pending.
            if (gen !== this.#sessionGen && !cancelRequested) {
              throw createErr;
            }
            // Response may have been lost after creation (network error or 5xx proxy error);
            // retry idempotently once with the same key. If replay fails for ANY reason
            // (including 403 revocation or 409 transfer-paused), the original transfer may
            // already exist on the gateway, so preserve unresolved delivery state.
            try {
              created = await client.dicomCreateTransfer(createSpec, { idempotencyKey });
            } catch (retryErr) {
              recordUnresolved();
              throw retryErr;
            }
          } else if (createErr?.status === 409 && createErr?.code === 'transfer-paused') {
            // A paused transfer for this export already exists; keep unresolved guard.
            recordUnresolved();
            throw createErr;
          } else {
            throw createErr;
          }
        }
        transferId = created.transferId;
        if (cancelRequested) {
          await sendServerCancel(transferId);
        }
        if (gen !== this.#sessionGen || watchController.signal.aborted) return;
        this.#activeDelivery = {
          exportId: sealed.exportId,
          retrievalId,
          transferId,
          manifestDigest: sealed.manifestDigest,
          profileRevision: sealed.profileRevision,
          nodeId: sealed.nodeId,
          idempotencyKey,
          createSpec,
          cancelRequested: cancelRequested && !cancelAccepted,
          state: created.state,
          snapshot: created,
        };
        this.#onLog?.(`PACS: delivery transfer ${transferId} created (${created.state})`);
        await this.#watchDelivery(transferId, watchController.signal, gen, client);
      } catch (error) {
        if (gen === this.#sessionGen) {
          this.#handleDeliveryError(error);
        }
      } finally {
        if (gen === this.#sessionGen) {
          this.#deliveryInFlight = false;
          this.#onCancelHandler?.(null);
          this.#setBusy(false, null);
          this.#sync();
        }
      }
    }

    async #retryDelivery() {
      if (!this.archiveEnabled || !this.#activeDelivery?.transferId || this.#busy) return;
      const gen = this.#sessionGen;
      const client = this.#client;
      const delivery = this.#activeDelivery;
      const transferId = delivery.transferId;
      // An explicit retry begins a fresh delivery attempt; clear any prior attempt's cancel flag.
      delivery.cancelRequested = false;
      const watchController = new AbortController();
      this.#deliveryInFlight = true;
      this.#setBusy(true, watchController);
      let retryAcked = false;
      let cancelRequested = false;
      let cancelInFlight = false;
      let cancelAccepted = false;

      const sendServerCancel = async id => {
        if (!id || cancelInFlight || cancelAccepted) return;
        cancelInFlight = true;
        if (gen === this.#sessionGen) {
          this.#onStatus?.('Cancelling PACS delivery (waiting for settled slice counts)…');
          this.#onLog?.(`PACS: requesting cancellation for delivery ${id}`);
        }
        try {
          await client.dicomCancelTransfer(id);
          cancelAccepted = true;
          cancelRequested = false;
          delivery.cancelRequested = false;
        } catch (err) {
          if (gen === this.#sessionGen) {
            this.#onStatus?.(`PACS cancel request failed (${err.message}) — click Stop to retry.`);
            this.#onLog?.(`PACS: cancel request failed: ${err.message}`);
          }
        } finally {
          cancelInFlight = false;
        }
      };

      this.#onCancelHandler?.(async () => {
        cancelRequested = true;
        delivery.cancelRequested = true;
        if (retryAcked) {
          await sendServerCancel(transferId);
        } else if (gen === this.#sessionGen) {
          this.#onStatus?.('Cancellation queued — waiting for retry acknowledgement…');
        }
      });
      this.#onStatus?.('Retrying unsent/rejected PACS slices…');
      this.#onProgress?.(0.05);
      try {
        let retried;
        try {
          retried = await client.dicomRetryTransfer(transferId);
        } catch (retryErr) {
          if (
            isAmbiguousTransportError(retryErr)
            || (retryErr?.status === 409 && retryErr?.code === 'transfer-paused')
          ) {
            retryAcked = true;
            if (gen === this.#sessionGen) {
              delivery.state = 'unresolved';
            }
            if (cancelRequested) {
              await sendServerCancel(transferId);
            }
          } else if (gen === this.#sessionGen) {
            delivery.cancelRequested = false;
          }
          throw retryErr;
        }
        retryAcked = true;
        const nextState = retried?.state || 'queued';
        if (gen === this.#sessionGen) {
          delivery.state = nextState;
          if (retried && typeof retried === 'object' && retried.state) {
            delivery.snapshot = retried;
            this.#renderDeliveryStatus(retried);
            this.#onDeliveryState?.(retried);
          }
        }
        if (cancelRequested) {
          if (TERMINAL_DELIVERY_STATES.has(nextState)) {
            cancelRequested = false;
            delivery.cancelRequested = false;
          } else {
            await sendServerCancel(transferId);
          }
        }
        if (gen !== this.#sessionGen || watchController.signal.aborted) return;
        this.#onLog?.(`PACS: retrying delivery transfer ${transferId}`);
        await this.#watchDelivery(transferId, watchController.signal, gen, client);
      } catch (error) {
        if (gen === this.#sessionGen) {
          this.#handleDeliveryError(error);
        }
      } finally {
        if (gen === this.#sessionGen) {
          this.#deliveryInFlight = false;
          this.#onCancelHandler?.(null);
          this.#setBusy(false, null);
          this.#sync();
        }
      }
    }

    async #checkDeliveryStatus() {
      if (!this.archiveEnabled || !this.#activeDelivery || this.#busy) return;
      const gen = this.#sessionGen;
      const client = this.#client;
      const delivery = this.#activeDelivery;
      const watchController = new AbortController();
      this.#deliveryInFlight = true;
      this.#setBusy(true, watchController);
      let transferId = delivery.transferId || null;
      let cancelRequested = Boolean(delivery.cancelRequested);
      let cancelInFlight = false;
      let cancelAccepted = false;

      const sendServerCancel = async id => {
        if (!id || cancelInFlight || cancelAccepted) return;
        cancelInFlight = true;
        if (gen === this.#sessionGen) {
          this.#onStatus?.('Cancelling PACS delivery (waiting for settled slice counts)…');
          this.#onLog?.(`PACS: requesting cancellation for delivery ${id}`);
        }
        try {
          await client.dicomCancelTransfer(id);
          cancelAccepted = true;
          cancelRequested = false;
          delivery.cancelRequested = false;
        } catch (err) {
          if (gen === this.#sessionGen) {
            this.#onStatus?.(`PACS cancel request failed (${err.message}) — click Stop to retry.`);
            this.#onLog?.(`PACS: cancel request failed: ${err.message}`);
          }
        } finally {
          cancelInFlight = false;
        }
      };

      this.#onCancelHandler?.(async () => {
        cancelRequested = true;
        delivery.cancelRequested = true;
        if (transferId) {
          await sendServerCancel(transferId);
        } else if (gen === this.#sessionGen) {
          this.#onStatus?.('Cancellation queued — waiting for transfer ID from gateway…');
        }
      });
      this.#onStatus?.('Checking PACS delivery status…');
      this.#onProgress?.(0.05);
      try {
        if (!transferId && delivery.createSpec) {
          let recovered;
          try {
            recovered = await client.dicomCreateTransfer(delivery.createSpec, {
              idempotencyKey: delivery.idempotencyKey,
            });
          } catch (recoverErr) {
            if (
              (recoverErr?.code === 'profile-changed' || recoverErr?.code === 'not-found' || recoverErr?.code === 'expired')
              && gen === this.#sessionGen
              && this.#activeDelivery === delivery
            ) {
              // Gateway proved no active transfer exists for this unresolved placeholder.
              this.#activeDelivery = null;
            }
            throw recoverErr;
          }
          transferId = recovered.transferId;
          if (cancelRequested) {
            await sendServerCancel(transferId);
          }
          if (gen !== this.#sessionGen || watchController.signal.aborted) return;
          delivery.transferId = transferId;
          delivery.state = recovered.state;
          delivery.snapshot = recovered;
          this.#onLog?.(`PACS: recovered delivery transfer ${transferId} (${recovered.state})`);
        } else if (transferId && cancelRequested) {
          await sendServerCancel(transferId);
        }
        if (!transferId) {
          throw new Error('Delivery transfer ID is unavailable.');
        }
        if (gen !== this.#sessionGen || watchController.signal.aborted) return;
        await this.#watchDelivery(transferId, watchController.signal, gen, client);
      } catch (error) {
        if (gen === this.#sessionGen) {
          this.#handleDeliveryError(error);
        }
      } finally {
        if (gen === this.#sessionGen) {
          this.#deliveryInFlight = false;
          this.#onCancelHandler?.(null);
          this.#setBusy(false, null);
          this.#sync();
        }
      }
    }

    async #watchDelivery(transferId, signal, gen = this.#sessionGen, client = this.#client) {
      const done = await client.dicomWatchTransfer(transferId, {
        onState: snap => {
          if (gen !== this.#sessionGen) return;
          const total = snap.counts?.total || 1;
          const settled = (snap.counts?.accepted || 0)
            + (snap.counts?.acceptedWithWarning || 0)
            + (snap.counts?.rejected || 0)
            + (snap.counts?.unknown || 0);
          this.#onProgress?.(Math.min(0.98, Math.max(0.08, settled / total)));
          this.#onStatus?.(`PACS delivery ${snap.state} (${settled}/${total})…`);
          if (this.#activeDelivery) {
            this.#activeDelivery.state = snap.state;
            this.#activeDelivery.snapshot = snap;
          }
          this.#renderDeliveryStatus(snap);
          this.#onDeliveryState?.(snap);
        },
      }, { signal });

      if (gen !== this.#sessionGen) return;
      if (this.#activeDelivery) {
        this.#activeDelivery.state = done.state;
        this.#activeDelivery.snapshot = done;
        if (TERMINAL_DELIVERY_STATES.has(done.state)) {
          this.#activeDelivery.cancelRequested = false;
        }
      }
      this.#renderDeliveryStatus(done);
      this.#onDeliveryState?.(done);
      this.#onStatus?.(this.#formatDeliverySummary(done));
      this.#onProgress?.(done.state === 'accepted' ? 1 : 0);
      this.#onLog?.(`PACS: delivery ${transferId} finished in state '${done.state}'`);
    }

    #handleDeliveryError(error) {
      const unresolved = this.#activeDelivery && !TERMINAL_DELIVERY_STATES.has(this.#activeDelivery.state);
      const msg = error?.name === 'AbortError'
        ? 'PACS delivery monitoring stopped.'
        : unresolved
          ? `PACS delivery status check failed (${error.message}); delivery may still be active on gateway.`
          : `PACS delivery error: ${error.message}`;
      this.#onCancelHandler?.(null);
      this.#onStatus?.(msg);
      this.#onProgress?.(0);
      this.#onLog?.(`PACS: ${msg}`);
      this.#deliveryStatus.hidden = false;
      this.#deliveryStatus.className = 'nd-message error';
      this.#deliveryStatus.textContent = msg;
    }

    #deliveryNode(snap = this.#activeDelivery?.snapshot) {
      const nodeId = snap?.nodeId || this.#activeDelivery?.nodeId || this.#nodeSelect?.value;
      return this.#info?.dicom?.nodes?.find(n => n.id === nodeId) || null;
    }

    #needsReadBack(snap = this.#activeDelivery?.snapshot) {
      if (!snap || snap.state !== 'accepted') return false;
      const node = this.#deliveryNode(snap);
      return Boolean(node?.verification?.includes('readBack') && !snap.verification?.readBack);
    }

    #canRetryReadBack(snap = this.#activeDelivery?.snapshot) {
      if (!snap || snap.state !== 'accepted') return false;
      const node = this.#deliveryNode(snap);
      if (!node?.verification?.includes('readBack')) return false;
      return !snap.verification?.readBack || snap.verification.readBack.retryable === true;
    }

    #needsViewerConfirmation(snap = this.#activeDelivery?.snapshot) {
      if (!snap || snap.state !== 'accepted') return false;
      const node = this.#deliveryNode(snap);
      return Boolean(node?.verification?.includes('viewer') && !snap.verification?.viewer?.complete);
    }

    #formatDeliverySummary(snap) {
      const c = snap.counts || {};
      const acc = (c.accepted || 0) + (c.acceptedWithWarning || 0);
      const parts = [];
      const q = snap.verification?.query;
      if (q) parts.push(`query verified ${q.found}/${q.expected}`);
      const rb = snap.verification?.readBack;
      if (rb) {
        if (rb.complete && (!rb.escalations || rb.escalations.length === 0)) {
          const coerced = rb.coercions?.length ? ` (${rb.coercions.length} permitted coercion${rb.coercions.length === 1 ? '' : 's'})` : '';
          parts.push(`read-back verified ${rb.verified}/${rb.expected}${coerced}`);
        } else {
          const count = rb.escalations?.length || Math.max(0, (rb.expected || 0) - (rb.verified || 0));
          parts.push(`read-back escalated (${count} difference${count === 1 ? '' : 's'})`);
        }
      } else if (this.#needsReadBack(snap)) {
        parts.push('read-back not verified');
      }
      const v = snap.verification?.viewer;
      if (v) {
        parts.push(v.complete
          ? `viewer confirmed (${v.viewerProduct} ${v.viewerVersion})`
          : `viewer review partial (${v.viewerProduct} ${v.viewerVersion})`);
      } else if (this.#needsViewerConfirmation(snap)) {
        parts.push('viewer confirmation pending');
      }
      const suffix = parts.length ? ` · ${parts.join(' · ')}` : '';
      return `PACS delivery ${snap.state}: ${acc}/${c.total || 0} accepted, ${c.rejected || 0} rejected, ${c.unknown || 0} unknown${suffix}.`;
    }

    #renderDeliveryStatus(snap) {
      if (!snap) {
        this.#deliveryStatus.hidden = true;
        this.#retryDeliveryBtn.hidden = true;
        return;
      }
      this.#deliveryStatus.hidden = false;
      const rbEscalated = Boolean(
        snap.verification?.readBack
        && (!snap.verification.readBack.complete || (snap.verification.readBack.escalations?.length || 0) > 0),
      );
      const rbMissing = this.#needsReadBack(snap);
      const rbIssue = rbEscalated || rbMissing;
      const tone = snap.state === 'accepted' && !rbIssue
        ? 'success'
        : (snap.state === 'accepted' && rbIssue) || (snap.state === 'paused' || snap.state === 'partial' || snap.state === 'unknown' || snap.state === 'cancelled')
          ? 'warning'
          : snap.state === 'failed'
            ? 'error'
            : 'info';
      this.#deliveryStatus.className = `nd-message ${tone}`;
      this.#deliveryStatus.textContent = this.#formatDeliverySummary(snap);
      const canRetryRb = this.#canRetryReadBack(snap);
      const canRetry = (['partial', 'failed', 'cancelled'].includes(snap.state) && (snap.counts?.unknown || 0) === 0) || canRetryRb;
      this.#retryDeliveryBtn.textContent = canRetryRb ? 'Verify read-back' : 'Retry PACS delivery';
      this.#retryDeliveryBtn.hidden = !canRetry;
    }

    async #onSearch() {
      if (!this.archiveEnabled || this.#busy) return;
      const nodeId = this.#nodeSelect.value;
      const node = this.#info.dicom.nodes.find(n => n.id === nodeId);
      if (!node) return;

      const filters = {};
      if (this.#patientIdInput.value.trim()) filters.patientId = this.#patientIdInput.value.trim();
      if (this.#patientNameInput.value.trim()) filters.patientName = this.#patientNameInput.value.trim();
      if (this.#accessionInput.value.trim()) filters.accessionNumber = this.#accessionInput.value.trim();
      if (this.#studyDateInput.value.trim()) filters.studyDate = this.#studyDateInput.value.trim();
      if (this.#modalityInput.value.trim()) filters.modality = this.#modalityInput.value.trim();

      if (!hasMeaningfulFilter(filters)) {
        this.#capabilityNote.hidden = false;
        this.#capabilityNote.className = 'nd-message warning';
        this.#capabilityNote.textContent = 'Enter at least one non-wildcard search filter.';
        return;
      }

      const gen = this.#sessionGen;
      const controller = new AbortController();
      this.#setBusy(true, controller);
      this.#onCancelHandler?.(() => controller.abort());
      this.#onStatus?.('Searching PACS…');
      this.#onProgress?.(0.2);

      try {
        const res = await this.#client.dicomSearch({
          nodeId: node.id,
          profileRevision: node.profileRevision,
          filters,
        }, { signal: controller.signal });
        if (gen !== this.#sessionGen || controller.signal.aborted) return;
        this.#lastSearch = res;
        this.#roleSelections.clear();
        this.#renderSearchResults(res);
        this.#onStatus?.(`Found ${res.studies.length} study(ies) on ${node.id}.`);
        this.#onLog?.(`PACS: search ${res.searchId} returned ${res.studies.length} study(ies)`);
      } catch (error) {
        if (gen === this.#sessionGen) {
          this.#capabilityNote.hidden = false;
          this.#capabilityNote.className = 'nd-message error';
          this.#capabilityNote.textContent = error.message;
          this.#onStatus?.(`PACS search failed: ${error.message}`);
          this.#onLog?.(`PACS: search failed: ${error.message}`);
        }
      } finally {
        if (gen === this.#sessionGen) {
          this.#onCancelHandler?.(null);
          this.#onProgress?.(0);
          this.#setBusy(false, null);
        }
      }
    }

    #renderSearchResults(searchRes) {
      const doc = this.ownerDocument;
      this.#resultsBody.replaceChildren();
      const roleIds = this.#roles.map(r => r.id);

      let autoStudyHandle = null;
      const usedRoles = new Set();
      for (const study of searchRes.studies || []) {
        const rm = study.reviewMetadata || {};
        for (const series of study.series || []) {
          let guessed = '';
          if (autoStudyHandle === null || autoStudyHandle === study.studyHandle) {
            const candidate = this.#guessRole(series, roleIds) || '';
            if (candidate && !usedRoles.has(candidate)) {
              guessed = candidate;
              autoStudyHandle = study.studyHandle;
              usedRoles.add(candidate);
              this.#roleSelections.set(series.seriesId, { studyHandle: study.studyHandle, role: candidate });
            }
          }

          const tr = doc.createElement('tr');
          const studyTd = doc.createElement('td');
          studyTd.textContent = `${rm.patientId || '—'} · ${rm.studyDate || '—'}`;
          studyTd.title = `${rm.patientName || ''} ${rm.studyDescription || ''}`.trim();

          const seriesTd = doc.createElement('td');
          seriesTd.textContent = `${series.seriesDescription || series.modality || 'Series'} (${series.instanceCount ?? '?'})`;

          const roleTd = doc.createElement('td');
          const sel = doc.createElement('select');
          sel.setAttribute('aria-label', `Role for ${series.seriesDescription || series.seriesId}`);
          sel.dataset.pacsSeriesId = series.seriesId;
          const addOpt = (text, value) => {
            const opt = doc.createElement('option');
            opt.value = value;
            opt.textContent = text;
            sel.append(opt);
          };
          addOpt('(ignore)', '');
          for (const role of this.#roles) {
            addOpt(role.label, role.id);
          }
          sel.value = guessed;
          sel.addEventListener('change', () => {
            if (sel.value) this.#roleSelections.set(series.seriesId, { studyHandle: study.studyHandle, role: sel.value });
            else this.#roleSelections.delete(series.seriesId);
            this.#sync();
          });
          roleTd.append(sel);
          tr.append(studyTd, seriesTd, roleTd);
          this.#resultsBody.append(tr);
        }
      }
      this.#resultsWrap.hidden = !this.#resultsBody.children.length;
      if (!this.#resultsBody.children.length) {
        this.#capabilityNote.hidden = false;
        this.#capabilityNote.className = 'nd-message info';
        this.#capabilityNote.textContent = 'No matching studies found.';
      } else {
        this.#capabilityNote.hidden = true;
      }
      this.#sync();
    }

    async #onLoadSelected() {
      if (!this.archiveEnabled || !this.#lastSearch || this.#busy) return;
      const chosen = [...this.#roleSelections.entries()];
      if (!chosen.length) return;

      const studies = new Set(chosen.map(([, v]) => v.studyHandle));
      if (studies.size > 1) {
        this.#capabilityNote.hidden = false;
        this.#capabilityNote.className = 'nd-message error';
        this.#capabilityNote.textContent = 'Select series from a single study.';
        return;
      }
      const seenRoles = new Set();
      const inputs = [];
      for (const [seriesId, { role }] of chosen) {
        if (seenRoles.has(role)) {
          this.#capabilityNote.hidden = false;
          this.#capabilityNote.className = 'nd-message error';
          this.#capabilityNote.textContent = `Assign each role at most once (duplicate '${role}').`;
          return;
        }
        seenRoles.add(role);
        inputs.push({ role, seriesId });
      }

      const gen = this.#sessionGen;
      const client = this.#client;
      const prevRetrievalId = this.#activeRetrieval?.retrievalId || null;
      const keepPrevRetrieval = Boolean(
        prevRetrievalId
        && this.#activeDelivery
        && this.#activeDelivery.state !== 'accepted'
        && (!this.#activeDelivery.retrievalId || this.#activeDelivery.retrievalId === prevRetrievalId),
      );
      const controller = new AbortController();
      this.#setBusy(true, controller);
      let transferId = null;
      let stagedRetrievalId = null;
      let committed = false;
      this.#onCancelHandler?.(async () => {
        controller.abort();
        if (transferId) {
          try {
            await client.dicomCancelTransfer(transferId);
          } catch {
            // Best-effort cancellation.
          }
        }
      });

      this.#onStatus?.('Retrieving series from PACS…');
      this.#onProgress?.(0.05);

      try {
        const ret = await client.dicomRetrieve({
          searchId: this.#lastSearch.searchId,
          inputs,
        }, { signal: controller.signal });
        transferId = ret.transferId;
        stagedRetrievalId = ret.retrievalId;
        if (gen === this.#sessionGen) {
          this.#onLog?.(`PACS: retrieval ${ret.retrievalId} started (${inputs.length} series)`);
        }

        const done = await client.dicomWatchTransfer(transferId, {
          onState: snap => {
            if (gen !== this.#sessionGen) return;
            const total = snap.counts?.total || 1;
            const acc = (snap.counts?.accepted || 0) + (snap.counts?.acceptedWithWarning || 0);
            this.#onProgress?.(0.08 + 0.45 * (acc / total));
            this.#onStatus?.(`Retrieving from PACS (${acc}/${total})…`);
          },
        }, { signal: controller.signal });

        if (done.state !== 'ready') {
          throw new Error(done.error?.message || `PACS retrieval ended in state '${done.state}'`);
        }

        const detail = await client.dicomRetrieval(ret.retrievalId, { signal: controller.signal });
        const roleSeriesBytes = {};
        const totalObjs = detail.manifest.inputs.reduce((sum, inp) => sum + inp.objects.length, 0) || 1;
        let fetched = 0;

        for (const inp of detail.manifest.inputs) {
          const list = [];
          for (const obj of inp.objects) {
            const blob = await client.dicomInstance(ret.retrievalId, obj.objectId, { signal: controller.signal });
            list.push(new Uint8Array(await blob.arrayBuffer()));
            fetched += 1;
            if (gen === this.#sessionGen) {
              this.#onProgress?.(0.55 + 0.35 * (fetched / totalObjs));
              this.#onStatus?.(`Loading DICOM instances (${fetched}/${totalObjs})…`);
            }
          }
          roleSeriesBytes[inp.role] = list;
        }

        if (gen === this.#sessionGen) {
          this.#onStatus?.('Validating DICOM source context and geometry…');
          this.#onProgress?.(0.95);
        }
        const sourceContext = await buildSourceContext({
          retrieval: detail,
          roleSeriesBytes,
        });

        if (gen !== this.#sessionGen || controller.signal.aborted) {
          throw new DOMException('PACS retrieval cancelled', 'AbortError');
        }

        const prevActive = this.#activeRetrieval;
        this.#activeRetrieval = {
          retrievalId: ret.retrievalId,
          transferId,
          sourceContext,
        };
        const node = this.#info?.dicom?.nodes?.find(n => n.id === sourceContext.nodeId);
        try {
          await this.#onRetrieved?.({ sourceContext, node, client, signal: controller.signal });
        } catch (hookErr) {
          if (gen === this.#sessionGen) {
            this.#activeRetrieval = prevActive;
          }
          throw hookErr;
        }
        if (gen !== this.#sessionGen || controller.signal.aborted) {
          if (gen === this.#sessionGen) {
            this.#activeRetrieval = null;
            this.#onDiscarded?.();
          }
          throw new DOMException('PACS retrieval cancelled', 'AbortError');
        }
        committed = true;

        // Only discard the superseded retrieval AFTER the replacement commits, and never while
        // a delivery referencing it is active, retryable, paused, or unknown.
        if (prevRetrievalId && prevRetrievalId !== ret.retrievalId && !keepPrevRetrieval) {
          try {
            await client.dicomDeleteRetrieval(prevRetrievalId);
          } catch {
            // Best-effort cleanup of superseded retrieval.
          }
        }
        if (gen !== this.#sessionGen || controller.signal.aborted) return;

        this.#capabilityNote.hidden = false;
        this.#capabilityNote.className = 'nd-message success';
        this.#capabilityNote.textContent = `Loaded ${inputs.length} validated series from ${sourceContext.nodeId}.`;
        this.#onStatus?.('PACS study loaded and validated.');
        this.#onProgress?.(1);
        this.#onLog?.(`PACS: validated SourceContext for retrieval ${ret.retrievalId}`);
      } catch (error) {
        // Clean up any uncommitted staged retrieval on validation failure or cancellation.
        if (stagedRetrievalId && !committed && client) {
          try {
            await client.dicomDeleteRetrieval(stagedRetrievalId);
          } catch {
            // Best-effort cleanup.
          }
        }
        if (gen === this.#sessionGen) {
          const msg = error?.name === 'AbortError' ? 'PACS retrieval cancelled.' : `PACS retrieval failed: ${error.message}`;
          this.#capabilityNote.hidden = false;
          this.#capabilityNote.className = 'nd-message error';
          this.#capabilityNote.textContent = msg;
          this.#onStatus?.(msg);
          this.#onLog?.(`PACS: ${msg}`);
        }
      } finally {
        if (gen === this.#sessionGen) {
          this.#onCancelHandler?.(null);
          if (!committed) this.#onProgress?.(0);
          this.#setBusy(false, null);
          this.#sync();
        }
      }
    }

    async #onDiscardRetrieval() {
      if (!this.#activeRetrieval || !this.archiveEnabled || this.#busy) return;
      const rid = this.#activeRetrieval.retrievalId;
      const hasLinkedDelivery = Boolean(
        this.#activeDelivery
        && this.#activeDelivery.state !== 'accepted'
        && (!this.#activeDelivery.retrievalId || this.#activeDelivery.retrievalId === rid),
      );
      if (hasLinkedDelivery) {
        const ask = this.ownerDocument.defaultView?.confirm;
        if (
          typeof ask === 'function'
          && !ask(
            'A PACS delivery referencing this staged study is in progress or unresolved. Discarding removes its staged export records. Discard anyway?',
          )
        ) {
          return;
        }
      }
      const gen = this.#sessionGen;
      const client = this.#client;
      this.#setBusy(true, null);
      try {
        await client.dicomDeleteRetrieval(rid);
        if (gen !== this.#sessionGen) return;
        this.#activeRetrieval = null;
        if (this.#activeDelivery && (!this.#activeDelivery.retrievalId || this.#activeDelivery.retrievalId === rid)) {
          this.#activeDelivery = null;
          this.#renderDeliveryStatus(null);
        }
        this.#onDiscarded?.({ retrievalId: rid });
        this.#capabilityNote.hidden = false;
        this.#capabilityNote.className = 'nd-message info';
        this.#capabilityNote.textContent = 'Staged PACS retrieval discarded from gateway.';
        this.#onLog?.(`PACS: discarded retrieval ${rid}`);
      } catch (error) {
        if (gen === this.#sessionGen) {
          this.#capabilityNote.hidden = false;
          this.#capabilityNote.className = 'nd-message error';
          this.#capabilityNote.textContent = error.message;
        }
      } finally {
        if (gen === this.#sessionGen) {
          this.#setBusy(false, null);
          this.#sync();
        }
      }
    }

    #setBusy(busy, controller) {
      this.#busy = busy;
      this.#abortController = controller;
      this.#onBusyChange?.(busy);
      this.#sync();
    }

    #onConnectionChange = event => {
      const { client, info, ownerId } = event.detail || {};
      this.#sessionGen += 1;
      this.#abortController?.abort();
      this.#abortController = null;
      this.#busy = false;
      this.#deliveryInFlight = false;
      this.#refreshError = null;
      this.#reviewDialog?.close?.();
      this.#onCancelHandler?.(null);
      this.#onProgress?.(0);
      this.#onBusyChange?.(false);
      this.#client = client || null;
      this.#info = info || null;
      this.#ownerId = client && info?.ownership === 'pairing' && typeof ownerId === 'string' && ownerId !== 'single-owner'
        ? ownerId
        : '';
      this.#lastSearch = null;
      this.#roleSelections.clear();
      this.#resultsBody?.replaceChildren();
      if (this.#resultsWrap) this.#resultsWrap.hidden = true;
      if (!this.archiveEnabled) {
        this.#activeRetrieval = null;
        this.#activeDelivery = null;
        this.#renderDeliveryStatus(null);
      }
      this.#populateNodes();
      this.#sync();
      this.#onCapabilityChange?.({
        enabled: this.archiveEnabled,
        client: this.#client,
        info: this.#info,
      });
    };

    #populateNodes() {
      if (!this.#nodeSelect) return;
      const doc = this.ownerDocument;
      this.#nodeSelect.replaceChildren();
      if (!this.archiveEnabled) return;
      for (const node of this.#info.dicom.nodes) {
        if (!node.operations?.includes('search') && !node.operations?.includes('retrieve')) continue;
        const opt = doc.createElement('option');
        opt.value = node.id;
        opt.textContent = `${node.id} (${node.profileRevision})`;
        this.#nodeSelect.append(opt);
      }
    }

    #invalidateSession() {
      const hasUnknownOutcome = Boolean(
        this.#activeDelivery
        && (this.#activeDelivery.state === 'unknown' || (this.#activeDelivery.snapshot?.counts?.unknown || 0) > 0),
      );
      const unresolved = (this.#hasActiveUnresolvedDelivery() || hasUnknownOutcome)
        ? { transferId: this.#activeDelivery?.transferId || null }
        : null;
      this.#refreshError = null;
      if (unresolved) {
        this.#unresolvedAfterInvalidation = unresolved;
        this.#writeUnresolvedMarker(unresolved);
      }
      this.#connection?.invalidateSession?.('This pairing is no longer valid. Enter the pairing code to connect again.');
      if (unresolved) {
        const ref = unresolved.transferId ? ` (${unresolved.transferId})` : '';
        this.#onLog?.(`PACS: pairing invalidated while delivery${ref} was unresolved; operator must check archive before resending.`);
      }
    }

    async refreshCapabilities() {
      if (!this.#client || this.#busy) return this.archiveEnabled;
      const gen = this.#sessionGen;
      const client = this.#client;
      const controller = new AbortController();
      this.#refreshError = null;
      this.#setBusy(true, controller);
      try {
        const nextInfo = await client.info({ signal: controller.signal });
        if (gen !== this.#sessionGen || controller.signal.aborted) return false;
        if (!Array.isArray(nextInfo?.tools)) {
          this.#invalidateSession();
          return false;
        }
        this.#info = nextInfo;
        this.#populateNodes();
        this.#onCapabilityChange?.({
          enabled: this.archiveEnabled,
          client: this.#client,
          info: this.#info,
        });
        return this.archiveEnabled;
      } catch (error) {
        if (gen === this.#sessionGen) {
          if (error?.status === 401) {
            this.#invalidateSession();
            return false;
          }
          this.#refreshError = `Could not refresh permissions: ${error?.message || 'request failed'}`;
        }
        return false;
      } finally {
        if (gen === this.#sessionGen) {
          this.#setBusy(false, null);
          this.#sync();
        }
      }
    }

    #sync() {
      if (!this.#workspace) return;
      const enabled = this.archiveEnabled;
      const usable = this.#hasUsableArchiveNode();
      const connected = Boolean(this.#client);
      const showOwner = Boolean(connected && this.#ownerId && this.#info?.ownership === 'pairing');
      const missingLegacyOwner = Boolean(connected && this.#info?.ownership === 'pairing' && !this.#ownerId);
      if (this.#ownerField) {
        this.#ownerField.hidden = !showOwner;
        this.#ownerCode.textContent = showOwner ? this.#ownerId : '';
      }
      this.#workspace.hidden = !enabled;
      this.#refreshPermsBtn.hidden = !connected;
      this.#refreshPermsBtn.disabled = this.disabled || this.#busy;
      this.#setupBtn.hidden = usable;
      this.#setupBtn.disabled = this.disabled;
      if (!connected) {
        this.#refreshError = null;
        this.#capabilityNote.hidden = true;
        delete this.#capabilityNote.dataset.kind;
      } else if (this.#refreshError) {
        this.#capabilityNote.hidden = false;
        this.#capabilityNote.dataset.kind = 'error';
        this.#capabilityNote.className = 'nd-message error';
        this.#capabilityNote.textContent = this.#refreshError;
      } else if (missingLegacyOwner) {
        this.#capabilityNote.hidden = false;
        this.#capabilityNote.dataset.kind = 'disabled';
        this.#capabilityNote.className = 'nd-message info';
        this.#capabilityNote.textContent = 'No Owner ID for this older session. Disconnect and pair again (needs a new grant).';
      } else if (!usable) {
        this.#capabilityNote.hidden = false;
        this.#capabilityNote.dataset.kind = 'disabled';
        this.#capabilityNote.className = 'nd-message info';
        if (this.#info?.ownership && this.#info.ownership !== 'pairing') {
          this.#capabilityNote.textContent = 'Archive access needs pairing mode, not single-owner mode.';
        } else if (enabled) {
          this.#capabilityNote.textContent = 'Grant both search and retrieve on a PACS node, then refresh.';
        } else {
          this.#capabilityNote.textContent = 'No archive permission yet. Grant access for this pairing, then refresh.';
        }
      } else if (this.#capabilityNote.dataset.kind === 'disabled' || this.#capabilityNote.dataset.kind === 'error') {
        this.#capabilityNote.hidden = true;
        delete this.#capabilityNote.dataset.kind;
      }
      if (this.#unresolvedWarning) {
        if (this.#unresolvedAfterInvalidation) {
          const ref = this.#unresolvedAfterInvalidation.transferId
            ? ` (${this.#unresolvedAfterInvalidation.transferId})`
            : '';
          this.#unresolvedWarning.hidden = false;
          this.#unresolvedWarning.textContent = `Earlier PACS delivery${ref} has an unknown result because the pairing ended. The archive may already hold part of the series; have the operator check it before sending again.`;
        } else {
          this.#unresolvedWarning.hidden = true;
          this.#unresolvedWarning.textContent = '';
        }
      }
      const lock = this.disabled || this.#busy || !enabled;
      this.#nodeSelect.disabled = lock || !this.#nodeSelect.options.length;
      this.#patientIdInput.disabled = lock;
      this.#patientNameInput.disabled = lock;
      this.#accessionInput.disabled = lock;
      this.#studyDateInput.disabled = lock;
      this.#modalityInput.disabled = lock;
      this.#searchBtn.disabled = lock || !this.#nodeSelect.options.length;
      this.#loadBtn.disabled = lock || this.#roleSelections.size === 0;
      this.#discardBtn.hidden = !this.#activeRetrieval;
      this.#discardBtn.disabled = lock;
      const canRetryRb = this.#canRetryReadBack(this.#activeDelivery?.snapshot);
      const canRetry = Boolean(
        this.#activeDelivery
        && (
          (['partial', 'failed', 'cancelled'].includes(this.#activeDelivery.state)
            && (this.#activeDelivery.snapshot?.counts?.unknown || 0) === 0)
          || canRetryRb
        ),
      );
      this.#retryDeliveryBtn.textContent = canRetryRb ? 'Verify read-back' : 'Retry PACS delivery';
      this.#retryDeliveryBtn.hidden = !canRetry;
      this.#retryDeliveryBtn.disabled = lock;
      const canCheckStatus = Boolean(
        this.#activeDelivery
        && !this.#busy
        && (
          !TERMINAL_DELIVERY_STATES.has(this.#activeDelivery.state)
          || (this.#activeDelivery.transferId && this.#needsViewerConfirmation(this.#activeDelivery.snapshot))
        ),
      );
      this.#checkDeliveryBtn.hidden = !canCheckStatus;
      this.#checkDeliveryBtn.disabled = lock;
    }

    #initialize() {
      if (this.#connection) return;
      const doc = this.ownerDocument;
      const prefix = `nd-pacs-${++nextPanelId}`;

      this.#connection = createComputeConnection({
        id: `${prefix}-connection`,
        storageKey: this.#storageKey,
        autodetect: false,
        jobs: false,
        setupSteps: PACS_SETUP,
        createClient: this.#createClient || undefined,
        fetch: this.#fetch || undefined,
        beforeDisconnect: () => this.#confirmDisconnect(),
      }, doc);
      this.#connection.addEventListener('nd-compute-change', this.#onConnectionChange);

      this.#ownerField = doc.createElement('div');
      this.#ownerField.className = 'nd-field';
      this.#ownerField.hidden = true;
      const ownerLabel = doc.createElement('span');
      ownerLabel.className = 'nd-label';
      ownerLabel.textContent = 'Owner ID';
      const ownerCmd = renderCommand({ id: `${prefix}-owner-id`, command: '', label: 'owner ID' }, doc);
      this.#ownerCode = ownerCmd.code;
      const ownerHint = doc.createElement('p');
      ownerHint.className = 'nd-hint';
      ownerHint.textContent = 'Share this non-secret ID with the operator to grant or revoke access.';
      this.#ownerField.append(ownerLabel, ownerCmd.root, ownerHint);

      this.#capabilityNote = doc.createElement('p');
      this.#capabilityNote.className = 'nd-message info';
      this.#capabilityNote.hidden = true;

      this.#unresolvedWarning = doc.createElement('div');
      this.#unresolvedWarning.setAttribute('role', 'alert');
      this.#unresolvedWarning.className = 'nd-message warning';
      this.#unresolvedWarning.dataset.pacsUnresolvedWarning = 'true';
      this.#unresolvedWarning.hidden = true;

      this.#refreshPermsBtn = doc.createElement('button');
      this.#refreshPermsBtn.type = 'button';
      this.#refreshPermsBtn.className = 'nd-btn nd-btn-secondary';
      this.#refreshPermsBtn.textContent = 'Refresh permissions';
      this.#refreshPermsBtn.hidden = true;
      this.#refreshPermsBtn.addEventListener('click', () => void this.refreshCapabilities());

      this.#setupBtn = doc.createElement('button');
      this.#setupBtn.type = 'button';
      this.#setupBtn.className = 'nd-btn nd-btn-secondary nd-btn-sm';
      this.#setupBtn.textContent = PACS_SETUP;
      this.#setupBtn.addEventListener('click', () => {
        this.#setupBtn.focus({ preventScroll: true });
        const unhandled = this.ownerDocument.dispatchEvent(new window.CustomEvent('nd-open-standalone', {
          cancelable: true,
          detail: { section: 'standalone-pacs', trigger: this.#setupBtn },
        }));
        if (unhandled) {
          this.ownerDocument.querySelector('[data-neurodesk-shell-control="standalone"]')?.click();
        }
      });

      this.#workspace = doc.createElement('div');
      this.#workspace.className = 'nd-pacs-workspace';
      this.#workspace.hidden = true;

      const makeField = (label, el) => {
        const wrap = doc.createElement('div');
        wrap.className = 'nd-field';
        const lab = doc.createElement('label');
        lab.htmlFor = el.id;
        lab.textContent = label;
        wrap.append(lab, el);
        return wrap;
      };

      this.#nodeSelect = doc.createElement('select');
      this.#nodeSelect.id = `${prefix}-node`;

      const makeInput = (suffix, placeholder) => {
        const inp = doc.createElement('input');
        inp.type = 'text';
        inp.id = `${prefix}-${suffix}`;
        inp.placeholder = placeholder;
        inp.autocomplete = 'off';
        return inp;
      };

      this.#patientIdInput = makeInput('patient-id', 'e.g. PAT001');
      this.#patientNameInput = makeInput('patient-name', 'e.g. DOE*');
      this.#accessionInput = makeInput('accession', 'Accession');
      this.#studyDateInput = makeInput('study-date', 'YYYYMMDD');
      this.#modalityInput = makeInput('modality', 'MR');

      this.#searchBtn = doc.createElement('button');
      this.#searchBtn.type = 'button';
      this.#searchBtn.className = 'nd-btn nd-btn-secondary';
      this.#searchBtn.textContent = 'Search PACS';
      this.#searchBtn.addEventListener('click', () => void this.#onSearch());

      this.#resultsWrap = doc.createElement('div');
      this.#resultsWrap.className = 'nd-table-scroll';
      this.#resultsWrap.hidden = true;
      const table = doc.createElement('table');
      table.className = 'nd-data-table';
      const thead = doc.createElement('thead');
      const hr = doc.createElement('tr');
      for (const title of ['Study', 'Series', 'Role']) {
        const th = doc.createElement('th');
        th.textContent = title;
        hr.append(th);
      }
      thead.append(hr);
      this.#resultsBody = doc.createElement('tbody');
      table.append(thead, this.#resultsBody);
      this.#resultsWrap.append(table);

      this.#loadBtn = doc.createElement('button');
      this.#loadBtn.type = 'button';
      this.#loadBtn.className = 'nd-btn nd-btn-secondary';
      this.#loadBtn.textContent = 'Load from PACS';
      this.#loadBtn.addEventListener('click', () => void this.#onLoadSelected());

      this.#discardBtn = doc.createElement('button');
      this.#discardBtn.type = 'button';
      this.#discardBtn.className = 'nd-btn nd-btn-secondary';
      this.#discardBtn.textContent = 'Discard staged copy';
      this.#discardBtn.hidden = true;
      this.#discardBtn.addEventListener('click', () => void this.#onDiscardRetrieval());

      const actionRow = doc.createElement('div');
      actionRow.className = 'nd-row';
      actionRow.append(this.#loadBtn, this.#discardBtn);

      this.#deliveryStatus = doc.createElement('p');
      this.#deliveryStatus.className = 'nd-message info';
      this.#deliveryStatus.hidden = true;

      this.#retryDeliveryBtn = doc.createElement('button');
      this.#retryDeliveryBtn.type = 'button';
      this.#retryDeliveryBtn.className = 'nd-btn nd-btn-secondary';
      this.#retryDeliveryBtn.textContent = 'Retry PACS delivery';
      this.#retryDeliveryBtn.hidden = true;
      this.#retryDeliveryBtn.addEventListener('click', () => void this.#retryDelivery());

      this.#checkDeliveryBtn = doc.createElement('button');
      this.#checkDeliveryBtn.type = 'button';
      this.#checkDeliveryBtn.className = 'nd-btn nd-btn-secondary';
      this.#checkDeliveryBtn.textContent = 'Check delivery status';
      this.#checkDeliveryBtn.hidden = true;
      this.#checkDeliveryBtn.addEventListener('click', () => void this.#checkDeliveryStatus());

      const deliveryActions = doc.createElement('div');
      deliveryActions.className = 'nd-row';
      deliveryActions.append(this.#retryDeliveryBtn, this.#checkDeliveryBtn);

      const filterRow1 = doc.createElement('div');
      filterRow1.className = 'nd-row';
      filterRow1.append(
        makeField('Patient ID', this.#patientIdInput),
        makeField('Patient name', this.#patientNameInput),
      );
      const filterRow2 = doc.createElement('div');
      filterRow2.className = 'nd-row';
      filterRow2.append(
        makeField('Accession', this.#accessionInput),
        makeField('Study date', this.#studyDateInput),
        makeField('Modality', this.#modalityInput),
      );

      this.#workspace.append(
        makeField('PACS node', this.#nodeSelect),
        filterRow1,
        filterRow2,
        this.#searchBtn,
        this.#resultsWrap,
        actionRow,
        this.#deliveryStatus,
        deliveryActions,
      );

      this.append(this.#connection, this.#ownerField, this.#capabilityNote, this.#unresolvedWarning, this.#refreshPermsBtn, this.#setupBtn, this.#workspace);
    }
  }, view);
}

export function createPacsPanel(config = {}, doc = globalThis.document) {
  definePacsPanel(doc.defaultView);
  const element = doc.createElement('nd-pacs-panel');
  if (config.id) element.id = config.id;
  element.configure(config);
  if (config.disabled) element.disabled = true;
  return element;
}
