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

  await page.reload();
  await page.locator('#pacsSection > summary').click();
  await expect(status).toContainText(/paired session is available/i);
  await expect(status).not.toContainText(/recover its jobs|Processing|GPU|tool/i);

  await connection.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(connection).toHaveAttribute('data-state', 'connected');
  await connection.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await expect(connection).toHaveAttribute('data-state', 'idle');
  await expect(status).not.toContainText(/Processing runs|GPU|tool|job/i);

  await page.context().route(`${origin}/**`, route => route.abort('connectionrefused'));
  await connection.locator('input[type="password"]').fill(token);
  await connection.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(connection).toHaveAttribute('data-state', 'error');
  await expect(status).toContainText(/Could not reach/i);
  await expect(status).not.toContainText(/Download and set up compute server|GPU|tool|job/i);
}
