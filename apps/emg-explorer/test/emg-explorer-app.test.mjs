import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { parseEmgInput } from "@neurodesk/emg-explorer";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const appDir = dirname(__dirname);
const contract = JSON.parse(readFileSync(join(appDir, "automation.json"), "utf8"));
const examples = JSON.parse(readFileSync(join(appDir, "examples.json"), "utf8"));
const html = readFileSync(join(appDir, "index.html"), "utf8");

test("each automated parameter has a form control and the example presets use supported options", () => {
  const { parameters } = contract.operations.analyze;
  for (const id of Object.keys(parameters)) {
    assert.ok(html.includes(`id="${id}"`), `Missing form control for ${id}`);
  }
  for (const example of examples) {
    for (const [id, value] of Object.entries(example.parameters)) {
      const spec = parameters[id];
      assert.ok(spec, `${example.id} sets an unknown parameter ${id}`);
      if (spec.enum) assert.ok(spec.enum.includes(value), `${example.id} sets unsupported ${id}=${value}`);
    }
  }
});

test("the two example presets interpret equivalent millivolt and microvolt traces identically", async () => {
  const cases = [
    ["hipbridge-prone-hip-extension", 0.125],
    ["biceps-pushups-fatigue", 125],
  ];
  for (const [id, amplitude] of cases) {
    const { parameters } = examples.find((example) => example.id === id);
    const csv = `Time,EMG\n0,0\n0.001,${amplitude}\n0.002,-${amplitude}\n0.003,0\n`;
    const trace = await parseEmgInput(new TextEncoder().encode(csv), { ...parameters, filename: "emg.csv" });
    assert.equal(trace.sampleRateHz, 1000, id);
    assert.equal(trace.outputUnit, "µV", id);
    assert.deepEqual(Array.from(trace.channels[0]), [0, 125, -125, 0], id);
  }
});
