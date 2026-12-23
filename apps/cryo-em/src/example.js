// The RELION tutorial example (EMPIAR-10204 subset, CC0). Its movies are too
// large for a browser: `neurodesk-compute fetch-example relion-tutorial` puts
// them in the server's `examples` data root, and the app downloads only the
// pinned SHA256SUMS that lists them. The settings are the RELION 5 tutorial's.

export const EXAMPLE_ROOT = 'examples';
const MOVIES = 'relion-tutorial/Movies';

export const EXAMPLE_SETTINGS = Object.freeze({
  import: {
    inputs: { movies: { root: EXAMPLE_ROOT, path: MOVIES, pattern: '*.tiff' } },
    options: { angpix: 0.885, kV: 200, Cs: 1.4 },
  },
  motioncorr: {
    inputs: { gain: { root: EXAMPLE_ROOT, path: `${MOVIES}/gain.mrc` } },
    options: { dosePerFrame: 1.277, patchX: 5, patchY: 5 },
  },
  autopick: { options: { logDiamMin: 150, logDiamMax: 180 } },
  extract: { options: { extractSize: 256, doRescale: true, rescale: 64 } },
  class2d: { options: { nrClasses: 50 } },
  initialmodel: { options: { sym: 'D2' } },
  refine3d: { options: { sym: 'D2' } },
});

export const EXAMPLE_FETCH_COMMAND = 'neurodesk-compute fetch-example relion-tutorial';

/** The tutorial's movie names from its SHA256SUMS (`{ path: sha256 }`). */
export function exampleMovies(checksums) {
  const movies = Object.keys(checksums)
    .filter(path => path.startsWith('Movies/') && path.endsWith('.tiff'))
    .map(path => path.slice('Movies/'.length));
  if (!movies.length || !checksums['Movies/gain.mrc']) throw new Error('SHA256SUMS does not list the tutorial movies and gain reference');
  return movies.sort();
}

/**
 * Structured offline summary of the RELION tutorial manifest (`SHA256SUMS`) and
 * pre-filled pipeline settings, shown in the viewer when no compute server is connected.
 */
export function tutorialPreviewData(checksums) {
  const movies = exampleMovies(checksums);
  const gain = { path: 'Movies/gain.mrc', sha256: checksums['Movies/gain.mrc'] };
  const steps = [
    { step: 'Import movies', settings: `${EXAMPLE_SETTINGS.import.options.angpix} Å/px · ${EXAMPLE_SETTINGS.import.options.kV} kV · Cs ${EXAMPLE_SETTINGS.import.options.Cs} mm` },
    { step: 'Motion correction', settings: `gain.mrc · ${EXAMPLE_SETTINGS.motioncorr.options.dosePerFrame} e⁻/Å²/frame · ${EXAMPLE_SETTINGS.motioncorr.options.patchX}×${EXAMPLE_SETTINGS.motioncorr.options.patchY} patches` },
    { step: 'Particle picking', settings: `LoG ${EXAMPLE_SETTINGS.autopick.options.logDiamMin}–${EXAMPLE_SETTINGS.autopick.options.logDiamMax} Å` },
    { step: 'Particle extraction', settings: `${EXAMPLE_SETTINGS.extract.options.extractSize} px box, rescaled to ${EXAMPLE_SETTINGS.extract.options.rescale} px` },
    { step: '2D classification', settings: `${EXAMPLE_SETTINGS.class2d.options.nrClasses} classes` },
    { step: 'Initial model', settings: `Symmetry ${EXAMPLE_SETTINGS.initialmodel.options.sym}` },
    { step: '3D refinement', settings: `Symmetry ${EXAMPLE_SETTINGS.refine3d.options.sym}` },
  ];
  return {
    lead: `RELION tutorial (EMPIAR-10204 · β-galactosidase) · ${movies.length} movies + gain reference listed (manifest checksums verified)`,
    movies: movies.map(name => ({ name, path: `Movies/${name}`, sha256: checksums[`Movies/${name}`] })),
    gain,
    fileCount: movies.length + 1,
    command: EXAMPLE_FETCH_COMMAND,
    steps,
  };
}
