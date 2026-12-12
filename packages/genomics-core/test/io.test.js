import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GenomicsFormatError,
  GenomicsLimitError,
  inflateBgzfBytes,
  isBgzfHeader,
  isGzipBytes,
  readBoundedText,
  streamLines,
} from '../src/io.js';
import { encodeBgzf, encodeMultiMemberGzip } from '../src/fixtures.js';

test('BGZF encoder/decoder round-trips multi-block payloads and enforces byte budgets', () => {
  const payload = 'chr1\t100\t.\tA\tG\n'.repeat(2500);
  const bgzf = encodeBgzf(payload, 4096);
  assert.equal(isGzipBytes(bgzf), true);
  assert.equal(isBgzfHeader(bgzf), true);

  const inflated = inflateBgzfBytes(bgzf);
  assert.equal(new TextDecoder().decode(inflated), payload);

  assert.throws(
    () => inflateBgzfBytes(bgzf, { maxBytes: 1024 }),
    GenomicsLimitError,
  );
});

test('streamLines decodes multi-member concatenated gzip, CRLF, and UTF-8 BOM', async () => {
  const partA = '\uFEFFline1\r\nline2\n';
  const partB = 'line3\r\nline4';
  const multi = encodeMultiMemberGzip(partA, partB);

  const lines = [];
  for await (const line of streamLines(multi, { chunkBytes: 17 })) {
    lines.push(line);
  }
  assert.deepEqual(lines, ['line1', 'line2', 'line3', 'line4']);
});

test('readBoundedText enforces decompressed byte budget and rejects corrupted gzip', async () => {
  const bgzf = encodeBgzf('ACGT'.repeat(5000), 2048);
  await assert.rejects(
    () => readBoundedText(bgzf, { maxDecompressedBytes: 512 }),
    GenomicsLimitError,
  );

  const truncated = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xff, 0xff, 0xff]);
  await assert.rejects(() => readBoundedText(truncated), GenomicsFormatError);

  const corruptBody = new Uint8Array([
    0x1f, 0x8b, 0x08, 0x00, 0, 0, 0, 0, 0, 0xff,
    0xff, 0xff, 0xfe, 0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03,
  ]);
  await assert.rejects(() => readBoundedText(corruptBody), GenomicsFormatError);
});

test('streamLines honours AbortSignal cancellation', async () => {
  const controller = new AbortController();
  const payload = 'row\n'.repeat(5000);
  let count = 0;
  await assert.rejects(async () => {
    for await (const _line of streamLines(payload, { chunkBytes: 64, signal: controller.signal })) {
      count += 1;
      if (count === 5) controller.abort();
    }
  }, /AbortError/);
  assert.ok(count < 5000);
});
