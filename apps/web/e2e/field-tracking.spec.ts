import { expect, test, type Page } from '@playwright/test';

/** Driver, tracking board and customer link over a small mocked field API. */
type Row = Record<string, unknown> & { id: number; state: string };
interface Mock { groups?: string[]; can?: Partial<Record<'drive' | 'watch' | 'map' | 'dispatch' | 'manage', boolean>>; proof?: string; policy?: string; accepted?: boolean | null; jobs: Row[]; posts: Array<{ path: string; body: Record<string, unknown> }>; failDone?: boolean; tilesDown?: boolean; routes?: boolean; publicStatus?: number }

const TILE = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const shop = { lat: 13.7563, lng: 100.5018 };
const row = (id: number, state: string, extra: Record<string, unknown> = {}): Row => ({
  id, state, name: `FJ-${id}`, title: `ร้าน ${id}`, address: `ถนน ${id}`, phone: '020000000', locationUrl: null, destination: shop, date: '2026-12-24', dueAt: null, round: 'เช้า', sequence: id,
  driverId: 7, driverName: 'สมชาย', vehicle: null, departedAt: null, finishedAt: null, failReason: null, receiver: null, note: null, document: `PO-${id}`, problems: [], distance: null, locationNote: null, noLocationReason: null, ...extra,
});

const vehicleTypes = [
  { id: 1, name: 'มอเตอร์ไซค์', kind: 'motorcycle', avoidTolls: true, avoidHighways: true, maxStops: 1, first: false },
  { id: 2, name: 'รถกระบะ', kind: 'pickup', avoidTolls: false, avoidHighways: false, maxStops: null, first: true },
];
const routes = {
  options: [
    { key: 'fastest', meters: 12400, seconds: 1500, toll: true, highway: true, path: [[13.7, 100.5], [13.72, 100.53], [shop.lat, shop.lng]] },
    { key: 'no_toll', meters: 11000, seconds: 2100, toll: false, highway: false, path: [[13.7, 100.5], [13.73, 100.49], [shop.lat, shop.lng]] },
  ],
  start: { lat: 13.7, lng: 100.5 }, stops: [{ title: 'ร้าน 1', ...shop }], missing: [], tileUrl: 'https://tiles.test/{z}/{x}/{y}.png', tileAttribution: 'Test',
};

