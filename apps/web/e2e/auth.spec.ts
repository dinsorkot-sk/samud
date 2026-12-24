import { expect, test } from '@playwright/test';
import { SamudApi, PASSWORD, apiLogin, totp, uid, useSession, type Workspace } from './helpers/api';
import { loadErpState } from './helpers/erp';

async function fillLogin(page: import('@playwright/test').Page, ws: Workspace, password: string): Promise<void> {
  await page.goto('/login');
  await page.getByLabel(/Workspace/i).fill(ws.tenant);
  await page.getByLabel('อีเมลหรือชื่อผู้ใช้').fill(ws.email);
  await page.getByRole('textbox', { name: 'รหัสผ่าน' }).fill(password);
  await page.getByRole('button', { name: 'เข้าสู่ระบบ' }).click();
}

test.describe('การยืนยันตัวตน (auth)', () => {
  let ws: Workspace;
  test.beforeAll(() => {
    ws = loadErpState().plain;
  });

  test('เข้าสู่ระบบด้วยรหัสผ่านที่ถูกต้องแล้วเข้าสู่ /app', async ({ page }) => {
    await fillLogin(page, ws, ws.password);
    await page.waitForURL(/\/app/);
    await expect(page.getByRole('button', { name: 'สตูดิโอ ทดสอบ' }).or(page.getByText('สตูดิโอ ทดสอบ')).first()).toBeVisible();
  });

  test('รหัสผ่านผิดแสดงข้อผิดพลาดและไม่ออก token', async ({ page }) => {
    await fillLogin(page, ws, 'wrong-password-123');
    await expect(page.getByRole('alert').or(page.locator('[role="alert"], .text-error')).first()).toBeVisible();
    await expect(page.getByText('พื้นที่ทำงาน ชื่อผู้ใช้ หรือรหัสผ่านไม่ถูกต้อง')).toBeVisible();
    await expect(page).toHaveURL(/\/login/);
    const cookies = await page.context().cookies();
    expect(cookies.find((c) => c.name === 'samud_token')?.value ?? '').toBe('');
  });

  test('ออกจากระบบจากเมนูผู้ใช้แล้ว token เดิมใช้ไม่ได้', async ({ page }) => {
    const token = await apiLogin(ws.tenant, ws.email, ws.password);
    await useSession(page, token);
    await page.goto('/app');
    await page.getByTestId('user-menu').click();
    await page.getByRole('menuitem', { name: 'ออกจากระบบ' }).click();
    await page.waitForURL(/\/login/);
    const api = await SamudApi.create(token, ws.tenant);
    expect((await api.raw('GET', '/auth/me')).status()).toBe(401);
    await api.dispose();
  });

  test('แถบด้านบนบนมือถือไม่ซ้อนกันและไม่ล้นจอ', async ({ page }) => {
    await useSession(page, await apiLogin(ws.tenant, ws.email, ws.password));
    for (const width of [320, 390, 640, 1024]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto('/app');
      const bar = page.locator('[data-slot="root"]:has(> [data-slot="right"] [data-testid="user-menu"])');
      await expect(bar.locator('button:visible')).toHaveCount(width < 1024 ? 4 : 3); // menu button (below lg), company, search, account
      const boxes = await bar.locator('button:visible').evaluateAll((els) => els.map((el) => el.getBoundingClientRect()).map((r) => ({ left: r.left, right: r.right })).sort((x, y) => x.left - y.left));
      boxes.forEach((box, i) => {
        expect(box.left, `width ${width}, button ${i}`).toBeGreaterThanOrEqual(i ? boxes[i - 1]!.right : 0);
        expect(box.right, `width ${width}, button ${i}`).toBeLessThanOrEqual(width);
      });
    }
  });

  test('หน้าที่ต้องเข้าสู่ระบบส่งผู้ใช้ที่ไม่มี session ไปหน้า /login', async ({ page }) => {
    await page.goto('/app');
    await page.waitForURL(/\/login/);
    await expect(page.getByRole('button', { name: 'เข้าสู่ระบบ' })).toBeVisible();
  });

  test('2FA TOTP: ผู้ใช้ที่เปิด MFA ต้องกรอกรหัส 6 หลักก่อนเข้าระบบ', async ({ page }) => {
    test.setTimeout(120_000);
    // a dedicated user, so enabling MFA does not affect the other tests of the workspace
    const admin = await SamudApi.create(ws.token, ws.tenant);
    const login = `mfa.${uid()}@${ws.tenant}.example.com`;
    const group = await admin.searchOne('res.groups', [['code', '=', 'base.group_user']]);
    const userId = await admin.create('res.users', { name: 'ผู้ใช้ MFA', login, company_id: ws.companyId, company_ids: [ws.companyId], group_ids: [{ op: 'set', ids: [group] }] });
    await admin.post(`/auth/users/${userId}/password`, { currentPassword: ws.password, password: PASSWORD });
    await admin.dispose();
    const api = await SamudApi.create(await apiLogin(ws.tenant, login, PASSWORD), ws.tenant);
    const enroll = await api.post<{ enrollmentId: string; secret: string }>('/auth/mfa/enroll', { password: PASSWORD });
    await api.post('/auth/mfa/confirm', { enrollmentId: enroll.enrollmentId, code: totp(enroll.secret), password: PASSWORD });
    await api.dispose();
    const mfa: Workspace = { ...ws, email: login, password: PASSWORD };

    await fillLogin(page, mfa, mfa.password);
    await page.waitForURL(/\/login\/verify/);
    await expect(page.getByRole('heading', { name: 'ยืนยันตัวตนอีกขั้น' })).toBeVisible();
    // the enrollment code's step is used up; the next step is accepted (one step of clock skew)
    await page.locator('input').first().click();
    await page.keyboard.type(totp(enroll.secret, 1));
    await page.waitForURL(/\/app/);
  });
});
