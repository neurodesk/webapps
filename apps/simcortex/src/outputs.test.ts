import { describe, expect, it } from "vitest";
import { OUTPUT_KEYS } from "./api/types";
import { readme } from "./compute/io/package";

// outputs.js is plain JavaScript (no declarations); type the parts this test uses.
interface Outputs {
  OUTPUT_GROUPS: { id: string; title: string; keys: string[] }[];
  OUTPUT_NOTES: Record<string, string>;
  isViewable(entry: object): boolean;
  outputLabel(entry: object): string;
}
const { OUTPUT_GROUPS, OUTPUT_NOTES, isViewable, outputLabel }: Outputs = await import("./outputs.js" as string);

const entry = (key: string, kind: string, extra: Record<string, unknown> = {}) => ({ key, kind, label: key, ...extra });

describe("result rows", () => {
  it("open volumes and model surfaces in the viewer, but not the soft ribbon map", () => {
    expect(isViewable(entry("seg9", "volume"))).toBe(true);
    expect(isViewable(entry("t1w_mni", "volume"))).toBe(true);
    expect(isViewable(entry("lh_white_mni", "surface"))).toBe(true);
    expect(isViewable(entry("lh_white_mni_largest", "surface", { postprocessed: true }))).toBe(false);
    expect(isViewable(entry("ribbon_prob", "volume"))).toBe(false);
  });

  it("never call the ribbon map a probability, and explain what it is", () => {
    const label = outputLabel(entry("ribbon_prob", "volume"));
    expect(label).not.toMatch(/probab/i);
    expect(OUTPUT_NOTES.ribbon_prob).toMatch(/signed distance/);
    expect(OUTPUT_NOTES.ribbon_prob).toMatch(/neither a calibrated probability/i);
    const archiveReadme = readme("full");
    expect(archiveReadme).toMatch(/ribbon_prob/);
    expect(archiveReadme).toMatch(/signed\s+distance/);
    expect(archiveReadme).toMatch(/neither a calibrated probability/i);
  });

  it("list every packaged output except the archive exactly once", () => {
    const keys = OUTPUT_GROUPS.flatMap((group) => group.keys);
    expect(new Set(keys).size).toBe(keys.length);
    expect([...keys].sort()).toEqual(OUTPUT_KEYS.filter((key) => key !== "archive").sort());
  });
});
