// A sidebar hint as the interface audit reads it (scripts/audit-interfaces.mjs): its visible words,
// the "i" of an info icon included and that icon's tooltip not, in at most 90 characters.
import { expect } from "@playwright/test";

export const HINT_MAX_CHARS = 90;

/** Expect a visible hint of exactly `text` and, with `detail`, an info icon whose tooltip says it. */
export async function expectHint(hint, text, detail = null) {
  await expect(hint).toBeVisible();
  const words = () => hint.evaluate((node) => {
    const copy = node.cloneNode(true);
    for (const tip of copy.querySelectorAll(".nd-info-tooltip")) tip.remove();
    return copy.textContent.replace(/\s+/g, " ").trim();
  });
  await expect.poll(words).toBe(detail ? `${text} i` : text);
  expect((await words()).length).toBeLessThanOrEqual(HINT_MAX_CHARS);
  const icon = hint.locator(".nd-info-icon");
  await expect(icon).toHaveCount(detail ? 1 : 0);
  if (!detail) return;
  const tooltip = icon.locator(".nd-info-tooltip");
  await expect(tooltip).toBeHidden();
  await icon.focus();
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toHaveText(detail);
  await icon.blur();
  await expect(tooltip).toBeHidden();
}