async function mockApi(page: Page, mock: Mock): Promise<void> {
  await page.context().addCookies([{ name: 'samud_locale', value: 'th', url: process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:3000' }]);
  await page.route('https://tiles.test/**', (route) => (mock.tilesDown ? route.abort() : route.fulfill({ status: 200, contentType: 'image/png', body: TILE })));
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace(/^\/api/, '');
    const json = (status: number, data: unknown) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });
    if (path === '/bus') return route.fulfill({ status: 200, headers: { 'Content-Type': 'text/event-stream' }, body: 'event: bus.ready\ndata: {}\n\n' });
    if (path === '/auth/login') return json(200, { tokenType: 'Bearer', accessToken: 'e2e-token', expiresAt: new Date(Date.now() + 3600_000).toISOString() });
    if (path === '/auth/me') return json(200, { uid: 7, name: 'สมชาย', groups: ['base.group_user', ...(mock.groups ?? [])], companyId: 1, companyIds: [1], plan: 'pro' });
    if (path === '/ui/menus') return json(200, { menus: [] });
    if (!path.startsWith('/field/')) return json(200, {});
    const name = path.slice('/field/'.length);
    if (request.method() === 'POST') mock.posts.push({ path: name, body: (request.postDataJSON() ?? {}) as Record<string, unknown> });
    if (name === 'config') {
      const can = { drive: true, watch: true, map: true, dispatch: true, manage: true, ...mock.can };
      return json(200, { labels: { job: null, waiting: null, on_way: null, done: null, failed: null }, proof: mock.proof ?? 'photo', locationPolicy: mock.policy ?? 'optional', liveEnabled: true, liveSeconds: 15, today: '2026-12-24', can, ...(mock.routes ? { vehicleTypes, routes: true, driverRoutes: true, start: 'ok' } : {}), ...(can.map ? { tileUrl: 'https://tiles.test/{z}/{x}/{y}.png', tileAttribution: 'Test' } : {}) });
    }
    if (name === 'my-jobs') return json(200, { jobs: mock.jobs, notice: { needed: true, text: null, accepted: mock.accepted === undefined ? true : mock.accepted, retentionDays: 90 } });
    if (name === 'notice') { mock.accepted = (request.postDataJSON() as { accepted: boolean }).accepted; return json(200, {}); }
    if (name === 'depart') {
      for (const id of (request.postDataJSON() as { ids: number[] }).ids) Object.assign(mock.jobs.find((job) => job.id === id)!, { state: 'on_way', departedAt: '2026-12-24T02:00:00Z' });
      return json(200, {});
    }
    if (name === 'routes' || /^jobs\/\d+\/routes$/.test(name)) return json(200, routes);
    const saved = /^jobs\/(\d+)\/route$/.exec(name);
    if (saved) { Object.assign(mock.jobs.find((job) => job.id === Number(saved[1]))!, request.postDataJSON()); return json(200, {}); }
    if (name === 'position') return json(200, { stored: true, active: true });
    const result = /^jobs\/(\d+)\/(done|fail)$/.exec(name);
    if (result) {
      if (mock.failDone) return json(503, { message: 'down' });
      Object.assign(mock.jobs.find((job) => job.id === Number(result[1]))!, { state: result[2] === 'done' ? 'done' : 'failed', finishedAt: '2026-12-24T03:00:00Z' });
      return json(200, { state: 'done', locationNote: 'ok', distance: 10, document: 'done' });
    }
    if (name === 'monitor') {
      const n = (state: string) => mock.jobs.filter((job) => job.state === state).length;
      const last = { ...shop, accuracy: 10, at: '2026-12-24T02:30:00Z', kind: 'live' };
      return json(200, { date: '2026-12-24', today: '2026-12-24', now: '2026-12-24T02:31:00Z', limited: false, counts: { total: mock.jobs.length, waiting: n('waiting'), onWay: n('on_way'), done: n('done'), failed: n('failed'), late: mock.jobs.filter((job) => (job.problems as string[]).includes('late')).length }, jobs: mock.jobs, drivers: [{ id: 7, name: 'สมชาย', active: true, total: mock.jobs.length, finished: n('done'), moving: true, ...(mock.can?.map === false ? {} : { last, silent: false }) }] });
    }
    if (name === 'planning') return json(200, { denied: [], drivers: [], documents: [1, 2].map((id) => ({ model: 'x_prep_order', id, name: `PO-${id}`, title: `บิลร้าน ${id}`, address: null, phone: null, dueTime: null, sequence: id, zone: 'A' })) });
    if (name.endsWith('/link')) return json(200, { token: `nxf1.dev.${'a'.repeat(43)}`, expiresAt: '2026-12-25T02:00:00Z' });
    if (name === 'public/read') {
      if (mock.publicStatus) return json(mock.publicStatus, { message: 'no' });
      return json(200, { company: 'ร้านส่ง', labels: { job: null, waiting: null, on_way: null, done: null, failed: null }, title: 'ร้าน 1', document: 'PO-1', state: 'on_way', vehicle: null, dueAt: null, departedAt: '2026-12-24T02:00:00Z', finishedAt: null, stopsAhead: 0, position: { ...shop, at: '2026-12-24T02:30:00Z' }, destination: shop, now: '2026-12-24T02:31:00Z', expiresAt: '2026-12-25T02:00:00Z', tileUrl: 'https://tiles.test/{z}/{x}/{y}.png', tileAttribution: 'Test' });
    }
    const one = /^jobs\/(\d+)$/.exec(name);
    if (one) return json(200, { job: mock.jobs.find((job) => job.id === Number(one[1])), recordedBy: null, attachments: [], linkExpiresAt: null });
    return json(200, {});
  });
}

