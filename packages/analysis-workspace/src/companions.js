async function sha256Hex(file) {
  if (!file || typeof file.arrayBuffer !== "function") return null;
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof subtle.digest !== "function") return null;
  const bytes = await file.arrayBuffer();
  const digest = new Uint8Array(await subtle.digest("SHA-256", bytes));
  let hex = "";
  for (let i = 0; i < digest.length; i += 1) {
    hex += digest[i].toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Returns true iff both file lists are non-empty, have the same length,
 * and every pair of files has identical byte size and SHA-256 digest.
 */
export async function filesHaveSameBytes(prevFiles, nextFiles) {
  if (!Array.isArray(prevFiles) || !Array.isArray(nextFiles)) return false;
  if (prevFiles.length === 0 || prevFiles.length !== nextFiles.length) return false;
  for (let i = 0; i < prevFiles.length; i += 1) {
    const a = prevFiles[i];
    const b = nextFiles[i];
    if (!a || !b) return false;
    if (typeof a.size !== "number" || typeof b.size !== "number" || a.size !== b.size) {
      return false;
    }
  }
  for (let i = 0; i < prevFiles.length; i += 1) {
    const [ha, hb] = await Promise.all([sha256Hex(prevFiles[i]), sha256Hex(nextFiles[i])]);
    if (!ha || !hb || ha !== hb) return false;
  }
  return true;
}

function sameFileRefs(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function defaultReportInputFiles(input, files, extra = {}) {
  if (!input || typeof input.dispatchEvent !== "function") return;
  input.dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files, ...extra } }));
}

/**
 * Coordinates companion-slot clearing when an already-loaded primary volume is replaced manually.
 * - Keeps companions only when the new primary file list is byte-identical (size + SHA-256) to the previous one.
 * - Otherwise clears stale companions (including paired images) with { restoreWithUndo: true } and reports it in log & status.
 * - Race-safe: before clearing any slot after async primary reading, confirms the slot still holds the exact file
 *   and version snapshot it had when the primary replacement began; otherwise leaves it untouched.
 */
