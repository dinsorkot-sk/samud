import { expect, test } from '@playwright/test';
import { injectAuthSession, mockSseBus, signupTenantViaApi } from './helpers/samud';

test.describe('Public Pages', () => {
  test('a first visit follows the browser language and the phone header does not overlap', async ({ browser, baseURL }) => {
    for (const [locale, signIn] of [['th-TH', 'เข้าสู่ระบบ'], ['en-US', 'Sign in']] as const) {
      for (const width of [320, 390]) {
        const context = await browser.newContext({ baseURL, locale, viewport: { width, height: 844 } });
        const page = await context.newPage();
        await page.goto('/', { waitUntil: 'networkidle' });
        const header = page.getByRole('banner');
        const name = await header.getByText('SAMUD ERP', { exact: true }).boundingBox();
        const language = await header.getByRole('button', { name: 'Switch language' }).boundingBox();
        expect(name!.x + name!.width).toBeLessThanOrEqual(language!.x);
        // the footer uses two columns from the same left edge as its copyright line
        const footer = page.getByRole('contentinfo');
        const left = async (text: string) => Math.round((await footer.getByText(text).first().boundingBox())!.x);
        const first = locale === 'th-TH' ? 'ผลิตภัณฑ์' : 'Product';
        const second = locale === 'th-TH' ? 'แหล่งข้อมูล' : 'Resources';
        expect(await left(first)).toBe(await left('All rights reserved'));
        expect(await left(second)).toBeGreaterThan(await left(first));
        expect(await left(locale === 'th-TH' ? 'กฎหมาย' : 'Legal')).toBe(await left(first));
        // no link text is cut off
        expect(await footer.locator('a, a *').evaluateAll((els) => els.filter((e) => e.clientWidth > 0 && e.scrollWidth > e.clientWidth + 1).length)).toBe(0);
        await header.getByRole('button').last().click();
        await expect(page.getByRole('dialog').getByRole('link', { name: signIn, exact: true }).last()).toBeVisible();
        await context.close();
      }
    }
  });

  test('renders Landing (/), Pricing (/pricing), Docs (/docs, /docs/build-module), and Updates (/updates)', async ({ page }) => {
    // 1. Landing page (/)
    await page.goto('/', { waitUntil: 'networkidle' });
    await expect(page).toHaveTitle(/SAMUD ERP/);
    // the test browser asks for Thai, so a first visit is in Thai
    await expect(page.getByRole('link', { name: 'ดูแพ็กเกจและราคา' })).toBeVisible();

    // 2. Pricing (/pricing) — Starter, Pro, Enterprise
    await page.goto('/pricing', { waitUntil: 'networkidle' });
    await expect(page).toHaveTitle(/Pricing/);
    await expect(page.getByText('Starter', { exact: true }).first()).toBeVisible();
    await expect(page.getByText('Pro', { exact: true }).first()).toBeVisible();
    await expect(page.getByText('Enterprise', { exact: true }).first()).toBeVisible();

    // 3. Docs (/docs) — category filtering and search
    await page.goto('/docs', { waitUntil: 'networkidle' });
    await expect(page).toHaveTitle(/Docs & User Manual/);

    // Filter by category "Studio & AI"
    await page.getByRole('button', { name: 'Studio & AI' }).click();
    await expect(page.getByText('ออกแบบระบบด้วย Studio & AI Studio Copilot').first()).toBeVisible();
    await expect(page.getByText('เริ่มต้นใช้งาน & ตั้งค่าบริษัท (Quick Start)')).toHaveCount(0);

    // Switch back to all and test search filtering
    await page.getByRole('button', { name: 'ทั้งหมด' }).click();
    const searchInput = page.locator('input[type="text"], input[type="search"]').first();
    await searchInput.fill('Reconciliation');
    await expect(page.getByText('ขั้นตอนขาย → ออกใบกำกับภาษี → รับชำระ → กระทบยอด').first()).toBeVisible();

    // Search with no match shows empty state and Reset works
    await searchInput.fill('zzznonexistentquery999');
    await expect(page.locator('#quick-start')).toHaveCount(0);
    await page.getByRole('button', { name: /Clear search/i }).click();
    await expect(page.locator('#quick-start')).toBeVisible();

    // 4. Docs developer guide (/docs/build-module)
    await page.goto('/docs/build-module', { waitUntil: 'networkidle' });
    await expect(page).toHaveTitle(/Build Your Own Module/);
    await expect(page.getByText('1. Choose Your Extension Approach')).toBeVisible();
    await expect(page.getByText('3. Starter Pack Manifest, Versions & Prerequisites')).toBeVisible();
    await expect(page.getByText('pnpm check:concept')).toBeVisible();

    // 5. Updates (/updates) — renders changelog and category filter buttons
    await page.goto('/updates', { waitUntil: 'networkidle' });
    await expect(page).toHaveTitle(/Updates & Changelog/);
    await expect(page.getByText(/Full Sales, Purchasing & Inventory Flows/i)).toBeVisible();
    await expect(page.getByText(/Accounting Core, Thai Tax Reports/i)).toBeVisible();
  });
});