async function open(page: Page, path: string, mock: Mock): Promise<void> {
  await mockApi(page, mock);
  await page.goto(`/login?redirect=${encodeURIComponent(path)}`, { waitUntil: 'networkidle' });
  await page.getByLabel(/^Login$/i).fill('driver@samud.test');
  await page.getByRole('textbox', { name: /Password/i }).fill('DriverPass123!');
  await page.getByRole('button', { name: /Sign in|Log in|Continue/i }).click();
  await page.waitForURL((url) => url.pathname === path, { waitUntil: 'domcontentloaded' });
}
const photo = { name: 'p.png', mimeType: 'image/png', buffer: TILE };

test.describe('Driver page', () => {
  test.use({ viewport: { width: 390, height: 844 }, geolocation: { latitude: shop.lat, longitude: shop.lng, accuracy: 12 }, permissions: ['geolocation'] });

  test('asks about location first, leaves with the round, sends positions and finishes with a photo', async ({ page }) => {
    const mock: Mock = { jobs: [row(1, 'waiting'), row(2, 'waiting')], posts: [], accepted: null };
    await open(page, '/app/field/my-jobs', mock);
    await page.getByRole('button', { name: 'ยินยอม', exact: true }).click();
    await page.getByRole('checkbox', { name: 'ร้าน 2' }).click();
    await page.getByRole('button', { name: 'ออกส่ง 1 งาน' }).click();
    await expect(page.getByTestId('field-moving')).toContainText('ร้าน 1');
    expect(mock.posts.find((post) => post.path === 'depart')!.body).toMatchObject({ ids: [1], position: { lat: shop.lat, lng: shop.lng } });
    await expect(page.getByTestId('field-live')).toContainText('กำลังส่งตำแหน่ง');
    expect(mock.posts.some((post) => post.path === 'position')).toBe(true);

    await page.getByTestId('field-moving').getByRole('button', { name: 'ส่งถึงแล้ว' }).click();
    const confirm = page.getByRole('button', { name: 'ยืนยัน' });
    await expect(page.getByTestId('field-position')).toContainText('ได้ตำแหน่งแล้ว');
    await expect(confirm).toBeDisabled();
    await page.getByTestId('field-photo').setInputFiles(photo);
    mock.failDone = true;
    await confirm.click();
    await expect(page.getByText('ยังส่งไม่ออก')).toBeVisible();
    await expect(page.getByRole('img', { name: 'รูปถ่าย' })).toBeVisible();
    mock.failDone = false;
    await confirm.click();
    await expect(page.getByTestId('field-finished')).toContainText('ร้าน 1');
    const done = mock.posts.filter((post) => post.path === 'jobs/1/done').at(-1)!.body;
    expect(done).toMatchObject({ position: { lat: shop.lat } });
    expect(String(done.photo).length).toBeGreaterThan(100);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  });

  test('shows routes for the vehicle and opens navigation for the chosen one', async ({ page }) => {
    const mock: Mock = { jobs: [row(1, 'on_way', { vehicleType: vehicleTypes[1] })], posts: [], routes: true };
    await open(page, '/app/field/my-jobs', mock);
    const moving = page.getByTestId('field-moving');
    await expect(moving).toContainText('รถกระบะ');
    await moving.getByRole('button', { name: 'เลือกเส้นทาง' }).click();
    expect(mock.posts.some((post) => post.path.endsWith('/routes'))).toBe(false);
    await page.getByRole('button', { name: 'ดูเส้นทางให้เลือก' }).click();
    await expect(page.getByRole('radio', { name: /เร็วที่สุด/ })).toBeChecked();
    await expect(page.getByTestId('field-routes')).toContainText('35 นาที');
    await expect(page.getByTestId('field-map').locator('path.leaflet-interactive, svg path')).toHaveCount(2);
    expect(mock.posts.find((post) => post.path === 'jobs/1/routes')!.body).toMatchObject({ position: { lat: shop.lat } });
    await page.getByRole('radio', { name: /ไม่เสียค่าทางด่วน/ }).click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.getByRole('button', { name: 'ใช้เส้นทางนี้' }).click();
    await expect(moving.getByRole('link', { name: 'นำทาง' })).toHaveAttribute('href', /travelmode=driving&avoid=tolls$/);
    expect(mock.posts.filter((post) => post.path === 'jobs/1/route').at(-1)!.body).toMatchObject({ routeOption: 'no_toll' });
    // looking again keeps the choice, and it can be taken away
    await moving.getByRole('button', { name: 'เลือกเส้นทาง' }).click();
    await page.getByRole('button', { name: 'ดูเส้นทางให้เลือก' }).click();
    await expect(page.getByRole('radio', { name: /ไม่เสียค่าทางด่วน/ })).toBeChecked();
    await page.getByRole('button', { name: 'ล้าง' }).click();
    await page.getByRole('button', { name: 'บันทึก', exact: true }).click();
    await expect(moving.getByRole('link', { name: 'นำทาง' })).toHaveAttribute('href', /travelmode=driving$/);
  });

  test('sends no position when the driver said no, and still finishes', async ({ page }) => {
    const mock: Mock = { jobs: [row(1, 'on_way')], posts: [], accepted: null, proof: 'none' };
    await open(page, '/app/field/my-jobs', mock);
    await page.getByRole('button', { name: 'ไม่ยินยอม' }).click();
    await page.getByTestId('field-moving').getByRole('button', { name: 'ส่งไม่สำเร็จ' }).click();
    await page.getByRole('button', { name: 'ร้านปิด' }).click();
    await page.getByRole('button', { name: 'ยืนยัน' }).click();
    await expect(page.getByTestId('field-finished')).toContainText('ส่งไม่สำเร็จ');
    expect(mock.posts.some((post) => post.path === 'position')).toBe(false);
    expect(mock.posts.at(-1)).toEqual({ path: 'jobs/1/fail', body: { reason: 'ร้านปิด', company: 1 } });
  });
});

