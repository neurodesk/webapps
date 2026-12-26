import { bindPrimaryCompanionGuard } from "@neurodesk/analysis-workspace/companions";

export const DSC_ROLE_LABELS = {
  image: "DSC series",
  mask: "ROI mask",
  aifMask: "AIF mask",
};

export function wireDscCompanions({
  roles,
  inputSection,
  exampleSelector = null,
  isExampleLoading = () => false,
  log = null,
  getStatusEl = () => null,
  getRunButton = undefined,
  trSecEl = null,
  readHeaderTrSec = null,
  taskSection = null,
  statusContainer = null,
  captureParams = null,
  restoreParams = null,
  onPrimaryClear = null,
  onPrimaryLoaded = null,
  onAfterUpdate = null,
  compareFiles = undefined,
}) {
  let trUserEdited = false;
  let trEditGen = 0;
  let trReadGen = 0;
  let replaceEditGen = 0;
  let activeParamsSnapshot = captureParams ? captureParams() : null;
  let undoParamsSnapshot = null;
  let undoTrUserEdited = false;
  let pendingUndoRestore = null;

  const onTrUserInput = () => {
    trEditGen += 1;
    trUserEdited = (trSecEl?.value ?? "").trim() !== "";
    pendingUndoRestore = null;
  };
  if (trSecEl && typeof trSecEl.addEventListener === "function") {
    for (const evt of ["input", "change"]) {
      trSecEl.addEventListener(evt, onTrUserInput);
    }
  }

  const onTaskChanged = () => {
    if (captureParams) activeParamsSnapshot = captureParams();
  };
  if (taskSection && typeof taskSection.addEventListener === "function") {
    for (const evt of ["input", "change"]) {
      taskSection.addEventListener(evt, onTaskChanged);
    }
  }

  const onStatusClick = (event) => {
    const btn = event.target?.closest?.(".nd-status-undo");
    if (!btn || !undoParamsSnapshot) return;
    const snap = undoParamsSnapshot;
    const prevEdited = undoTrUserEdited;
    undoParamsSnapshot = null;
    trReadGen += 1;
    const token = { snap, prevEdited };
    pendingUndoRestore = token;
    setTimeout(() => {
      if (pendingUndoRestore !== token) return;
      restoreParams?.(snap);
      trUserEdited = prevEdited;
      if (captureParams) activeParamsSnapshot = captureParams();
    }, 0);
  };
  if (statusContainer && typeof statusContainer.addEventListener === "function") {
    statusContainer.addEventListener("click", onStatusClick, true);
  }

  async function populateTrFromHeader(file, editGenAtStart) {
    if (isExampleLoading() || !file || typeof readHeaderTrSec !== "function") return;
    const myReadGen = ++trReadGen;
    let trSec = null;
    try {
      trSec = await readHeaderTrSec(file);
    } catch {
      return;
    }
    if (myReadGen !== trReadGen || trEditGen !== editGenAtStart || isExampleLoading()) return;
    if (Number.isFinite(trSec) && trSec >= 0.05 && trSec <= 30 && trSecEl) {
      trSecEl.value = String(Number(trSec.toFixed(4)));
      if (captureParams) activeParamsSnapshot = captureParams();
    }
  }

  const guard = bindPrimaryCompanionGuard({
    roles,
    inputSection,
    exampleSelector,
    isExampleLoading,
    log,
    getStatusEl,
    ...(getRunButton ? { getRunButton } : {}),
    ...(compareFiles ? { compareFiles } : {}),
    clearCompanionsOnPrimaryClear: false,
    syncUndoEmptyChange: true,
    onBeforePrimaryReplace: ({ primary, prevPrimaryFiles, wasSlotDrop }) => {
      trReadGen += 1;
      if (!pendingUndoRestore) {
        undoParamsSnapshot = activeParamsSnapshot
          ? { ...activeParamsSnapshot }
          : captureParams
            ? captureParams()
            : null;
        undoTrUserEdited = trUserEdited;
        replaceEditGen = trEditGen;
      }
      if (
        wasSlotDrop &&
        !statusContainer?.querySelector?.(".nd-status-undo") &&
        prevPrimaryFiles.length
      ) {
        primary.input.dispatchEvent(
          new CustomEvent("nd-slot-drop", {
            bubbles: true,
            detail: { previousFiles: prevPrimaryFiles },
          })
        );
      }
    },
    onPrimaryClear: () => {
      trReadGen += 1;
      trUserEdited = false;
      pendingUndoRestore = null;
      if (trSecEl) trSecEl.value = "";
      if (captureParams) activeParamsSnapshot = captureParams();
      onPrimaryClear?.();
    },
    onPrimaryLoaded: async (files, { replacedPrimary, samePrimary }) => {
      if (pendingUndoRestore) {
        const { snap, prevEdited } = pendingUndoRestore;
        pendingUndoRestore = null;
        restoreParams?.(snap);
        trUserEdited = prevEdited;
        if (captureParams) activeParamsSnapshot = captureParams();
        await onPrimaryLoaded?.(files, { replacedPrimary, samePrimary, restoredByUndo: true });
        return;
      }
      if (replacedPrimary && !samePrimary) {
        if (trEditGen === replaceEditGen) {
          trUserEdited = false;
          if (trSecEl) trSecEl.value = "";
          await populateTrFromHeader(files[0], replaceEditGen);
        }
      } else if (!replacedPrimary) {
        if (!trUserEdited || (trSecEl && trSecEl.value.trim() === "")) {
          await populateTrFromHeader(files[0], trEditGen);
        }
      }
      await onPrimaryLoaded?.(files, { replacedPrimary, samePrimary, restoredByUndo: false });
    },
    onAfterUpdate: (info = {}) => {
      if (info.source === "example") {
        trReadGen += 1;
        trUserEdited = false;
        pendingUndoRestore = null;
      }
      onAfterUpdate?.(info);
      if (!pendingUndoRestore && captureParams) {
        activeParamsSnapshot = captureParams();
      }
    },
  });

  return {
    ...guard,
    dispose: () => {
      if (trSecEl && typeof trSecEl.removeEventListener === "function") {
        for (const evt of ["input", "change"]) {
          trSecEl.removeEventListener(evt, onTrUserInput);
        }
      }
      if (taskSection && typeof taskSection.removeEventListener === "function") {
        for (const evt of ["input", "change"]) {
          taskSection.removeEventListener(evt, onTaskChanged);
        }
      }
      if (statusContainer && typeof statusContainer.removeEventListener === "function") {
        statusContainer.removeEventListener("click", onStatusClick, true);
      }
      guard.dispose();
    },
  };
}
