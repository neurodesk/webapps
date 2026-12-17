export function image() {
  const bytes = new Uint8Array(400);
  const view = new DataView(bytes.buffer);
  view.setInt32(0, 348, true);
  for (const [i, n] of [3, 2, 2, 2].entries()) view.setInt16(40 + 2 * i, n, true);
  view.setInt16(70, 2, true);
  view.setInt16(72, 8, true);
  view.setFloat32(108, 368, true);
  bytes.set([110, 43, 49, 0], 344);
  for (const [start, end] of [[4, 39], [148, 252], [328, 344], [348, 368]]) bytes.fill(65, start, end);
  bytes[39] = 7;
  bytes.fill(25, 368, 376);
  bytes.fill(66, 376);
  return bytes;
}
