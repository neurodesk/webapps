import assert from "node:assert/strict";
import { existsSync, linkSync } from "node:fs";
import { mkdtemp, open, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  assertDistinctPaths,
  assertOutputDirNotInputFile,
  assertPlainOptions as baseAssertPlainOptions,
  csvTextCell,
  parseBooleanOption,
  parseNumericOption,
  parseStringOption,
  rejectDisallowedOptions,
  rejectEmptyStringOptions,
  validateCacheDir,
} from "../src/cli.js";
import {
  LOCK_FILENAME as OUTPUT_LOCK_FILE,
  claimOutputDirectory,
  readInputAsFile,
  safeOutputStem,
  writeStagedOutputs,
} from "../src/output-dir.js";

const assertPlainOptions = (values, allowedKeys) =>
  baseAssertPlainOptions(values, allowedKeys, { prefixFlag: true, typeError: true });

test("option validators, Windows stem sanitizer, and path guards enforce strict invariants", () => {
  assert.deepEqual(assertPlainOptions(undefined, ["a"]), {});
  assert.throws(() => assertPlainOptions(null, ["a"]), /plain object/);
  assert.throws(() => assertPlainOptions([], ["a"]), /plain object/);
  assert.throws(() => assertPlainOptions(new Map(), ["a"]), /plain object/);
  assert.throws(() => assertPlainOptions({ unknown: true }, ["a"]), /Unknown option '--unknown'/);

  assert.throws(() => rejectEmptyStringOptions({ k: "   " }), /requires a non-empty value/);
  assert.throws(() => rejectDisallowedOptions("self-check", { offline: true }, ["cache-dir"]), /not valid for self-check/);

  assert.equal(parseBooleanOption({}, "offline", false), false);
  assert.equal(parseBooleanOption({ offline: true }, "offline", false), true);
  assert.throws(() => parseBooleanOption({ offline: "true" }, "offline"), /must be a boolean/);

  assert.equal(parseNumericOption({ n: "42" }, "n", { defaultValue: 1, min: 1, max: 100, integer: true }), 42);
  assert.throws(() => parseNumericOption({ n: "4.5" }, "n", { integer: true }), /must be an integer/);
  assert.throws(() => parseNumericOption({ n: "0" }, "n", { min: 0, minExclusive: true }), /> 0/);
  assert.throws(() => parseNumericOption({ n: "101" }, "n", { max: 100 }), /<= 100/);
  assert.throws(() => parseNumericOption({ n: "" }, "n", { defaultValue: 1 }), /non-empty/);

  assert.equal(parseStringOption({ op: "MERGE" }, "op", { allowed: ["intersect", "merge"], caseInsensitive: true }), "merge");
  assert.throws(() => parseStringOption({ op: "bad" }, "op", { allowed: ["intersect", "merge"] }), /must be one of/);

  assert.equal(validateCacheDir(undefined), undefined);
  assert.throws(() => validateCacheDir("  "), /non-empty path/);

  // Portable Windows-safe stems
  assert.equal(safeOutputStem(".hidden.vcf.gz", /\.vcf(?:\.gz)?$/i, "fallback"), "hidden");
  assert.equal(safeOutputStem("...vcf", /\.vcf$/i, "fallback"), "fallback");
  assert.equal(safeOutputStem("gi|123|ref|seq", null, "fallback"), "gi_123_ref_seq");
  assert.equal(safeOutputStem("chr1:1-12", null, "fallback"), "chr1_1-12");
  assert.equal(safeOutputStem("CON.gb", /\.gb$/i, "fallback"), "CON_out");
  assert.equal(safeOutputStem("aux.", null, "fallback"), "aux_out");
  assert.equal(safeOutputStem("aux.r1.fastq", /\.fastq$/i, "fallback"), "aux_out.r1");
  assert.equal(safeOutputStem("aux .r1.fastq", /\.fastq$/i, "fallback"), "aux_out.r1");
  assert.equal(safeOutputStem("nul.tar.fastq", /\.fastq$/i, "fallback"), "nul_out.tar");
  assert.equal(safeOutputStem("COM1.sample.vcf", /\.vcf$/i, "fallback"), "COM1_out.sample");
  assert.equal(safeOutputStem("aux", null, "fallback", 3), "_au");
  assert.equal(safeOutputStem("COM1", null, "fallback", 4), "_COM");
  assert.equal(safeOutputStem("a\x01b*?\"<>", null, "fallback"), "a_b_");
  assert.ok(safeOutputStem("x".repeat(250), null, "fallback").length <= 120);

  // Input-like output dir & duplicate path guards
  assert.throws(() => assertOutputDirNotInputFile("targets.bed"), /looks like an input file/);
  assert.throws(() => assertOutputDirNotInputFile("/tmp/reads.bam"), /looks like an input file/);
  assert.doesNotThrow(() => assertOutputDirNotInputFile("/tmp/results"));
  assert.throws(() => assertDistinctPaths(["/a/r1.fq", "/a/../a/r1.fq"], "Read file"), /Duplicate read file/);

  // Text-aware CSV escaping matches browser csvCell
  assert.equal(csvTextCell("-1"), "'-1");
  assert.equal(csvTextCell("=SUM(A1)"), "'=SUM(A1)");
  assert.equal(csvTextCell('a,"b"'), '"a,""b"""');
});

