import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  activateThbCurrency,
  createUserViaApi,
  injectAuthSession,
  loginViaApi,
  mockSseBus,
  signupTenantViaApi,
  type SignedUpTenant,
} from './helpers/samud';

async function selectUiOption(page: Page, trigger: Locator, optionName: string | RegExp): Promise<void> {
  await trigger.click();
  const listbox = page.getByRole('listbox');
  await expect(listbox).toBeVisible();
  await listbox.getByRole('option', { name: optionName }).first().click();
}

test.describe('Admin Console, RBAC & Platform Control Plane', () => {
  test.describe.configure({ mode: 'serial' });

  let tenant: SignedUpTenant;

  test.beforeAll(async ({ request }) => {
    test.setTimeout(120_000);
    tenant = await signupTenantViaApi(request, { prefix: 'adm', plan: 'pro' });
  });

  test('/admin/company: apply starter pack via confirmation modal and update company name & VAT/lock fields', async ({
    page,
    request,
  }) => {
    test.setTimeout(90_000);
    // Activate THB so th_accounting can be applied from /admin/company UI
    await activateThbCurrency(request, tenant.accessToken, tenant.companyId);

    await injectAuthSession(page, tenant.accessToken, { companyId: tenant.companyId });
    await page.goto('/admin/company');
    await expect(page.getByRole('heading', { name: 'Company Setup & Starter Packs' })).toBeVisible({ timeout: 15_000 });

    // 1. Starter Packs table loads and applies th_accounting via confirmation modal
    const accountingRow = page.locator('table tbody tr', { hasText: 'th_accounting' });
    await expect(accountingRow).toBeVisible({ timeout: 15_000 });
    await accountingRow.getByRole('button', { name: 'Apply Pack' }).click();

    const applyDialog = page.getByRole('dialog');
    await expect(applyDialog).toBeVisible();
    await expect(applyDialog.getByText(/Apply Starter Pack/i)).toBeVisible();
    await applyDialog.getByRole('button', { name: 'Confirm & Apply' }).click();

    await expect(applyDialog).toBeHidden({ timeout: 45_000 });
    await expect(page.getByText(/Applied th_accounting \(v/)).toBeVisible({ timeout: 20_000 });

    // 2. Update company name and optional VAT field (available after th_accounting)
    const updatedCompanyName = `SAMUD E2E Co ${tenant.slug.slice(-4)}`;
    const nameInput = page.getByPlaceholder('Acme Thailand Co., Ltd.');
    await expect(nameInput).toBeEnabled({ timeout: 15_000 });
    await nameInput.fill(updatedCompanyName);

    const vatInput = page.getByPlaceholder('0105551234567');
    const hasVatField = await vatInput.isVisible().catch(() => false);
    if (hasVatField) {
      await vatInput.fill('0105551234567');
    }

    // Verify Soft Lock Date and Hard Lock Date labels are rendered
    await expect(page.getByText('Soft Lock Date')).toBeVisible();
    await expect(page.getByText('Hard Lock Date')).toBeVisible();

    await page.getByRole('button', { name: 'Save Company' }).click();
    await expect(page.getByText(/Company saved/i).first()).toBeVisible({ timeout: 15_000 });

    // Reload and verify persisted company details
    await page.reload();
    await expect(page.getByPlaceholder('Acme Thailand Co., Ltd.')).toHaveValue(updatedCompanyName, {
      timeout: 30_000,
    });
    if (hasVatField) {
      await expect(page.getByPlaceholder('0105551234567')).toHaveValue('0105551234567');
    }
  });

  test('/admin/users: list users, edit user (groups, password reset, active toggle) & invite modal validation', async ({
    page,
    request,
  }) => {
    test.setTimeout(90_000);
    const staffLogin = `staff+${tenant.slug}@example.com`;
    const staffInitialPass = 'StaffInitPass!1234';
    const staffNewPass = 'StaffNewPass!5678';

    await createUserViaApi(request, tenant.accessToken, {
      name: 'E2E Staff Member',
      login: staffLogin,
      password: staffInitialPass,
      adminPassword: tenant.password,
      groupCodes: ['base.group_user'],
      companyId: tenant.companyId,
    });

    await injectAuthSession(page, tenant.accessToken, { companyId: tenant.companyId });
    await page.goto('/admin/users');
    await expect(page.getByRole('heading', { name: 'Users & Invitations' })).toBeVisible({ timeout: 15_000 });

    // 1. Users table lists both admin and staff user
    await expect(page.locator('table tbody tr', { hasText: tenant.email })).toBeVisible({ timeout: 15_000 });
    const staffRow = page.locator('table tbody tr', { hasText: staffLogin });
    await expect(staffRow).toBeVisible({ timeout: 15_000 });
    await expect(staffRow).toContainText('Active');

    // 2. Open Edit User modal for staff user
    await staffRow.getByRole('button', { name: 'Edit' }).click();
    const editDialog = page.getByRole('dialog');
    await expect(editDialog).toBeVisible();
    await expect(editDialog.getByText(/Edit User: E2E Staff Member/)).toBeVisible();

    // 2a. Reset staff user's password via admin password reset sub-form
    await editDialog.getByLabel(/Your Admin Password/i).fill(tenant.password);
    await editDialog.getByLabel(/^New Password/i).fill(staffNewPass);
    await editDialog.getByLabel(/^Confirm Password/i).fill(staffNewPass);
    await editDialog.getByRole('button', { name: 'Reset Password' }).click();
    await expect(page.getByText(/Password reset/i).first()).toBeVisible({ timeout: 15_000 });

    // Verify the new password actually works via /api/auth/login
    const loginResult = await loginViaApi(request, {
      tenant: tenant.slug,
      login: staffLogin,
      password: staffNewPass,
    });
    expect(loginResult.accessToken).toBeTruthy();

    // 2b. Assign an additional group (e.g. base.group_erp_manager) & toggle active off -> save
    const erpManagerCheckbox = editDialog.getByRole('checkbox', { name: /base\.group_erp_manager/i });
    if (await erpManagerCheckbox.isVisible()) {
      await erpManagerCheckbox.click();
    }
    await editDialog.getByRole('checkbox', { name: 'User account is active' }).click();
    await editDialog.getByRole('button', { name: 'Save User Access' }).click();
    await expect(editDialog).toBeHidden({ timeout: 15_000 });
    await expect(page.getByText(/User updated/i).first()).toBeVisible({ timeout: 15_000 });

    // 3. Open Invite User modal and verify client-side validation
    await page.getByRole('button', { name: 'Invite User' }).first().click();
    const inviteDialog = page.getByRole('dialog');
    await expect(inviteDialog).toBeVisible();

    await inviteDialog.getByRole('button', { name: 'Send Invitation' }).click();
    await expect(inviteDialog.getByText('Email address is required.')).toBeVisible();
    await expect(inviteDialog.getByText('Your admin password is required to send an invitation.')).toBeVisible();

    await inviteDialog.getByPlaceholder('colleague@company.com').fill('not-an-email');
    await inviteDialog.getByRole('button', { name: 'Send Invitation' }).click();
    await expect(inviteDialog.getByText('Enter a valid email address.')).toBeVisible();

    await inviteDialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(inviteDialog).toBeHidden();
  });

  test('/admin/roles: list groups, create custom group e2e.reviewer, add model row with CRUD & scope, and confirm elevated save', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await injectAuthSession(page, tenant.accessToken, { companyId: tenant.companyId });

    await page.goto('/admin/roles');
    await expect(page.getByRole('heading', { name: 'Roles & Access Control' })).toBeVisible({ timeout: 15_000 });

    // 1. Verify existing groups loaded in the Role Group selector
    const groupSelect = page.locator('#role-group-select');
    await expect(groupSelect).toBeVisible({ timeout: 15_000 });

    // 2. Create custom role group e2e.reviewer
    await page.getByRole('button', { name: 'New Role Group' }).click();
    const createGroupDialog = page.getByRole('dialog');
    await expect(createGroupDialog).toBeVisible();
    await createGroupDialog.getByPlaceholder('Sales / User').fill('E2E Reviewer');
    await createGroupDialog.getByPlaceholder('x_sales.user').fill('e2e.reviewer');
    await createGroupDialog.getByRole('button', { name: 'Create Group' }).click();
    await expect(createGroupDialog).toBeHidden({ timeout: 15_000 });
    await expect(page.getByText(/Role group created/i).first()).toBeVisible({ timeout: 15_000 });

    // Newly created group has no model permissions yet
    await expect(page.getByText('No model permissions configured')).toBeVisible({ timeout: 15_000 });

    // 3. Add model access row (res.partner) with initial scope 'Company only'
    await page.getByRole('button', { name: 'Add Model' }).first().click();
    const addModelDialog = page.getByRole('dialog');
    await expect(addModelDialog).toBeVisible();
    await addModelDialog.getByPlaceholder('x_sale_order').fill('res.partner');
    await addModelDialog.getByRole('button', { name: 'Add to Matrix' }).click();
    await expect(addModelDialog).toBeHidden();

    const partnerRow = page.locator('table tbody tr', { hasText: 'res.partner' });
    await expect(partnerRow).toBeVisible();

    // 4. Toggle Create and Write checkboxes & change record scope to Own records
    await partnerRow.getByRole('checkbox', { name: 'Create res.partner' }).click();
    await partnerRow.getByRole('checkbox', { name: 'Write res.partner' }).click();
    const scopeTrigger = partnerRow.getByRole('combobox', { name: 'Record scope for res.partner' });
    await selectUiOption(page, scopeTrigger, 'Own records');

    // 5. Save Permissions -> triggers Elevated Permission Confirmation Modal
    await page.getByRole('button', { name: 'Save Permissions' }).click();
    const elevatedDialog = page.getByRole('dialog');
    await expect(elevatedDialog).toBeVisible();
    await expect(elevatedDialog.getByText('Confirm Elevated Permission Changes')).toBeVisible();
    await expect(elevatedDialog.getByText(/res\.partner: granting Create, Write/)).toBeVisible();

    await elevatedDialog.getByRole('button', { name: 'Confirm & Save' }).click();
    await expect(elevatedDialog).toBeHidden({ timeout: 15_000 });
    await expect(page.getByText(/Permissions saved/i).first()).toBeVisible({ timeout: 15_000 });

    // Verify row persisted (New badge gone, checkboxes checked)
    await expect(partnerRow.getByText('New')).toBeHidden({ timeout: 15_000 });
    await expect(partnerRow.getByRole('checkbox', { name: 'Read res.partner' })).toBeChecked();
    await expect(partnerRow.getByRole('checkbox', { name: 'Create res.partner' })).toBeChecked();
    await expect(partnerRow.getByRole('checkbox', { name: 'Write res.partner' })).toBeChecked();
  });

  test('/platform/tenants: non-default tenant admin sees 403 unauthorized warning banner', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await injectAuthSession(page, tenant.accessToken, { companyId: tenant.companyId });

    await page.goto('/platform/tenants');
    await expect(page.getByRole('heading', { name: 'Tenant Control Plane' })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('Platform administrator access required')).toBeVisible({ timeout: 15_000 });
  });

  test('/platform/tenants (mocked super-admin): tenant table, plan change select, and suspend/activate modal', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await mockSseBus(page);

    const mockTenants: Array<{
      slug: string;
      name: string;
      plan: 'starter' | 'pro' | 'enterprise';
      status: 'active' | 'suspended';
      createdAt: string;
    }> = [
      {
        slug: 'acme-th',
        name: 'Acme Thailand',
        plan: 'starter',
        status: 'active',
        createdAt: '2026-01-15T08:00:00.000Z',
      },
      {
        slug: 'beta-corp',
        name: 'Beta Corp',
        plan: 'pro',
        status: 'suspended',
        createdAt: '2026-02-20T08:00:00.000Z',
      },
    ];

    const planRequests: Array<{ slug: string; plan: string }> = [];
    const statusRequests: Array<{ slug: string; status: string }> = [];

    await page.route('**/api/platform/tenants**', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      const path = url.pathname.replace(/^\/api/, '');
      const method = req.method();

      const fulfillJson = (status: number, data: unknown) =>
        route.fulfill({
          status,
          contentType: 'application/json',
          body: JSON.stringify(data),
        });

      if (path === '/platform/tenants' && method === 'GET') {
        return fulfillJson(200, { tenants: mockTenants });
      }

      const planMatch = path.match(/^\/platform\/tenants\/([^/]+)\/plan$/);
      if (planMatch && method === 'POST') {
        const slug = decodeURIComponent(planMatch[1]!);
        const body = req.postDataJSON() as { plan: 'starter' | 'pro' | 'enterprise' };
        planRequests.push({ slug, plan: body.plan });
        const target = mockTenants.find((t) => t.slug === slug);
        if (target) target.plan = body.plan;
        return fulfillJson(200, target ?? { slug, plan: body.plan });
      }

      const statusMatch = path.match(/^\/platform\/tenants\/([^/]+)\/status$/);
      if (statusMatch && method === 'POST') {
        const slug = decodeURIComponent(statusMatch[1]!);
        const body = req.postDataJSON() as { status: 'active' | 'suspended' };
        statusRequests.push({ slug, status: body.status });
        const target = mockTenants.find((t) => t.slug === slug);
        if (target) target.status = body.status;
        return fulfillJson(200, target ?? { slug, status: body.status });
      }

      return route.fallback();
    });

    await injectAuthSession(page, tenant.accessToken, { companyId: tenant.companyId });
    await page.goto('/platform/tenants');

    await expect(page.getByRole('heading', { name: 'Tenant Control Plane' })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('2 tenants')).toBeVisible({ timeout: 15_000 });

    const acmeRow = page.locator('table tbody tr', { hasText: 'acme-th' });
    const betaRow = page.locator('table tbody tr', { hasText: 'beta-corp' });
    await expect(acmeRow).toBeVisible();
    await expect(betaRow).toBeVisible();
    await expect(acmeRow).toContainText('Active');
    await expect(betaRow).toContainText('Suspended');

    // Change plan for Acme Thailand from Starter -> Pro
    const acmePlanTrigger = acmeRow.getByRole('combobox', { name: 'Subscription plan for Acme Thailand' });
    await selectUiOption(page, acmePlanTrigger, 'Pro');
    await expect.poll(() => planRequests.length).toBe(1);
    expect(planRequests[0]).toEqual({ slug: 'acme-th', plan: 'pro' });

    // Suspend Acme Thailand via confirmation modal
    await acmeRow.getByRole('button', { name: 'Suspend' }).click();
    const statusDialog = page.getByRole('dialog');
    await expect(statusDialog).toBeVisible();
    await expect(statusDialog.getByText('Suspend Tenant')).toBeVisible();
    await statusDialog.getByRole('button', { name: 'Confirm Suspend' }).click();
    await expect(statusDialog).toBeHidden({ timeout: 15_000 });
    await expect(acmeRow).toContainText('Suspended');
    expect(statusRequests[0]).toEqual({ slug: 'acme-th', status: 'suspended' });

    // Reactivate Acme Thailand via confirmation modal
    await acmeRow.getByRole('button', { name: 'Activate' }).click();
    await expect(statusDialog).toBeVisible();
    await expect(statusDialog.getByText('Activate Tenant')).toBeVisible();
    await statusDialog.getByRole('button', { name: 'Confirm Activate' }).click();
    await expect(statusDialog).toBeHidden({ timeout: 15_000 });
    await expect(acmeRow).toContainText('Active');
    expect(statusRequests[1]).toEqual({ slug: 'acme-th', status: 'active' });
  });

  test('Real RBAC negative checks: non-admin user (base.group_user) is blocked (403) from Studio/Admin/Platform routes and Admin nav is hidden', async ({
    page,
    request,
  }) => {
    test.setTimeout(90_000);
    const userLogin = `rbac+${tenant.slug}@example.com`;
    const userPassword = 'RegularUserPass!1234';

    await createUserViaApi(request, tenant.accessToken, {
      name: 'Regular Non-Admin User',
      login: userLogin,
      password: userPassword,
      adminPassword: tenant.password,
      groupCodes: ['base.group_user'],
      companyId: tenant.companyId,
    });

    const userSession = await loginViaApi(request, {
      tenant: tenant.slug,
      login: userLogin,
      password: userPassword,
    });

    await injectAuthSession(page, userSession.accessToken, { companyId: tenant.companyId });

    // 1. Visit /app and verify Admin Console nav items are hidden
    await page.goto('/app');
    await expect(page.getByText('Regular Non-Admin User').first()).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('Admin Console')).toBeHidden();
    await expect(page.getByRole('link', { name: 'Models & Fields' })).toBeHidden();
    await expect(page.getByRole('link', { name: 'Users & Invites' })).toBeHidden();
    await expect(page.getByRole('link', { name: 'Roles & Access' })).toBeHidden();
    await expect(page.getByRole('link', { name: 'Company & Packs' })).toBeHidden();
    await expect(page.getByRole('link', { name: 'Plan & Billing' })).toBeHidden();
    await expect(page.getByRole('link', { name: 'Tenant Control Plane' })).toBeHidden();

    // 2. Verify all 6 protected routes are blocked with 403
    const protectedRoutes = [
      '/studio/models',
      '/admin/users',
      '/admin/roles',
      '/admin/company',
      '/admin/billing',
      '/platform/tenants',
    ];

    for (const routePath of protectedRoutes) {
      const response = await page.goto(routePath);
      const status = response?.status() ?? 200;
      const bodyText = (await page.locator('body').textContent()) ?? '';
      expect(
        status === 403 || /403|Permission Denied|Administrator access is required/i.test(bodyText),
        `Expected ${routePath} to be blocked with 403 for non-admin user (got HTTP ${status})`,
      ).toBeTruthy();
    }
  });

  test('/admin/billing: plan badge, active status, usage meters, and invalid license key error', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await injectAuthSession(page, tenant.accessToken, { companyId: tenant.companyId });

    await page.goto('/admin/billing');
    await expect(page.getByRole('heading', { name: 'Plan & Billing' })).toBeVisible({ timeout: 15_000 });

    // Verify plan badge, active status, and workspace slug
    await expect(page.getByText('Pro Plan')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('Active', { exact: true }).first()).toBeVisible();
    // the sidebar workspace badge shows the slug too: check the one on the billing page
    await expect(page.locator('span.font-mono', { hasText: tenant.slug })).toBeVisible();

    // Verify Users & Companies usage meters (UProgress renders role="progressbar" with % label)
    await expect(page.getByText('Users', { exact: true })).toBeVisible();
    await expect(page.getByText('Companies', { exact: true })).toBeVisible();
    await expect(page.getByText(/^\d+ \/ \d+/).first()).toBeVisible();
    await expect(page.getByRole('progressbar')).toHaveCount(2);

    // Test invalid license key activation shows error alert
    const keyInput = page.getByPlaceholder('NX1.eyJ...');
    await keyInput.fill('NX1.invalid-license-payload.bad-sig');
    await page.getByRole('button', { name: 'Activate Key' }).click();

    await expect(
      page.locator('[role="alert"], .text-error').filter({ hasText: /invalid|license|key|signature|malformed|error|unable/i }).first(),
    ).toBeVisible({ timeout: 15_000 });
  });
});
