import { expect, test } from '@playwright/test';

const TENANT = process.env.PLAYWRIGHT_TENANT || 'default';
const LOGIN_EMAIL = process.env.PLAYWRIGHT_EMAIL || '';
const LOGIN_PASSWORD = process.env.PLAYWRIGHT_PASSWORD || '';
const ACTION_XML_ID = process.env.PLAYWRIGHT_ACTION_XML_ID || '';

test.use({ locale: 'en-US' });

test.describe('Public SaaS Funnel', () => {
  test('navigates Landing (/) -> Pricing (/pricing) -> Signup (/signup)', async ({ page }) => {
    await page.goto('/');
    await expect(page).toHaveTitle(/SAMUD ERP/);

    const pricingLink = page.getByRole('link', { name: /View Pricing/i }).first();
    await expect(pricingLink).toBeVisible();
    await pricingLink.click();

    await expect(page).toHaveURL(/\/pricing/);
    await expect(page).toHaveTitle(/Pricing/);
    await expect(page.getByText('Starter', { exact: true }).first()).toBeVisible();
    await expect(page.getByText('Pro', { exact: true }).first()).toBeVisible();

    const trialLink = page.getByRole('link', { name: /Start 14-Day Trial/i }).first();
    await expect(trialLink).toBeVisible();
    await trialLink.click();

    await expect(page).toHaveURL(/\/signup/);
    await expect(page).toHaveTitle(/Create Workspace/);
    await expect(page.getByLabel(/Workspace Slug/i)).toBeVisible();
    await expect(page.getByLabel(/Work Email/i)).toBeVisible();
    await expect(page.getByRole('textbox', { name: /Password/i })).toBeVisible();
  });
});

test.describe('Authenticated Studio & Dynamic Workspace', () => {
  test('visits Studio (/studio/models, /studio/views) and Dynamic Workspace (/app/[actionXmlId] List/Kanban/Pivot/Graph/Form)', async ({ page }) => {
    // signup installs the base modules of a new tenant (slow while other workers use the same API)
    test.setTimeout(150_000);
    if (LOGIN_EMAIL && LOGIN_PASSWORD) {
      await page.goto('/login', { waitUntil: 'networkidle' });
      await page.getByLabel(/Workspace/i).fill(TENANT);
      await page.getByLabel(/^Login$/i).fill(LOGIN_EMAIL);
      await page.getByRole('textbox', { name: /Password/i }).fill(LOGIN_PASSWORD);
      await page.getByRole('button', { name: /Sign in|Log in|Continue/i }).click();
    } else {
      const slug = `e2e-${Date.now().toString(36)}`;
      await page.goto('/signup?plan=pro', { waitUntil: 'networkidle' });
      await page.getByLabel(/Workspace Slug/i).fill(slug);
      await page.getByLabel(/Admin Name/i).fill('E2E Admin');
      await page.getByLabel(/Work Email/i).fill(`admin+${slug}@example.com`);
      await page.getByRole('textbox', { name: /Password/i }).fill('SamudSmokeTest!123');
      await page.getByRole('button', { name: /Create Workspace|Sign up|Continue/i }).click();
    }

    await page.waitForURL(/\/app/, { timeout: 60_000 });

    // Studio: Models
    await page.goto('/studio/models');
    await expect(page).toHaveURL(/\/studio\/models/);
    await expect(page).toHaveTitle(/Studio Models/);
    await expect(page.getByRole('button', { name: /New Model/i }).first()).toBeVisible();

    // Studio: Views
    await page.goto('/studio/views');
    await expect(page).toHaveURL(/\/studio\/views/);
    await expect(page).toHaveTitle(/Views, Buttons & Menus/);
    await expect(page.getByRole('tab', { name: /View Designer/i }).first()).toBeVisible();
    await expect(page.getByRole('tab', { name: /Buttons & Server Actions/i }).first()).toBeVisible();
    await expect(page.getByRole('tab', { name: /Menus & Window Actions/i }).first()).toBeVisible();

    // Dynamic Workspace: /app/[actionXmlId]
    if (ACTION_XML_ID) {
      await page.goto(`/app/${encodeURIComponent(ACTION_XML_ID)}`);
    } else {
      await page.goto('/app');
      const firstActionLink = page.locator('a[href^="/app/"]:not([href="/app/pos"]):not([href="/app/reconciliation"]):not([href="/app/todos"])').first();
      await expect(firstActionLink).toBeVisible();
      await firstActionLink.click();
    }

    await expect(page).toHaveURL(/\/app\/[^/]+/);

    // Switch through List, Kanban, Pivot, Graph views
    for (const mode of ['List', 'Kanban'] as const) {
      const modeButton = page.getByRole('button', { name: new RegExp(`^${mode}$`, 'i') }).first();
      await expect(modeButton).toBeVisible();
      await modeButton.click();
    }
    for (const mode of ['Pivot', 'Graph'] as const) {
      await page.getByTestId('list-more').click();
      await page.getByRole('menuitem', { name: mode }).click();
    }

    // Open Form view (/app/[actionXmlId]/new)
    const newButton = page.getByRole('button', { name: /^New Record$/i }).or(page.getByRole('link', { name: /^New Record$/i }));
    await expect(newButton.first()).toBeVisible();
    await newButton.first().click();
    await expect(page).toHaveURL(/\/app\/[^/]+\/new/);
  });
});