test.describe('Authentication Lifecycle & Middleware', () => {
  test.use({ locale: 'en-US' }); // the English texts; auth.spec.ts signs in with the Thai ones

  test('validates /signup (invalid slug, short password, duplicate slug 409)', async ({ page, request }) => {
    test.setTimeout(60_000);
    const existing = await signupTenantViaApi(request, { prefix: 'dup' });

    await page.goto('/signup?plan=pro', { waitUntil: 'networkidle' });

    // Invalid slug & <12 char password client-side validation
    await page.getByLabel(/Workspace Slug/i).fill('A!');
    await page.getByLabel(/Admin Name/i).fill('Test Admin');
    await page.getByLabel(/Work Email/i).fill('invalid-test@example.com');
    await page.getByRole('textbox', { name: /Password/i }).fill('short123');
    await page.getByRole('button', { name: /Create Workspace/i }).click();

    await expect(page.getByText(/Workspace slug must be at least 3 characters|Use lowercase letters/i)).toBeVisible();
    await expect(page.getByText(/Password must be at least 12 characters/i)).toBeVisible();

    // Duplicate slug -> 409 conflict alert
    await page.getByLabel(/Workspace Slug/i).fill(existing.slug);
    await page.getByLabel(/Admin Name/i).fill('Dup Admin');
    await page.getByLabel(/Work Email/i).fill(`dup+${existing.slug}@example.com`);
    await page.getByRole('textbox', { name: /Password/i }).fill('ValidPassword!123');
    await page.getByRole('button', { name: /Create Workspace/i }).click();

    await expect(page.getByText(/Workspace slug is already taken/i)).toBeVisible({ timeout: 10_000 });
  });

  test('enforces auth & guest middleware, validates /login, preserves ?redirect=, and logs out cleanly', async ({ page, request }) => {
    test.setTimeout(60_000);
    const tenant = await signupTenantViaApi(request, { prefix: 'auth' });

    // 1. Unauthenticated /app redirects to /login?redirect=/app (or %2Fapp)
    await page.goto('/app', { waitUntil: 'networkidle' });
    await expect(page).toHaveURL(/\/login\?redirect=(?:%2F|\/)app/);

    // 2. Empty submit triggers client-side validation
    await page.getByRole('button', { name: /^Sign in$/i }).click();
    await expect(page.getByText(/Login or email is required/i)).toBeVisible();
    await expect(page.getByText(/Password is required/i)).toBeVisible();

    // 3. Wrong password shows error alert
    await page.getByLabel(/Workspace/i).fill(tenant.slug);
    await page.getByLabel(/^Login$/i).fill(tenant.email);
    await page.getByRole('textbox', { name: /Password/i }).fill('WrongPassword!999');
    await page.getByRole('button', { name: /^Sign in$/i }).click();
    await expect(page.getByText(/Invalid|incorrect|Unauthorized|failed|Unable to sign in/i).first()).toBeVisible({ timeout: 10_000 });
    await expect(page).toHaveURL(/\/login/);

    // 4. Valid login preserves ?redirect=/settings/security
    await page.goto('/login?redirect=%2Fsettings%2Fsecurity', { waitUntil: 'networkidle' });
    await page.getByLabel(/Workspace/i).fill(tenant.slug);
    await page.getByLabel(/^Login$/i).fill(tenant.email);
    await page.getByRole('textbox', { name: /Password/i }).fill(tenant.password);
    await page.getByRole('button', { name: /^Sign in$/i }).click();
    await page.waitForURL((url) => url.pathname === '/settings/security', { timeout: 15_000 });
    await expect(page.getByRole('heading', { name: 'Security Settings' })).toBeVisible({ timeout: 15_000 });

    // 5. Guest middleware redirects signed-in user away from /login and /signup
    await page.goto('/login');
    await expect(page).toHaveURL(/\/app/, { timeout: 15_000 });
    await page.goto('/signup');
    await expect(page).toHaveURL(/\/app/, { timeout: 15_000 });

    // 6. Logout via user dropdown clears session and redirects to /login
    const userMenuButton = page.getByRole('button', { name: tenant.name }).last();
    await expect(userMenuButton).toBeVisible({ timeout: 15_000 });
    await userMenuButton.click();
    await page.getByRole('menuitem', { name: /Sign out|ออกจากระบบ/i }).click();
    await page.waitForURL(/\/login/, { timeout: 15_000 });

    // Confirm session is cleared: /app now redirects back to /login
    await page.goto('/app');
    await expect(page).toHaveURL(/\/login/, { timeout: 15_000 });
  });
});

