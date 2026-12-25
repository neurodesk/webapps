// Pure input handling (no DOM): pair echo images with BIDS sidecars, order them by echo time,
// pick an external-regressors TSV and read the echo-time field. Unit-tested in test/inputs.test.js.

const NIFTI = /\.nii(\.gz)?$/i;
const stem = (name) => name.replace(NIFTI, "").replace(/\.json$/i, "");
const natural = new Intl.Collator(undefined, { numeric: true }).compare;

/** Milliseconds as typed, without binary noise (0.03532 s → 35.32). */
export const formatMs = (seconds) => String(Number((seconds * 1000).toPrecision(12)));

/** Formats a value already in milliseconds without binary noise. */
const formatValue = (ms) => String(Number(ms.toPrecision(12)));

/** fMRIPrep/BIDS confounds, the regressors file tedana's --external usually gets. */
const CONFOUNDS = /_desc-confounds_timeseries\.tsv$/i;

/**
 * Echo images and their EchoTime from same-named JSON sidecars. `readText(file)` resolves to the
 * sidecar text. Echoes are sorted by echo time when every sidecar gives one, else by name. The
 * regressors are a `*_desc-confounds_timeseries.tsv`, else the only TSV that is not `*_events.tsv`.
 * Sidecar EchoTime values are BIDS seconds (< 1); if every sidecar gives EchoTime >= 1, they are
 * treated as milliseconds with a warning instead of multiplying by 1000.
 */
export async function groupEchoes(files, readText = (f) => f.text()) {
  const images = files.filter((f) => NIFTI.test(f.name));
  const sidecars = new Map(files.filter((f) => /\.json$/i.test(f.name)).map((f) => [stem(f.name), f]));
  const tables = files.filter((f) => /\.tsv$/i.test(f.name) && !/(^|_)events\.tsv$/i.test(f.name));
  const regressors = tables.find((f) => CONFOUNDS.test(f.name)) ?? (tables.length === 1 ? tables[0] : null);
  const ignored = files.filter((f) => !NIFTI.test(f.name) && !/\.json$/i.test(f.name) && f !== regressors).map((f) => f.name);
  const echoes = [];
  for (const file of images) {
    const sidecar = sidecars.get(stem(file.name));
    let te = null;
    if (sidecar) {
      const meta = JSON.parse(await readText(sidecar));
      if (typeof meta.EchoTime === "number" && Number.isFinite(meta.EchoTime) && meta.EchoTime > 0) te = meta.EchoTime;
    }
    echoes.push({ file, te });
  }
  const known = echoes.length > 0 && echoes.every((e) => e.te !== null);
  let echoTimes = "";
  let echoTimeWarning = null;
  if (known) {
    const allSeconds = echoes.every((e) => e.te < 1);
    const allMilliseconds = echoes.every((e) => e.te >= 1);
    if (allSeconds) {
      echoes.sort((a, b) => a.te - b.te);
      echoTimes = echoes.map((e) => formatMs(e.te)).join(" ");
    } else if (allMilliseconds) {
      echoes.sort((a, b) => a.te - b.te);
      echoTimes = echoes.map((e) => formatValue(e.te)).join(" ");
      echoTimeWarning = "sidecar EchoTime values are >= 1 s and were interpreted as milliseconds";
    } else {
      echoes.sort((a, b) => natural(a.file.name, b.file.name));
      echoTimeWarning = "sidecar EchoTime values mix seconds and milliseconds; enter echo times manually";
    }
  } else {
    echoes.sort((a, b) => natural(a.file.name, b.file.name));
  }
  return { echoes, echoTimes, echoTimeWarning, regressors, ignored };
}

/** Pure session state for the loaded echoes and optional mask. */
export function createSessionState() {
  return { echoes: [], regressors: null, ignored: [], mask: null, maskVersion: 0 };
}

/**
 * Commits newly loaded echoes. Drops a mask that belonged to the previous scan, while preserving
 * any mask selected after the echo import started (`state.maskVersion !== maskVersionAtStart`).
 */
export function applyLoadedEchoes(state, grouped, { maskVersionAtStart = state.maskVersion } = {}) {
  const preserveMask = state.maskVersion !== maskVersionAtStart;
  const clearedMask = !preserveMask && state.mask !== null;
  return {
    state: {
      ...state,
      echoes: grouped.echoes,
      regressors: grouped.regressors,
      ignored: grouped.ignored,
      mask: preserveMask ? state.mask : null,
    },
    clearedMask,
  };
}

/** Sets or clears the optional brain mask on the current session. */
export function applyMask(state, mask) {
  return { ...state, mask: mask ?? null, maskVersion: state.maskVersion + 1 };
}

/** One-line summary of the active echoes, regressors, optional mask and ignored files. */
export function formatFileSummary({ echoes, regressors = null, mask = null, ignored = [] }) {
  if (!echoes.length) return "";
  const parts = [
    `${echoes.length} echoes: ${echoes.map((e) => e.file.name).join(", ")}`,
    ...(regressors ? [`regressors ${regressors.name}`] : []),
    ...(mask ? [`mask ${mask.name}`] : []),
    ...(ignored.length ? [`ignored ${ignored.join(", ")}`] : []),
  ];
  return parts.join(" · ");
}

/** Echo times from the field: numbers separated by spaces or commas, ascending. */
export function parseEchoTimes(text, count) {
  const values = text.split(/[\s,]+/).filter(Boolean).map(Number);
  if (values.some((v) => !Number.isFinite(v) || v <= 0)) throw new Error("Echo times must be positive numbers.");
  if (values.length !== count) throw new Error(`Give ${count} echo times, one per echo (${values.length} given).`);
  if (values.some((v, i) => i > 0 && v <= values[i - 1])) throw new Error("Echo times must increase in echo order.");
  return values;
}
