// Leave the source order intact. Calibration guards may refer to a specific
// phantom in the manifest, and rotations refer to their cases by id.
/** @template {{id: string}} T
 * @param {readonly T[]} examples
 * @returns {T[]} */
export function exampleMenuOrder(examples) {
  const synthetic = example => Number(example.id.startsWith('synthetic-'));
  return [...examples].sort((a, b) => synthetic(a) - synthetic(b));
}
