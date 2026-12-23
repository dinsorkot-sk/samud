import { expect, test, type Locator, type Page } from '@playwright/test';
import { SamudApi } from './helpers/api';
import { injectAuthSession, signupTenantViaApi, type SignedUpTenant } from './helpers/samud';
import { trackConsoleErrors, waitForHydration } from './helpers/ui';

const layout = {
  version: 1, size: 'A4', style: 'plain', color: '#1d5fd1', logo: null, page: 'C',
  bands: {
    ph: [[{ key: 'title', align: 'L' }, { key: 'who', align: 'R' }]],
    head: [[{ key: 'mail', align: 'L', hide: true }]],
    sum: [[{ key: 'sign', align: 'L' }]],
  },
  columns: [{ key: 'item', label: 'Item' }, { key: 'city', label: 'City' }],
};
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAHgAAAA8CAIAAAAiz+n/AAAAkElEQVR42u3ZMQ0AIAxE0RphxxUmMYITJOChA2nSl/z9krde3D3TjXXSddsN0KBBgwYNGjRo0KBBgwYNGjRo0KBBgwYNGjRo0KCLQsP6swsaNGjQoEGDBg0aNGjQoEGDBg0aNGjQoEGDBg0adFVoWF5w0KBBgwYNGjRo0KBBgwYNGjRo0KBBgwYNGjRo0K2hH5P2khYtTEsSAAAAAElFTkSuQmCC', 'base64');

/** Drag with real pointer moves: `to` is a point inside the target, as a share of its size. */
async function drag(page: Page, from: Locator, to: Locator, at: { x: number; y: number }): Promise<void> {
  const a = (await from.boundingBox())!;
  const b = (await to.boundingBox())!;
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width * at.x, b.y + b.height * at.y, { steps: 8 });
  await page.mouse.up();
}

