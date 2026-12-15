// Non-destructive editing history, Undo/Redo stack, machine-readable JSON provenance,
// and deterministic replay engine.
//
// Invariant: applying a serialized history JSON to the original source tractogram
// reproduces the exact final review states and explicit user transform bit-for-bit.

import { APP, BUNDLE_PALETTE, REVIEW_STATE_FROM_NAME, REVIEW_STATE_NAME } from "../config.js";
import { clone4, identity4 } from "../coordinates/affine.js";
import { createBundle, setTractogramTransform } from "../tractogram/model.js";

export class EditHistory {
  constructor({ sourceId = "", sourceName = "", sourceFormat = "", sourceSha256 = "", streamlineCount = 0 } = {}) {
    this.sourceId = sourceId;
    this.sourceName = sourceName;
    this.sourceFormat = sourceFormat;
    this.sourceSha256 = sourceSha256;
    this.streamlineCount = streamlineCount;
    this.operations = [];
    this.cursor = 0; // Active applied count: operations[0..cursor-1] are applied.
    this.nextSeq = 1;
  }

  get canUndo() {
    return this.cursor > 0;
  }

  get canRedo() {
    return this.cursor < this.operations.length;
  }

  get appliedOperations() {
    return this.operations.slice(0, this.cursor);
  }

  /**
   * Apply a classification change to `streamlineIds` and record a reversible provenance entry.
   * Returns the created operation, or null if no streamline changed state.
   */
  applyClassification(
    tractogram,
    streamlineIds,
    newState,
    {
      operation = "classify",
      bundleId = null,
      selectionMode = null,
      spatialParams = null,
      filterThresholds = null,
      roiIds = null,
      note = "",
    } = {},
  ) {
    const states = tractogram.reviewState;
    const affected = [];
    const prevStates = [];
    for (let i = 0; i < streamlineIds.length; i += 1) {
      const id = streamlineIds[i];
      if (id < 0 || id >= tractogram.streamlineCount) continue;
      if (states[id] === newState) continue;
      affected.push(id);
      prevStates.push(states[id]);
      states[id] = newState;
    }
    if (affected.length === 0) return null;

    const record = {
      seq: this.nextSeq++,
      timestamp: new Date().toISOString(),
      appVersion: APP.version,
      kind: "classification",
      operation,
      sourceId: this.sourceId || tractogram.id,
      sourceSha256: this.sourceSha256 || tractogram.sha256,
      bundleId: bundleId ?? tractogram.activeBundleId,
      affectedIds: affected,
      previousStates: prevStates.map((s) => REVIEW_STATE_NAME[s] ?? "unreviewed"),
      newState: REVIEW_STATE_NAME[newState] ?? "unreviewed",
      selectionMode,
      spatialParams,
      filterThresholds,
      roiIds,
      note,
    };

    // Discard any undone future branch when a new edit is committed.
    this.operations = this.operations.slice(0, this.cursor);
    this.operations.push(record);
    this.cursor = this.operations.length;
    return record;
  }

  /**
   * Record a non-destructive explicit coordinate transform (e.g. LPS->RAS or translation).
   */
  applyTransform(tractogram, newAffine4, { note = "", description = "explicit-transform" } = {}) {
    const previousTransform = clone4(tractogram.userTransform);
    const nextTransform = clone4(newAffine4);
    setTractogramTransform(tractogram, nextTransform);

    const record = {
      seq: this.nextSeq++,
      timestamp: new Date().toISOString(),
      appVersion: APP.version,
      kind: "transform",
      operation: description,
      sourceId: this.sourceId || tractogram.id,
      sourceSha256: this.sourceSha256 || tractogram.sha256,
      bundleId: null,
      affectedIds: [],
      previousTransform,
      newTransform: nextTransform,
      note,
    };
    this.operations = this.operations.slice(0, this.cursor);
    this.operations.push(record);
    this.cursor = this.operations.length;
    return record;
  }

  undo(tractogram) {
    if (!this.canUndo) return null;
    this.cursor -= 1;
    const op = this.operations[this.cursor];
    if (op.kind === "classification") {
      for (let i = 0; i < op.affectedIds.length; i += 1) {
        const id = op.affectedIds[i];
        tractogram.reviewState[id] = REVIEW_STATE_FROM_NAME[op.previousStates[i]] ?? 0;
      }
    } else if (op.kind === "transform") {
      setTractogramTransform(tractogram, op.previousTransform ?? identity4());
    }
    return op;
  }

