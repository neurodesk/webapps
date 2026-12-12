import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateSync, gzipSync } from 'fflate';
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

test('streamLines decodes multi-member concatenated gzip, CRLF, UTF-8 BOM, and trailing zero padding', async () => {
  const partA = '\uFEFFline1\r\nline2\n';
  const partB = 'line3\r\nline4';
  const multi = encodeMultiMemberGzip(partA, partB);
  const padded = new Uint8Array(multi.byteLength + 16);
  padded.set(multi, 0);

  const lines = [];
  for await (const line of streamLines(padded, { chunkBytes: 17 })) {
    lines.push(line);
  }
  assert.deepEqual(lines, ['line1', 'line2', 'line3', 'line4']);
});

test('streaming gzip/BGZF rejects stripped trailers, bad CRC32, invalid BSIZE, oversized BGZF, and zip bombs', async () => {
  const bgzf = encodeBgzf('ACGT'.repeat(5000), 2048);
  await assert.rejects(
    () => readBoundedText(bgzf, { maxDecompressedBytes: 512 }),
    GenomicsLimitError,
  );

  // 1. Valid gzip with 8-byte trailer stripped
  const validGz = gzipSync(new TextEncoder().encode('hello genomics world\n'), { mtime: 0 });
  const strippedTrailer = validGz.subarray(0, validGz.byteLength - 8);
  await assert.rejects(() => readBoundedText(strippedTrailer), GenomicsFormatError);

  // 2. Valid gzip with corrupted CRC32
  const badCrc = validGz.slice();
  badCrc[badCrc.byteLength - 8] ^= 0xff;
  await assert.rejects(() => readBoundedText(badCrc), GenomicsFormatError);

  // 3. Invalid BGZF BSIZE on streaming path
  const badBsize = bgzf.slice();
  badBsize[16] = 0x05;
  badBsize[17] = 0x00;
  await assert.rejects(() => readBoundedText(badBsize), GenomicsFormatError);

  // 4. BGZF block expanding to 65,537 bytes (> 64 KiB spec max)
  const overRaw = new Uint8Array(65537);
  const overDeflate = deflateSync(overRaw);
  const overBlock = new Uint8Array(18 + overDeflate.byteLength + 8);
  overBlock.set([0x1f, 0x8b, 8, 4, 0, 0, 0, 0, 0, 255, 6, 0, 66, 67, 2, 0], 0);
  const bsize = overBlock.byteLength - 1;
  overBlock[16] = bsize & 0xff;
  overBlock[17] = (bsize >>> 8) & 0xff;
  overBlock.set(overDeflate, 18);
  const view = new DataView(overBlock.buffer);
  view.setUint32(overBlock.byteLength - 4, 65537, true);
  assert.throws(() => inflateBgzfBytes(overBlock), GenomicsFormatError);
  await assert.rejects(() => readBoundedText(overBlock), GenomicsFormatError);

  // 5. Enlarged BGZF BSIZE swallowing a second identical block (excluding 28-byte EOF block so CRC & ISIZE still match 'abc')
  const twoBlocks = encodeBgzf('abcabc', 3);
  const withoutEof = twoBlocks.subarray(0, twoBlocks.byteLength - 28);
  const enlarged = withoutEof.slice();
  const bigBsize = withoutEof.byteLength - 1;
  enlarged[16] = bigBsize & 0xff;
  enlarged[17] = (bigBsize >>> 8) & 0xff;
  assert.throws(() => inflateBgzfBytes(enlarged), /trailing bytes/i);
  await assert.rejects(() => readBoundedText(enlarged), /trailing bytes/i);

  // 6. Unterminated FNAME exceeding 64 KiB header bound must reject with header limit error
  const hugeName = new Uint8Array(70000);
  hugeName.set([0x1f, 0x8b, 8, 0x08, 0, 0, 0, 0, 0, 255], 0);
  hugeName.fill(65, 10);
  await assert.rejects(() => readBoundedText(hugeName), /FNAME exceeds 65536 byte limit/);

  // 7. Highly compressible payload (zip bomb) stops promptly at budget
  const zeros = new Uint8Array(4 * 1024 * 1024);
  const bomb = gzipSync(zeros, { mtime: 0 });
  await assert.rejects(
    () => readBoundedText(bomb, { maxDecompressedBytes: 64 * 1024 }),
    GenomicsLimitError,
  );
});

test('streamLines enforces maxLineBytes before yielding, checks 1-byte budget, and aborts inside one chunk', async () => {
  await assert.rejects(async () => {
    for await (const _line of streamLines('123456789\n', { maxLineBytes: 3 })) {
      // must throw before yielding
    }
  }, GenomicsLimitError);

  // 1-byte headerCarry must still respect maxDecompressedBytes
  await assert.rejects(async () => {
    for await (const _line of streamLines('A', { maxDecompressedBytes: 0 })) {
      // must throw
    }
  }, GenomicsLimitError);

  // Aborting after line 1 of a 10-line single chunk stops immediately
  const controller = new AbortController();
  const payload = 'row\n'.repeat(10);
  let count = 0;
  await assert.rejects(async () => {
    for await (const _line of streamLines(payload, { chunkBytes: 4096, signal: controller.signal })) {
      count += 1;
      if (count === 1) controller.abort();
    }
  }, /AbortError/);
  assert.equal(count, 1);
});