export function bindPrimaryCompanionGuard({
  roles,
  inputSection,
  exampleSelector = null,
  isExampleLoading = () => false,
  log = null,
  getStatusEl = () => null,
  reportInputFiles = defaultReportInputFiles,
  clearCompanionsOnPrimaryClear = false,
  syncUndoEmptyChange = false,
  onPrimaryClear = null,
  onPrimaryLoaded = null,
  onBeforePrimaryReplace = null,
  onAfterUpdate = null,
  compareFiles = filesHaveSameBytes,
}) {
  const trackedFiles = new Map();
  const slotVersion = new Map();
  const bumpVersion = (input) => {
    const next = (slotVersion.get(input) ?? 0) + 1;
    slotVersion.set(input, next);
    return next;
  };

  let batchPending = false;
  let touchedFields = new Set();
  let loadedBeforeBatch = new Set();
  let prevFilesBeforeBatch = new Map();
  let prevVersionsBeforeBatch = new Map();
  let pendingByField = new Map();
  let slotDropPending = false;
  let autoClearing = false;
  let primaryReplaceSeq = 0;
  let activeStatusObserver = null;
  let watchedClearedInputs = new Set();

  const stopStatusObserver = () => {
    if (activeStatusObserver) {
      activeStatusObserver.disconnect();
      activeStatusObserver = null;
    }
    watchedClearedInputs = new Set();
  };

  if (exampleSelector?.onLoad) {
    const baseOnLoad = exampleSelector.onLoad;
    exampleSelector.onLoad = async (example, helpers) => {
      let fetched = null;
      await baseOnLoad(example, {
        ...helpers,
        fetchFiles: async () => {
          fetched = await helpers.fetchFiles();
          return fetched;
        },
      });
      primaryReplaceSeq += 1;
      if (!Array.isArray(fetched)) {
        onAfterUpdate?.({ source: "example" });
        return;
      }
      const byRole = new Map();
      for (const entry of example.files || []) {
        const file = fetched.find((f) => f.name === entry.name);
        if (file) {
          const list = byRole.get(entry.role) ?? [];
          list.push(file);
          byRole.set(entry.role, list);
        }
      }
      for (const { role, input } of roles) {
        const group = byRole.get(role) ?? [];
        trackedFiles.set(input, group);
        bumpVersion(input);
        reportInputFiles(input, group);
      }
      onAfterUpdate?.({ source: "example" });
    };
  }

  for (const roleInfo of roles) {
    const { isPrimary, input, field, filesInfo, clearBtn } = roleInfo;
    if (isPrimary && field && typeof field.addEventListener === "function") {
      field.addEventListener(
        "drop",
        () => {
          slotDropPending = true;
        },
        true
      );
    }
    if (clearBtn && typeof clearBtn.addEventListener === "function") {
      clearBtn.addEventListener("click", () => {
        trackedFiles.set(input, []);
        bumpVersion(input);
        if (autoClearing) return;
        reportInputFiles(input, [], { cancelPending: true });
        if (isPrimary) {
          primaryReplaceSeq += 1;
          onPrimaryClear?.();
          if (clearCompanionsOnPrimaryClear) {
            autoClearing = true;
            try {
              for (const other of roles) {
                if (!other.isPrimary && other.filesInfo && !other.filesInfo.hidden && other.clearBtn) {
                  other.clearBtn.click();
                  trackedFiles.set(other.input, []);
                  bumpVersion(other.input);
                  reportInputFiles(other.input, [], { cancelPending: true });
                }
              }
            } finally {
              autoClearing = false;
            }
          }
        }
      });
    }
    if (syncUndoEmptyChange && field && input && clearBtn && typeof field.addEventListener === "function") {
      field.addEventListener(
        "change",
        (event) => {
          if (event.target !== input || event.isTrusted) return;
          if ((input.files?.length ?? 0) === 0 && filesInfo && !filesInfo.hidden) {
            autoClearing = true;
            try {
              clearBtn.click();
            } finally {
              autoClearing = false;
            }
          }
        },
        true
      );
    }
  }

  const handleNdFiles = (event) => {
    if (typeof HTMLInputElement !== "undefined" && event.target instanceof HTMLInputElement) return;
    if (event.target?.tagName === "INPUT") return;
    const field = event.target?.closest?.("nd-file-field") ?? event.target;
    if (!field) return;

    const entry = roles.find((r) => r.field === field);
    if (!entry) return;

    if (!batchPending) {
      batchPending = true;
      loadedBeforeBatch = new Set(roles.filter((r) => r.filesInfo && !r.filesInfo.hidden).map((r) => r.field));
      prevFilesBeforeBatch = new Map(roles.map((r) => [r.input, [...(trackedFiles.get(r.input) ?? [])]]));
      prevVersionsBeforeBatch = new Map(roles.map((r) => [r.input, slotVersion.get(r.input) ?? 0]));
      queueMicrotask(() => {
        const touched = touchedFields;
        const hadBefore = loadedBeforeBatch;
        const prevFiles = prevFilesBeforeBatch;
        const prevVersions = prevVersionsBeforeBatch;
        const pending = pendingByField;
        const wasSlotDrop = slotDropPending;
        touchedFields = new Set();
        loadedBeforeBatch = new Set();
        prevFilesBeforeBatch = new Map();
        prevVersionsBeforeBatch = new Map();
        pendingByField = new Map();
        slotDropPending = false;
        batchPending = false;

        const loadingExample = isExampleLoading();
        const primary = roles.find((r) => r.isPrimary);
        const touchedPrimary = Boolean(primary && touched.has(primary.field));
        const replacedPrimary = Boolean(primary && hadBefore.has(primary.field) && touchedPrimary);

        if (!loadingExample && touchedPrimary) {
          const prevPrimaryFiles = prevFiles.get(primary.input) ?? [];
          if (replacedPrimary) {
            onBeforePrimaryReplace?.({ primary, prevPrimaryFiles, wasSlotDrop });
          }
          const candidates = replacedPrimary
            ? roles.filter((r) => !touched.has(r.field) && hadBefore.has(r.field) && r.clearBtn)
            : [];
          const candidateSnapshots = candidates.map((other) => ({
            other,
            files: prevFiles.get(other.input) ?? [],
            version: prevVersions.get(other.input) ?? 0,
          }));
          const primaryPending = pending.get(primary.field);
          const replaceToken = ++primaryReplaceSeq;

          void (async () => {
            let newPrimaryFiles = null;
            let primaryRejected = false;
            try {
              newPrimaryFiles = await primaryPending;
            } catch {
              primaryRejected = true;
            }
            if (replaceToken !== primaryReplaceSeq) return;

            // If reading the new primary failed, or yielded no files while the old primary stays loaded,
            // leave existing companions intact.
            if (primaryRejected) {
              onAfterUpdate?.({ source: "primary", replacedPrimary, samePrimary: true });
              return;
            }
            const hasNewPrimaryFiles = Array.isArray(newPrimaryFiles) && newPrimaryFiles.length > 0;
            if (!hasNewPrimaryFiles && primary.filesInfo && !primary.filesInfo.hidden) {
              onAfterUpdate?.({ source: "primary", replacedPrimary, samePrimary: true });
              return;
            }

            let samePrimary = false;
            if (replacedPrimary && hasNewPrimaryFiles) {
              const sameNames =
                prevPrimaryFiles.length === newPrimaryFiles.length &&
                prevPrimaryFiles.every((f, i) => f?.name === newPrimaryFiles[i]?.name);
              samePrimary = sameNames && (await compareFiles(prevPrimaryFiles, newPrimaryFiles));
              if (replaceToken !== primaryReplaceSeq) return;
            }

            if (replacedPrimary && !samePrimary && candidateSnapshots.length > 0) {
              const clearedRoles = [];
              autoClearing = true;
              try {
                for (const { other, files: snapFiles, version: snapVersion } of candidateSnapshots) {
                  if ((slotVersion.get(other.input) ?? 0) !== snapVersion) continue;
                  const curFiles = trackedFiles.get(other.input) ?? [];
                  if (!sameFileRefs(curFiles, snapFiles)) continue;
                  // workspace.js's beforeExample reset may already have hidden other.filesInfo
                  // before primaryPending resolved; still report the clear with restoreWithUndo
                  // so pageDrop's Undo snapshot restores every example companion slot.
                  if (other.filesInfo && !other.filesInfo.hidden) {
                    other.clearBtn.click();
                  }
                  trackedFiles.set(other.input, []);
                  bumpVersion(other.input);
                  reportInputFiles(other.input, [], { restoreWithUndo: true });
                  clearedRoles.push(other);
                }
              } finally {
                autoClearing = false;
              }
              if (clearedRoles.length) {
                const clearedLabels = clearedRoles.map((r) => r.label);
                const msg = hasNewPrimaryFiles
                  ? `Cleared ${clearedLabels.join(", ")} (different file).`
                  : `Cleared ${clearedLabels.join(", ")}.`;
                log?.log?.(msg, "info");
                stopStatusObserver();
                const clearedSnapshots = clearedRoles.map((r) => ({
                  input: r.input,
                  version: slotVersion.get(r.input) ?? 0,
                  filesInfo: r.filesInfo,
                }));
                const expectedLoadedPrefix =
                  hasNewPrimaryFiles && newPrimaryFiles[0]?.name ? `Loaded ${newPrimaryFiles[0].name}` : null;
                const anyClearedRefilled = () =>
                  clearedSnapshots.some(
                    (c) => (slotVersion.get(c.input) ?? 0) !== c.version || (c.filesInfo && !c.filesInfo.hidden)
                  );
                const appendIfReady = () => {
                  if (replaceToken !== primaryReplaceSeq || anyClearedRefilled()) return true;
                  const statusEl = getStatusEl();
                  if (!statusEl) return true;
                  const text = statusEl.textContent ?? "";
                  if (!text || /^Reading\b/i.test(text)) return false;
                  if (/^Loaded\b/i.test(text) && expectedLoadedPrefix && !text.startsWith(expectedLoadedPrefix)) {
                    return true;
                  }
                  if (!text.includes(msg)) {
                    statusEl.textContent = `${text} · ${msg}`;
                  }
                  return /^Loaded\b/i.test(text);
                };
                setTimeout(() => {
                  if (appendIfReady()) return;
                  const statusEl = getStatusEl();
                  if (typeof MutationObserver === "undefined" || typeof Node === "undefined" || !(statusEl instanceof Node)) {
                    return;
                  }
                  watchedClearedInputs = new Set(clearedRoles.map((r) => r.input));
                  const obs = new MutationObserver(() => {
                    if (appendIfReady()) stopStatusObserver();
                  });
                  activeStatusObserver = obs;
                  obs.observe(statusEl, { childList: true, characterData: true, subtree: true });
                  setTimeout(() => {
                    if (activeStatusObserver === obs) stopStatusObserver();
                  }, 10000);
                }, 0);
              }
            }

            if (hasNewPrimaryFiles) {
              await onPrimaryLoaded?.(newPrimaryFiles, { replacedPrimary, samePrimary });
              if (replaceToken !== primaryReplaceSeq) return;
            }
            onAfterUpdate?.({ source: "primary", replacedPrimary, samePrimary });
          })();
        } else {
          onAfterUpdate?.({ source: "companion" });
        }
      });
    }

    touchedFields.add(field);
    bumpVersion(entry.input);
    if (watchedClearedInputs.has(entry.input)) {
      stopStatusObserver();
    }

    if (event.detail?.files && typeof event.detail.files.then === "function") {
      const filesPromise = event.detail.files;
      pendingByField.set(field, filesPromise);
      const tokenVersion = slotVersion.get(entry.input);
      filesPromise
        .then((files) => {
          if (Array.isArray(files) && files.length) {
            if (slotVersion.get(entry.input) === tokenVersion) {
              trackedFiles.set(entry.input, [...files]);
            }
            reportInputFiles(entry.input, files);
          }
        })
        .catch(() => {});
    }
  };

  inputSection.addEventListener("nd-files", handleNdFiles);

  return {
    getTrackedFiles: (input) => [...(trackedFiles.get(input) ?? [])],
    setTrackedFiles: (input, files) => {
      trackedFiles.set(input, [...files]);
      bumpVersion(input);
    },
    dispose: () => {
      stopStatusObserver();
      inputSection.removeEventListener("nd-files", handleNdFiles);
    },
  };
}
