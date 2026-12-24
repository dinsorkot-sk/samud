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
    await page.getByRole('button', { name: /กลับไปใช้แบบมาตรฐาน|standard layout/ }).click();
    await page.getByRole('dialog').getByRole('button', { name: /กลับไปใช้แบบมาตรฐาน|standard layout/ }).click();
    await expect.poll(stored).toBeNull();
    await expect(page.locator('[data-piece="note"]')).toHaveCount(0);
    await expect(page.getByTestId('design-save')).toBeDisabled();
    // undo brings the arranged layout back, only on this page, so leaving asks first
    await page.getByRole('button', { name: /ย้อนกลับ|Undo/ }).click();
    page.once('dialog', (dialog) => dialog.dismiss());
    await page.getByRole('link', { name: /กลับไปหน้ารายงาน|Back to reports/ }).click();
    await expect(page.locator('[data-piece="note"]')).toHaveText('Thank you <b>');
    expect(errors).toEqual([]);
  });

  test('places and resizes pieces freely in the detailed mode, and goes back to rows', async ({ page }) => {
    test.setTimeout(120_000);
    const errors = trackConsoleErrors(page);
    await open(page);
    const title = page.locator('[data-piece="title"]');
    const who = page.locator('[data-piece="who"]');
    const sheet = page.locator('[data-sheet]');
    const before = { title: (await title.boundingBox())!, who: (await who.boundingBox())!, sheet: (await sheet.boundingBox())! };
    const k = before.sheet.width / 210;
    await page.getByTestId('design-mode-free').click();
    await expect(page.locator('[data-edge]')).toHaveCount(0);
    // the page looks the same: only the inner space of a row is taken off
    const after = (await who.boundingBox())!;
    expect(Math.abs(after.x + after.width - before.who.x - before.who.width)).toBeLessThan(2);
    expect(Math.abs(after.y - before.who.y - (5 / 96) * 25.4 * k)).toBeLessThan(2);

    // move by the middle, then pull the right edge
    await title.click();
    const box = (await title.boundingBox())!;
    await page.mouse.move(box.x + 20, box.y + 8);
    await page.mouse.down();
    await page.mouse.move(box.x + 20 + 7 * k, box.y + 8 + 30 * k, { steps: 8 });
    await expect(page.getByTestId('design-outline')).toBeVisible();
    await page.mouse.up();
    await expect(page.getByTestId('design-outline')).toHaveCount(0);
    const moved = (await title.boundingBox())!;
    // it may snap to a line up to 1.6 mm away
    expect(Math.abs(moved.x - box.x - 7 * k)).toBeLessThan(2.5 * k);
    const edge = (await page.locator('[data-edge="e"]').boundingBox())!;
    await page.mouse.move(edge.x + 6, edge.y + 6);
    await page.mouse.down();
    await page.mouse.move(edge.x + 6 - 40 * k, edge.y + 6, { steps: 8 });
    await page.mouse.up();
    expect(Math.abs((await title.boundingBox())!.width - moved.width + 40 * k)).toBeLessThan(2.5 * k);

    // exact numbers, letters and the arrow keys
    await page.getByTestId('box-x').fill('12');
    await page.getByTestId('box-x').press('Enter');
    await page.getByTestId('box-w').fill('70');
    await page.getByTestId('box-w').press('Enter');
    await page.getByRole('button', { name: /ใหญ่ขึ้น|Bigger/ }).click();
    await page.getByRole('checkbox', { name: /ใส่กรอบ|Frame/ }).click();
    await title.focus();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Shift+ArrowLeft');
    await expect(title).toBeFocused();
    await expect(page.getByTestId('box-x')).toHaveValue('13');
    await expect(page.getByTestId('box-w')).toHaveValue('69');

    // a new piece lands where it is dropped, over another one: the page tells
    await drag(page, page.getByTestId('piece-note'), who, { x: 0.2, y: 0.3 });
    await expect(page.locator('[data-band="ph"] [data-piece="note"]')).toHaveCount(1);
    await expect(page.getByTestId('design-overlap')).toContainText('Shop name');

    // column widths
    const line = (await page.locator('[data-column-edge="item"]').boundingBox())!;
    const table = (await page.locator('[data-items] table').boundingBox())!;
    await page.mouse.move(line.x + 5, line.y + 8);
    await page.mouse.down();
    await page.mouse.move(table.x + table.width * 0.75, line.y + 8, { steps: 6 });
    await page.mouse.up();
    expect((await page.locator('[data-column="item"]').boundingBox())!.width / table.width).toBeCloseTo(0.75, 1);

    // the same without dragging: width in numbers, another part of the page
    await page.locator('[data-column="city"]').focus();
    await page.keyboard.press('Enter');
    await page.getByTestId('column-width').fill('25');
    await page.getByTestId('column-width').press('Enter');
    await expect(page.getByTestId('column-width')).toHaveValue('25');
    const mail = page.locator('[data-piece="mail"]');
    await mail.click();
    await page.getByTestId('box-part').click();
    await page.getByRole('option', { name: /ท้าย|After the items/ }).click();
    await expect(page.locator('[data-band="sum"] [data-piece="mail"]')).toHaveCount(1);

    // a logo picked later goes to the page header, and its size stays as set
    await page.getByRole('button', { name: /^(ปิด|Close)$/ }).click();
    await page.getByTestId('design-logo').setInputFiles({ name: 'logo.png', mimeType: 'image/png', buffer: PNG });
    await expect(page.locator('[data-band="ph"] [data-piece="logo"]')).toHaveCount(1);
    await page.locator('[data-piece="logo"]').click();
    const high = Number(await page.getByTestId('box-h').inputValue());
    const top = Number(await page.getByTestId('box-y').inputValue());
    expect(high).toBe(18);
    expect(top).toBeLessThan(40);

    const preview = page.waitForResponse((response) => response.url().endsWith('/design-preview'), { timeout: 60_000 });
    await page.getByTestId('design-preview').click();
    expect((await preview).status()).toBe(200);
    await expect(page.getByRole('dialog').locator('iframe')).toBeVisible();
    await page.keyboard.press('Escape');
    await page.getByTestId('design-save').click();
    await expect(page.getByTestId('design-save')).toBeDisabled();
    const saved = (await stored()) as unknown as { mode: string; bands: Record<string, { key: string; box: object; scale?: number; frame?: boolean }[][]>; columns: { width: number }[] };
    expect(saved.mode).toBe('free');
    expect(Object.values(saved.bands).flat(2).find((block) => block.key === 'title')).toMatchObject({ box: { x: 13, w: 69 }, scale: 110, frame: true });
    expect(saved.columns[0]!.width).toBeCloseTo(75, 0);

    await page.reload();
    await waitForHydration(page);
    await expect(page.getByTestId('design-mode-free')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('design-save')).toBeDisabled();
    await page.getByTestId('design-mode-simple').click();
    await expect(page.locator('[data-band="ph"] [data-row]').first()).toBeVisible();
    await page.getByRole('button', { name: /ย้อนกลับ|Undo/ }).click();
    await expect(page.getByTestId('design-mode-free')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('design-save')).toBeDisabled();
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

  test('opens the page designer from the document name, on a phone too', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page);
    await page.goto('/studio/reports');
    const row = page.locator(`[data-report="${reportId}"]`);
    await expect(row).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await expect(row.getByTestId('report-menu')).toBeInViewport();
    await row.getByRole('link').click();
    await expect(page).toHaveURL(new RegExp(`/studio/report-design/${reportId}$`));
    await expect(page.locator('[data-sheet]')).toBeVisible();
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
