// Pure viewer tab and pre-run ROI preview state helpers for FRAP Kinetics.

/**
 * Resolves the active viewer tab, tab disabled flags, and frame-slider visibility
 * from the currently loaded movie, CSV table preview, and completed analysis.
 */
export function resolveToolbarViewState({
  activeView = "recovery",
  hasMovie = false,
  hasTablePreview = false,
  hasAnalysis = false,
} = {}) {
  const movieDisabled = !hasMovie;
  const metricsDisabled = !hasAnalysis;
  const recoveryDisabled = hasMovie && !hasAnalysis && !hasTablePreview;

  let resolved = activeView;
  if (resolved === "metrics" && metricsDisabled) {
    resolved = hasMovie ? "movie" : "recovery";
  }
  if (resolved === "movie" && movieDisabled) {
    resolved = "recovery";
  }
  if (resolved === "recovery" && recoveryDisabled) {
    resolved = "movie";
  }

  return {
    activeView: resolved,
    recoveryDisabled,
    movieDisabled,
    metricsDisabled,
    showFrameControl: hasMovie && resolved === "movie",
  };
}

/**
 * Parses explicit circle bleach ROI coordinates from form values for pre-run movie overlay display.
 */
export function parsePreviewCircleRoi({ roiMode, bleachX, bleachY, bleachRadiusPx } = {}) {
  if (roiMode !== "circle") return null;
  if (bleachX === "" || bleachY === "" || bleachRadiusPx === "") return null;
  const x = Number(bleachX);
  const y = Number(bleachY);
  const radiusPx = Number(bleachRadiusPx);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(radiusPx) || radiusPx <= 0) {
    return null;
  }
  return { x, y, radiusPx };
}