test("claimOutputDirectory enforces exclusivity, refuses symlinks and non-empty directories", async () => {
  const work = await mkdtemp(join(tmpdir(), "genomics-cli-io-"));
  try {
    const out = join(work, "out");
    const claim = await claimOutputDirectory(out);
    assert.ok(existsSync(join(out, OUTPUT_LOCK_FILE)));
    await assert.rejects(() => claimOutputDirectory(out), /\.neurodesk-cli\.lock/);
    await claim.release({ removeDirIfEmpty: true });
    assert.equal(existsSync(out), false);

    // Non-empty directory refusal
    const nonEmpty = join(work, "non-empty");
    const claim2 = await claimOutputDirectory(nonEmpty);
    await writeFile(join(nonEmpty, "existing.txt"), "hi");
    await claim2.release();
    await assert.rejects(() => claimOutputDirectory(nonEmpty), /not empty/);

    // Symlink output refusal
    const linkOut = join(work, "link-out");
    await symlink(nonEmpty, linkOut);
    await assert.rejects(() => claimOutputDirectory(linkOut), /symbolic link/);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("writeStagedOutputs preserves competing files on EEXIST, replaced staged files, and swapped directories", async () => {
  const work = await mkdtemp(join(tmpdir(), "genomics-cli-own-"));
  try {
    const encoder = new TextEncoder();

    // 1. Pre-existing competing partial path causing EEXIST must NOT be deleted on rollback
    const out1 = join(work, "out-eexist");
    const claim1 = await claimOutputDirectory(out1);
    let competingPath = null;
    try {
      await assert.rejects(
        () =>
          writeStagedOutputs(
            claim1.directory,
            [{ name: "a.txt", bytes: encoder.encode("mine") }],
            {
              claim: claim1,
              async writeFileFn(p, data, opts) {
                competingPath = p;
                await writeFile(p, "competitor");
                return writeFile(p, data, opts);
              },
            },
          ),
        { code: "EEXIST" },
      );
      assert.equal(await readFile(competingPath, "utf8"), "competitor");
    } finally {
      await claim1.release();
    }

    // 2. Replaced staged file (different inode) must NOT be deleted on rollback, and lock stays on disk
    const out2b = join(work, "out-replaced-b");
    const claim2b = await claimOutputDirectory(out2b);
    let stagedPath = null;
    try {
      await assert.rejects(
        () =>
          writeStagedOutputs(
            claim2b.directory,
            [
              { name: "first.txt", bytes: encoder.encode("1") },
              { name: "second.txt", bytes: encoder.encode("2") },
            ],
            {
              claim: claim2b,
              async writeFileFn(p, data, opts) {
                if (!stagedPath) {
                  stagedPath = p;
                  await writeFile(p, data, opts);
                  return;
                }
                // Replace first staged file atomically via rename so the OS cannot reuse the freed inode
                const repTmp = `${stagedPath}.rep`;
                await writeFile(repTmp, "external-replacement");
                await rename(repTmp, stagedPath);
                throw new Error("simulated write failure");
              },
            },
          ),
        /simulated write failure/,
      );
      assert.equal(await readFile(stagedPath, "utf8"), "external-replacement");
    } finally {
      await claim2b.release();
    }
    // Lock must remain on disk because rollback encountered a foreign replacement
    assert.ok(existsSync(join(out2b, OUTPUT_LOCK_FILE)));

    // 3. Swapped directory + new claim at original path: first run refuses publish and leaves second run's lock intact
    const out3 = join(work, "out-swapped");
    const moved = join(work, "out-moved");
    const claimA = await claimOutputDirectory(out3);
    await rename(out3, moved);
    const claimB = await claimOutputDirectory(out3);
    try {
      await assert.rejects(
        () => writeStagedOutputs(claimA.directory, [{ name: "x.txt", bytes: encoder.encode("x") }], { claim: claimA }),
        /moved or replaced/,
      );
      // Release of claimA must NOT remove claimB's lock
      await claimA.release({ removeDirIfEmpty: true });
      assert.ok(existsSync(join(out3, OUTPUT_LOCK_FILE)));
      assert.deepEqual(await readdir(out3), [OUTPUT_LOCK_FILE]);
    } finally {
      await claimB.release({ removeDirIfEmpty: true });
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("writeStagedOutputs publishes atomically and rolls back cleanly on unsupported link", async () => {
  const work = await mkdtemp(join(tmpdir(), "genomics-cli-pub-"));
  try {
    const out = join(work, "out");
    const claim = await claimOutputDirectory(out);
    try {
      const encoder = new TextEncoder();
      const written = await writeStagedOutputs(
        claim.directory,
        [
          { name: "a.txt", bytes: encoder.encode("alpha") },
          { name: "b.txt", bytes: encoder.encode("beta") },
        ],
        { claim },
      );
      assert.deepEqual(written, ["a.txt", "b.txt"]);
      assert.equal(await readFile(join(out, "a.txt"), "utf8"), "alpha");
      assert.equal(await readFile(join(out, "b.txt"), "utf8"), "beta");
    } finally {
      await claim.release();
    }

    const outFail = join(work, "out-fail");
    const claimFail = await claimOutputDirectory(outFail);
    try {
      const encoder = new TextEncoder();
      let calls = 0;
      await assert.rejects(
        () =>
          writeStagedOutputs(
            claimFail.directory,
            [
              { name: "first.txt", bytes: encoder.encode("1") },
              { name: "second.txt", bytes: encoder.encode("2") },
            ],
            {
              claim: claimFail,
              linkFn(src, dst) {
                calls += 1;
                if (calls === 2) {
                  const err = new Error("not supported");
                  err.code = "ENOTSUP";
                  throw err;
                }
                linkSync(src, dst);
              },
            },
          ),
        /hard-link support/,
      );
      const remaining = await readdir(outFail);
      assert.deepEqual(remaining, [OUTPUT_LOCK_FILE]);
    } finally {
      await claimFail.release({ removeDirIfEmpty: true });
    }
    assert.equal(existsSync(outFail), false);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("readInputAsFile supports eager File, lazy openAsBlob without 2 GiB cap, and allowEmpty", async () => {
  const work = await mkdtemp(join(tmpdir(), "genomics-cli-in-"));
  try {
    const filePath = join(work, "sample.txt");
    await writeFile(filePath, "hello genomics");
    const eager = await readInputAsFile(filePath, { lazy: false });
    assert.equal(eager.name, "sample.txt");
    assert.equal(eager.size, 14);
    assert.equal(await eager.text(), "hello genomics");

    const lazy = await readInputAsFile(filePath, { lazy: true });
    assert.equal(lazy.name, "sample.txt");
    assert.equal(lazy.size, 14);
    assert.equal(await lazy.slice(0, 5).text(), "hello");

    const emptyPath = join(work, "empty.txt");
    await writeFile(emptyPath, "");
    await assert.rejects(() => readInputAsFile(emptyPath), /is empty/);
    const emptyOk = await readInputAsFile(emptyPath, { allowEmpty: true });
    assert.equal(emptyOk.size, 0);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("writeStagedOutputs pins descriptor ownership before writing (mid-write ENOSPC, replacement, and dir swap)", async () => {
  const work = await mkdtemp(join(tmpdir(), "genomics-cli-fd-"));
  try {
    const encoder = new TextEncoder();

    // 1. Mid-write ENOSPC after exclusive open cleans up the owned .partial file completely
    const outEnospc = join(work, "out-enospc");
    const claimEnospc = await claimOutputDirectory(outEnospc);
    try {
      await assert.rejects(
        () =>
          writeStagedOutputs(
            claimEnospc.directory,
            [{ name: "a.json", bytes: encoder.encode("payload") }],
            {
              claim: claimEnospc,
              async openFn(p, flags) {
                const fh = await open(p, flags);
                return {
                  stat: () => fh.stat(),
                  close: () => fh.close(),
                  async writeFile() {
                    await fh.write(encoder.encode("par"));
                    const err = new Error("no space left");
                    err.code = "ENOSPC";
                    throw err;
                  },
                };
              },
            },
          ),
        { code: "ENOSPC" },
      );
      assert.deepEqual(await readdir(outEnospc), [OUTPUT_LOCK_FILE]);
    } finally {
      await claimEnospc.release({ removeDirIfEmpty: true });
    }
    assert.equal(existsSync(outEnospc), false);

    // 2. Pathname replacement before publication is detected via pre-write fd identity,
    // preserves replacement, and keeps lock. Perform the rename after closing the handle so
    // Windows NTFS does not reject renaming over an open handle with EPERM.
    const outRep = join(work, "out-midwrite-rep");
    const claimRep = await claimOutputDirectory(outRep);
    let partialSeen = null;
    try {
      await assert.rejects(
        () =>
          writeStagedOutputs(
            claimRep.directory,
            [{ name: "a.json", bytes: encoder.encode("mine") }],
            {
              claim: claimRep,
              async openFn(p, flags) {
                partialSeen = p;
                const fh = await open(p, flags);
                return {
                  stat: () => fh.stat(),
                  writeFile: (data) => fh.writeFile(data),
                  async close() {
                    await fh.close();
                    const repTmp = `${p}.rep`;
                    await writeFile(repTmp, "competitor-payload");
                    await rename(repTmp, p);
                  },
                };
              },
            },
          ),
        /modified or replaced before publication/,
      );
      assert.equal(await readFile(partialSeen, "utf8"), "competitor-payload");
    } finally {
      await claimRep.release();
    }
    assert.ok(existsSync(join(outRep, OUTPUT_LOCK_FILE)));

    // 3. Directory swap during staging refuses publish AND does NOT delete foreign .partial in
    // replacement dir. Close the handle first so Windows NTFS permits moving the directory.
    const outSwap = join(work, "out-midwrite-swap");
    const movedSwap = join(work, "out-midwrite-moved");
    const claimSwap = await claimOutputDirectory(outSwap);
    let foreignPartial = null;
    let claimReplacement = null;
    try {
      await assert.rejects(
        () =>
          writeStagedOutputs(
            claimSwap.directory,
            [{ name: "a.json", bytes: encoder.encode("mine") }],
            {
              claim: claimSwap,
              async openFn(p, flags) {
                foreignPartial = p;
                const fh = await open(p, flags);
                return {
                  stat: () => fh.stat(),
                  writeFile: (data) => fh.writeFile(data),
                  async close() {
                    await fh.close();
                    await rename(outSwap, movedSwap);
                    claimReplacement = await claimOutputDirectory(outSwap);
                    await writeFile(p, "foreign-partial");
                  },
                };
              },
            },
          ),
        /moved or replaced/,
      );
      assert.equal(await readFile(foreignPartial, "utf8"), "foreign-partial");
      assert.ok(existsSync(join(outSwap, OUTPUT_LOCK_FILE)));
    } finally {
      await claimSwap.release({ removeDirIfEmpty: true });
      await claimReplacement?.release();
    }
    assert.equal(await readFile(foreignPartial, "utf8"), "foreign-partial");

    // 4. handle.close() EIO propagates and triggers clean rollback (never silently publishes)
    const outCloseErr = join(work, "out-close-eio");
    const claimCloseErr = await claimOutputDirectory(outCloseErr);
    try {
      await assert.rejects(
        () =>
          writeStagedOutputs(
            claimCloseErr.directory,
            [{ name: "a.json", bytes: encoder.encode("payload") }],
            {
              claim: claimCloseErr,
              async openFn(p, flags) {
                const fh = await open(p, flags);
                return {
                  stat: () => fh.stat(),
                  writeFile: (data) => fh.writeFile(data),
                  async close() {
                    await fh.close();
                    const err = new Error("close flush I/O error");
                    err.code = "EIO";
                    throw err;
                  },
                };
              },
            },
          ),
        { code: "EIO" },
      );
      assert.deepEqual(await readdir(outCloseErr), [OUTPUT_LOCK_FILE]);
    } finally {
      await claimCloseErr.release({ removeDirIfEmpty: true });
    }
    assert.equal(existsSync(outCloseErr), false);

    // 5. stat() failure right after exclusive open marks rollback incomplete and retains lock
    const outStatErr = join(work, "out-stat-fail");
    const claimStatErr = await claimOutputDirectory(outStatErr);
    try {
      await assert.rejects(
        () =>
          writeStagedOutputs(
            claimStatErr.directory,
            [{ name: "a.json", bytes: encoder.encode("payload") }],
            {
              claim: claimStatErr,
              async openFn(p, flags) {
                const fh = await open(p, flags);
                return {
                  async stat() {
                    throw new Error("simulated fstat failure");
                  },
                  writeFile: (data) => fh.writeFile(data),
                  close: () => fh.close(),
                };
              },
            },
          ),
        /simulated fstat failure/,
      );
    } finally {
      await claimStatErr.release({ removeDirIfEmpty: true });
    }
    assert.ok(existsSync(join(outStatErr, OUTPUT_LOCK_FILE)));

    // 6. Signal while open("wx") is in flight retains lock (never leaves an unlocked partial)
    const outSigOpen = join(work, "out-sig-open");
    const claimSigOpen = await claimOutputDirectory(outSigOpen);
    const prevKill = process.kill;
    const prevExit = process.exit;
    let signaled = false;
    let lockAfterSignal = false;
    const recordSignal = () => {
      signaled = true;
      lockAfterSignal = existsSync(join(outSigOpen, OUTPUT_LOCK_FILE));
    };
    try {
      process.kill = recordSignal;
      process.exit = recordSignal;
      await assert.rejects(
        () =>
          writeStagedOutputs(
            claimSigOpen.directory,
            [{ name: "a.json", bytes: encoder.encode("payload") }],
            {
              claim: claimSigOpen,
              async openFn(p, flags) {
                const fh = await open(p, flags);
                // Simulate SIGTERM arriving after OS created the partial file, before openFn returns
                process.emit("SIGTERM");
                await fh.close();
                throw new Error("terminated by signal");
              },
            },
          ),
        /terminated by signal/,
      );
    } finally {
      process.kill = prevKill;
      process.exit = prevExit;
      await claimSigOpen.release();
    }
    assert.equal(signaled, true);
    assert.equal(lockAfterSignal, true, "lock must stay on disk when SIGTERM hits during open(wx)");
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
