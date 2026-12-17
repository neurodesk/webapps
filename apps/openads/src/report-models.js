// Overlap remote reads without starting every download at once. The consumer
// still runs inference and builds report rows one at a time in manifest order.
export async function* reportModels(entries, loadBytes) {
  const batchSize = 4;
  for (let start = 0; start < entries.length; start += batchSize) {
    const batch = entries.slice(start, start + batchSize);
    const bytes = await Promise.all(batch.map(loadBytes));
    for (const [index, entry] of batch.entries()) {
      yield [entry, bytes[index]];
    }
  }
}
