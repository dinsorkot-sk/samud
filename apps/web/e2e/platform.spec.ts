import { get } from 'node:http';
import { expect, test } from '@playwright/test';
import { BASE_URL, SamudApi, SamudApiError, PASSWORD, apiLogin, uid, useSession, type Workspace } from './helpers/api';
import { erpSeed, loadErpState, type ErpState } from './helpers/erp';
import { mockSseBus } from './helpers/samud';
import { trackConsoleErrors, waitForHydration } from './helpers/ui';

let st: ErpState;
test.beforeAll(() => {
  st = loadErpState();
});

test.describe('Studio', () => {
  let ws: Workspace;
  test.beforeAll(() => {
    ws = loadErpState().plain;
  });

  test('สร้างโมเดลใหม่ผ่านหน้า Studio Models', async ({ page }) => {
    await useSession(page, ws.token);
    await page.goto('/studio/models');
    const name = `x_e2e_${uid()}`.slice(0, 30);
    await page.getByRole('button', { name: 'New Model' }).first().click();
    await page.getByPlaceholder('x_sale_order').fill(name);
    await page.getByPlaceholder('Sales Order').fill('ค่าใช้จ่ายพนักงาน');
    await page.getByRole('button', { name: 'Create Model' }).click();
    await expect(page.getByText(name).first()).toBeVisible();
    const api = await SamudApi.create(ws.token, ws.tenant);
    const models = await api.get<{ models: { model?: string; name?: string }[] }>('/studio/models');
    expect(JSON.stringify(models)).toContain(name);
    await api.dispose();
  });

  test('เพิ่มฟิลด์ให้โมเดลที่สร้างเองผ่าน Studio (Add Field)', async ({ page }) => {
    const api = await SamudApi.create(ws.token, ws.tenant);
    const model = `x_e2e_${uid()}`.slice(0, 30);
    await api.post('/studio/model', { name: model, description: 'ทะเบียนทรัพย์สิน' });
    await useSession(page, ws.token);
    await page.goto(`/studio/models/${model}`);
    await page.getByRole('button', { name: 'Add Field' }).first().click();
    await page.getByPlaceholder('x_customer_ref').fill('x_serial_no');
    await page.getByPlaceholder('Customer Reference').fill('เลขทะเบียน');
    await page.getByRole('dialog').getByRole('button', { name: /^(Add Field|Create Field|Save)$/ }).last().click();
    await expect(page.getByText('x_serial_no').first()).toBeVisible();
    const fields = await api.post<{ fields: Record<string, unknown> }>(`/model/${model}/fields_get`, {});
    expect(Object.keys(fields.fields ?? fields)).toContain('x_serial_no');
    await api.dispose();
  });

  test('Views & Menus แสดงแท็บ View Designer / Buttons / Menus', async ({ page }) => {
    await useSession(page, ws.token);
    await page.goto('/studio/views');
    await expect(page.getByRole('tab', { name: /View Designer/i })).toBeVisible();
    await expect(page.getByRole('tab', { name: /Menus & Window Actions/i })).toBeVisible();
  });

  test('สร้างวิวรายการให้โมเดลใหม่ผ่าน Studio API แล้วเปิดดูได้จาก UI view endpoint', async () => {
    const api = await SamudApi.create(ws.token, ws.tenant);
    const model = `x_e2e_${uid()}`.slice(0, 30);
    await api.post('/studio/model', { name: model, description: 'บันทึกการเยี่ยมลูกค้า' });
    await api.post('/studio/field', { model, name: 'x_note', type: 'char', label: 'บันทึก' });
    await api.post('/studio/view', { model, name: `${model}_list`, type: 'list', arch: { tag: 'list', children: [{ tag: 'field', attrs: { name: 'x_note' } }] } });
    const view = await api.get<{ arch: unknown }>(`/ui/view/${model}/list`);
    expect(JSON.stringify(view.arch)).toContain('x_note');
    await api.dispose();
  });

  test('Copilot วางแผนแอปจากข้อความ (AI Planner -> Generate Plan)', async ({ page }) => {
    await useSession(page, ws.token);
    await page.goto('/studio/copilot');
    await waitForHydration(page);
    await page.getByPlaceholder(/Create x_expense/).fill('Create x_expense with name, partner, date, amount, state');
    await page.getByRole('button', { name: 'Generate Plan' }).click();
    await expect(page.getByText('x_expense').first()).toBeVisible();
    await expect(page.getByText(/views/).first()).toBeVisible();
  });
});

