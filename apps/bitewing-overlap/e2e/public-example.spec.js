import { readFileSync } from "node:fs";
import { publicDentalTest } from "../../../test-utils/public-dental.mjs";

publicDentalTest(JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8")));
