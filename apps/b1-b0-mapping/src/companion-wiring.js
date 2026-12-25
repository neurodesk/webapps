import { bindPrimaryCompanionGuard } from "@neurodesk/analysis-workspace/companions";

export const B1B0_ROLE_LABELS = {
  primary: "primary volume",
  secondary: "secondary volume",
  magnitude: "magnitude",
  mask: "ROI mask",
};

export function wireB1B0Companions({
  roles,
  inputSection,
  exampleSelector = null,
  isExampleLoading = () => false,
  log = null,
  getStatusEl = () => null,
  onBeforePrimaryReplace = null,
  onAfterUpdate = null,
}) {
  return bindPrimaryCompanionGuard({
    roles,
    inputSection,
    exampleSelector,
    isExampleLoading,
    log,
    getStatusEl,
    clearCompanionsOnPrimaryClear: true,
    syncUndoEmptyChange: true,
    onBeforePrimaryReplace,
    onAfterUpdate,
  });
}