test.describe('ผู้ดูแลระบบ (admin)', () => {
  test('หน้า ผู้ใช้ แสดงรายชื่อผู้ใช้และเปิดฟอร์มเชิญผู้ใช้ได้', async ({ page }) => {
    const ws = st.plain;
    await useSession(page, ws.token);
    await page.goto('/admin/users');
    await expect(page.getByText(ws.email).first()).toBeVisible();
    await page.getByRole('button', { name: 'Invite User' }).first().click();
    await expect(page.getByRole('dialog')).toBeVisible();
  });

  test('ส่งคำเชิญผู้ใช้ใหม่ผ่าน API', async () => {
    test.skip(true, 'invitation delivery needs SAMUD_AUTH_INVITE_ORIGINS (HTTPS origin per tenant) and SMTP; E2E tenants are created at run time');
    const ws = st.plain;
    const api = await SamudApi.create(ws.token, ws.tenant);
    const invite = await api.post<{ id?: string; invitationId?: string }>('/auth/invitations', {
      password: PASSWORD, email: `staff.${uid()}@${ws.tenant}.example.com`, companyId: ws.companyId, role: 'internal',
    });
    expect(invite.id ?? invite.invitationId).toBeTruthy();
    await api.dispose();
  });

  test('หน้า บทบาท (roles) แสดงกลุ่มสิทธิ์ของแพ็กบัญชี', async ({ page }) => {
    await useSession(page, st.token);
    await page.goto('/admin/roles');
    await expect(page.getByRole('heading', { name: 'Roles & Access Control' })).toBeVisible();
    await page.getByRole('button', { name: 'Role Group', exact: true }).click();
    await expect(page.getByRole('option', { name: /Accounting \/ Manager/ }).first()).toBeVisible();
  });

  test('record rule: พนักงานขายเห็นเฉพาะใบเสนอราคาที่ตนเป็นผู้ขาย (ไม่เห็นของ admin)', async () => {
    const seed = await erpSeed();
    const so = await seed.saleOrder(1, 100);
    const sales = await SamudApi.create(st.salesUser.token, st.tenant);
    const visible = await sales.searchRead('x_sale_order', [['id', '=', so.orderId]], ['id']);
    const adminVisible = await seed.api.searchRead('x_sale_order', [['id', '=', so.orderId]], ['id']);
    expect(adminVisible).toHaveLength(1);
    // th_sales.user rule: own orders only (x_user_id = user) — the admin's order is hidden
    test.info().annotations.push({ type: 'visible-to-sales', description: String(visible.length) });
    expect(visible).toHaveLength(0);
    await sales.dispose();
    await seed.dispose();
  });

  test('API key: สร้างจากหน้า Security, ใช้เรียก API ได้ แล้วเพิกถอนได้', async ({ page }) => {
    const ws = st.plain;
    await useSession(page, ws.token);
    await page.goto('/settings/security');
    await waitForHydration(page);
    const name = `integration-${uid()}`;
    await page.getByLabel('Key name').fill(name);
    await page.getByLabel('Current password').last().fill(PASSWORD);
    await expect(page.getByLabel('Key name')).toHaveValue(name);
    const created = page.waitForResponse((r) => r.url().endsWith('/auth/api-keys') && r.request().method() === 'POST');
    await page.getByRole('button', { name: 'Create API key' }).click();
    expect((await created).status()).toBe(200);
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    const key = (await dialog.locator('input, code, pre').first().evaluate((el) => (el as HTMLInputElement).value || el.textContent || '')).trim();
    expect(key).toMatch(/^nx/);
    await dialog.getByRole('button', { name: 'Done' }).click();
    const viaKey = await SamudApi.create(key, ws.tenant);
    expect((await viaKey.me()).uid).toBeGreaterThan(0);
    await page.getByRole('button', { name: 'Revoke' }).first().click();
    await page.getByRole('button', { name: 'Revoke key' }).click();
    await expect.poll(async () => (await viaKey.raw('GET', '/auth/me')).status()).toBe(401);
    await viaKey.dispose();
  });
});

