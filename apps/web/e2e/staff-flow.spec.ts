import { expect, test, type Page } from '@playwright/test';

interface MockState {
  groups: string[];
  orderState: string;
  invoiceState: string;
  paymentState: string;
  reconciled: boolean;
  emptyList: boolean;
  forceError: boolean;
}

function createDefaultState(): MockState {
  return {
    groups: ['base.group_user', 'th_accounting.manager', 'th_sales.manager'],
    orderState: 'draft',
    invoiceState: 'draft',
    paymentState: 'draft',
    reconciled: false,
    emptyList: false,
    forceError: false,
  };
}

async function setupStaffMocks(page: Page, state: MockState): Promise<void> {
  await page.context().addCookies([
    { name: 'nexa_locale', value: 'th', url: process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:3000' },
  ]);

  await page.route('**/api/**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.replace(/^\/api/, '');
    const method = req.method();
    const postData = method === 'POST' ? (req.postDataJSON() as Record<string, unknown> | null) : null;

    const fulfillJson = (status: number, data: unknown) =>
      route.fulfill({
        status,
        contentType: 'application/json',
        body: JSON.stringify(data),
      });

    if (path === '/bus') {
      return route.fulfill({
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
        },
        body: 'event: bus.ready\ndata: {}\n\n',
      });
    }

    if (path === '/auth/login') {
      return fulfillJson(200, {
        tokenType: 'Bearer',
        accessToken: 'e2e-staff-token',
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      });
    }

    if (path === '/auth/me') {
      return fulfillJson(200, {
        uid: 10,
        name: 'Staff E2E User',
        groups: state.groups,
        companyId: 1,
        companyIds: [1],
        plan: 'pro',
      });
    }

    if (path === '/ui/menus') {
      const isAccounting = state.groups.some((g) => g.startsWith('th_accounting.') || g === 'base.group_system');
      const menus = [
        {
          xmlId: 'th_sales.menu_sales',
          name: 'การขาย',
          sequence: 20,
          slug: 'sales',
          children: [
            { xmlId: 'th_sales.menu_orders', name: 'คำสั่งขาย', action: 'th_sales.action_orders', sequence: 10, slug: 'orders', children: [] },
            { xmlId: 'th_sales.menu_sale_invoices', name: 'ใบแจ้งหนี้ (ขาย)', action: 'th_sales.action_sale_invoices', sequence: 20, slug: 'sale-invoices', children: [] },
          ],
        },
        ...(isAccounting
          ? [
              {
                xmlId: 'th_accounting.menu_accounting',
                name: 'บัญชี',
                sequence: 30,
                slug: 'accounting',
                children: [
                  { xmlId: 'th_accounting.menu_invoices', name: 'ใบแจ้งหนี้', action: 'th_accounting.action_invoices', sequence: 10, slug: 'invoices', children: [] },
                  { xmlId: 'th_accounting.menu_payments', name: 'การรับชำระเงิน', action: 'th_accounting.action_payments', sequence: 20, slug: 'payments', children: [] },
                  { xmlId: 'th_accounting.menu_reconciliation', name: 'กระทบยอด', action: 'th_accounting.action_reconciliation', sequence: 30, slug: 'reconciliation', children: [] },
                ],
              },
            ]
          : []),
      ];
      return fulfillJson(200, { menus });
    }

    if (path === '/platform/tenant') {
      return fulfillJson(200, { plan: 'pro' });
    }

    if (path.startsWith('/ui/action/')) {
      const xmlId = decodeURIComponent(path.replace('/ui/action/', ''));
      const map: Record<string, { name: string; model: string; context?: Record<string, unknown> }> = {
        'th_sales.action_orders': { name: 'คำสั่งขาย', model: 'x_sale_order' },
        'th_sales.action_sale_invoices': { name: 'ใบแจ้งหนี้ (ขาย)', model: 'x_sale_invoice' },
        'th_accounting.action_invoices': { name: 'ใบแจ้งหนี้', model: 'x_move', context: { defaults: { x_move_type: 'out_invoice' } } },
        'th_accounting.action_payments': { name: 'การรับชำระเงิน', model: 'x_payment' },
        'th_accounting.action_reconciliation': { name: 'กระทบยอด', model: 'x_move_line', context: { nx_page: 'reconciliation' } },
      };
      const entry = map[xmlId] ?? { name: xmlId, model: 'x_sale_order' };
      return fulfillJson(200, { xmlId, type: 'ir.actions.act_window', ...entry });
    }

    if (path.startsWith('/ui/view/')) {
      const parts = path.split('/');
      const model = parts[3] || '';
      const type = parts[4] || 'list';
      if (type === 'list') {
        const cols: Record<string, string[]> = {
          x_sale_order: ['x_name', 'x_amount_total', 'x_state'],
          x_sale_invoice: ['x_name', 'x_amount_total', 'x_payment_status'],
          x_move: ['x_name', 'x_amount_total', 'x_state', 'x_payment_state'],
          x_payment: ['x_name', 'x_amount', 'x_state'],
        };
        const fields = cols[model] ?? ['x_name'];
        return fulfillJson(200, {
          arch: { tag: 'list', children: fields.map((name) => ({ tag: 'field', attrs: { name } })) },
          fields: {},
        });
      }
      const formFields: Record<string, string[]> = {
        x_sale_order: ['x_name', 'x_amount_total', 'x_state'],
        x_sale_invoice: ['x_name', 'x_amount_total', 'x_payment_status'],
        x_move: ['x_name', 'x_move_type', 'x_amount_total', 'x_state', 'x_payment_state'],
        x_payment: ['x_name', 'x_amount', 'x_state'],
      };
      const fields = formFields[model] ?? ['x_name'];
      return fulfillJson(200, {
        arch: {
          tag: 'form',
          children: [{ tag: 'sheet', children: [{ tag: 'group', children: fields.map((name) => ({ tag: 'field', attrs: { name } })) }] }],
        },
        fields: {},
      });
    }

    if (path.endsWith('/fields_get')) {
      return fulfillJson(200, {
        fields: {
          x_name: { type: 'char', string: 'เลขที่เอกสาร' },
          x_move_type: { type: 'char', string: 'ประเภท', readonly: true },
          x_amount_total: { type: 'monetary', string: 'ยอดรวม', readonly: true },
          x_amount: { type: 'monetary', string: 'จำนวนเงิน' },
          x_state: {
            type: 'selection',
            string: 'สถานะ',
            selection: [['draft', 'ร่าง'], ['sale', 'ยืนยันแล้ว'], ['posted', 'ผ่านรายการแล้ว'], ['cancel', 'ยกเลิก']],
          },
          x_payment_state: {
            type: 'selection',
            string: 'สถานะการชำระเงิน',
            selection: [['not_paid', 'ยังไม่ชำระ'], ['partial', 'ชำระบางส่วน'], ['paid', 'ชำระแล้ว']],
          },
          x_payment_status: {
            type: 'selection',
            string: 'สถานะการชำระเงิน',
            selection: [['not_paid', 'ยังไม่ชำระ'], ['partial', 'ชำระบางส่วน'], ['paid', 'ชำระแล้ว']],
          },
        },
      });
    }

    if (path.endsWith('/filters/list')) {
      return fulfillJson(200, { filters: [] });
    }

    if (path === '/model/res.company/read') {
      return fulfillJson(200, { records: [{ id: 1, name: 'บริษัท เน็กซ่า จำกัด' }] });
    }

    if (path.startsWith('/model/x_sale_order/')) {
      if (state.forceError) {
        return fulfillJson(500, { message: 'Simulated server error' });
      }
      if (path.endsWith('/search_read')) {
        const records = state.emptyList ? [] : [{ id: 1, x_name: 'SO-2026-0001', x_amount_total: 1070, x_state: state.orderState }];
        return fulfillJson(200, { records });
      }
      if (path.endsWith('/search_count')) {
        return fulfillJson(200, { count: state.emptyList ? 0 : 1 });
      }
      if (path.endsWith('/read')) {
        return fulfillJson(200, {
          records: [{ id: 1, display_name: 'SO-2026-0001', x_name: 'SO-2026-0001', x_amount_total: 1070, x_state: state.orderState }],
        });
      }
      if (path.endsWith('/button')) {
        const action = String(postData?.action || '');
        if (action === 'th_sales.confirm') state.orderState = 'sale';
        return fulfillJson(200, { ok: true });
      }
    }

    if (path.startsWith('/model/x_sale_invoice/')) {
      if (path.endsWith('/search_read')) {
        return fulfillJson(200, { records: [{ id: 1, x_name: 'INV-2026-0001', x_amount_total: 1070, x_payment_status: 'not_paid' }] });
      }
      if (path.endsWith('/search_count')) {
        return fulfillJson(200, { count: 1 });
      }
    }

    if (path.startsWith('/model/x_move/')) {
      const isAccounting = state.groups.some((g) => g.startsWith('th_accounting.') || g === 'base.group_system');
      if (!isAccounting) {
        return fulfillJson(403, { message: 'Access denied' });
      }
      if (path.endsWith('/create')) {
        return fulfillJson(200, { ids: [99] });
      }
      if (path.endsWith('/search_read')) {
        return fulfillJson(200, {
          records: [{ id: 10, x_name: 'INV/2026/0001', x_move_type: 'out_invoice', x_amount_total: 1070, x_state: state.invoiceState, x_payment_state: state.reconciled ? 'paid' : 'not_paid' }],
        });
      }
      if (path.endsWith('/search_count')) {
        return fulfillJson(200, { count: 1 });
      }
      if (path.endsWith('/read')) {
        return fulfillJson(200, {
          records: [{ id: 10, display_name: 'INV/2026/0001', x_name: 'INV/2026/0001', x_move_type: 'out_invoice', x_amount_total: 1070, x_state: state.invoiceState, x_payment_state: state.reconciled ? 'paid' : 'not_paid' }],
        });
      }
      if (path.endsWith('/button')) {
        if (postData?.action === 'th_accounting.move_post') state.invoiceState = 'posted';
        return fulfillJson(200, { ok: true });
      }
      if (path.endsWith('/write')) {
        state.invoiceState = 'cancel';
        return fulfillJson(200, { ok: true });
      }
    }

    if (path.startsWith('/model/x_payment/')) {
      const isAccounting = state.groups.some((g) => g.startsWith('th_accounting.') || g === 'base.group_system');
      if (!isAccounting) {
        return fulfillJson(403, { message: 'Access denied' });
      }
      if (path.endsWith('/search_read')) {
        return fulfillJson(200, { records: [{ id: 20, x_name: 'PAY/2026/0001', x_amount: 1070, x_state: state.paymentState }] });
      }
      if (path.endsWith('/search_count')) {
        return fulfillJson(200, { count: 1 });
      }
      if (path.endsWith('/read')) {
        return fulfillJson(200, { records: [{ id: 20, display_name: 'PAY/2026/0001', x_name: 'PAY/2026/0001', x_amount: 1070, x_state: state.paymentState }] });
      }
      if (path.endsWith('/button')) {
        if (postData?.action === 'th_accounting.payment_post') state.paymentState = 'posted';
        return fulfillJson(200, { ok: true });
      }
    }

    if (path.startsWith('/model/x_move_line/')) {
      if (path.endsWith('/search_read')) {
        const domain = Array.isArray(postData?.domain) ? (postData.domain as Array<[string, string, unknown]>) : [];
        if (domain.some((d) => d[0] === 'x_move_id' && d[2] === 99)) {
          return fulfillJson(200, { records: [{ id: 991 }] });
        }
        const lines = state.reconciled
          ? []
          : [
              {
                id: 101,
                x_name: 'PAY/2026/0001',
                x_partner_id: [1, 'บริษัท ลูกค้า ทดสอบ จำกัด'],
                x_account_id: [12, '1120 AR'],
                x_currency_id: [1, 'THB'],
                x_company_currency_id: [1, 'THB'],
                x_company_id: [1, 'บริษัท เน็กซ่า จำกัด'],
                x_date: '2026-12-13',
                x_residual_currency: -1070,
                x_amount_currency: -1070,
              },
              {
                id: 102,
                x_name: 'INV/2026/0001',
                x_partner_id: [1, 'บริษัท ลูกค้า ทดสอบ จำกัด'],
                x_account_id: [12, '1120 AR'],
                x_currency_id: [1, 'THB'],
                x_company_currency_id: [1, 'THB'],
                x_company_id: [1, 'บริษัท เน็กซ่า จำกัด'],
                x_date: '2026-12-13',
                x_residual_currency: 1070,
                x_amount_currency: 1070,
              },
            ];
        return fulfillJson(200, { records: lines });
      }
      if (path.endsWith('/button')) {
        state.reconciled = true;
        return fulfillJson(200, { ok: true });
      }
    }

    if (path.startsWith('/model/x_journal/')) {
      if (path.endsWith('/search_read')) {
        return fulfillJson(200, {
          records: [
            { id: 301, x_code: 'BNK', x_name: 'Bank', x_default_account_id: [11, '1110 Cash and Bank'] },
            { id: 302, x_code: 'CSH', x_name: 'Cash', x_default_account_id: [10, '1100 Petty Cash'] },
          ],
        });
      }
    }
    if (path.startsWith('/ui/buttons/')) {
      const model = path.replace('/ui/buttons/', '');
      if (model === 'x_sale_order') {
        return fulfillJson(200, {
          buttons: [
            { name: 'Confirm', action: 'th_sales.confirm', method: null, guard: null, records: { 1: { enabled: state.orderState === 'draft' } } },
            { name: 'Create Invoice', action: 'th_sales.create_invoice', method: null, guard: null, records: { 1: { enabled: state.orderState === 'sale' } } },
          ],
        });
      }
      if (model === 'x_move') {
        return fulfillJson(200, {
          buttons: [
            { name: null, action: 'th_accounting.move_post', method: null, guard: null, records: { 10: { enabled: state.invoiceState === 'draft' } } },
          ],
        });
      }
      if (model === 'x_payment') {
        return fulfillJson(200, {
          buttons: [
            { name: null, action: 'th_accounting.payment_post', method: null, guard: null, records: { 20: { enabled: state.paymentState === 'draft' } } },
          ],
        });
      }
      return fulfillJson(200, { buttons: [] });
    }

    return fulfillJson(200, {});
  });
}

