import assert from "node:assert/strict";
import fs, { mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runIntervalTools } from "../src/node.js";

test("interval CLI streams both tracks without a whole-file read", async (t) => {
  const work = await mkdtemp(join(tmpdir(), "interval-stream-"));
  const trackA = join(work, "first.bed");
  const trackB = join(work, "second.bed");
  try {
    await writeFile(trackA, "chr1\t0\t50\n");
    await writeFile(trackB, "chr1\t30\t60\n");
    const readFile = fs.readFile;
    t.mock.method(fs, "readFile", (path, ...args) => {
      if (path === trackA || path === trackB) throw new Error("Buffered an entire interval track");
      return readFile(path, ...args);
    });
    syncBuiltinESMExports();
    const result = await runIntervalTools({ trackA, trackB, outputDir: join(work, "out") });
    assert.equal(result.summary.totalResultBp, 20);
    assert.equal(result.summary.unionBp, 60);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await rm(work, { recursive: true, force: true });
  }
});

test("CLI runIntervalTools handles R scientific-notation BED and chr-prefix mismatches", async () => {
  const work = await mkdtemp(join(tmpdir(), "interval-tools-edge-"));
  try {
    const pathR = join(work, "windows_R.bed");
    const pathPlain = join(work, "windows_plain.bed");
    const pathB = join(work, "cpg.bed");
    const pathEns = join(work, "ens_22.bed");
    const pathUcsc = join(work, "ucsc_chr22.bed");

    await writeFile(pathR, "chr1\t1e+05\t2e+05\tw1\nchr1\t900000\t1e+06\tw2\n");
    await writeFile(pathPlain, "chr1\t100000\t200000\tw1\nchr1\t900000\t1000000\tw2\n");
    await writeFile(pathB, "chr1\t150000\t250000\tc1\nchr1\t950000\t1050000\tc2\n");
    await writeFile(pathEns, "22\t100\t500\tg1\n");
    await writeFile(pathUcsc, "chr22\t200\t400\tcpg1\n");

    const resR = await runIntervalTools({
      trackA: pathR,
      trackB: pathB,
      outputDir: join(work, "out-r"),
      options: { op: "intersect" },
    });
    const resPlain = await runIntervalTools({
      trackA: pathPlain,
      trackB: pathB,
      outputDir: join(work, "out-plain"),
      options: { op: "intersect" },
    });
    assert.equal(resR.summary.resultCount, resPlain.summary.resultCount);
    assert.equal(resR.summary.totalResultBp, resPlain.summary.totalResultBp);
    assert.equal(resR.summary.totalResultBp, 100000);

    const resChr = await runIntervalTools({
      trackA: pathEns,
      trackB: pathUcsc,
      outputDir: join(work, "out-chr"),
      options: { op: "subtract" },
    });
    assert.equal(resChr.summary.resultCount, 2);
    assert.equal(resChr.summary.totalResultBp, 200);
    assert.ok(resChr.summary.warnings.some((w) => /chr/i.test(w)));

    const pathGenome = join(work, "ucsc.genome");
    await writeFile(pathGenome, "chr21\t50\nchr22\t1000\n");
    const resComp = await runIntervalTools({
      trackA: pathEns,
      trackB: pathGenome,
      outputDir: join(work, "out-comp"),
      options: { op: "complement" },
    });
    assert.equal(resComp.summary.resultCount, 3);
    assert.equal(resComp.summary.totalResultBp, 650);
    assert.ok(resComp.summary.warnings.some((w) => /genome bounds/i.test(w) && /chr22/.test(w)));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
