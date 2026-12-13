import { test, expect } from "@playwright/test";
import { openGame } from "./open-game.js";

test.setTimeout(150000);

async function openSprint(page) {
  await page.setViewportSize({ width: 820, height: 620 });
  const errors = [];
  const posts = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/scores*", (route) => {
    if (route.request().method() === "POST") posts.push(route.request().postData());
    return route.fulfill({ json: { total: 0, scores: [] } });
  });
  await openGame(page);
  const sprint = page.getByRole("radio", { name: /Sprint/ });
  await page.getByRole("radio", { name: /Trunk run/ }).press("ArrowRight");
  await expect(sprint).toBeChecked();
  return { ocean: page.locator("#ocean"), sprint, errors, posts };
}

test("Controls and Leaderboard work without browser popover support", async ({ page }) => {
  await page.addInitScript(() => {
    delete HTMLElement.prototype.showPopover;
    delete HTMLElement.prototype.popover;
  });
  const { ocean, errors, posts } = await openSprint(page);
  const controls = page.locator("#instructions");
  await expect(page.locator("#controls-help")).toBeHidden();
  await controls.click();
  await expect(controls).toHaveAttribute("aria-expanded", "true");
  await page.locator("#speed").fill("3");
  await page.keyboard.press("Escape");
  await expect(controls).toBeFocused();
  await expect(page.locator("#controls-help")).toBeHidden();
  await page.locator("#rankings").click();
  await expect(page.locator("#board-title")).toBeVisible();
  await page.getByRole("button", { name: "Close leaderboard" }).click();
  await expect(page.locator("#rankings")).toBeFocused();
  await page.setViewportSize({ width: 844, height: 390 });
  await page.locator("#play").click();
  await expect(ocean).toHaveAttribute("data-state", "running");
  await expect(page.locator("#boost")).toHaveAccessibleDescription("Max speed");
  const stats = await page.locator("#stats").boundingBox();
  const hint = await page.locator("#hint").boundingBox();
  expect(hint.y).toBeGreaterThanOrEqual(stats.y + stats.height);
  expect(posts).toEqual([]);
  expect(errors).toEqual([]);
});

test("the leaderboard and interactive brain map follow the selected track", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const { ocean, sprint, errors, posts } = await openSprint(page);
  await page.locator("#rankings").click();
  await expect(page.locator("#board-title")).toBeVisible();
  await expect(page.locator("#board-title")).toHaveText("Sprint leaderboard");
  await page.keyboard.press("Escape");
  await page.locator("#explore").click();
  await expect(ocean).toHaveAttribute("data-state", "map");
  await expect(page.locator("#map-title")).toContainText("Sprint");
  await expect(ocean).toHaveAttribute("data-camera-position", /^\[/);
  for (const key of ["ArrowRight", "="]) {
    const before = await ocean.getAttribute("data-camera-position");
    await page.keyboard.press(key);
    await expect(ocean).not.toHaveAttribute("data-camera-position", before);
  }
  await page.mouse.move(280, 290);
  await page.mouse.down();
  await page.mouse.move(350, 230, { steps: 3 });
  await page.mouse.up();
  await page.screenshot({ path: test.info().outputPath("brain-map.png") });
  await page.keyboard.press("Escape");
  await expect(ocean).toHaveAttribute("data-state", "ready");
  await expect(sprint).toBeChecked();
  await expect(page.locator("#explore")).toBeFocused();
  expect(posts).toEqual([]);
  expect(errors).toEqual([]);
});

test("boost recharges and a Sprint saves local goals without posting a score", async ({ page }) => {
  const { ocean, sprint, errors, posts } = await openSprint(page);
  await page.locator("#audio").click();
  await expect(page.locator("#audio")).toHaveAttribute("aria-pressed", "false");
  await page.locator("#play").click();
  await expect(page.locator("#stats")).toBeVisible();
  await page.keyboard.down("e");
  await expect(ocean).toHaveAttribute("data-boosting", "true");
  await page.keyboard.up("e");
  await expect(ocean).toHaveAttribute("data-boosting", "false");
  await expect.poll(async () => Number(await ocean.getAttribute("data-rings")), {
    timeout: 30000,
  }).toBeGreaterThan(0);
  await expect(ocean).toHaveAttribute("data-fuel", "1");
  await page.keyboard.press("Space");
  await expect(ocean).toHaveAttribute("data-state", "paused");
  const count = await ocean.getAttribute("data-rings");
  await expect(page.locator("#ring-count")).toHaveText(`${count}/5`);
  await page.locator("#play").click();
  await expect(ocean).toHaveAttribute("data-state", "complete", { timeout: 90000 });
  await expect(page.locator("#record")).toHaveText("New personal best!");
  await expect(page.locator("#goals .earned").first()).toBeVisible();
  await expect(page.locator("#goals")).toContainText("Finish achieved");
  await page.locator("#menu-button").click();
  await page.reload();
  await expect(page.locator("#play")).toBeEnabled({ timeout: 60000 });
  await expect(sprint).toBeChecked();
  await expect(sprint.locator(".earned").first()).toBeVisible();
  await expect(sprint).toHaveAccessibleName(/Personal best .* points/);
  await expect(page.locator("#audio")).toHaveAttribute("aria-pressed", "false");
  expect(posts).toEqual([]);
  expect(errors).toEqual([]);
});