async function loginAsStaff(page: Page, redirect = '/app'): Promise<void> {
  await page.goto(`/login?redirect=${encodeURIComponent(redirect)}`, { waitUntil: 'networkidle' });
  await page.getByLabel(/^Login$/i).fill('staff@nexa.test');
  await page.getByRole('textbox', { name: /Password/i }).fill('StaffPass123!');
  await page.getByRole('button', { name: /Sign in|Log in|Continue/i }).click();
  await page.waitForURL((u) => u.pathname.startsWith('/app'), { waitUntil: 'domcontentloaded', timeout: 15_000 });
}

async function openSidebarLink(page: Page, parentLabel: string, href: string): Promise<void> {
  const link = page.locator(`a[href="${href}"]`).first();
  if (!(await link.isVisible())) {
    await page.getByRole('button', { name: parentLabel }).first().click();
  }
  await link.click();
}

test.describe('Staff Flow (#17) — Thai UI, Full Flow & Role States', () => {
  test('runs full flow: sale confirmation -> invoice -> posting -> payment -> reconciliation', async ({ page }) => {
    const state = createDefaultState();
    await setupStaffMocks(page, state);
    await loginAsStaff(page, '/app/th_sales.action_orders/1');

    // 1. Sales Order -> Confirm (with confirmation modal) -> Create Invoice
    await expect(page.getByRole('heading', { name: 'SO-2026-0001' })).toBeVisible();
    // Form fields must render (regression: unresolved record components left the form empty).
    await expect(page.getByText('เลขที่เอกสาร', { exact: true }).first()).toBeVisible();
    await expect(page.getByText('ยอดรวม', { exact: true }).first()).toBeVisible();

    const confirmBtn = page.getByRole('button', { name: 'ยืนยันคำสั่งขาย' });
    await expect(confirmBtn).toBeEnabled();
    await confirmBtn.click();
    await expect(page.getByText('ยืนยันการยืนยันคำสั่งขาย')).toBeVisible();
    await page.getByRole('dialog').getByRole('button', { name: 'ยืนยันคำสั่งขาย' }).click();
    await expect(page.getByRole('button', { name: 'สร้างใบแจ้งหนี้' })).toBeEnabled();

    await page.getByRole('button', { name: 'สร้างใบแจ้งหนี้' }).click();
    await expect(page.getByText('ยืนยันการสร้างใบแจ้งหนี้')).toBeVisible();
    await page.getByRole('dialog').getByRole('button', { name: 'สร้างใบแจ้งหนี้' }).click();

    // 2. Invoice -> Post (with confirmation modal) & Accounting Manager posted-cancel visibility
    await openSidebarLink(page, 'บัญชี', '/app/th_accounting.action_invoices');
    await expect(page.getByRole('link', { name: 'INV/2026/0001' })).toBeVisible();
    await page.getByRole('link', { name: 'INV/2026/0001' }).click();
    await expect(page.getByRole('heading', { name: 'INV/2026/0001' })).toBeVisible();

    const postBtn = page.getByRole('button', { name: 'ผ่านรายการ' });
    await expect(postBtn).toBeEnabled();
    await postBtn.click();
    await expect(page.getByText('ยืนยันการผ่านรายการ')).toBeVisible();
    await page.getByRole('dialog').getByRole('button', { name: 'ผ่านรายการ' }).click();

    // Accounting Manager sees Cancel Posted Invoice (Credit Note)
    await expect(page.getByRole('button', { name: 'ยกเลิกใบแจ้งหนี้ที่ผ่านรายการ (ออกใบลดหนี้)' })).toBeVisible();

    // 3. Payment -> Post (with confirmation modal)
    await openSidebarLink(page, 'บัญชี', '/app/th_accounting.action_payments');
    await expect(page.getByRole('link', { name: 'PAY/2026/0001' })).toBeVisible();
    await page.getByRole('link', { name: 'PAY/2026/0001' }).click();
    await expect(page.getByRole('heading', { name: 'PAY/2026/0001' })).toBeVisible();

    await page.getByRole('button', { name: 'ผ่านรายการชำระเงิน' }).click();
    await expect(page.getByText('ยืนยันการผ่านรายการชำระเงิน')).toBeVisible();
    await page.getByRole('dialog').getByRole('button', { name: 'ผ่านรายการชำระเงิน' }).click();

    // 4. Reconciliation via menu action redirect -> match & reconcile
    await openSidebarLink(page, 'บัญชี', '/app/th_accounting.action_reconciliation');
    await expect(page).toHaveURL(/\/app\/reconciliation/);
    await expect(page.getByRole('heading', { name: 'กระทบยอดการชำระเงิน' })).toBeVisible();

    await page.getByRole('checkbox', { name: /Select payment PAY\/2026\/0001/i }).click();
    await page.getByRole('checkbox', { name: /Select invoice INV\/2026\/0001/i }).click();
    await page.getByRole('button', { name: 'กระทบยอดรายการที่เลือก' }).click();
    await expect(page.getByText('ยืนยันการกระทบยอดการชำระเงิน')).toBeVisible();
    await page.getByRole('dialog').getByRole('button', { name: 'ยืนยัน' }).click();
    await expect(page.getByText('กระทบยอดครบทุกรายการแล้ว')).toBeVisible();
  });

  test('enforces role visibility: sales own/team scope, payment-status-only, and permission-denied', async ({ page }) => {
    const state = createDefaultState();
    state.groups = ['base.group_user', 'th_sales.user'];
    await setupStaffMocks(page, state);
    await loginAsStaff(page, '/app/th_sales.action_orders');

    // Sales User sees own scope on Sales Orders
    await expect(page.getByText('แสดงเฉพาะรายการของคุณ (พนักงานขาย)')).toBeVisible();

    // Sales User sees payment-status-only notice on Sale Invoices
    await openSidebarLink(page, 'การขาย', '/app/th_sales.action_sale_invoices');
    await expect(page.getByText('มุมมองฝ่ายขายแสดงเฉพาะสถานะการชำระเงินเท่านั้น')).toBeVisible();
    await expect(page.getByRole('table').getByText('ยังไม่ชำระ')).toBeVisible();
  });

  test('shows permission-denied on reconciliation and payments for sales user', async ({ page }) => {
    const state = createDefaultState();
    state.groups = ['base.group_user', 'th_sales.user'];
    await setupStaffMocks(page, state);
    await loginAsStaff(page, '/app/reconciliation');

    await expect(page.getByText('ไม่มีสิทธิ์เข้าถึง (403)')).toBeVisible();
    await expect(page.getByRole('link', { name: 'กลับสู่พื้นที่ทำงาน' })).toBeVisible();
  });

  test('shows permission-denied on accounting payments for sales user', async ({ page }) => {
    const state = createDefaultState();
    state.groups = ['base.group_user', 'th_sales.user'];
    await setupStaffMocks(page, state);
    await loginAsStaff(page, '/app/th_accounting.action_payments');

    await expect(page.getByText('ไม่มีสิทธิ์เข้าถึง (403)')).toBeVisible();
  });

  test('shows empty and error states on staff list screen', async ({ page }) => {
    const state = createDefaultState();
    state.emptyList = true;
    await setupStaffMocks(page, state);
    await loginAsStaff(page, '/app/th_sales.action_orders');

    await expect(page.getByText('ไม่พบรายการ')).toBeVisible();

    state.emptyList = false;
    state.forceError = true;
    await page.getByPlaceholder('ค้นหารายการ...').fill('SO');
    await expect(page.getByText('ไม่สามารถโหลดรายการได้')).toBeVisible();
    await expect(page.getByRole('button', { name: 'ลองใหม่' })).toBeVisible();
  });
  test('imports bank statement CSV with journal selector and reconciles GL move line', async ({ page }) => {
    const state = createDefaultState();
    let bankLines: Array<{ id: number; x_date: string; x_name: string; x_ref: string; x_amount: number; x_is_reconciled: boolean; x_move_line_id?: number }> = [];
    const calls: Array<{ path: string; body: unknown }> = [];

    await setupStaffMocks(page, state);
    await page.route('**/api/model/x_bank_statement/**', async (route) => {
      const path = new URL(route.request().url()).pathname.replace(/^\/api/, '');
      const body = route.request().postDataJSON() as { values?: { x_line_ids?: Array<{ values: { x_date: string; x_name: string; x_ref: string; x_amount: number } }> } };
      calls.push({ path, body });
      if (path.endsWith('/create')) {
        const lines = body?.values?.x_line_ids ?? [];
        bankLines = lines.map((l, idx) => ({
          id: 500 + idx,
          x_date: l.values.x_date,
          x_name: l.values.x_name,
          x_ref: l.values.x_ref,
          x_amount: l.values.x_amount,
          x_is_reconciled: false,
        }));
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ids: [88] }) });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({}) });
    });

    await page.route('**/api/model/x_bank_statement_line/**', async (route) => {
      const path = new URL(route.request().url()).pathname.replace(/^\/api/, '');
      const body = route.request().postDataJSON() as { domain?: Array<[string, string, unknown]>; ids?: number[]; values?: { x_is_reconciled?: boolean; x_move_line_id?: number } };
      calls.push({ path, body });
      if (path.endsWith('/search_read')) {
        const isLinkedQuery = (body?.domain ?? []).some((d) => d[0] === 'x_move_line_id');
        const records = isLinkedQuery
          ? bankLines.filter((l) => l.x_move_line_id).map((l) => ({ x_move_line_id: l.x_move_line_id }))
          : bankLines.filter((l) => !l.x_is_reconciled);
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ records }) });
      }
      if (path.endsWith('/write')) {
        const ids = body?.ids ?? [];
        bankLines = bankLines.map((l) => (ids.includes(l.id) ? { ...l, ...body.values } : l));
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({}) });
    });

    await page.on('request', (req) => {
      if (req.url().includes('/api/model/x_move/create') || req.url().includes('/api/model/x_move/button') || req.url().includes('/api/model/x_move_line/button')) {
        calls.push({ path: new URL(req.url()).pathname.replace(/^\/api/, ''), body: req.postDataJSON() });
      }
    });

    await loginAsStaff(page, '/app/reconciliation');
    await page.getByRole('button', { name: /Bank Statements|รายการเดินบัญชี/i }).click();

    await expect(page.getByText('Import Bank Statement (CSV)')).toBeVisible();
    const csvInput = page.locator('textarea').first();
    await csvInput.fill([
      'Date,Description,Reference,Amount',
      '10/07/2026,Customer deposit 1,INV/2026/0001,"฿1,070.00"',
      '11/07/2026,Duplicate deposit 2,DUP/1,1070.00',
      '31/02/2026,Bad date row,BAD/1,500.00',
    ].join('\n'));

    await expect(page.getByText('Skipped 1 invalid CSV row(s):')).toBeVisible();
    await expect(page.getByText('Parsed: 2 lines')).toBeVisible();

    await page.getByRole('button', { name: 'Import Statement' }).click();
    await expect(page.getByText('Customer deposit 1')).toBeVisible();
    await expect(page.getByText('Duplicate deposit 2')).toBeVisible();

    // Only one line gets the Match: INV/2026/0001 suggestion (no duplicate suggestion)
    await expect(page.getByText('Match: INV/2026/0001')).toHaveCount(1);
    await expect(page.getByRole('button', { name: 'Match & Reconcile' })).toHaveCount(1);

    await page.getByRole('button', { name: 'Match & Reconcile' }).click();

    await expect.poll(() => calls.some((c) => c.path === '/model/x_move/create')).toBe(true);
    await expect.poll(() => calls.some((c) => c.path === '/model/x_move/button' && (c.body as { action?: string })?.action === 'th_accounting.move_post')).toBe(true);
    await expect.poll(() => calls.some((c) => c.path === '/model/x_move_line/button' && (c.body as { action?: string })?.action === 'th_accounting.reconcile')).toBe(true);
    await expect.poll(() => calls.some((c) => c.path === '/model/x_bank_statement_line/write')).toBe(true);
  });
});
