import { spawnSync } from "node:child_process";

const res = spawnSync(process.execPath, ["--test", "test/config.test.js"], { stdio: "inherit" });
process.exit(res.status ?? 1);
