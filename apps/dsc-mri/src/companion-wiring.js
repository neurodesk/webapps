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
  onPrimaryClear = null,
  onPrimaryLoaded = null,
  onAfterUpdate = null,
}) {
  return bindPrimaryCompanionGuard({
    roles,
    inputSection,
    exampleSelector,
    isExampleLoading,
    log,
    getStatusEl,
    clearCompanionsOnPrimaryClear: false,
    syncUndoEmptyChange: true,
    onPrimaryClear,
    onPrimaryLoaded,
    onAfterUpdate,
  });
}
