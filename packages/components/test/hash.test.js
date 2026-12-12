import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createSha256, sha256, sha256File } from '../src/file-io/hash.js';

function nodeSha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

test('createSha256 matches node:crypto across block-boundary lengths and chunk splits', () => {
  for (const length of [0, 1, 55, 56, 57, 63, 64, 65, 127, 128, 129, 1000, 65537]) {
    const data = new Uint8Array(length);
    for (let i = 0; i < length; i++) data[i] = (i * 31 + 17) & 0xff;
    const expected = nodeSha256(data);

    const single = createSha256();
    single.update(data);
    assert.equal(single.hex(), expected, `single-chunk length ${length}`);

    const chunked = createSha256();
    for (let i = 0; i < data.length; i += 13) {
      chunked.update(data.subarray(i, Math.min(data.length, i + 13)));
    }
    assert.equal(chunked.hex(), expected, `chunked length ${length}`);
  }
});

test('sha256File streams above the threshold without calling arrayBuffer()', async () => {
  const payload = new Uint8Array(131072);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 73 + 5) & 0xff;
  const expected = nodeSha256(payload);

  const streamingBlob = {
    size: payload.byteLength,
    arrayBuffer() {
      throw new Error('arrayBuffer() must not be called for streamed files');
    },
    stream() {
      let offset = 0;
      return new ReadableStream({
        pull(controller) {
          if (offset >= payload.byteLength) {
            controller.close();
            return;
          }
          const end = Math.min(payload.byteLength, offset + 4096);
          controller.enqueue(payload.subarray(offset, end));
          offset = end;
        },
      });
    },
  };

  const digest = await sha256File(streamingBlob, undefined, { streamThreshold: 1024 });
  assert.equal(digest, expected);
  assert.equal(await sha256(payload), expected);
});

test('sha256File aborts promptly when the signal fires mid-stream', async () => {
  const controller = new AbortController();
  let chunksRead = 0;
  let cancelled = false;
  const blob = {
    size: 10 * 1024 * 1024,
    stream() {
      return new ReadableStream({
        pull(streamController) {
          chunksRead += 1;
          if (chunksRead === 2) controller.abort();
          streamController.enqueue(new Uint8Array(1024));
        },
        cancel() {
          cancelled = true;
        },
      }, { highWaterMark: 0 });
    },
  };

  await assert.rejects(
    () => sha256File(blob, controller.signal, { streamThreshold: 0 }),
    /AbortError/,
  );
  assert.equal(chunksRead, 2);
  assert.equal(cancelled, true);
});

test('sha256File aborts immediately on a stalled stream and validates chunkBytes', async () => {
  const controller = new AbortController();
  let cancelled = false;
  const stalledBlob = {
    size: 1024 * 1024,
    stream() {
      return new ReadableStream({
        pull() {
          return new Promise(() => {});
        },
        cancel() {
          cancelled = true;
        },
      });
    },
  };
  setTimeout(() => controller.abort(), 15);
  await assert.rejects(
    () => sha256File(stalledBlob, controller.signal, { streamThreshold: 0 }),
    /AbortError/,
  );
  assert.equal(cancelled, true);

  await assert.rejects(
    () => sha256File(new Blob(['abc']), undefined, { chunkBytes: 0 }),
    RangeError,
  );
});