test.describe('Driver page without GPS', () => {
  test.use({ viewport: { width: 390, height: 844 }, permissions: [] });
  test('asks why there is no location when the company wants a reason', async ({ page }) => {
    const mock: Mock = { jobs: [row(1, 'on_way')], posts: [], proof: 'none', policy: 'reason' };
    await open(page, '/app/field/my-jobs', mock);
    await page.getByTestId('field-moving').getByRole('button', { name: 'ส่งถึงแล้ว' }).click();
    await page.getByLabel('ทำไมไม่มีตำแหน่ง').fill('ในห้าง');
    await page.getByRole('button', { name: 'ยืนยัน' }).click();
    await expect(page.getByTestId('field-finished')).toBeVisible();
    expect(mock.posts.find((post) => post.path === 'jobs/1/done')!.body).toMatchObject({ noLocationReason: 'ในห้าง' });
  });
});

test.describe('Tracking board', () => {
  test('puts problems on top, plans from documents in order and makes a customer link', async ({ page }) => {
    const mock: Mock = { jobs: [row(1, 'done'), row(2, 'waiting'), row(3, 'on_way', { problems: ['late'] })], posts: [] };
    await open(page, '/app/field/monitor', mock);
    await expect(page.getByTestId('field-list').getByRole('listitem').first()).toContainText('ร้าน 3');
    await expect(page.getByTestId('field-counts')).toContainText('เลยเวลา1');
    await expect(page.getByTestId('field-map').getByText(/^สมชาย/)).toBeVisible();

    await page.getByRole('button', { name: 'จัดรอบส่ง' }).click();
    await page.getByRole('button', { name: 'เพิ่มทั้งหมด' }).click();
    await page.getByRole('button', { name: 'เลื่อน บิลร้าน 2 ขึ้น' }).click();
    await page.getByTestId('field-driver').click();
    await page.getByRole('option', { name: 'สมชาย' }).click();
    await page.getByRole('button', { name: 'สร้าง 2 งาน' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(mock.posts.find((post) => post.path === 'jobs/from-source')!.body).toMatchObject({ driverId: 7, date: '2026-12-24', items: [{ model: 'x_prep_order', id: 2 }, { model: 'x_prep_order', id: 1 }] });

    await page.getByTestId('field-list').getByRole('button', { name: /ร้าน 3/ }).click();
    await page.getByRole('button', { name: 'สร้างลิงก์' }).click();
    await expect(page.getByTestId('field-link')).toHaveValue(/\/track#nxf1\.dev\.a{43}$/);
  });

  test('plans with a vehicle type and a route, and leaves mixed jobs as they are', async ({ page }) => {
    const mock: Mock = { jobs: [row(1, 'waiting', { vehicleType: vehicleTypes[0], routeOption: 'shortest' }), row(2, 'waiting', { vehicleType: vehicleTypes[1] })], posts: [], routes: true };
    await open(page, '/app/field/monitor', mock);
    await page.getByRole('button', { name: 'จัดรอบส่ง' }).click();
    await expect(page.getByTestId('field-vehicle-type')).toContainText('รถกระบะ');
    await page.getByRole('button', { name: 'เพิ่มทั้งหมด' }).click();
    await page.getByRole('button', { name: 'ดูเส้นทางให้เลือก' }).click();
    await page.getByRole('radio', { name: /ไม่เสียค่าทางด่วน/ }).click();
    expect(mock.posts.find((post) => post.path === 'routes')!.body).toMatchObject({ vehicleTypeId: 2, items: [{ id: 1 }, { id: 2 }] });
    // another vehicle: the old routes are gone and the limit is shown
    await page.getByTestId('field-vehicle-type').click();
    await page.getByRole('option', { name: 'มอเตอร์ไซค์' }).click();
    await expect(page.getByRole('radio')).toHaveCount(0);
    await expect(page.getByText('ไม่เกิน 1 จุดต่อรอบ')).toBeVisible();
    await page.getByRole('button', { name: 'ดูเส้นทางให้เลือก' }).click();
    await expect(page.getByText(/เลี่ยงไม่ได้ทั้งหมด/)).toBeVisible();
    await page.getByRole('radio', { name: /ไม่เสียค่าทางด่วน/ }).click();
    await page.getByRole('button', { name: 'สร้าง 2 งาน' }).click();
    await expect.poll(() => mock.posts.find((post) => post.path === 'jobs/from-source')?.body).toMatchObject({ vehicleTypeId: 1, routeOption: 'no_toll' });

    const list = page.getByTestId('field-list');
    await list.getByRole('checkbox', { name: 'เลือก ร้าน 1' }).click();
    await list.getByRole('checkbox', { name: 'เลือก ร้าน 2' }).click();
    await page.getByRole('button', { name: 'มอบหมาย', exact: true }).click();
    await expect(page.getByTestId('field-vehicle-type')).toContainText('หลายแบบ');
    await page.getByRole('dialog').getByRole('button', { name: 'มอบหมาย', exact: true }).click();
    await expect.poll(() => mock.posts.some((post) => post.path === 'assign')).toBe(true);
    const sent = mock.posts.find((post) => post.path === 'assign')!.body;
    expect(sent).not.toHaveProperty('vehicleTypeId');
    expect(sent).not.toHaveProperty('routeOption');
  });

  test('looking at routes keeps different saved choices', async ({ page }) => {
    const mock: Mock = { jobs: [row(1, 'waiting', { vehicleType: vehicleTypes[1], routeOption: 'shortest' }), row(2, 'waiting', { vehicleType: vehicleTypes[1], routeOption: 'no_toll' })], posts: [], routes: true };
    await open(page, '/app/field/monitor', mock);
    const list = page.getByTestId('field-list');
    await list.getByRole('checkbox', { name: 'เลือก ร้าน 1' }).click();
    await list.getByRole('checkbox', { name: 'เลือก ร้าน 2' }).click();
    await page.getByRole('button', { name: 'มอบหมาย', exact: true }).click();
    await page.getByRole('button', { name: 'ดูเส้นทางให้เลือก' }).click();
    await expect(page.getByRole('radio').first()).toBeVisible();
    await expect(page.getByRole('radio', { checked: true })).toHaveCount(0);
    await expect(page.getByText('งานที่เลือกใช้เส้นทางต่างกัน')).toBeVisible();
    await page.getByRole('dialog').getByRole('button', { name: 'มอบหมาย', exact: true }).click();
    await expect.poll(() => mock.posts.some((post) => post.path === 'assign')).toBe(true);
    expect(mock.posts.find((post) => post.path === 'assign')!.body).not.toHaveProperty('routeOption');
  });

  test('never shows one customer link under another job', async ({ page }) => {
    const mock: Mock = { jobs: [row(1, 'on_way'), row(2, 'on_way')], posts: [] };
    await open(page, '/app/field/monitor', mock);
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route('**/api/field/jobs/1/link', async (route) => { await held; await route.fallback(); });
    await page.getByTestId('field-list').getByText('ร้าน 1').click();
    await page.getByRole('button', { name: 'สร้างลิงก์' }).click();
    await page.keyboard.press('Escape');
    await page.getByTestId('field-list').getByText('ร้าน 2').click();
    await expect(page.getByRole('dialog').getByText('ร้าน 2').first()).toBeVisible();
    const answered = page.waitForResponse('**/api/field/jobs/1/link');
    release();
    await answered;
    await expect(page.getByRole('button', { name: 'สร้างลิงก์' })).toBeEnabled();
    await expect(page.getByTestId('field-link')).toHaveCount(0);
  });

  test('stays usable when the map cannot be loaded', async ({ page }) => {
    await open(page, '/app/field/monitor', { jobs: [row(1, 'on_way')], posts: [], tilesDown: true });
    await expect(page.getByText('โหลดแผนที่ไม่ได้')).toBeVisible();
    await expect(page.getByTestId('field-list')).toContainText('ร้าน 1');
  });

  test('shows a status role the list only', async ({ page }) => {
    await open(page, '/app/field/monitor', { jobs: [row(1, 'on_way')], posts: [], can: { map: false, dispatch: false, manage: false, drive: false } });
    await expect(page.getByTestId('field-list')).toContainText('ร้าน 1');
    await expect(page.getByTestId('field-map')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'จัดรอบส่ง' })).toHaveCount(0);
  });
});

test.describe('Customer link', () => {
  const link = `/track#nxf1.dev.${'a'.repeat(43)}`;
  test('works without signing in, and keeps the secret out of the address sent to a server', async ({ page }) => {
    const urls: string[] = [];
    page.on('request', (request) => urls.push(request.url()));
    await mockApi(page, { jobs: [], posts: [] });
    await page.goto(link);
    await expect(page.getByRole('heading', { name: 'กำลังไปส่ง' })).toBeVisible();
    await expect(page.getByText('คุณเป็นจุดถัดไป')).toBeVisible();
    await expect(page.getByTestId('field-map')).toBeVisible();
    expect(urls.filter((url) => url.includes('a'.repeat(43)) && !url.includes('#'))).toEqual([]);
  });

  test('says plainly that an old link no longer works', async ({ page }) => {
    await mockApi(page, { jobs: [], posts: [], publicStatus: 404 });
    await page.goto(link);
    await expect(page.getByText('ลิงก์นี้ใช้ไม่ได้แล้ว')).toBeVisible();
  });
});
