import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  activateThbCurrency,
  applyPacks,
  injectAuthSession,
  signupTenantViaApi,
  type SignedUpTenant,
} from './helpers/samud';

async function selectUiOption(page: Page, trigger: Locator, optionName: string | RegExp): Promise<void> {
  await trigger.click();
  const listbox = page.getByRole('listbox');
  await expect(listbox).toBeVisible();
  await listbox.getByRole('option', { name: optionName }).first().click();
}

test.describe('No-Code Studio Builder', () => {
  test.describe.configure({ mode: 'serial' });

  let tenant: SignedUpTenant;

  test.beforeAll(async ({ request }) => {
    test.setTimeout(120_000);
    tenant = await signupTenantViaApi(request, { prefix: 'studio' });
  });

  test('Studio Models & Model Designer: validation, live & draft creation, typed fields, rec_name, mixin, and revisions', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await injectAuthSession(page, tenant.accessToken, { companyId: tenant.companyId });

    // 1. /studio/models — list models & validation on non-x_ model name
    await page.goto('/studio/models');
    await expect(page.getByRole('heading', { name: 'Studio Models' })).toBeVisible({ timeout: 15_000 });

    await page.getByRole('button', { name: 'New Model' }).first().click();
    const createDialog = page.getByRole('dialog');
    await expect(createDialog).toBeVisible();

    await createDialog.getByPlaceholder('x_sale_order').fill('invalid_ticket');
    await createDialog.getByRole('button', { name: 'Create Model' }).click();
    await expect(
      createDialog.getByText(/Model name must start with x_/i),
    ).toBeVisible();

    // 2. Create live custom model x_e2e_ticket
    await createDialog.getByPlaceholder('x_sale_order').fill('x_e2e_ticket');
    await createDialog.getByPlaceholder('Sales Order').fill('E2E Ticket');
    await createDialog.getByRole('button', { name: 'Create Model' }).click();
    await expect(createDialog).toBeHidden({ timeout: 20_000 });

    const ticketRow = page.locator('table tbody tr', { hasText: 'x_e2e_ticket' });
    await expect(ticketRow).toBeVisible({ timeout: 15_000 });
    await expect(ticketRow).toContainText('E2E Ticket');

    // 3. Stage a draft model to verify draft mode & revision listing
    await page.getByRole('button', { name: 'New Model' }).first().click();
    await expect(createDialog).toBeVisible();
    await createDialog.getByPlaceholder('x_sale_order').fill('x_e2e_draft_item');
    await createDialog.getByPlaceholder('Sales Order').fill('Draft Item');
    await createDialog.getByRole('checkbox', { name: /Stage in a draft revision/i }).click();
    await createDialog.getByRole('button', { name: 'Create Model' }).click();
    await expect(createDialog).toBeHidden({ timeout: 25_000 });

    // 4. Open Model Designer for x_e2e_ticket
    await ticketRow.getByRole('link', { name: 'Design' }).click();
    await page.waitForURL(/\/studio\/models\/x_e2e_ticket/, { timeout: 15_000 });
    await expect(page.getByRole('heading', { name: /x_e2e_ticket/ })).toBeVisible({ timeout: 15_000 });

    // Helper to add a field via the Add Field modal
    const addField = async (opts: {
      name: string;
      label: string;
      type: 'char' | 'float' | 'selection' | 'boolean' | 'date';
      required?: boolean;
      selectionOptions?: Array<[string, string]>;
    }) => {
      await page.getByRole('button', { name: 'Add Field' }).first().click();
      const dialog = page.getByRole('dialog');
      await expect(dialog).toBeVisible();

      await dialog.getByPlaceholder('x_customer_ref').fill(opts.name);
      await dialog.getByPlaceholder('Customer Reference').fill(opts.label);

      if (opts.type !== 'char') {
        const typeTrigger = dialog.getByRole('combobox').first();
        await selectUiOption(page, typeTrigger, new RegExp(`^${opts.type}$`));
      }

      if (opts.type === 'selection' && opts.selectionOptions && opts.selectionOptions.length > 0) {
        const [firstKey, firstLabel] = opts.selectionOptions[0]!;
        await dialog.getByPlaceholder('key (e.g. draft)').first().fill(firstKey);
        await dialog.getByPlaceholder('Label (e.g. Draft)').first().fill(firstLabel);

        for (let i = 1; i < opts.selectionOptions.length; i += 1) {
          const [key, label] = opts.selectionOptions[i]!;
          await dialog.getByRole('button', { name: 'Add Option' }).click();
          await dialog.getByPlaceholder('key (e.g. draft)').nth(i).fill(key);
          await dialog.getByPlaceholder('Label (e.g. Draft)').nth(i).fill(label);
        }
      }

      if (opts.required) {
        await dialog.getByRole('checkbox', { name: 'Required' }).click();
      }

      await dialog.getByRole('button', { name: 'Add Field' }).click();
      await expect(dialog).toBeHidden({ timeout: 20_000 });
      await expect(page.locator('table tbody tr', { hasText: opts.name })).toBeVisible({ timeout: 15_000 });
    };

    // 5. Add char, float, selection, boolean, date fields
    await addField({ name: 'x_title', label: 'Title', type: 'char', required: true });
    await addField({ name: 'x_hours', label: 'Estimated Hours', type: 'float' });
    await addField({
      name: 'x_status',
      label: 'Status',
      type: 'selection',
      selectionOptions: [
        ['open', 'Open'],
        ['done', 'Done'],
      ],
    });
    await addField({ name: 'x_urgent', label: 'Urgent', type: 'boolean' });
    await addField({ name: 'x_due_date', label: 'Due Date', type: 'date' });

    await expect(page.locator('table tbody tr', { hasText: 'x_title' })).toContainText('char');
    await expect(page.locator('table tbody tr', { hasText: 'x_hours' })).toContainText('float');
    await expect(page.locator('table tbody tr', { hasText: 'x_status' })).toContainText('selection');
    await expect(page.locator('table tbody tr', { hasText: 'x_urgent' })).toContainText('boolean');
    await expect(page.locator('table tbody tr', { hasText: 'x_due_date' })).toContainText('date');

    // 6. Update rec_name to x_title
    const recNameCard = page
      .locator('div', { has: page.getByRole('heading', { name: 'Display Name (rec_name)' }) })
      .filter({ has: page.getByRole('button', { name: 'Save' }) })
      .first();
    await selectUiOption(page, recNameCard.getByRole('combobox').first(), /x_title/);
    await recNameCard.getByRole('button', { name: 'Save' }).click();
    await expect(page.locator('table tbody tr', { hasText: 'x_title' })).toContainText('rec_name', { timeout: 15_000 });

    // 7. Attach a mixin (prefer mail.thread if available, else first available mixin)
    const mixinsCard = page
      .locator('div', { has: page.getByRole('heading', { name: 'Mixins', exact: true }) })
      .filter({ has: page.getByRole('button', { name: 'Attach' }) })
      .first();
    if (await mixinsCard.isVisible()) {
      await mixinsCard.getByRole('combobox').first().click();
      const listbox = page.getByRole('listbox');
      await expect(listbox).toBeVisible();
      const mailThreadOption = listbox.getByRole('option', { name: /mail\.thread/i });
      let chosenMixinText: string;
      if ((await mailThreadOption.count()) > 0) {
        chosenMixinText = 'mail.thread';
        await mailThreadOption.first().click();
      } else {
        const firstOpt = listbox.getByRole('option').first();
        chosenMixinText = ((await firstOpt.textContent()) ?? '').trim().split(/\s+/)[0] || '';
        await firstOpt.click();
      }
      await mixinsCard.getByRole('button', { name: 'Attach' }).click();
      await expect(mixinsCard.getByText(chosenMixinText)).toBeVisible({ timeout: 15_000 });
    }

    // 8. Inspect revisions modal & discard the staged draft revision
    await page.getByRole('button', { name: 'Revisions' }).click();
    const revDialog = page.getByRole('dialog');
    await expect(revDialog).toBeVisible();
    await expect(revDialog.getByText('Metadata Revisions')).toBeVisible();
    await expect(revDialog.getByText(/#\d+/).first()).toBeVisible();

    const discardBtn = revDialog.getByRole('button', { name: 'Discard' }).first();
    if (await discardBtn.isVisible()) {
      await discardBtn.click();
      await expect(revDialog.getByText(/archived|discarded/i).first()).toBeVisible({ timeout: 15_000 });
    }
  });

  test('Studio Views, Buttons, Server Actions & Menus: design views, create action+button, and wire sidebar menu', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await injectAuthSession(page, tenant.accessToken, { companyId: tenant.companyId });
    await page.goto('/studio/views');
    await expect(page.getByRole('heading', { name: 'Studio Views, Buttons & Menus' })).toBeVisible({ timeout: 15_000 });

    // 1. View Designer: select x_e2e_ticket, toggle a field & save Form view
    // Note: UTabs on /studio/views uses custom values without default-value, so activate View Designer tab explicitly.
    await page.getByRole('tab', { name: 'View Designer' }).click();
    await expect(page.getByText('Fields in View')).toBeVisible({ timeout: 20_000 });
    const modelTrigger = page.getByRole('combobox').first();
    await selectUiOption(page, modelTrigger, /x_e2e_ticket/);
    await expect(page.getByText('x_title · char')).toBeVisible({ timeout: 20_000 });

    const fieldCheckboxes = page.getByRole('checkbox', { name: 'Show' });
    await expect(fieldCheckboxes.first()).toBeVisible();
    if ((await fieldCheckboxes.count()) > 1) {
      await fieldCheckboxes.nth(1).click();
      await fieldCheckboxes.nth(1).click();
    }
    await page.getByRole('button', { name: 'Save View' }).click();
    await expect(page.getByText(/View saved/i).first()).toBeVisible({ timeout: 15_000 });

    // Switch View Type to List & save List view
    const viewTypeTrigger = page.getByRole('combobox').nth(1);
    await selectUiOption(page, viewTypeTrigger, /^List$/);
    await expect(page.getByText('Live Preview (list)')).toBeVisible({ timeout: 15_000 });
    await page.getByRole('button', { name: 'Save View' }).click();
    await expect(page.getByText(/View saved/i).first()).toBeVisible({ timeout: 15_000 });

    // 2. Buttons & Server Actions tab
    await page.getByRole('tab', { name: 'Buttons & Server Actions' }).click();
    await expect(page.getByRole('heading', { name: 'Buttons (ir.button)' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Server Actions (ir.actions.server)' })).toBeVisible();

    // Create Server Action
    await page.getByRole('button', { name: 'New Server Action' }).click();
    const actionDialog = page.getByRole('dialog');
    await expect(actionDialog).toBeVisible();
    await actionDialog.getByPlaceholder('x_confirm_order').fill('x_close_ticket');
    await actionDialog.getByPlaceholder('Confirm Order').fill('Close Ticket');
    await actionDialog.getByPlaceholder('x_sale_order').fill('x_e2e_ticket');
    await actionDialog.locator('textarea').first().fill('{"x_status": "\'done\'"}');
    await actionDialog.getByRole('button', { name: 'Create Action' }).click();
    await expect(actionDialog).toBeHidden({ timeout: 15_000 });
    await expect(page.locator('table tbody tr', { hasText: 'x_close_ticket' })).toBeVisible({ timeout: 15_000 });

    // Create Button bound to the Server Action
    await page.getByRole('button', { name: 'New Button' }).click();
    const btnDialog = page.getByRole('dialog');
    await expect(btnDialog).toBeVisible();
    await btnDialog.getByPlaceholder('Confirm', { exact: true }).fill('Close Ticket');
    await btnDialog.getByPlaceholder('x_sale_order').fill('x_e2e_ticket');
    await btnDialog.getByPlaceholder('x_confirm_order').fill('x_close_ticket');
    await btnDialog.getByRole('button', { name: 'Create Button' }).click();
    await expect(btnDialog).toBeHidden({ timeout: 15_000 });
    await expect(
      page.locator('table tbody tr', { hasText: 'Close Ticket' }).filter({ hasText: 'x_e2e_ticket' }).first(),
    ).toBeVisible({ timeout: 15_000 });

    // 3. Menus & Window Actions tab
    await page.getByRole('tab', { name: 'Menus & Window Actions' }).click();
    await expect(page.getByRole('heading', { name: 'Workspace Menus & Window Actions' })).toBeVisible();

    await page.getByRole('button', { name: 'Add Menu Item' }).click();
    const menuDialog = page.getByRole('dialog');
    await expect(menuDialog).toBeVisible();
    await menuDialog.getByPlaceholder('Sales Orders').fill('E2E Tickets');
    await menuDialog.getByRole('button', { name: 'Create Menu' }).click();
    await expect(menuDialog).toBeHidden({ timeout: 15_000 });
    await expect(page.locator('table tbody tr', { hasText: 'E2E Tickets' }).first()).toBeVisible({ timeout: 15_000 });

    // Verify new menu appears in /app sidebar / quick launch
    await page.goto('/app');
    await expect(page.getByRole('link', { name: 'E2E Tickets' }).first()).toBeVisible({ timeout: 15_000 });
  });

  test('Studio Copilot: generate plan from example prompt, inspect preview, apply, and verify created model', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await injectAuthSession(page, tenant.accessToken, { companyId: tenant.companyId });

    await page.goto('/studio/copilot');
    await expect(page.getByRole('heading', { name: 'Studio Copilot' })).toBeVisible({ timeout: 15_000 });

    // Pick first quick example prompt and generate plan
    const examplePrompt = 'Create x_expense with name, partner, date, amount, state';
    await page.getByRole('button', { name: examplePrompt }).click();
    await page.getByRole('button', { name: 'Generate Plan' }).click();

    // Inspect generated plan preview
    await expect(page.getByText('Proposed Plan: x_expense')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(/Proposed Fields \(\d+\)/)).toBeVisible();
    await expect(page.getByText('/app/studio.action_app_x_expense')).toBeVisible();

    // Apply plan steps
    await page.getByRole('button', { name: 'Apply to Studio' }).click();
    await expect(page.getByText('App created in Studio')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('link', { name: 'Open App' })).toBeVisible();

    // Verify resulting model in Studio Model Designer
    await page.getByRole('link', { name: 'Open in Studio' }).click();
    await page.waitForURL(/\/studio\/models\/x_expense/, { timeout: 15_000 });
    await expect(page.getByRole('heading', { name: /x_expense/ })).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('table tbody tr').first()).toBeVisible({ timeout: 15_000 });
  });

  test('Studio Pack Marketplace: list all 17 built-in packs, verify JSON export preview, and apply a pack from UI', async ({
    page,
    request,
  }) => {
    test.setTimeout(90_000);
    // Activate THB and install th_accounting prerequisite so th_product can be applied cleanly from UI
    await activateThbCurrency(request, tenant.accessToken, tenant.companyId);
    await applyPacks(request, tenant.accessToken, tenant.companyId, ['th_accounting']);

    await injectAuthSession(page, tenant.accessToken, { companyId: tenant.companyId });
    await page.goto('/studio/marketplace');
    await expect(page.getByRole('heading', { name: 'Pack Marketplace' })).toBeVisible({ timeout: 15_000 });

    // Verify all 17 built-in packs are listed
    const expectedPacks = [
      'th_accounting',
      'th_product',
      'th_inventory',
      'th_sales',
      'th_purchasing',
      'th_crm',
      'th_hr',
      'th_payroll',
      'th_project',
      'th_pos',
      'th_mrp',
      'th_ecommerce',
      'th_helpdesk',
      'th_marketing',
      'th_wholesale_delivery',
      'th_wholesale_delivery_demo',
      'th_field_tracking',
    ];
    await expect(page.getByText(`${expectedPacks.length} available`)).toBeVisible({ timeout: 15_000 });
    for (const packName of expectedPacks) {
      await expect(page.locator('p.font-mono', { hasText: new RegExp(`^${packName}$`) })).toBeVisible();
    }

    // Verify tenant pack JSON export preview loads and is valid JSON
    const exportCode = page.locator('pre code');
    await expect(exportCode).toBeVisible({ timeout: 15_000 });
    const rawJson = (await exportCode.textContent()) ?? '';
    expect(rawJson.trim().startsWith('{')).toBeTruthy();
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    expect(Array.isArray(parsed.steps)).toBeTruthy();

    // Apply th_product pack directly from the UI card
    const productCard = page
      .locator('div', { has: page.locator('p.font-mono', { hasText: /^th_product$/ }) })
      .filter({ has: page.getByRole('button', { name: 'Apply Pack' }) })
      .last();
    await productCard.getByRole('button', { name: 'Apply Pack' }).click();

    await expect(page.getByText(/Applied th_product v/)).toBeVisible({ timeout: 30_000 });
  });
});