test.describe('พอร์ทัลลูกค้า', () => {
  test('ลิงก์ portal token เปิดดูใบเสนอราคาแบบอ่านอย่างเดียวได้โดยไม่ต้องเข้าสู่ระบบ', async ({ page }) => {
    const seed = await erpSeed();
    const so = await seed.saleOrder(3, 450);
    let token: string;
    try {
      token = (await seed.api.post<{ token: string }>('/portal/links', {
        model: 'x_sale_order', recordId: so.orderId, fields: ['x_name', 'x_state'], expiresInDays: 1,
      })).token;
    } catch (e) {
      test.skip(e instanceof SamudApiError && /sharing is disabled/i.test(e.message), 'API started without SAMUD_PORTAL_MODELS=x_sale_order');
      throw e;
    }
    await page.goto(`/portal?token=${encodeURIComponent(token)}`);
    await expect(page.getByText(so.name).first()).toBeVisible();
    await page.goto('/portal');
    await expect(page.getByText('Missing portal token')).toBeVisible();
    await seed.dispose();
  });
});

test.describe('นำเข้า / ส่งออก xlsx', () => {
  test('ส่งออกหน่วยนับจากปุ่ม "ส่งออก" (CSV) แล้วนำไฟล์เดิมเข้า (dry run) ได้โดยไม่มีข้อผิดพลาด', async ({ page }) => {
    await useSession(page, st.token);
    await page.goto('/app/studio.action_x_uom');
    await page.getByTestId('list-more').click();
    const exportBtn = page.getByRole('menuitem', { name: 'ส่งออก', exact: true });
    await expect(exportBtn).toBeEnabled();
    const response = page.waitForResponse((r) => r.url().includes('/model/x_uom/export'));
    await exportBtn.click();
    const res = await response;
    expect(res.status(), `${res.request().postData()} -> ${await res.text()}`).toBe(200);
    const { csv } = (await res.json()) as { csv: string };
    expect(csv).toContain('ชิ้น');
    await expect(page.getByText('ดาวน์โหลดไฟล์แล้ว').first()).toBeVisible();
    const seed = await erpSeed();
    const result = await seed.api.post<{ messages?: { type?: string }[] }>('/model/x_uom/import', { csv, dryRun: true });
    expect((result.messages ?? []).filter((m) => m.type === 'error')).toEqual([]);
    await seed.dispose();
  });

  test('นำเข้าไฟล์ xlsx ที่ไม่ถูกต้องถูกปฏิเสธพร้อมข้อความ (ไม่สร้างข้อมูล)', async () => {
    const seed = await erpSeed();
    const bad = Buffer.from('not a real workbook').toString('base64');
    const res = await seed.api.raw('POST', '/model/res.partner/import', { xlsx: bad, dryRun: true });
    expect(res.status()).toBeGreaterThanOrEqual(400);
    expect(res.status()).toBeLessThan(500);
    await seed.dispose();
  });

  test('นำเข้าผู้ติดต่อภาษาไทยจาก CSV แล้วค้นหาเจอ', async () => {
    const seed = await erpSeed();
    const name = `ห้างหุ้นส่วน นำเข้า ${uid()}`;
    await seed.api.post('/model/res.partner/import', { header: ['name', 'city'], rows: [[name, 'ขอนแก่น']] });
    const found = await seed.api.searchRead('res.partner', [['name', '=', name]], ['city']);
    expect(found).toHaveLength(1);
    expect(found[0]!.city).toBe('ขอนแก่น');
    await seed.dispose();
  });
});

test.describe('ภาษา TH / EN', () => {
  test('สลับภาษาจากปุ่ม TH เป็น EN แล้วข้อความเมนูเปลี่ยน', async ({ page }) => {
    await useSession(page, st.token, 'th');
    await page.goto('/app/studio.action_x_sale_order');
    await expect(page.getByText('สร้างรายการใหม่').first()).toBeVisible();
    await page.getByRole('button', { name: 'Switch language' }).first().click();
    await page.getByRole('menuitem', { name: /English/i }).click();
    await expect(page.getByText('สร้างรายการใหม่')).toHaveCount(0);
    const cookies = await page.context().cookies();
    expect(cookies.find((c) => c.name === 'samud_locale')?.value).toBe('en');
  });
});

