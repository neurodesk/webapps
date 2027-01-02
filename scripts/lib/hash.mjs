import { createHash } from 'node:crypto';
import { createReadStream, readFileSync } from 'node:fs';

/** Compute the lowercase hex SHA-256 digest of a Buffer, Uint8Array, or string. */
export function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

/** Compute the lowercase hex SHA-256 digest of a file synchronously. */
export function sha256FileSync(path) {
  return sha256(readFileSync(path));
}

/** Stream a file through SHA-256 and return `{ sha256, bytes }`. */
export function hashFile(path) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    let bytes = 0;
    const stream = createReadStream(path);
    stream.on('data', (chunk) => {
      bytes += chunk.length;
      hash.update(chunk);
    });
    stream.on('error', reject);
    stream.on('end', () => resolve({ sha256: hash.digest('hex'), bytes }));
  });
}

/** Compute the lowercase hex SHA-256 digest of a file by streaming it. */
export async function sha256File(path) {
  return (await hashFile(path)).sha256;
}