test.describe('Report designer', () => {
  let tenant: SignedUpTenant;
  let api: SamudApi;
  let reportId: number;

  test.beforeAll(async ({ request }) => {
    test.setTimeout(120_000);
    tenant = await signupTenantViaApi(request, { prefix: 'rdsgn', plan: 'pro' });
    api = await SamudApi.create(tenant.accessToken, tenant.slug);
    const parent = await api.create('res.partner', { name: 'Fresh Market', email: 'shop@example.test' });
    for (const name of ['Pork', 'Chicken']) await api.create('res.partner', { name, city: 'Bangkok', parent_id: parent });
  });

  test.beforeEach(async ({ page }) => {
    reportId = await api.create('ir.actions.report', {
      name: 'Arranged list', model_name: 'res.partner', body_html: '<p>{{ name }}</p>',
      design_source: {
        version: 1, lang: 'en_US', pageLabel: 'Page', lines: 'child_ids', sampleDomain: [['name', '=', 'Fresh Market']],
        pieces: {
          title: { label: 'Title', template: '<div class="rd-title">[[text]]</div>', text: 'Delivery', textLabel: 'Title text' },
          who: { label: 'Shop name', template: '{{ name }}', required: true },
          mail: { label: 'Mail', template: '{{ email }}', when: 'email' },
          sign: { label: 'Signature', template: 'Signed' },
        },
        columns: { item: { label: 'Item', template: '{{ line.name }}' }, city: { label: 'City', template: '{{ line.city }}' } },
        default: layout,
      },
    });
    await injectAuthSession(page, tenant.accessToken);
  });

  test.afterAll(async () => api?.dispose());

  const open = async (page: Page) => {
    await page.goto(`/studio/report-design/${reportId}`);
    await waitForHydration(page);
    await expect(page.locator('[data-piece="who"]')).toHaveText('Fresh Market');
  };
  const stored = async () => (await api.post<{ records: { design: typeof layout | null }[] }>('/model/ir.actions.report/search_read', {
    domain: [['id', '=', reportId]], fields: ['design'],
  })).records[0]!.design;

  test('drags pieces and columns, previews without saving, then saves and goes back', async ({ page }) => {
    test.setTimeout(120_000);
    const errors = trackConsoleErrors(page);
    await open(page);

    // a piece that is already used cannot be dragged in twice
    await drag(page, page.getByTestId('piece-sign'), page.locator('[data-piece="title"]'), { x: 0.5, y: 0.9 });
    await expect(page.locator('[data-piece="sign"]')).toHaveCount(1);

    // into a row beside another piece, then a new piece from the list to the end of the page
    await drag(page, page.locator('[data-piece="mail"]'), page.locator('[data-piece="title"]'), { x: 0.9, y: 0.5 });
    await expect(page.locator('[data-band="ph"] [data-piece]')).toHaveCount(3);
    await expect(page.locator('[data-band="ph"] [data-piece]').nth(1)).toHaveAttribute('data-piece', 'mail');
    await drag(page, page.getByTestId('piece-note'), page.locator('[data-piece="sign"]'), { x: 0.5, y: 0.9 });
    await expect(page.locator('[data-band="sum"] [data-piece]')).toHaveCount(2);
    await page.getByTestId('design-inspector').getByRole('textbox').fill('Thank you <b>');
    await expect(page.locator('[data-piece="note"]')).toHaveText('Thank you <b>');
    await drag(page, page.locator('[data-column="city"]'), page.locator('[data-column="item"]'), { x: 0.1, y: 0.5 });
    await expect(page.locator('[data-column]').first()).toHaveAttribute('data-column', 'city');
    await page.getByTestId('design-logo').setInputFiles({ name: 'logo.png', mimeType: 'image/png', buffer: PNG });
    await expect(page.locator('[data-piece="logo"] .rd-logo')).toBeVisible();

    const preview = page.waitForResponse((response) => response.url().endsWith('/design-preview'), { timeout: 60_000 });
    await page.getByTestId('design-preview').click();
    expect((await preview).status()).toBe(200);
    await expect(page.getByRole('dialog').locator('iframe')).toBeVisible();
    expect(await stored()).toBeNull();
    await page.keyboard.press('Escape');

    await page.getByTestId('design-save').click();
    await expect(page.getByTestId('design-save')).toBeDisabled();
    const saved = (await stored())!;
    expect(saved.bands.ph.map((row) => row.map((block) => block.key))).toEqual([['logo'], ['title', 'mail', 'who']]);
    expect(saved.bands.sum[1]).toEqual([{ key: 'note', align: 'L', text: 'Thank you <b>' }]);
    expect(saved.columns.map((column) => column.key)).toEqual(['city', 'item']);
    expect(saved.logo).toMatch(/^data:image\/png;base64,/);

    await page.reload();
    await waitForHydration(page);
    await expect(page.locator('[data-piece="note"]')).toHaveText('Thank you <b>');
    await page.getByRole('button', { name: /กลับไปใช้แบบเดิม|original form/ }).click();
    await page.getByRole('dialog').getByRole('button', { name: /กลับไปใช้แบบเดิม|original form/ }).click();
    await expect.poll(stored).toBeNull();
    // the arranged layout is only on this page now, so leaving asks first
    page.once('dialog', (dialog) => dialog.dismiss());
    await page.getByRole('link', { name: /กลับไปหน้ารายงาน|Back to reports/ }).click();
    await expect(page.locator('[data-piece="note"]')).toHaveText('Thank you <b>');
    expect(errors).toEqual([]);
  });

  test('works by keyboard, keeps required pieces, undoes and warns before leaving', async ({ page }) => {
    await open(page);
    const who = page.locator('[data-piece="who"]');
    await who.focus();
    await page.keyboard.press('Delete');
    await expect(who).toBeVisible();
    await page.keyboard.press('ArrowDown');
    await expect(page.locator('[data-band="ph"] [data-row]')).toHaveCount(2);
    await expect(who).toBeFocused();
    await page.locator('[data-piece="sign"]').focus();
    await page.keyboard.press('Delete');
    await expect(page.locator('[data-piece="sign"]')).toHaveCount(0);
    await page.getByRole('button', { name: /ย้อนกลับ|Undo/ }).click();
    await expect(page.locator('[data-piece="sign"]')).toBeVisible();

    page.once('dialog', (dialog) => dialog.dismiss());
    await page.getByRole('link', { name: /กลับไปหน้ารายงาน|Back to reports/ }).click();
    await expect(who).toBeVisible();
    page.once('dialog', (dialog) => dialog.accept());
    await page.getByRole('link', { name: /กลับไปหน้ารายงาน|Back to reports/ }).click();
    await expect(page).toHaveURL(/\/studio\/reports$/);
    await expect(page.getByTestId('design-report-btn').first()).toBeVisible();
  });

  test('fits a phone', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const sheet = (await page.locator('[data-sheet]').boundingBox())!;
    expect(sheet.x).toBeGreaterThanOrEqual(0);
    expect(sheet.x + sheet.width).toBeLessThanOrEqual(391);
    await page.locator('[data-piece="title"]').click();
    await expect(page.getByTestId('design-inspector')).toBeVisible();
  });
});