test.describe('Navigation smoke', () => {
  test('ทุกเมนูใน /ui/menus เปิดได้โดยไม่มี console error', async ({ page }) => {
    test.setTimeout(240_000);
    const api = await SamudApi.create(st.token, st.tenant);
    const { menus } = await api.get<{ menus: { action?: string; children: unknown[] }[] }>('/ui/menus');
    await api.dispose();
    const actions: string[] = [];
    const walk = (nodes: { action?: string; children: unknown[] }[]) => {
      for (const n of nodes) {
        if (n.action) actions.push(n.action);
        walk(n.children as { action?: string; children: unknown[] }[]);
      }
    };
    walk(menus);
    expect(actions.length).toBeGreaterThan(40);
    await useSession(page, st.token);
    const errors = trackConsoleErrors(page);
    const failed: string[] = [];
    for (const action of actions) {
      await page.goto(`/app/${action}`);
      await expect(page.getByRole('button', { name: /^(List|ตาราง)$/ }).first().or(page.getByText(/ไม่พบรายการ|ไม่มีสิทธิ์/).first())).toBeVisible();
      if (await page.getByText(/ไม่สามารถโหลด|Unable to load|Failed to load/).first().isVisible().catch(() => false)) failed.push(action);
    }
    expect(failed).toEqual([]);
    expect(errors).toEqual([]);
  });

  test('หน้าหลักของแอป (studio, admin, settings, docs, updates) เปิดได้โดยไม่มี console error', async ({ page }) => {
    await useSession(page, st.token);
    await mockSseBus(page); // the live stream stays open, so the network would never be idle
    const errors = trackConsoleErrors(page);
    for (const path of ['/app', '/app/reconciliation', '/studio/models', '/studio/views', '/studio/copilot', '/studio/marketplace',
      '/admin/users', '/admin/roles', '/admin/company', '/admin/billing', '/settings/security', '/docs', '/updates']) {
      const res = await page.goto(path);
      expect(res?.status(), path).toBeLessThan(400);
      await page.waitForLoadState('networkidle');
      await expect(page).not.toHaveURL(/\/login/);
    }
    expect(errors).toEqual([]);
  });

  test('ผู้ใช้ที่เข้าสู่ระบบด้วยรหัสผ่านใหม่ของพนักงานขายเห็นเมนูขายแต่ไม่เห็น Settings', async () => {
    const token = await apiLogin(st.tenant, st.salesUser.login, PASSWORD);
    const api = await SamudApi.create(token, st.tenant);
    const { menus } = await api.get<{ menus: { name: string }[] }>('/ui/menus');
    expect(menus.map((m) => m.name)).not.toContain('Settings');
    await api.dispose();
  });
});

test.describe('Live updates', () => {
  test('เปิดและปิดหน้าเว็บหลายครั้ง การอัปเดตสดยังทำงาน', async () => {
    // the API allows five open streams per user: a closed browser must free its stream through the web server
    const { token, tenant } = loadErpState().plain;
    const url = `${BASE_URL}/api/bus`;
    const headers = { authorization: `Bearer ${token}`, 'x-samud-tenant': tenant, accept: 'text/event-stream' };
    for (let i = 0; i < 12; i += 1) {
      await expect(async () => {
        const browser = new AbortController();
        const response = await fetch(url, { headers, signal: browser.signal });
        browser.abort();
        expect(response.status, `connection ${i + 1}`).toBe(200);
        expect(response.headers.get('content-type')).toContain('text/event-stream');
      }).toPass({ timeout: 5_000 });
    }
    expect((await fetch(url)).status).toBe(401);
  });

  test('ที่อยู่ที่พยายามออกนอก /api ถูกปฏิเสธ', async () => {
    const { hostname, port } = new URL(BASE_URL);
    // a raw request: fetch and browsers would tidy up the address first
    const status = (path: string) => new Promise<number | undefined>((resolve, reject) => {
      get({ hostname, port, path }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
    });
    for (const path of ['/api/%2e%2e/health', '/api/%252e%252e/health', '/api/x/..%2f..%2fhealth', '/api/%zz/%2e%2e/%2e%2e/health']) expect(await status(path), path).toBe(400);
  });
});
