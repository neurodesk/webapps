import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const builder = createRequire(require.resolve('electron-builder'));
const appBuilder = createRequire(builder.resolve('app-builder-lib'));
const signer = createRequire(appBuilder.resolve('@electron/osx-sign'));
const universal = createRequire(appBuilder.resolve('@electron/universal'));

test('the macOS signer bounds protobuf lengths while scanning model data', () => {
  const dependency = signer.resolve('isbinaryfile');
  // A model prefix can look like a protobuf record with an enormous length.
  // Run with a small memory limit so a dependency regression fails safely.
  const source = `const { isBinaryFileSync } = require(${JSON.stringify(dependency)}); const data = Buffer.concat([Buffer.from([0x72, 0xff, 0xff, 0xff, 0xff, 0x07]), Buffer.from('a'.repeat(506))]); process.stdout.write(String(typeof isBinaryFileSync(data, data.length)));`;
  assert.equal(execFileSync(process.execPath, ['--max-old-space-size=64', '-e', source], { timeout: 3000, encoding: 'utf8' }), 'boolean');
});

test('the macOS packager plist dependency bounds binary recursion and round-trips XML', async (t) => {
  const resolved = [
    appBuilder.resolve('plist'),
    signer.resolve('plist'),
    universal.resolve('plist'),
  ];
  assert.equal(new Set(resolved).size, 1, 'app-builder-lib, @electron/osx-sign, and @electron/universal should share one patched plist');

  const dir = await mkdtemp(join(tmpdir(), 'neurodesk-plist-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { savePlistFile, parsePlistFile } = builder('app-builder-lib/out/util/plist.js');
  const plistPath = join(dir, 'Info.plist');
  await savePlistFile(plistPath, { CFBundleName: 'Neurodesk', CFBundleVersion: '1.0.0', Name: 'Neurodesk Profile' });
  const parsed = await parsePlistFile(plistPath);
  assert.deepEqual(parsed, { CFBundleName: 'Neurodesk', CFBundleVersion: '1.0.0', Name: 'Neurodesk Profile' });

  // Exercise @electron/osx-sign's __importDefault(require('plist')) path.
  const xml = await readFile(plistPath, 'utf8');
  const osxSignUtil = signer('./util.js');
  const { getProvisioningProfile } = signer('./util-provisioning-profiles.js');
  t.mock.method(osxSignUtil, 'execFileAsync', async () => xml);
  const profile = await getProvisioningProfile(plistPath);
  assert.equal(profile.name, 'Neurodesk Profile');

  // CVE-2026-124078 (shared refs) and CVE-2026-148718 (aliased offsets):
  // cyclic, exponential DAG, and aliased-offset binary plists must fail cleanly
  // or memoize by byte offset within a tight memory limit.
  const dependency = resolved[0];
  const source = `
    const plist = require(${JSON.stringify(dependency)});
    const cyclicHeader = Buffer.from('bplist00', 'ascii');
    const cyclicObj = Buffer.from([0xa1, 0x00]);
    const cyclicOffsets = Buffer.from([8]);
    const cyclicTrailer = Buffer.alloc(32);
    cyclicTrailer[6] = 1;
    cyclicTrailer[7] = 1;
    cyclicTrailer.writeBigUInt64BE(1n, 8);
    cyclicTrailer.writeBigUInt64BE(0n, 16);
    cyclicTrailer.writeBigUInt64BE(10n, 24);
    let cyclicRejected = false;
    try {
      plist.parse(Buffer.concat([cyclicHeader, cyclicObj, cyclicOffsets, cyclicTrailer]));
    } catch (error) {
      cyclicRejected = /circular|cycle/i.test(String(error?.message));
    }
    const depth = 40;
    const objects = [];
    const offsets = [];
    let pos = 8;
    for (let i = 0; i < depth; i++) {
      offsets.push(pos);
      const node = Buffer.from([0xa2, i + 1, i + 1]);
      objects.push(node);
      pos += node.length;
    }
    offsets.push(pos);
    objects.push(Buffer.from([0x51, 0x78]));
    pos += 2;
    const offsetTable = Buffer.alloc(offsets.length * 2);
    for (let i = 0; i < offsets.length; i++) offsetTable.writeUInt16BE(offsets[i], i * 2);
    const dagTrailer = Buffer.alloc(32);
    dagTrailer[6] = 2;
    dagTrailer[7] = 1;
    dagTrailer.writeBigUInt64BE(BigInt(offsets.length), 8);
    dagTrailer.writeBigUInt64BE(0n, 16);
    dagTrailer.writeBigUInt64BE(BigInt(pos), 24);
    const dag = plist.parse(Buffer.concat([Buffer.from('bplist00', 'ascii'), ...objects, offsetTable, dagTrailer]));

    // Aliased offsets: 8,000 distinct indices all pointing to one 8,000-element array.
    const count = 8000;
    const leafIdx = count + 1;
    const makeBigArray = (refFn) => {
      const lenBytes = Buffer.alloc(3);
      lenBytes[0] = 0x11;
      lenBytes.writeUInt16BE(count, 1);
      const refs = Buffer.alloc(count * 2);
      for (let i = 0; i < count; i++) refs.writeUInt16BE(refFn(i), i * 2);
      return Buffer.concat([Buffer.from([0xaf]), lenBytes, refs]);
    };
    const topArr = makeBigArray((i) => i + 1);
    const innerArr = makeBigArray(() => leafIdx);
    const leafObj = Buffer.from([0x51, 0x78]);
    const topOffset = 8;
    const innerOffset = topOffset + topArr.length;
    const leafOffset = innerOffset + innerArr.length;
    const aliasTableOffset = leafOffset + leafObj.length;
    const numObjects = count + 2;
    const aliasTable = Buffer.alloc(numObjects * 4);
    aliasTable.writeUInt32BE(topOffset, 0);
    for (let i = 1; i <= count; i++) aliasTable.writeUInt32BE(innerOffset, i * 4);
    aliasTable.writeUInt32BE(leafOffset, leafIdx * 4);
    const aliasTrailer = Buffer.alloc(32);
    aliasTrailer[6] = 4;
    aliasTrailer[7] = 2;
    aliasTrailer.writeBigUInt64BE(BigInt(numObjects), 8);
    aliasTrailer.writeBigUInt64BE(0n, 16);
    aliasTrailer.writeBigUInt64BE(BigInt(aliasTableOffset), 24);
    const aliased = plist.parse(Buffer.concat([Buffer.from('bplist00', 'ascii'), topArr, innerArr, leafObj, aliasTable, aliasTrailer]));

    process.stdout.write(JSON.stringify({
      cyclicRejected,
      memoized: Array.isArray(dag) && dag[0] === dag[1],
      aliasedMemoized: Array.isArray(aliased) && aliased.length === count && aliased[0] === aliased[1] && aliased[0].length === count,
    }));
  `;
  const result = JSON.parse(execFileSync(process.execPath, ['--max-old-space-size=64', '-e', source], { timeout: 3000, encoding: 'utf8' }));
  assert.deepEqual(result, { cyclicRejected: true, memoized: true, aliasedMemoized: true });
});