  redo(tractogram) {
    if (!this.canRedo) return null;
    const op = this.operations[this.cursor];
    if (op.kind === "classification") {
      const target = REVIEW_STATE_FROM_NAME[op.newState] ?? 0;
      for (let i = 0; i < op.affectedIds.length; i += 1) {
        tractogram.reviewState[op.affectedIds[i]] = target;
      }
    } else if (op.kind === "transform") {
      setTractogramTransform(tractogram, op.newTransform ?? identity4());
    }
    this.cursor += 1;
    return op;
  }

  toJSON(tractogram = null) {
    const bundles = tractogram
      ? tractogram.bundles.map((b) => ({
          id: b.id,
          name: b.name,
          color: b.color,
          visible: Boolean(b.visible),
          isPrimary: b.isPrimary,
          sourceGroup: b.sourceGroup ?? null,
          isSyntheticUnassigned: Boolean(b.isSyntheticUnassigned),
          streamlineIds: Array.from(b.indices),
        }))
      : [];

    return {
      schemaVersion: APP.historySchemaVersion,
      app: APP.id,
      appVersion: APP.version,
      coordinateSystem: APP.coordinateSystem,
      exportedAt: new Date().toISOString(),
      source: {
        id: this.sourceId || tractogram?.id || "",
        name: this.sourceName || tractogram?.name || "",
        format: this.sourceFormat || tractogram?.format || "",
        sha256: this.sourceSha256 || tractogram?.sha256 || "",
        streamlineCount: tractogram?.streamlineCount ?? this.streamlineCount,
      },
      operations: this.appliedOperations,
      bundles,
    };
  }
}

function isValidTransform4(m) {
  if (!Array.isArray(m) || m.length !== 4) return false;
  for (let r = 0; r < 4; r += 1) {
    if (!Array.isArray(m[r]) || m[r].length !== 4) return false;
    for (let c = 0; c < 4; c += 1) {
      if (!Number.isFinite(m[r][c])) return false;
    }
  }
  return true;
}

function sanitizeBundleColor(color, fallback) {
  if (!Array.isArray(color) || color.length < 3) return fallback;
  const r = Number(color[0]);
  const g = Number(color[1]);
  const b = Number(color[2]);
  const a = color.length >= 4 ? Number(color[3]) : 255;
  if (
    !Number.isFinite(r) || r < 0 || r > 255 ||
    !Number.isFinite(g) || g < 0 || g > 255 ||
    !Number.isFinite(b) || b < 0 || b > 255 ||
    !Number.isFinite(a) || a < 0 || a > 255
  ) {
    return fallback;
  }
  return [Math.round(r), Math.round(g), Math.round(b), Math.round(a)];
}

/**
 * Deterministically replay a saved TractStudio history JSON onto a source tractogram.
 * Verifies schema version, SHA-256 checksum, and every operation transactionally so a
 * malformed history never partially overwrites the live tractogram.
 */
