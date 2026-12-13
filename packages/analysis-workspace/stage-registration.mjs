import { cp, mkdir } from "node:fs/promises";

await mkdir("public/registration", { recursive: true });
for (const file of ["syncro-registration.mjs", "syncro-registration.wasm"]) {
  await cp(new URL("../registration/wasm/" + file, import.meta.url), "public/registration/" + file);
}
