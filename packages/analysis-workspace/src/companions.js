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
  getRunButton = () => inputSection?.ownerDocument?.getElementById?.("runButton") ?? null,
  reportInputFiles = defaultReportInputFiles,
  clearCompanionsOnPrimaryClear = false,
  syncUndoEmptyChange = false,
  onPrimaryClear = null,
  onPrimaryLoaded = null,
  onBeforePrimaryReplace = null,
  onAfterUpdate = null,
  compareFiles = filesHaveSameBytes,
}) {
  const primaryRole = roles.find((r) => r.isPrimary) ?? null;
  const trackedFiles = new Map();
  const slotVersion = new Map();
  let verifiedPrimaryFiles = [];
  let pendingCandidateSnapshots = null;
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
  let validationToken = 0;
  let validationDeferred = null;

  const beginValidation = (token) => {
    validationToken = token;
    if (!validationDeferred) {
      let resolve;
      const promise = new Promise((r) => {
        resolve = r;
      });
      validationDeferred = { promise, resolve };
    }
    if (inputSection?.dataset) inputSection.dataset.companionValidationPending = "1";
    if (inputSection) inputSection.__ndCompanionValidationPromise = validationDeferred.promise;
    const btn = getRunButton?.();
    if (btn) btn.disabled = true;
  };

  const finishValidation = (token) => {
    if (token !== undefined && token !== validationToken) return;
    if (validationToken === 0 && !validationDeferred) return;
    validationToken = 0;
    if (inputSection?.dataset) delete inputSection.dataset.companionValidationPending;
    if (inputSection) delete inputSection.__ndCompanionValidationPromise;
    const deferred = validationDeferred;
    validationDeferred = null;
    deferred?.resolve();
    if (inputSection && typeof inputSection.dispatchEvent === "function") {
      inputSection.dispatchEvent(new CustomEvent("nd-companion-validation-settled"));
    }
  };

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
      pendingCandidateSnapshots = null;
      finishValidation();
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
      if (primaryRole) {
        verifiedPrimaryFiles = [...(byRole.get(primaryRole.role) ?? [])];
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
        const prevPrimaryOnClear = isPrimary
          ? verifiedPrimaryFiles.length > 0
            ? verifiedPrimaryFiles
            : trackedFiles.get(input) ?? []
          : [];
        const prevTrackedPrimaryOnClear = isPrimary ? trackedFiles.get(input) ?? [] : [];
        trackedFiles.set(input, []);
        bumpVersion(input);
        if (autoClearing) return;
        reportInputFiles(input, [], { cancelPending: true });
        if (!isPrimary) {
          pendingCandidateSnapshots?.delete(input);
          return;
        }
        primaryReplaceSeq += 1;
        verifiedPrimaryFiles = [];
        finishValidation();
        onPrimaryClear?.();
        if (clearCompanionsOnPrimaryClear) {
          pendingCandidateSnapshots = null;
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
        } else if (prevPrimaryOnClear.length > 0) {
          // Preserve ownership of remaining companions so loading a different primary later
          // still clears them (with Undo) while loading a new companion after Clear works normally.
          const preserved = new Map(pendingCandidateSnapshots ?? []);
          for (const other of roles) {
            if (!other.isPrimary && other.filesInfo && !other.filesInfo.hidden && other.clearBtn) {
              const curFiles = trackedFiles.get(other.input) ?? [];
              const curVersion = slotVersion.get(other.input) ?? 0;
              const existing = preserved.get(other.input);
              if (!existing) {
                preserved.set(other.input, {
                  other,
                  files: curFiles,
                  version: curVersion,
                  ownerPrimary: prevPrimaryOnClear,
                });
              } else if (existing.version !== curVersion || !sameFileRefs(existing.files, curFiles)) {
                preserved.set(other.input, {
                  other,
                  files: curFiles,
                  version: curVersion,
                  ownerPrimary: prevTrackedPrimaryOnClear.length > 0 ? prevTrackedPrimaryOnClear : prevPrimaryOnClear,
                });
              }
            }
          }
          pendingCandidateSnapshots = preserved.size > 0 ? preserved : null;
        } else {
          pendingCandidateSnapshots = null;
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
          const baselinePrimaryFiles =
            verifiedPrimaryFiles.length > 0 ? verifiedPrimaryFiles : prevPrimaryFiles;
          const hadPendingReplacement = pendingCandidateSnapshots !== null;
          const hasOwnedPendingCompanions = Boolean(
            pendingCandidateSnapshots && pendingCandidateSnapshots.size > 0
          );
          const effectiveReplacedPrimary =
            replacedPrimary || (hadPendingReplacement && baselinePrimaryFiles.length > 0);
          const shouldValidateCompanions = effectiveReplacedPrimary || hasOwnedPendingCompanions;
          if (effectiveReplacedPrimary) {
            onBeforePrimaryReplace?.({ primary, prevPrimaryFiles, wasSlotDrop });
          }
          const mergedSnapshots = new Map(pendingCandidateSnapshots ?? []);
          if (replacedPrimary) {
            for (const other of roles) {
              if (!touched.has(other.field) && hadBefore.has(other.field) && other.clearBtn) {
                const curFiles = prevFiles.get(other.input) ?? [];
                const curVersion = prevVersions.get(other.input) ?? 0;
                const existing = mergedSnapshots.get(other.input);
                if (!existing) {
                  mergedSnapshots.set(other.input, {
                    other,
                    files: curFiles,
                    version: curVersion,
                    ownerPrimary:
                      hadPendingReplacement && prevPrimaryFiles.length > 0
                        ? prevPrimaryFiles
                        : baselinePrimaryFiles,
                  });
                } else if (existing.version !== curVersion || !sameFileRefs(existing.files, curFiles)) {
                  // Companion changed while an earlier primary replacement was pending;
                  // it belongs to prevPrimaryFiles rather than the older baselinePrimaryFiles.
                  mergedSnapshots.set(other.input, {
                    other,
                    files: curFiles,
                    version: curVersion,
                    ownerPrimary: prevPrimaryFiles.length > 0 ? prevPrimaryFiles : baselinePrimaryFiles,
                  });
                }
              }
            }
          }
          if (shouldValidateCompanions) {
            pendingCandidateSnapshots = mergedSnapshots;
          }
          const candidateSnapshots = [...mergedSnapshots.values()];
          const primaryPending = pending.get(primary.field);
          const replaceToken = ++primaryReplaceSeq;
          if (shouldValidateCompanions) {
            beginValidation(replaceToken);
          }

          void (async () => {
            try {
              let newPrimaryFiles = null;
              let primaryRejected = false;
              try {
                newPrimaryFiles = await primaryPending;
              } catch {
                primaryRejected = true;
              }
              if (replaceToken !== primaryReplaceSeq) return;

              const hasNewPrimaryFiles =
                !primaryRejected && Array.isArray(newPrimaryFiles) && newPrimaryFiles.length > 0;
              let effectiveFiles = hasNewPrimaryFiles ? newPrimaryFiles : [];

              // If reading the new primary failed, or yielded no files while the old primary stays loaded,
              // keep companions only when the slot still holds the last verified primary.
              if (primaryRejected || (!hasNewPrimaryFiles && primary.filesInfo && !primary.filesInfo.hidden)) {
                const currentPrimary = trackedFiles.get(primary.input) ?? [];
                if (!effectiveReplacedPrimary || sameFileRefs(currentPrimary, baselinePrimaryFiles)) {
                  if (!hasOwnedPendingCompanions || effectiveReplacedPrimary) {
                    pendingCandidateSnapshots = null;
                  }
                  onAfterUpdate?.({
                    source: "primary",
                    replacedPrimary: effectiveReplacedPrimary,
                    samePrimary: true,
                  });
                  return;
                }
                // An earlier unverified primary was already in the slot before this read failed;
                // finish verifying that primary against the last verified baseline and run onPrimaryLoaded for it.
                effectiveFiles = currentPrimary;
              }

              const hasEffectiveFiles = Array.isArray(effectiveFiles) && effectiveFiles.length > 0;
              const matchesPrimary = async (refFiles) => {
                if (!hasEffectiveFiles || !Array.isArray(refFiles) || refFiles.length !== effectiveFiles.length) {
                  return false;
                }
                const sameNames = refFiles.every((f, i) => f?.name === effectiveFiles[i]?.name);
                if (!sameNames) return false;
                try {
                  return Boolean(await compareFiles(refFiles, effectiveFiles));
                } catch {
                  return false;
                }
              };

              let samePrimary = false;
              if (effectiveReplacedPrimary && hasEffectiveFiles) {
                samePrimary = await matchesPrimary(baselinePrimaryFiles);
                if (replaceToken !== primaryReplaceSeq) return;
              }

              if (shouldValidateCompanions && candidateSnapshots.length > 0) {
                const ownerMatchCache = new Map();
                if (effectiveReplacedPrimary) {
                  ownerMatchCache.set(baselinePrimaryFiles, samePrimary);
                }
                const staleSnapshots = [];
                for (const snap of candidateSnapshots) {
                  const ownerRef = snap.ownerPrimary ?? baselinePrimaryFiles;
                  let ownerMatches = ownerMatchCache.get(ownerRef);
                  if (ownerMatches === undefined) {
                    ownerMatches = await matchesPrimary(ownerRef);
                    if (replaceToken !== primaryReplaceSeq) return;
                    ownerMatchCache.set(ownerRef, ownerMatches);
                  }
                  if (!ownerMatches) staleSnapshots.push(snap);
                }

                const clearedRoles = [];
                autoClearing = true;
                try {
                  for (const { other, files: snapFiles, version: snapVersion } of staleSnapshots) {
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
                  const msg = hasEffectiveFiles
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
                    hasEffectiveFiles && effectiveFiles[0]?.name ? `Loaded ${effectiveFiles[0].name}` : null;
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
                    if (
                      typeof MutationObserver === "undefined" ||
                      typeof Node === "undefined" ||
                      !(statusEl instanceof Node)
                    ) {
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

              pendingCandidateSnapshots = null;
              verifiedPrimaryFiles = hasEffectiveFiles ? [...effectiveFiles] : [];

              if (hasEffectiveFiles) {
                await onPrimaryLoaded?.(effectiveFiles, {
                  replacedPrimary: effectiveReplacedPrimary,
                  samePrimary,
                });
                if (replaceToken !== primaryReplaceSeq) return;
              }
              onAfterUpdate?.({
                source: "primary",
                replacedPrimary: effectiveReplacedPrimary,
                samePrimary,
              });
            } finally {
              finishValidation(replaceToken);
            }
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
          if (slotVersion.get(entry.input) !== tokenVersion) return;
          if (Array.isArray(files) && files.length) {
            trackedFiles.set(entry.input, [...files]);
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
      if (primaryRole && input === primaryRole.input) {
        verifiedPrimaryFiles = [...files];
        pendingCandidateSnapshots = null;
      }
    },
    isValidationPending: () => validationToken !== 0,
    waitForValidation: () => validationDeferred?.promise ?? Promise.resolve(),
    dispose: () => {
      stopStatusObserver();
      finishValidation();
      inputSection.removeEventListener("nd-files", handleNdFiles);
    },
  };
}
