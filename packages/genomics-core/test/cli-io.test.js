import assert from "node:assert/strict";
import { existsSync, linkSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  OUTPUT_LOCK_FILE,
  assertPlainOptions,
  claimOutputDirectory,
  parseBooleanOption,
  parseNumericOption,
  parseStringOption,
  readInputAsFile,
  rejectDisallowedOptions,
  rejectEmptyStringOptions,
  safeOutputStem,
  validateCacheDir,
  writeStagedOutputs,
} from "../src/cli-io.js";

test("option validators enforce strict plain objects, numeric bounds, enums, and hygiene", () => {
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
  assert.equal(safeOutputStem(".hidden.vcf.gz", /\.vcf(?:\.gz)?$/i, "fallback"), "hidden");
  assert.equal(safeOutputStem("...vcf", /\.vcf$/i, "fallback"), "fallback");
});

test("claimOutputDirectory enforces exclusivity, refuses symlinks and non-empty directories", async () => {
  const work = await mkdtemp(join(tmpdir(), "genomics-cli-io-"));
  try {
    const out = join(work, "out");
    const claim = await claimOutputDirectory(out);
    assert.ok(existsSync(join(out, OUTPUT_LOCK_FILE)));
    await assert.rejects(() => claimOutputDirectory(out), /already in use|not empty/);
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

test("writeStagedOutputs publishes atomically and rolls back cleanly on collision or unsupported link", async () => {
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

    // Rollback on second file failure (simulated ENOTSUP) removes first published file too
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

    // Duplicate case-insensitive filename rejected
    const outDup = join(work, "out-dup");
    const claimDup = await claimOutputDirectory(outDup);
    try {
      await assert.rejects(
        () =>
          writeStagedOutputs(claimDup.directory, [
            { name: "Report.json", bytes: new Uint8Array(1) },
            { name: "report.json", bytes: new Uint8Array(1) },
          ], { claim: claimDup }),
        /Duplicate output filename/,
      );
    } finally {
      await claimDup.release({ removeDirIfEmpty: true });
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("readInputAsFile supports both eager File and lazy openAsBlob access", async () => {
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
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
