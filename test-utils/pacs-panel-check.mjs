import { expect } from '@playwright/test';

/**
 * Exercise an app's PACS connection panel across all four connection states
 * (not connected, wrong code, connected, reload + connection lost) and assert
 * that it never surfaces compute-tool, job, simulated-result or GPU copy.
 */
export async function verifyPacsPanelStates(page, { origin, token, path = '/' }) {
  await page.goto(path);
  await page.locator('#pacsSection > summary').click();
  const connection = page.locator('#pacsSection nd-compute-connection');
  const status = connection.locator('[role="status"]');

  await expect(connection).toHaveAttribute('data-state', 'idle');
  await expect(status).not.toContainText(/Processing runs|GPU|tool|job/i);
  await expect(connection.getByRole('button', { name: 'Download and set up compute server' })).toBeHidden();
  const pacsSetup = page.locator('#pacsSection').getByRole('button', { name: 'Set up PACS gateway', exact: true });
  await expect(pacsSetup).toBeVisible();

  await connection.locator('input[type="text"]').fill(origin);
  await connection.locator('input[type="password"]').fill('wrong-code');
  await connection.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(connection).toHaveAttribute('data-state', 'error');
  await expect(status).toContainText(/rejected the pairing code/i);
  await expect(status).not.toContainText(/Processing|GPU|tool|job/i);

  await connection.locator('input[type="password"]').fill(token);
  await connection.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(connection).toHaveAttribute('data-state', 'connected');
  await expect(status.locator('.nd-message')).toHaveClass(/nd-message success/);
  await expect(status).toHaveText(`Connected to ${new URL(origin).host}`);
  await expect(status).not.toContainText(/Simulated|placeholder|GPU|nesvor|tool/i);
  await expect(pacsSetup).toBeVisible();
  const ownerCode = page.locator('#pacsSection code[id$="-owner-id"]');
  await expect(ownerCode).toBeVisible();
  const pairedOwnerId = (await ownerCode.textContent())?.trim();
  expect(pairedOwnerId).toMatch(/^[a-z0-9-]+$/i);

  // Verify shared spacing between the connection status, Owner ID, no-permission message, and buttons.
  const refreshBtn = page.locator('#pacsSection').getByRole('button', { name: 'Refresh permissions', exact: true });
  const capabilityNote = page.locator('#pacsSection nd-pacs-panel > p.nd-message');
  await expect(capabilityNote).toBeVisible();
  await expect(refreshBtn).toBeVisible();
  const gaps = await page.evaluate(() => {
    const rect = sel => document.querySelector(sel)?.getBoundingClientRect();
    const statusBox = rect('#pacsSection nd-compute-connection [role="status"] .nd-message');
    const ownerBox = document.querySelector('#pacsSection code[id$="-owner-id"]')?.closest('.nd-field')?.getBoundingClientRect();
    const noteBox = rect('#pacsSection nd-pacs-panel > p.nd-message');
    const buttons = [...document.querySelectorAll('#pacsSection nd-pacs-panel > button')].filter(b => !b.hidden);
    const [refreshBox, setupBox] = buttons.map(b => b.getBoundingClientRect());
    return {
      statusToOwner: Math.round(ownerBox.top - statusBox.bottom),
      ownerToNote: Math.round(noteBox.top - ownerBox.bottom),
      noteToRefresh: Math.round(refreshBox.top - noteBox.bottom),
      buttons: Math.round(setupBox.top - refreshBox.bottom),
    };
  });
  expect(gaps.statusToOwner, 'gap between connected message and Owner ID field').toBeGreaterThanOrEqual(4);
  expect(gaps.ownerToNote, 'gap between Owner ID field and no-permission message').toBeGreaterThanOrEqual(4);
  expect(gaps.noteToRefresh, 'gap between no-permission message and Refresh permissions').toBeGreaterThanOrEqual(4);
  expect(gaps.buttons, 'gap between Refresh permissions and Set up PACS gateway').toBeGreaterThanOrEqual(4);

  // Verify both ways into Standalone (top bar at top; PACS button opened by keyboard, scrolled &
  // focused at #standalone-pacs, returning focus to the button on close) at desktop and phone sizes.
  const originalViewport = page.viewportSize();
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    const bar = page.locator('.nd-app-bar:visible').first();
    const dialog = page.locator('#neurodeskStandaloneDialog');
    const body = dialog.locator('.nd-dialog-body');

    const menu = bar.locator('.nd-app-bar__disclosure');
    // The shell rearranges the bar in the frame after a resize.
    if (viewport.width <= 1240) await menu.click();
    else await expect(menu).toHaveCount(0);
    await bar.getByRole('button', { name: 'Standalone', exact: true }).click();
    await expect(dialog).toBeVisible({ timeout: 15000 });
    const headings = await dialog.locator('section > h3').allTextContents();
    expect(headings.at(-1)).toBe('PACS archive');
    expect(headings[0]).not.toBe('PACS archive');
    expect(await body.evaluate(el => el.scrollTop)).toBe(0);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    await pacsSetup.scrollIntoViewIfNeeded();
    await pacsSetup.focus();
    await page.keyboard.press('Enter');
    await expect(dialog).toBeVisible({ timeout: 15000 });
    const pacsPos = await dialog.evaluate(el => {
      const dialogBody = el.querySelector('.nd-dialog-body');
      const heading = el.querySelector('#standalone-pacs');
      const bodyRect = dialogBody.getBoundingClientRect();
      const headRect = heading.getBoundingClientRect();
      return {
        scrollTop: dialogBody.scrollTop,
        offsetFromBodyTop: Math.round(headRect.top - bodyRect.top),
        bodyHeight: Math.round(bodyRect.height),
        activeId: document.activeElement?.id || '',
      };
    });
    expect(pacsPos.scrollTop, `${viewport.width}: dialog scrolled to PACS section`).toBeGreaterThan(0);
    expect(pacsPos.offsetFromBodyTop, `${viewport.width}: PACS heading in view near top`).toBeGreaterThanOrEqual(-4);
    expect(pacsPos.offsetFromBodyTop, `${viewport.width}: PACS heading in view near top`).toBeLessThan(pacsPos.bodyHeight / 2);
    expect(pacsPos.activeId, `${viewport.width}: focus moved to #standalone-pacs`).toBe('standalone-pacs');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(pacsSetup, `${viewport.width}: focus returns to Set up PACS gateway on close`).toBeFocused();
  }
  if (originalViewport) await page.setViewportSize(originalViewport);

  await page.reload();
  await page.locator('#pacsSection > summary').click();
  await expect(status).toContainText(/paired session is available/i);
  await expect(status).not.toContainText(/recover its jobs|Processing|GPU|tool/i);

  await connection.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(connection).toHaveAttribute('data-state', 'connected');
  await expect(ownerCode).toHaveText(pairedOwnerId);
  await connection.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await expect(ownerCode).toBeHidden();
  await expect(connection).toHaveAttribute('data-state', 'idle');
  await expect(status).not.toContainText(/Processing runs|GPU|tool|job/i);

  await page.context().route(`${origin}/**`, route => route.abort('connectionrefused'));
  await connection.locator('input[type="password"]').fill(token);
  await connection.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(connection).toHaveAttribute('data-state', 'error');
  await expect(status).toContainText(/Could not reach/i);
  await expect(status).not.toContainText(/Download and set up compute server|GPU|tool|job/i);
}