export function replayEditHistory(tractogram, historyObj, { verifyChecksum = true } = {}) {
  if (!historyObj || typeof historyObj !== "object") {
    throw new Error("Invalid editing history JSON.");
  }
  if (!String(historyObj.schemaVersion || "").startsWith("tractstudio-history/")) {
    throw new Error(`Unsupported editing history schemaVersion: ${historyObj.schemaVersion}`);
  }
  if (
    verifyChecksum &&
    historyObj.source?.sha256 &&
    tractogram.sha256 &&
    historyObj.source.sha256 !== tractogram.sha256
  ) {
    throw new Error(
      `Source tractogram SHA-256 mismatch: history expects ${historyObj.source.sha256.slice(0, 12)}…, loaded file is ${tractogram.sha256.slice(0, 12)}….`,
    );
  }
  if (
    Number.isInteger(historyObj.source?.streamlineCount) &&
    historyObj.source.streamlineCount !== tractogram.streamlineCount
  ) {
    throw new Error(
      `Streamline count mismatch: history expects ${historyObj.source.streamlineCount}, loaded tractogram has ${tractogram.streamlineCount}.`,
    );
  }

  // Stage all mutations on a lightweight candidate before committing to `tractogram`.
  const candidate = {
    id: tractogram.id,
    sha256: tractogram.sha256,
    streamlineCount: tractogram.streamlineCount,
    activeBundleId: tractogram.activeBundleId,
    reviewState: new Uint8Array(tractogram.streamlineCount),
    userTransform: identity4(),
    sourceVertices: tractogram.sourceVertices,
    vertices: new Float32Array(tractogram.sourceVertices),
    offsets: tractogram.offsets,
    bounds: tractogram.bounds,
    streamlineBounds: tractogram.streamlineBounds,
  };

  const history = new EditHistory({
    sourceId: tractogram.id,
    sourceName: tractogram.name,
    sourceFormat: tractogram.format,
    sourceSha256: tractogram.sha256,
    streamlineCount: tractogram.streamlineCount,
  });

  const ops = Array.isArray(historyObj.operations) ? historyObj.operations : [];
  for (const op of ops) {
    if (!op || typeof op !== "object") {
      throw new Error("Invalid operation entry in editing history.");
    }
    if (op.kind === "transform") {
      if (!isValidTransform4(op.newTransform)) {
        throw new Error(`Invalid transform matrix in history sequence ${op.seq}.`);
      }
      history.applyTransform(candidate, op.newTransform, {
        description: op.operation || "explicit-transform",
        note: op.note || "",
      });
    } else if (op.kind === "classification") {
      if (!Array.isArray(op.affectedIds)) {
        throw new Error(`Missing affectedIds in history sequence ${op.seq}.`);
      }
      const stateName = typeof op.newState === "string" ? op.newState : "";
      if (!Object.hasOwn(REVIEW_STATE_FROM_NAME, stateName)) {
        throw new Error(`Unknown review state '${op.newState}' in history sequence ${op.seq}.`);
      }
      const targetState = REVIEW_STATE_FROM_NAME[stateName];
      history.applyClassification(candidate, op.affectedIds, targetState, {
        operation: op.operation || "classify",
        bundleId: op.bundleId ?? null,
        selectionMode: op.selectionMode ?? null,
        spatialParams: op.spatialParams ?? null,
        filterThresholds: op.filterThresholds ?? null,
        roiIds: op.roiIds ?? null,
        note: op.note || "",
      });
    } else {
      throw new Error(`Unsupported history operation kind '${op.kind}' in sequence ${op.seq}.`);
    }
  }

  // Stage saved bundles (preserving valid unique IDs and validated RGBA colours).
  let restoredBundles = null;
  if (Array.isArray(historyObj.bundles) && historyObj.bundles.length > 0) {
    const usedIds = new Set();
    const staged = [];
    for (let i = 0; i < historyObj.bundles.length; i += 1) {
      const b = historyObj.bundles[i];
      if (!b || !Array.isArray(b.streamlineIds)) continue;
      const validIds = b.streamlineIds.filter(
        (id) => Number.isInteger(id) && id >= 0 && id < tractogram.streamlineCount,
      );
      const fallbackColor = BUNDLE_PALETTE[i % BUNDLE_PALETTE.length];
      const color = sanitizeBundleColor(b.color, fallbackColor);
      let preservedId = null;
      if (typeof b.id === "string" && b.id.trim() && !usedIds.has(b.id.trim())) {
        preservedId = b.id.trim();
        usedIds.add(preservedId);
      }
      staged.push(
        createBundle({
          id: preservedId,
          tractogramId: tractogram.id,
          name: b.name || `Bundle_${i + 1}`,
          indices: Uint32Array.from(validIds),
          color,
          visible: b.visible !== false,
          isPrimary: Boolean(b.isPrimary),
          sourceGroup: b.sourceGroup ?? null,
          isSyntheticUnassigned: Boolean(b.isSyntheticUnassigned),
        }),
      );
    }
    if (staged.length > 0) restoredBundles = staged;
  }

  // Commit staged state atomically to the live tractogram.
  tractogram.reviewState.set(candidate.reviewState);
  setTractogramTransform(tractogram, candidate.userTransform);
  if (restoredBundles) {
    tractogram.bundles = restoredBundles;
    tractogram.activeBundleId = restoredBundles[0].id;
  }

  return history;
}
