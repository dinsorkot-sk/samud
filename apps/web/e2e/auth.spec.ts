import { expect, test } from '@playwright/test';
import { SamudApi, PASSWORD, apiLogin, totp, uid, useSession, type Workspace } from './helpers/api';
import { loadErpState } from './helpers/erp';

async function fillLogin(page: import('@playwright/test').Page, ws: Workspace, password: string): Promise<void> {
  await page.goto('/login');
  await page.getByLabel(/Workspace/i).fill(ws.tenant);
  await page.getByLabel(/^Login$/i).fill(ws.email);
  await page.getByRole('textbox', { name: /Password/i }).fill(password);
  await page.getByRole('button', { name: /Sign in/i }).click();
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

  test('หน้าที่ต้องเข้าสู่ระบบส่งผู้ใช้ที่ไม่มี session ไปหน้า /login', async ({ page }) => {
    await page.goto('/app');
    await page.waitForURL(/\/login/);
    await expect(page.getByRole('button', { name: /Sign in/i })).toBeVisible();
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
    await expect(page.getByRole('heading', { name: 'Two-factor verification' })).toBeVisible();
    // the enrollment code's step is used up; the next step is accepted (one step of clock skew)
    await page.locator('input').first().click();
    await page.keyboard.type(totp(enroll.secret, 1));
    await page.waitForURL(/\/app/);
  });
});
