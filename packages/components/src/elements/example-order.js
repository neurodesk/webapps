// Leave the source order intact. Calibration guards may refer to a specific
// phantom in the manifest, and rotations refer to their cases by id.
/** @template {{id: string, files?: { publisher?: string }[]}} T
 * @param {readonly T[]} examples
 * @param {boolean} [offline]
 * @returns {T[]} */
export function exampleMenuOrder(examples, offline = globalThis.navigator?.onLine === false
    || /Electron\//.test(globalThis.navigator?.userAgent ?? '')) {
  if (offline) examples = examples.filter(example => !example.files?.some(file => file.publisher));
  const synthetic = example => Number(example.id.startsWith('synthetic-'));
  return [...examples].sort((a, b) => synthetic(a) - synthetic(b));
}
