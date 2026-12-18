// The BIDS CLI reads calibrated pixels and mounting from disk and accepts no overrides.
// For edits or noncanonical layouts, stage only the selected inputs in a temporary BIDS tree.
import { commandText, parsePixelSize, shellQuote } from "./spec.js";

const relativePath = file => file?.webkitRelativePath || file?._webkitRelativePath || file?.name;

const LABEL_OPTIONS = new Set(["--participant-label", "--sample-label", "--stain-label"]);

// A direct export runs the selected section. For a dataset with more sections, a trailing
// comment gives the same command without the label filters; the script stays runnable.
function withDatasetHint(run, dataset) {
  const sections = dataset.subjects.reduce((sum, subject) => sum + subject.sections.length, 0);
  if (sections < 2) return run;
  const options = [];
  for (let i = 5; i < run.argv.length; i++) {
    if (LABEL_OPTIONS.has(run.argv[i])) i++;
    else options.push(run.argv[i]);
  }
  const whole = [...run.argv.slice(0, 5), ...options].map(shellQuote).join(" ");
  if (/[\r\n]/.test(whole)) return run;
  return { ...run, command: `${run.command}\n# Whole dataset: ${whole}` };
}

/**
 * The `histo2mri bids` command for one section: direct when the dataset already holds what the
 * browser used, else staged. With `form.preprocessMri` histo2mri prepares the raw T1w and makes
 * the brain mask itself, so none is staged or compared and `brainMask` may be null.
 */
export function stageBidsCommand(run, form, dataset, section, brainMask) {
  const subject = section.subject;
  if (!section.stain) throw new Error("BIDS CLI needs a stain label. Add stain- or SampleStaining to the dataset.");
  const base = `${subject}_sample-${section.sample}_stain-${section.stain}`;
  const raw = form.cleanslide;
  const source = raw ? section.raw : section.cleaned;
  const micr = `${subject}/micr/${base}`;
  const clean = `derivatives/cleanslide/${micr}`;
  const rawSidecar = micr + "_BF.json";
  const cleanSidecar = clean + "_desc-clean_BF.json";
  const slideSuffix = source.image.name.slice(source.image.name.lastIndexOf("."));
  const prepares = Boolean(form.preprocessMri);
  const images = [
    [section.mri, `${subject}/anat/${subject}_T1w.nii.gz`],
    ...(prepares ? [] : [[brainMask, `derivatives/brainmask/${subject}/anat/${subject}_desc-brain_mask.nii.gz`]]),
    [source.image, raw ? micr + "_BF" + slideSuffix : clean + "_desc-clean_BF.tif"],
  ];
  if (!raw) {
    images.push([source.mask, clean + "_desc-tissue_mask.tif"]);
    if (source.rgb) images.push([source.rgb, clean + "_desc-cleanrgb_BF.tif"]);
  }
  const [x, y = x] = parsePixelSize(form.pixelSize.text).values;
  const calibration = { PixelSize: [x, y], PixelSizeUnits: "um" };
  const mounting = { SectionOrientation: form.orientation, SectionRotation: Number(form.rotation), SectionFlip: form.flip };
  const expected = path => dataset.name === "." ? path : dataset.name + "/" + path;
  const nativeLayout = (prepares || brainMask === section.brainMask)
    && images.every(([file, path]) => relativePath(file) === expected(path))
    && relativePath(section.raw?.sidecar) === expected(rawSidecar)
    && (raw || relativePath(source.sidecar) === expected(cleanSidecar));
  const sameLabels = dataset.subjects.find(item => item.id === subject).sections.filter(item =>
    item.sample === section.sample && item.stain === section.stain);
  // cleanslide and histo2mri accept different unit spellings. Stage the browser's
  // converted values in µm if the selected CLI reader cannot read the original units.
  const units = source.json.PixelSizeUnits;
  const cliReadsUnits = raw ? ["mm", "um", "nm"].includes(units)
    : ["um", "µm", "micron", "microns", "mm", "millimeter", "millimetre"].includes(String(units).trim().toLowerCase());
  if (nativeLayout && cliReadsUnits && sameLabels.length === 1 && section.raw?.json && !section.session
      && section.mounting.orientation === form.orientation
      && section.mounting.rotation === mounting.SectionRotation && section.raw.json.SectionFlip === form.flip
      && source.pixelSizeUm?.[0] === x && source.pixelSizeUm?.[1] === y) return withDatasetHint(run, dataset);

  const lines = [
    prepares ? "# Run beside the dataset." : "# Run beside the dataset and any separately selected brain-mask file.",
    "# Stage this section with the mounting and pixel size used in the browser.",
    "(",
    "set -e",
    'stage=$(mktemp -d)',
    'trap \'rm -rf -- "$stage"\' EXIT',
  ];
  const directories = new Set([subject + "/micr", ...images.map(([, path]) => path.slice(0, path.lastIndexOf("/")))]);
  for (const dir of directories) lines.push(`mkdir -p "$stage"/${shellQuote(dir)}`);
  for (const [file, path] of images) {
    const original = `"$PWD"/${shellQuote(relativePath(file))}`;
    const staged = `"$stage"/${shellQuote(path)}`;
    if (path.endsWith(".nii.gz") && /\.nii$/i.test(file.name)) lines.push(`gzip -c -- ${original} > ${staged}`);
    else lines.push(`ln -s -- ${original} ${staged}`);
  }
  function writeJson(path, json) {
    lines.push(`printf '%s\\n' ${shellQuote(JSON.stringify(json))} > "$stage"/${shellQuote(path)}`);
  }
  writeJson(rawSidecar, { ...mounting, ...calibration, SampleStaining: section.stain });
  if (!raw) writeJson(cleanSidecar, { ...calibration, Measurements: source.json.Measurements });
  const heading = `histo2mri bids "$stage" ${shellQuote(run.argv[3])} participant`;
  lines.push(commandText(run.argv, 5, heading), ")");
  return { ...run, command: lines.join("\n") };
}