test.describe('Sign-in pages in Thai', () => {
  test('show no English sentences and follow the language button', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 780 });
    for (const [path, heading] of [
      ['/login', 'เข้าสู่ระบบ SAMUD'],
      ['/signup', 'สมัครใช้งาน SAMUD'],
      ['/login/verify?challengeToken=x', 'ยืนยันตัวตนอีกขั้น'],
      ['/login/recover?challengeToken=x', 'กู้คืนบัญชี'],
    ] as const) {
      await page.goto(path, { waitUntil: 'networkidle' });
      await expect(page.getByText(heading, { exact: true }).first()).toBeVisible();
      await expect(page.getByRole('link', { name: 'กลับหน้าแรก' })).toBeVisible();
      const text = await page.locator('body').innerText();
      expect(text, path).not.toMatch(/sign in|sign up|back to|password|your|code/i);
      expect(await page.evaluate(() => document.documentElement.scrollWidth), path).toBeLessThanOrEqual(360);
    }

    await page.goto('/login', { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'เข้าสู่ระบบ' }).click();
    await expect(page.getByText('กรุณากรอกรหัสผ่าน')).toBeVisible();
    await page.getByRole('button', { name: 'Switch language' }).click();
    await page.getByRole('menuitem', { name: /English/ }).click();
    await expect(page.getByText('Sign in to SAMUD')).toBeVisible();
  });
});

test.describe('Security Settings (/settings/security)', () => {
  test.use({ locale: 'en-US' }); // the English texts; auth.spec.ts signs in with the Thai ones

  test('creates and revokes an API key, validates password mismatch, and changes password', async ({ page, request }) => {
    test.setTimeout(60_000);
    const tenant = await signupTenantViaApi(request, { prefix: 'sec' });
    await injectAuthSession(page, tenant.accessToken, { companyId: tenant.companyId, locale: 'en' });

    await page.goto('/settings/security');
    await expect(page.getByRole('heading', { name: 'Security Settings' })).toBeVisible({ timeout: 15_000 });

    // 1. Create API key -> one-time token modal
    await page.getByLabel(/Key name/i).fill('E2E CI Key');
    const apiKeyCard = page.locator('form').filter({ hasText: 'Create API key' });
    await apiKeyCard.getByLabel(/Current password/i).fill(tenant.password);
    await page.getByRole('button', { name: 'Create API key' }).click();

    const tokenDialog = page.getByRole('dialog');
    await expect(tokenDialog.getByText('API key created')).toBeVisible({ timeout: 10_000 });
    await expect(tokenDialog.locator('code')).toContainText(/^nx1\./);
    await tokenDialog.getByRole('button', { name: 'Done' }).click();

    // Key appears in session table as Active -> Revoke it
    await expect(page.getByRole('cell', { name: 'E2E CI Key' })).toBeVisible();
    await expect(page.getByRole('cell', { name: 'Active' })).toBeVisible();
    await page.getByRole('table').getByRole('button', { name: 'Revoke' }).click();

    const revokeDialog = page.getByRole('dialog');
    await expect(revokeDialog.getByRole('heading', { name: 'Revoke API key' })).toBeVisible();
    await revokeDialog.getByRole('button', { name: 'Revoke key' }).click();
    await expect(page.getByRole('cell', { name: 'Revoked' })).toBeVisible({ timeout: 10_000 });

    // 2. Change password — mismatch validation first
    const pwdForm = page.locator('form').filter({ hasText: 'Update password' });
    await pwdForm.getByLabel(/^Current password/i).fill(tenant.password);
    await pwdForm.getByLabel(/^New password/i).fill('NewStrongPass!9876');
    await pwdForm.getByLabel(/Confirm new password/i).fill('DifferentPass!9876');
    await pwdForm.getByRole('button', { name: 'Update password' }).click();
    await expect(page.getByText('Passwords do not match.')).toBeVisible();

    // 3. Valid password change -> signs out & redirects to /login -> login works with new password
    const newPassword = 'NewStrongPass!9876';
    const confirmPwdInput = pwdForm.getByLabel(/Confirm new password/i);
    await confirmPwdInput.fill(newPassword);
    await confirmPwdInput.blur();
    await expect(page.getByText('Passwords do not match.')).toBeHidden({ timeout: 5_000 });
    await pwdForm.getByRole('button', { name: 'Update password' }).click();
    await page.waitForURL(/\/login/, { timeout: 15_000 });

    await page.goto('/login', { waitUntil: 'networkidle' });
    await page.getByLabel(/Workspace/i).fill(tenant.slug);
    await page.getByLabel(/^Login$/i).fill(tenant.email);
    await page.getByRole('textbox', { name: /Password/i }).fill(newPassword);
    await page.getByRole('button', { name: /^Sign in$/i }).click();
    await page.waitForURL(/\/app/, { timeout: 15_000 });
  });
});

