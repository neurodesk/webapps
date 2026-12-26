import { bindPrimaryCompanionGuard } from "@neurodesk/analysis-workspace/companions";

export const MYELIN_ROLE_LABELS = {
  image: "multi-echo series",
  b1map: "B1+ map",
  mask: "ROI mask",
};

export function wireMyelinCompanions({
  roles,
  inputSection,
  exampleSelector = null,
  isExampleLoading = () => false,
  log = null,
  getStatusEl = () => null,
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
    syncUndoEmptyChange: false,
    onAfterUpdate,
  });
}
