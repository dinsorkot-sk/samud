import { expect, type Page } from '@playwright/test';

/** Collects console errors / page errors so a test can assert none happened. */
export function trackConsoleErrors(page: Page, ignore: RegExp[] = []): string[] {
  const errors: string[] = [];
  // hydration mismatch warnings: tracked in #171
  const ignored = [/Hydration completed but contains mismatches/, /favicon/i, /fonts\.(googleapis|gstatic)/i, /Failed to load resource/i, /\[Vue warn\]/, ...ignore];
  page.on('console', (msg) => {
    if (msg.type() === 'error' && !ignored.some((r) => r.test(msg.text()))) errors.push(msg.text());
  });
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  return errors;
}

/** Open a record form of a window action and wait until it has loaded. */
export async function openRecord(page: Page, action: string, id: number): Promise<void> {
  await page.goto(`/app/${action}/${id}`);
  await expect(page.getByTestId('record-title')).toBeVisible();
  await expect(page.getByTestId('record-title')).not.toHaveText(/^#?$/);
  await expect(page.getByText(/กำลังโหลดแบบฟอร์ม|Loading form/)).toHaveCount(0, { timeout: 30_000 });
}

/** Press a workflow button on the open form (confirming the modal when asked); resolves with the API status. */
async function press(page: Page, action: string): Promise<number> {
  const btn = page.getByTestId(`record-button-${action}`);
  await expect(btn).toBeEnabled();
  const response = page.waitForResponse((r) => r.url().includes('/button') && r.request().method() === 'POST', { timeout: 45_000 });
  await btn.click();
  const confirm = page.getByTestId('confirm-action');
  await Promise.race([
    confirm.waitFor({ state: 'visible', timeout: 3_000 }).then(() => confirm.click()).catch(() => undefined),
    response,
  ]);
  return (await response).status();
}

export async function pressButton(page: Page, action: string): Promise<void> {
  const status = await press(page, action);
  if (status >= 400) {
    await expect(page.getByTestId('record-error')).toBeVisible();
    throw new Error(`${action} failed: ${await page.getByTestId('record-error').innerText()}`);
  }
  await expect(page.getByTestId('record-error')).toHaveCount(0);
}

/** Press a workflow button that must fail; returns the error text shown on the form. */
export async function pressButtonExpectError(page: Page, action: string): Promise<string> {
  expect(await press(page, action)).toBeGreaterThanOrEqual(400);
  const err = page.getByTestId('record-error');
  await expect(err).toBeVisible();
  return (await err.innerText()).trim();
}

/** Wait until the Vue app is mounted on the server-rendered page (input typed before hydration can be lost). */
export async function waitForHydration(page: Page): Promise<void> {
  await page.waitForFunction(() => Boolean((document.querySelector('#__nuxt') as { __vue_app__?: unknown } | null)?.__vue_app__));
}