test.describe('Invitations & MFA UI', () => {
  test.use({ locale: 'en-US' }); // the English texts; auth.spec.ts signs in with the Thai ones

  test('handles /invitations/accept missing token, validation, and invalid token error', async ({ page }) => {
    // Missing token warning
    await page.goto('/invitations/accept', { waitUntil: 'networkidle' });
    await expect(page.getByText('Invalid invitation link')).toBeVisible();
    await expect(page.getByText('Missing invitation token')).toBeVisible();

    // With token: password length & mismatch validation
    await page.goto('/invitations/accept?token=nx1.fake.invalidtokenvalue', { waitUntil: 'networkidle' });
    await expect(page.getByText('Accept invitation')).toBeVisible();
    await page.getByLabel(/Full name/i).fill('Invited Staff');
    await page.getByLabel(/^Password/i).fill('short');
    await page.getByLabel(/Confirm password/i).fill('mismatch');
    await page.getByRole('button', { name: 'Activate account' }).click();
    await expect(page.getByText('Password must be at least 12 characters.')).toBeVisible();
    await expect(page.getByText('Passwords do not match.')).toBeVisible();

    // Valid inputs with invalid token -> API error alert
    await page.getByLabel(/^Password/i).fill('ValidInvitePass!123');
    const confirmInvitePwd = page.getByLabel(/Confirm password/i);
    await confirmInvitePwd.fill('ValidInvitePass!123');
    await confirmInvitePwd.blur();
    await expect(page.getByText('Passwords do not match.')).toBeHidden({ timeout: 5_000 });
    await page.getByRole('button', { name: 'Activate account' }).click();
    await expect(page.getByText(/Invalid or expired invitation|Unable to accept|Authentication unavailable/i).first()).toBeVisible({ timeout: 20_000 });
  });

  test('renders /mfa/enroll (unauthenticated, invalid password error, valid start)', async ({ page, request }) => {
    test.setTimeout(60_000);
    // 1. /mfa/enroll unauthenticated warning
    await page.goto('/mfa/enroll', { waitUntil: 'networkidle' });
    await expect(page.getByText('Sign in required')).toBeVisible();

    // 2. /mfa/enroll authenticated: invalid password shows error alert
    const tenant = await signupTenantViaApi(request, { prefix: 'mfa' });
    await injectAuthSession(page, tenant.accessToken, { companyId: tenant.companyId, locale: 'en' });

    await page.goto('/mfa/enroll', { waitUntil: 'networkidle' });
    await page.getByLabel(/Confirm current password/i).fill('WrongPassword!999');
    await page.getByRole('button', { name: 'Generate authenticator secret' }).click();
    await expect(page.getByText(/Invalid|incorrect|Unauthorized|Authentication unavailable|Unable to start/i).first()).toBeVisible({ timeout: 20_000 });

    // 3. Valid enrollment response renders authenticator secret and confirmation form
    await page.route('**/api/auth/mfa/enroll', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          enrollmentId: 'enr-e2e-001',
          secret: 'JBSWY3DPEHPK3PXP',
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        }),
      }),
    );
    await page.getByLabel(/Confirm current password/i).fill(tenant.password);
    await page.getByRole('button', { name: 'Generate authenticator secret' }).click();
    await expect(page.getByText('JBSWY3DPEHPK3PXP')).toBeVisible({ timeout: 10_000 });
  });

  test('renders /login/verify and /login/recover missing-session and validation states', async ({ page }) => {
    // 1. /login/verify missing challenge warning & with challengeToken validation
    await page.goto('/login/verify', { waitUntil: 'networkidle' });
    await expect(page.getByText('Verification session missing')).toBeVisible();

    await page.goto('/login/verify?challengeToken=test-challenge-token', { waitUntil: 'networkidle' });
    await expect(page.getByRole('heading', { name: 'Two-factor verification' })).toBeVisible();
    await page.getByRole('button', { name: 'Verify code' }).click();
    await expect(
      page.locator('[data-slot="error"]', { hasText: 'Enter the 6-digit code from your authenticator app.' }),
    ).toBeVisible();

    // 2. /login/recover missing challenge warning & with challengeToken validation
    // Clear sessionStorage set by /login/verify?challengeToken=... above
    await page.evaluate(() => sessionStorage.removeItem('samud_mfa_challenge'));
    await page.goto('/login/recover', { waitUntil: 'networkidle' });
    await expect(page.getByText('Verification session missing')).toBeVisible();

    await page.goto('/login/recover?challengeToken=test-challenge-token', { waitUntil: 'networkidle' });
    await expect(page.getByText('Account recovery')).toBeVisible();
    await page.getByLabel(/Recovery code/i).fill('too-short-code');
    await page.getByRole('button', { name: 'Recover account' }).click();
    await expect(page.getByText('Enter a valid 43-character recovery code.')).toBeVisible();
  });
});

