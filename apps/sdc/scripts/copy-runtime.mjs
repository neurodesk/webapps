// Stage the ANTs N4 WebAssembly runtime that SyN-SDC's N4 worker imports by URL at run time
// (Vite cannot bundle Emscripten's pthread glue, which loads itself by its own file name), as
// apps/n4 does. public/n4/ is gitignored.
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";

const source = new URL("../../../packages/n4/wasm/", import.meta.url);
const target = new URL("../public/n4/", import.meta.url);

await rm(target, { recursive: true, force: true });
await mkdir(target, { recursive: true });
for (const name of ["n4-bias.mjs", "n4-bias.wasm"]) await cp(new URL(name, source), new URL(name, target));

// Stage the threaded topup WebAssembly (packages/topup build:wasm) that src/main.js starts by URL,
// with the FSL licence and the port's complete source (exes/topup), which the FSL licence
// requires to accompany it. public/topup-wasm/ is gitignored.
const topupSource = new URL("../../../packages/topup/wasm/", import.meta.url);
const topupTarget = new URL("../public/topup-wasm/", import.meta.url);
const topupCrate = new URL("../../../exes/topup/", import.meta.url);

await rm(topupTarget, { recursive: true, force: true });
await cp(topupSource, topupTarget, { recursive: true }).catch((error) => {
  if (error.code === "ENOENT") throw new Error("packages/topup/wasm is missing: run pnpm --filter @neurodesk/topup build:wasm.");
  throw error;
});
await rm(new URL("package.json", topupTarget), { force: true });
// .txt, so browsers show it rather than download it.
await cp(new URL("LICENCE.FSL", topupCrate), new URL("LICENCE.FSL.txt", topupTarget));

/** Source files of exes/topup, sorted, without build output. */
async function sourceFiles(dir, prefix = "") {
  const out = [];
  for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (entry.name === "target" || entry.name.startsWith(".")) continue;
    const url = new URL(entry.name + (entry.isDirectory() ? "/" : ""), dir);
    if (entry.isDirectory()) out.push(...await sourceFiles(url, `${prefix}${entry.name}/`));
    else if (entry.isFile()) out.push({ name: `${prefix}${entry.name}`, url });
  }
  return out;
}

/** A deterministic ustar archive (mtime 0, owner 0, mode 644), gzipped. */
async function tarGz(files, root) {
  const blocks = [];
  const field = (header, offset, length, value) => header.write(value, offset, length, "ascii");
  const octal = (value, length) => `${value.toString(8).padStart(length - 1, "0")}\0`;
  for (const { name, url } of files) {
    const body = await readFile(url);
    const path = `${root}/${name}`;
    if (Buffer.byteLength(path) > 100) throw new Error(`Path too long for ustar: ${path}`);
    const header = Buffer.alloc(512);
    field(header, 0, 100, path);
    field(header, 100, 8, octal(0o644, 8));
    field(header, 108, 8, octal(0, 8));
    field(header, 116, 8, octal(0, 8));
    field(header, 124, 12, octal((await stat(url)).size, 12));
    field(header, 136, 12, octal(0, 12));
    field(header, 148, 8, "        ");
    field(header, 156, 1, "0");
    field(header, 257, 6, "ustar\0");
    field(header, 263, 2, "00");
    let sum = 0;
    for (const byte of header) sum += byte;
    field(header, 148, 8, `${sum.toString(8).padStart(6, "0")}\0 `);
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks), { level: 9 });
}

await writeFile(new URL("topup-rs-source.tar.gz", topupTarget), await tarGz(await sourceFiles(topupCrate), "topup-rs"));