test.describe('Customer Portal (/portal)', () => {
  test('shows missing token warning and invalid token error state', async ({ page }) => {
    await page.goto('/portal', { waitUntil: 'networkidle' });
    await expect(page.getByText('Missing portal token')).toBeVisible();

    await page.route('**/api/portal/read', (route) =>
      route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({ message: 'Invalid or expired portal token' }),
      }),
    );

    await page.goto('/portal?token=nxp1.demo.invalidtoken', { waitUntil: 'networkidle' });
    await expect(page.getByText('Portal link unavailable or expired')).toBeVisible();
  });

  test('renders shared document title, status badge, formatted fields, financial summary, and messages for valid token', async ({ page }) => {
    await mockSseBus(page);
    await page.route('**/api/portal/read', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          model: 'x_move',
          id: 42,
          values: {
            x_name: 'INV/2026/0042',
            x_state: 'posted',
            currency: 'THB',
            partner_name: 'Acme Thailand Co., Ltd.',
            tax_id: '0105560123456',
            invoice_date: '2026-12-15',
            amount_untaxed: 10000,
            amount_tax: 700,
            amount_total: 10700,
            amount_residual: 10700,
          },
          messages: [
            {
              id: 1,
              date: '2026-12-15T09:30:00Z',
              subject: 'Invoice Issued',
              body: 'Thank you for your business. Payment is due within 30 days.',
            },
          ],
        }),
      }),
    );

    await page.goto('/portal?token=nxp1.demo.validtoken123', { waitUntil: 'networkidle' });

    await expect(page).toHaveTitle(/INV\/2026\/0042 — SAMUD Portal/);
    await expect(page.getByRole('heading', { name: 'INV/2026/0042' })).toBeVisible();
    await expect(page.getByText('Posted', { exact: true }).first()).toBeVisible();
    await expect(page.getByText('Acme Thailand Co., Ltd.').first()).toBeVisible();
    await expect(page.getByText('Untaxed Amount').first()).toBeVisible();
    await expect(page.getByText('Total', { exact: true }).first()).toBeVisible();
    await expect(page.getByText('Amount Due').first()).toBeVisible();
    await expect(page.getByText('Invoice Issued').first()).toBeVisible();
    await expect(page.getByText('Thank you for your business. Payment is due within 30 days.').first()).toBeVisible();
  });
});
