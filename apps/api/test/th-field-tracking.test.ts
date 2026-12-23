import 'reflect-metadata';
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { ButtonService, TransitionService, type SqlDriver, type TenantHandle } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { configureBodyParsers } from '../src/engine/body-limits';
import { EngineService } from '../src/engine/engine.service';
import { coordinatesFromUrl, distanceMeters } from '../src/engine/field/field-geo';
import { cleanImage } from '../src/engine/field/field-image';
import { decodePath, findRoutes, routeRequest, routeTurn, routingServer, type RouteVehicle } from '../src/engine/field/field-routing';
import { windowEnd } from '../src/engine/field/field-sources';
import { purgeFieldLocations } from '../src/engine/field/field.service';
import { PacksService, parseStarterPack } from '../src/engine/packs.service';

const TENANT = 'field_t';
const SHOP = { lat: 13.7563, lng: 100.5018 };
const near = (accuracy = 10) => ({ lat: SHOP.lat + 0.0003, lng: SHOP.lng, accuracy });
const FAR = { lat: 13.8, lng: 100.5018, accuracy: 10 };

/** a tiny JPEG frame with an EXIF segment that carries a readable "GPS" text */
const segment = (type: number, body: Buffer) => Buffer.concat([Buffer.from([0xff, type, (body.length + 2) >> 8, (body.length + 2) & 255]), body]);
const JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8]), segment(0xe0, Buffer.from('JFIF\0')), segment(0xe1, Buffer.from('Exif\0\0GPS-SECRET')), segment(0xdb, Buffer.alloc(65, 1)),
  segment(0xda, Buffer.from([1, 1, 0, 0, 63, 0])), Buffer.from([1, 2, 0xff, 0, 3]), Buffer.from([0xff, 0xd9]), Buffer.from('TRAILER'),
]);
const photo = JPEG.toString('base64');

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- response bodies are read field by field in assertions
type Body = Record<string, any>;
interface User { uid: number; get(path: string, query?: Record<string, string | number>): Promise<{ status: number; body: Body }>; post(path: string, body?: Body): Promise<{ status: number; body: Body }> }

let app: INestApplication;
let base: URL;
let handle: TenantHandle;
let packs: PacksService;
let company: number;
let otherCompany: number;
let profile: number;
const users = {} as Record<'admin' | 'driver' | 'driver2' | 'status' | 'viewer' | 'dispatcher' | 'manager' | 'nobody' | 'otherDriver' | 'otherDispatcher', User>;

const su = () => handle.env({ uid: 1 });
const sql = () => (handle as TenantHandle & { driver: SqlDriver }).driver;
const query = (text: string, params: unknown[] = []) => sql().query<Record<string, unknown>>({ text, params });

async function call(method: string, path: string, headers: Record<string, string>, body?: Body) {
  const response = await fetch(new URL(`/api/${path}`, base), {
    method, headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: (text ? JSON.parse(text) : {}) as Body };
}

function asUser(uid: number): User {
  const headers = { 'x-samud-tenant': TENANT, 'x-samud-uid': String(uid) };
  return {
    uid,
    get: (path, params = {}) => call('GET', `field/${path}?${new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]))}`, headers),
    post: (path, body = {}) => call('POST', `field/${path}`, headers, body),
  };
}

const today = async () => (await users.dispatcher.get('config')).body.today as string;
const setConfig = async (values: Body, owner = company) => (await su().model('x_field_config').search([['x_company_id', '=', owner]])).write(values);
const readJob = async (id: number) => (await su().model('x_field_job').browse(id).read())[0] as Body;
async function blank(values: Body = {}, who = users.dispatcher) {
  const made = await who.post('jobs', { title: 'ร้านทดสอบ', locationUrl: `https://maps.google.com/?q=${SHOP.lat},${SHOP.lng}`, driverId: users.driver.uid, ...values });
  expect(made.body).toMatchObject({ ids: [expect.any(Number)] });
  return made.body.ids[0] as number;
}
async function leaving(values: Body = {}) {
  const id = await blank(values);
  expect((await users.driver.post('depart', { ids: [id] })).body).toEqual({ departed: 1 });
  return id;
}

async function billedOrder(name: string): Promise<number> {
  const env = su();
  const [unit] = (await env.model('x_uom').search([['x_company_id', '=', company], ['x_name', '=', 'Units']])).ids;
  const [template] = (await env.model('x_product_template').create({ x_name: `Pork ${name}`, x_type: 'service', x_company_id: company })).ids;
  const [product] = (await env.model('x_product').create({ x_name: `Pork ${name}`, x_template_id: template!, x_uom_id: unit!, x_company_id: company })).ids;
  const [id] = (await env.model('x_prep_order').create({ x_name: name, x_company_id: company, x_customer_profile_id: profile })).ids;
  const press = (key: string) => new ButtonService(handle.env({ uid: users.admin.uid, companyIds: [company] })).execute('x_prep_order', [id!], { action: `th_wholesale_delivery.prep_order_${key}` });
  await press('start_packing');
  await env.model('x_prep_order_line').create({ x_prep_order_id: id!, x_product_id: product!, x_qty_ordered: 1, x_pricing_mode: 'weight', x_price_unit: 100, x_actual_weight_kg: 1 });
  await press('ready');
  await press('bill');
  return id!;
}

// ---------------------------------------------------------------- a small route server
let routeServer: Server;
let routeCalls: Body[] = [];
/** seconds, km, toll, highway for a request; null = no road; 'down' = broken server */
let answerRoute: (body: Body) => [number, number, boolean, boolean] | null | 'down';
const normalAnswer = (body: Body): [number, number, boolean, boolean] => {
  const options = body.costing_options[body.costing];
  if (options.shortest) return [1500, 8, false, false];
  if (options.use_highways === 0) return [1300, 9, false, false];
  if (options.use_tolls === 0) return [900, 11, false, true];
  return [600, 10, true, true];
};
function encodePath(points: Array<[number, number]>): string {
  let last = [0, 0];
  return points.map((point) => {
    const now = point.map((value) => Math.round(value * 1e6));
    const text = now.map((value, index) => {
      let delta = value - last[index]!;
      delta = delta < 0 ? -delta * 2 - 1 : delta * 2;
      let part = '';
      while (delta >= 32) { part += String.fromCharCode((delta % 32 | 32) + 63); delta = Math.floor(delta / 32); }
      return part + String.fromCharCode(delta + 63);
    }).join('');
    last = now;
    return text;
  }).join('');
}

beforeAll(async () => {
  routeServer = createServer((request, response) => {
    let text = '';
    request.on('data', (chunk) => { text += String(chunk); });
    request.on('end', () => {
      const body = JSON.parse(text) as Body;
      routeCalls.push(body);
      const answer = answerRoute(body);
      response.setHeader('content-type', 'application/json');
      if (answer === null || answer === 'down') { response.statusCode = answer ? 503 : 400; response.end('{}'); return; }
      const [time, length, toll, highway] = answer;
      response.end(JSON.stringify({ trip: { summary: { time, length, has_toll: toll, has_highway: highway }, legs: [{ shape: encodePath(body.locations.map((at: Body) => [at.lat, at.lon])) }] } }));
    });
  });
  await new Promise<void>((resolve) => routeServer.listen(0, '127.0.0.1', resolve));
  answerRoute = normalAnswer;
  vi.stubEnv('SAMUD_ROUTING_URL', `http://127.0.0.1:${(routeServer.address() as AddressInfo).port}/`);
  vi.stubEnv('SAMUD_DB', 'pglite');
  vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
  vi.stubEnv('SAMUD_TENANTS', `${TENANT},field_old`);
  vi.stubEnv('SAMUD_MODULES', 'base');
  vi.stubEnv('SAMUD_DEV_AUTH', '1');
  const nest = await NestFactory.create<NestExpressApplication>(AppModule, { logger: false, abortOnError: false, bodyParser: false });
  configureBodyParsers(nest);
  app = nest;
  await app.listen(0, '127.0.0.1');
  base = new URL(await app.getUrl());
  handle = await app.get(EngineService).tenant(TENANT);
  packs = app.get(PacksService);
  company = (await su().model('res.company').search([], { limit: 1, order: 'id' })).ids[0]!;
  otherCompany = (await su().model('res.company').create({ name: 'Other Co' })).ids[0]!;
  // before the pack is there the endpoints do not exist for anybody
  expect((await asUser(2).get('monitor')).status).toBe(404);
  for (const name of ['th_accounting', 'th_product', 'th_inventory', 'th_sales', 'th_wholesale_delivery', 'th_field_tracking']) {
    await packs.apply(handle, async () => su(), await packs.load(name), { company });
  }
  await packs.apply(handle, async () => su(), await packs.load('th_field_tracking'), { company: otherCompany });
  const groups = new Map((await su().model('res.groups').searchRead([], ['id', 'code'])).map((row) => [String(row.code), Number(row.id)]));
  const make = async (name: string, codes: string[], owner = company) => asUser((await su().model('res.users').create({
    name, login: `${name}@field.test`, company_id: owner, company_ids: [owner], group_ids: [groups.get('base.group_user')!, ...codes.map((code) => groups.get(code)!)],
  })).ids[0]!);
  const role = (code: string) => `th_field_tracking.${code}`;
  users.admin = await make('admin2', ['base.group_system']);
  users.driver = await make('driver', [role('driver'), 'th_wholesale_delivery.driver']);
  users.driver2 = await make('driver2', [role('driver')]);
  users.status = await make('status', [role('status')]);
  users.viewer = await make('viewer', [role('viewer')]);
  users.dispatcher = await make('dispatcher', [role('dispatcher'), 'th_wholesale_delivery.manager']);
  users.manager = await make('manager', [role('manager')]);
  users.nobody = await make('nobody', []);
  users.otherDriver = await make('otherdriver', [role('driver')], otherCompany);
  users.otherDispatcher = await make('otherdispatcher', [role('dispatcher')], otherCompany);
  const [partner] = (await su().model('res.partner').create({ name: 'ร้านหมูทอง', street: '1 ถนนสุข', city: 'กรุงเทพ' })).ids;
  profile = (await su().model('x_customer_profile').create({
    x_name: 'ร้านหมูทอง สาขา 1', x_partner_id: partner!, x_company_id: company, x_contact_phone: '02-000-0000', x_delivery_window: '05:00-07:00', x_billing_method: 'credit', x_credit_limit: 100000,
  })).ids[0]!;
  expect((await users.driver.post('notice', { accepted: true })).status).toBe(200);
}, 480_000);

afterAll(async () => {
  await app?.close();
  await new Promise((resolve) => routeServer.close(resolve));
  vi.unstubAllEnvs();
});

describe('field tracking helpers', () => {
  it('reads coordinates from map links and measures distance', () => {
    expect(coordinatesFromUrl('https://maps.google.com/?q=13.7563,100.5018')).toEqual(SHOP);
    expect(coordinatesFromUrl('https://www.google.com/maps/place/x/@13.1,100.1,17z/data=!3d13.7563!4d100.5018')).toEqual(SHOP);
    expect(coordinatesFromUrl('https://maps.app.goo.gl/abc')).toBeNull();
    expect(distanceMeters(SHOP, { lat: SHOP.lat + 0.01, lng: SHOP.lng })).toBeCloseTo(1112, 0);
    expect(windowEnd('05:00-07:00')).toBe('07:00');
    expect(windowEnd('ก่อน 9.30')).toBe('09:30');
    expect(windowEnd('เช้า')).toBeNull();
  });

  it('strips the hidden coordinates of a picture and refuses other files', () => {
    const cleaned = cleanImage(photo).data.toString('latin1');
    expect(cleaned).not.toContain('GPS-SECRET');
    expect(cleaned).not.toContain('TRAILER');
    expect(cleaned).toContain('JFIF');
    expect(() => cleanImage(Buffer.from('<svg onload="x"/>').toString('base64'))).toThrow();
    expect(() => cleanImage(JPEG.subarray(0, 30).toString('base64'))).toThrow();
  });
});

describe('route server', () => {
  const car: RouteVehicle = { kind: 'car', avoidTolls: false, avoidHighways: false, heightM: null, widthM: null, lengthM: null, weightT: null };
  const line = (count: number, from = 13) => Array.from({ length: count }, (_, index) => ({ lat: from + index / 100, lng: 100.5 }));

  it('writes the request for each vehicle and reads the path', () => {
    const truck = routeRequest(line(2), { ...car, kind: 'truck', heightM: 3.5, weightT: 15, avoidTolls: true }, 'shortest');
    expect(truck).toMatchObject({ costing: 'truck', costing_options: { truck: { height: 3.5, weight: 15, use_tolls: 0, shortest: true } } });
    expect(routeRequest(line(2), { ...car, kind: 'motorcycle', heightM: 3 }, 'no_highway').costing_options).toEqual({ motorcycle: { use_highways: 0 } });
    expect(routeRequest(line(2), { ...car, kind: 'bicycle', avoidTolls: true }, 'fastest').costing_options).toEqual({ bicycle: {} });
    const path: Array<[number, number]> = [[13.7563, 100.5018], [-13.1, -100.25], [0, 179.99999]];
    expect(decodePath(encodePath(path))).toEqual(path);
    expect(() => decodePath('_')).toThrow();
    expect(routingServer({ SAMUD_ROUTING_URL: 'file:///etc/passwd' })).toBeNull();
    expect(routingServer({ SAMUD_ROUTING_URL: 'https://routes.test/base/' })?.url).toBe('https://routes.test/base/route');
  });

  it('offers only routes that are different and keep their promise', async () => {
    routeCalls = [];
    const { options: found } = await findRoutes(line(2), car);
    expect(found.map((option) => [option.key, option.meters, option.seconds])).toEqual([['fastest', 10000, 600], ['no_toll', 11000, 900], ['no_highway', 9000, 1300], ['shortest', 8000, 1500]]);
    await findRoutes(line(2), car);
    expect(routeCalls).toHaveLength(4); // the second time comes from memory
    answerRoute = () => [600, 10, true, true];
    try { expect((await findRoutes(line(2, 14), car)).options.map((option) => option.key)).toEqual(['fastest']); } finally { answerRoute = normalAnswer; }
  });

  it('asks for a long trip in parts and adds them up', async () => {
    routeCalls = [];
    const { options } = await findRoutes(line(25, 15), car);
    expect(options[0]).toMatchObject({ meters: 20000, seconds: 1200 });
    expect(routeCalls.slice(0, 2).map((body) => body.locations.length)).toEqual([20, 6]);
    expect(routeCalls[1]!.locations[0]).toEqual(routeCalls[0]!.locations.at(-1));
    expect((await findRoutes([SHOP, SHOP], car)).options).toEqual([]);
  });

  it('keeps the fastest route when an extra one fails, and says so when there is none', async () => {
    try {
      answerRoute = (body) => (Object.keys(body.costing_options.auto).length ? 'down' : normalAnswer(body));
      const found = await findRoutes(line(2, 16), car);
      expect([found.incomplete, found.options.map((option) => option.key)]).toEqual([true, ['fastest']]);
      answerRoute = () => null;
      await expect(findRoutes(line(2, 17), car)).rejects.toThrow(/No route was found/);
      answerRoute = () => 'down';
      await expect(findRoutes(line(2, 18), car)).rejects.toThrow(/not available right now/);
    } finally { answerRoute = normalAnswer; }
  });
});

describe('sharing the route server', () => {
  it('lets one person and one company ask for a few things at a time', async () => {
    let finish = () => {};
    const slow = new Promise<void>((resolve) => { finish = resolve; });
    const held = [1, 1, 2, 2, 3, 3].map((uid) => routeTurn('t1', uid, () => slow));
    await expect(routeTurn('t1', 4, async () => 1)).rejects.toThrow(/Wait a moment/);
    const other = [routeTurn('t2', 1, () => slow), routeTurn('t2', 1, () => slow)];
    await expect(routeTurn('t2', 1, async () => 1)).rejects.toThrow(/Wait a moment/);
    expect(await routeTurn('t2', 2, async () => 1)).toBe(1);
    finish();
    await Promise.all([...held, ...other]);
    expect(await routeTurn('t1', 1, async () => 1)).toBe(1);
    await expect(routeTurn('t1', 1, async () => { throw new Error('x'); })).rejects.toThrow('x');
    expect(await routeTurn('t1', 1, async () => 1)).toBe(1);
  });
});

describe('a workspace that still has version 1.0.0', { timeout: 120_000 }, () => {
  it('keeps working with the new code, and gets vehicle types when the pack is applied again', async () => {
    const tenant = 'field_old';
    const old = await app.get(EngineService).tenant(tenant);
    const root = () => old.env({ uid: 1 });
    const pack = parseStarterPack(await readFile(join(__dirname, 'fixtures/packs/th-field-tracking-1.0.0.json'), 'utf8'), 'th-field-tracking-1.0.0.json');
    expect(pack.version).toBe('1.0.0');
    const owner = (await root().model('res.company').search([], { limit: 1, order: 'id' })).ids[0]!;
    await packs.apply(old, async () => root(), pack, { company: owner });
    const group = (await root().model('res.groups').search([['code', 'in', ['base.group_user', 'th_field_tracking.dispatcher', 'th_field_tracking.driver']]])).ids;
    const uid = (await root().model('res.users').create({ name: 'old', login: 'old@field.test', company_id: owner, company_ids: [owner], group_ids: group })).ids[0]!;
    const headers = { 'x-samud-tenant': tenant, 'x-samud-uid': String(uid) };
    const send = (path: string, body: Body = {}) => call('POST', `field/${path}`, headers, body);
    const config = async () => (await call('GET', 'field/config', headers)).body;
    expect(await config()).toMatchObject({ vehicleTypes: [], routes: false, driverRoutes: false, start: 'none' });
    const id = (await send('jobs', { title: 'เก่า', driverId: uid })).body.ids[0] as number;
    expect((await send('assign', { ids: [id], driverId: uid, vehicle: 'กข 1', vehicleTypeId: null, routeOption: null })).status).toBe(200);
    expect((await send('depart', { ids: [id] })).body).toEqual({ departed: 1 });
    const { token } = (await send(`jobs/${id}/link`)).body as { token: string };
    expect((await call('POST', 'field/public/read', { authorization: `Bearer ${token}` })).body).toMatchObject({ state: 'on_way', vehicle: 'กข 1', vehicleType: null });
    expect((await send(`jobs/${id}/fail`, { reason: 'x' })).status).toBe(200);
    expect((await send(`jobs/${id}/retry`)).status).toBe(200);
    expect((await call('GET', `field/jobs/${id}`, headers)).body.job).toMatchObject({ vehicleType: null, routeOption: null });

    await packs.apply(old, async () => root(), await packs.load('th_field_tracking'), { company: owner });
    const upgraded = await config();
    expect(upgraded.vehicleTypes).toHaveLength(4);
    expect(upgraded.routes).toBe(false);
    // what the settings form shows for the old row is also what the server does
    const settings = (await (await root().model('x_field_config').search([['x_company_id', '=', owner]])).read())[0] as Body;
    await (await root().model('x_field_config').search([['x_company_id', '=', owner]])).write({ x_routes_enabled: true });
    expect(await config()).toMatchObject({ routes: true, driverRoutes: Boolean(settings.x_driver_routes) });
    expect((await call('GET', `field/jobs/${id}`, headers)).body.job).toMatchObject({ vehicleType: null, state: 'failed' });
  });
});

describe('th_field_tracking', { timeout: 60_000 }, () => {
  it('re-applies without creating anything', async () => {
    const again = await packs.apply(handle, async () => su(), await packs.load('th_field_tracking'), { company });
    expect(again.created).toEqual({ models: 0, fields: 0, records: 0, menus: 0, views: 0 });
  });

  it('runs a trip: depart, check in near the customer, photo without hidden data', async () => {
    const id = await leaving();
    expect((await users.driver.post(`jobs/${id}/done`, { position: near() })).status).toBe(422); // photo is required
    const done = await users.driver.post(`jobs/${id}/done`, { position: near(), photo, receiver: 'สมชาย' });
    expect(done.body).toMatchObject({ state: 'done', locationNote: 'ok', distance: 33 });
    // the answer was lost on the way and the phone sends again
    expect((await users.driver.post(`jobs/${id}/done`, { position: near(), photo })).body).toMatchObject({ state: 'done', distance: 33 });
    const detail = (await users.dispatcher.get(`jobs/${id}`)).body;
    expect(detail.attachments).toHaveLength(1);
    expect(detail.checkIn).toMatchObject({ lat: near().lat, kind: 'done' });
    expect(detail.job).toMatchObject({ driverName: 'driver', receiver: 'สมชาย', problems: [] });
    expect((await users.driver.post('depart', { ids: [id] })).status).toBe(422);
  });

  it('never blocks a delivery because of the position', async () => {
    const lost = await leaving();
    expect((await users.driver.post(`jobs/${lost}/done`, { photo })).body.locationNote).toBe('none');
    const far = await leaving();
    expect((await users.driver.post(`jobs/${far}/done`, { photo, position: FAR })).body.locationNote).toBe('far');
    const board = (await users.dispatcher.get('monitor')).body;
    expect(board.jobs.find((job: Body) => job.id === far).problems).toEqual(['far']);
    await setConfig({ x_location_policy: 'reason' });
    try {
      const reason = await leaving();
      expect((await users.driver.post(`jobs/${reason}/done`, { photo })).status).toBe(422);
      expect((await users.driver.post(`jobs/${reason}/done`, { photo, noLocationReason: 'อยู่ในตึก' })).status).toBe(200);
      expect((await readJob(reason)).x_no_location_reason).toBe('อยู่ในตึก');
    } finally { await setConfig({ x_location_policy: 'optional' }); }
  });

  it('keeps no position of a driver who has not agreed', async () => {
    const id = await blank({ driverId: users.driver2.uid });
    const points = async () => (await query('SELECT id FROM nx_field_point WHERE driver_id = $1', [users.driver2.uid])).length;
    expect((await users.driver2.get('my-jobs')).body.notice).toMatchObject({ needed: true, accepted: null, retentionDays: 90 });
    await users.driver2.post('depart', { ids: [id], position: near() });
    expect((await users.driver2.post('position', { position: near() })).body.stored).toBe(false);
    await users.driver2.post('notice', { accepted: false });
    expect((await users.driver2.post(`jobs/${id}/done`, { position: near(), photo })).body).toMatchObject({ state: 'done', locationNote: 'declined', distance: null });
    expect(await points()).toBe(0);
  });

  it('keeps live positions only during a trip and at a limited rate', async () => {
    expect((await users.driver.post('position', { position: near() })).body).toEqual({ stored: false, active: false });
    const id = await leaving();
    expect((await users.driver.post('position', { position: FAR })).body).toEqual({ stored: true, active: true });
    expect((await users.driver.post('position', { position: FAR })).body).toEqual({ stored: false, active: true });
    expect((await users.driver.post('position', { position: { lat: 0, lng: 0 } })).status).toBe(400);
    const board = (await users.dispatcher.get('monitor')).body;
    expect(board.drivers.find((driver: Body) => driver.id === users.driver.uid)).toMatchObject({ moving: true, silent: false, last: { lat: FAR.lat, kind: 'live' } });
    await users.driver.post(`jobs/${id}/fail`, { reason: 'ร้านปิด' });
    expect((await users.driver.post('position', { position: FAR })).body.active).toBe(false);
  });

  it('shows each role only what it may see', async () => {
    const id = await leaving();
    await users.driver.post(`jobs/${id}/done`, { position: FAR, photo });
    const status = (await users.status.get('monitor')).body;
    expect(JSON.stringify(status)).not.toMatch(/"last"|"distance"|"locationNote"|"far"/);
    const detail = (await users.status.get(`jobs/${id}`)).body;
    expect(detail.job.state).toBe('done');
    expect(detail).not.toHaveProperty('checkIn');
    expect(detail).not.toHaveProperty('trail');
    expect((await users.viewer.get(`jobs/${id}`)).body.checkIn.lat).toBe(FAR.lat);
    // the generic record API hides the same fields from the status role
    const fields = Object.keys((await handle.env({ uid: users.status.uid, companyIds: [company] }).model('x_field_job').browse(id).read())[0]!);
    expect(fields).toContain('x_state');
    expect(fields).not.toContain('x_distance_m');
    // viewers and drivers get it from the tracking screens, which follow the company's settings
    for (const who of [users.viewer, users.driver]) {
      expect(Object.keys((await handle.env({ uid: who.uid, companyIds: [company] }).model('x_field_job').browse(id).read())[0]!)).not.toContain('x_distance_m');
    }
    await setConfig({ x_viewer_map: false });
    expect((await users.viewer.get(`jobs/${id}`)).body).not.toHaveProperty('checkIn');
    await setConfig({ x_viewer_map: true });
    for (const who of [users.status, users.viewer, users.driver]) {
      expect((await who.post('jobs', { title: 'x' })).status).toBe(403);
      expect((await who.post('assign', { ids: [id], driverId: null })).status).toBe(403);
      expect((await who.post(`jobs/${id}/link`)).status).toBe(403);
      expect((await who.get('planning')).status).toBe(403);
    }
    expect((await users.driver.get('monitor')).status).toBe(403);
    expect((await users.dispatcher.get('places')).status).toBe(403);
    expect((await users.driver2.get(`jobs/${id}`)).status).toBe(404);
    expect((await users.nobody.get('config')).status).toBe(403);
  });

  it('keeps companies and drivers apart', async () => {
    const id = await leaving();
    expect((await users.otherDispatcher.get(`jobs/${id}`)).status).toBe(404);
    expect((await users.otherDispatcher.post(`jobs/${id}/cancel`)).status).toBe(404);
    expect((await users.otherDispatcher.get('monitor', { company })).status).toBe(403);
    expect((await users.otherDispatcher.get('monitor')).body.jobs).toEqual([]);
    expect((await users.dispatcher.post('jobs', { title: 'x', driverId: users.otherDriver.uid })).status).toBe(422);
    expect((await users.driver2.post(`jobs/${id}/done`, { photo })).status).toBe(404);
    expect((await users.driver2.post('depart', { ids: [id] })).status).toBe(404);
    expect((await users.driver.post(`jobs/${id}/done`, { photo })).status).toBe(200);
  });

  it('lets nobody edit recorded jobs, not even an administrator', async () => {
    const id = await leaving();
    for (const uid of [users.admin.uid, users.manager.uid, users.dispatcher.uid, users.driver.uid]) {
      const jobs = handle.env({ uid, companyIds: [company] }).model('x_field_job');
      await expect(jobs.browse(id).write({ x_departed_at: '2020-01-01T00:00:00Z' })).rejects.toThrow();
      await expect(jobs.browse(id).unlink()).rejects.toThrow();
      await expect(jobs.create({ x_title: 'forged', x_company_id: company })).rejects.toThrow();
    }
    expect((await readJob(id)).x_state).toBe('on_way');
    await users.driver.post(`jobs/${id}/fail`, { reason: 'ร้านปิด' });
  });

  it('plans jobs from billed orders once, and updates the order after delivery', async () => {
    const order = await billedOrder('PREP-F1');
    const planning = (await users.dispatcher.get('planning')).body;
    expect(planning.documents).toEqual([expect.objectContaining({ model: 'x_prep_order', id: order, title: 'ร้านหมูทอง สาขา 1', address: '1 ถนนสุข กรุงเทพ', dueTime: '07:00' })]);
    expect(planning.drivers.map((driver: Body) => driver.name)).toEqual(['driver', 'driver2']);
    const items = [{ model: 'x_prep_order', id: order }];
    const [first, second] = await Promise.all([1, 2].map(() => users.dispatcher.post('jobs/from-source', { items, driverId: users.driver.uid, round: 'เช้า' })));
    expect([first!.status, second!.status].sort()).toEqual([200, 409]);
    const id = (first!.status === 200 ? first! : second!).body.ids[0] as number;
    expect((await users.dispatcher.get('planning')).body.documents).toEqual([]);
    await users.driver.post('depart', { ids: [id] });
    // the first good check-in proposes the location, a manager confirms it
    expect((await users.driver.post(`jobs/${id}/done`, { position: near(20), photo })).body).toMatchObject({ locationNote: 'unknown_place', document: 'updated' });
    expect((await su().model('x_prep_order').browse(order).read(['x_state']))[0]!.x_state).toBe('delivered');
    const [place] = (await users.manager.get('places')).body.places;
    expect(place).toMatchObject({ name: 'ร้านหมูทอง สาขา 1', state: 'proposed', accuracy: 20 });
    const next = await billedOrder('PREP-F2');
    const waiting = (await users.dispatcher.post('jobs/from-source', { items: [{ model: 'x_prep_order', id: next }], driverId: null })).body.ids[0] as number;
    expect((await readJob(waiting)).x_dest_lat).toBeNull();
    expect((await users.manager.post(`places/${place.id}`, { accept: true })).status).toBe(200);
    expect((await readJob(waiting)).x_dest_lat).toBeCloseTo(near().lat, 6);
    // delivered on the other screen: the board says so
    await new ButtonService(handle.env({ uid: users.admin.uid, companyIds: [company] })).execute('x_prep_order', [next], { action: 'th_wholesale_delivery.prep_order_deliver' });
    expect((await users.dispatcher.get('monitor')).body.jobs.find((job: Body) => job.id === waiting).problems).toContain('document_closed');
    await users.dispatcher.post(`jobs/${waiting}/cancel`);
  });

  it('assigns in route order, recalls a reassigned job and retries a failed one', async () => {
    const [a, b] = [await blank({ driverId: undefined }), await blank({ driverId: undefined, dueTime: '08:30' })];
    expect((await users.dispatcher.post('assign', { ids: [b, a], driverId: users.driver.uid, round: 'บ่าย' })).status).toBe(200);
    const mine = (await users.driver.get('my-jobs')).body.jobs.filter((job: Body) => [a, b].includes(job.id));
    expect(mine.map((job: Body) => job.id)).toEqual([b, a]);
    await users.driver.post('depart', { ids: [a, b] });
    await users.dispatcher.post('assign', { ids: [a], driverId: users.driver2.uid });
    expect(await readJob(a)).toMatchObject({ x_state: 'waiting', x_departed_at: null });
    expect((await readJob(b)).x_state).toBe('on_way');
    await users.driver.post(`jobs/${b}/fail`, { reason: 'ร้านปิด' });
    const retried = (await users.dispatcher.post(`jobs/${b}/retry`)).body.ids[0] as number;
    expect(await readJob(retried)).toMatchObject({ x_state: 'waiting', x_title: 'ร้านทดสอบ', x_fail_reason: null });
    expect((await readJob(b)).x_state).toBe('failed');
    for (const id of [a, retried]) expect((await users.dispatcher.post(`jobs/${id}/cancel`)).status).toBe(200);
    expect((await users.dispatcher.post('assign', { ids: [b], driverId: null })).status).toBe(422);
  });

  it('makes one job when a retry or a blank form is sent twice', async () => {
    const failed = await leaving();
    await users.driver.post(`jobs/${failed}/fail`, { reason: 'ร้านปิด' });
    const answers = await Promise.all([1, 2].map(() => users.dispatcher.post(`jobs/${failed}/retry`)));
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
    const next = answers.find((answer) => answer.status === 200)!.body.ids[0] as number;
    // a cancelled attempt does not count
    await users.dispatcher.post(`jobs/${next}/cancel`);
    const third = await users.dispatcher.post(`jobs/${failed}/retry`);
    expect(third.status).toBe(200);
    await users.dispatcher.post(`jobs/${third.body.ids[0]}/cancel`);
    const requestKey = 'form-0123456789abcdef';
    const made = await Promise.all([1, 2].map(() => blank({ requestKey })));
    expect(made[0]).toBe(made[1]);
    const elsewhere = await users.otherDispatcher.post('jobs', { title: 'x', requestKey });
    expect(elsewhere.body.ids[0]).not.toBe(made[0]);
    await users.dispatcher.post(`jobs/${made[0]}/cancel`);
  });

  it('keeps a moving job in sight and puts a postponed one back to waiting', async () => {
    const id = await leaving();
    await query("UPDATE x_field_job SET x_date = '2099-01-01' WHERE id = $1", [id]);
    const shows = async (who: User, path: string) => (await who.get(path)).body.jobs.some((job: Body) => job.id === id);
    expect(await shows(users.driver, 'my-jobs')).toBe(true);
    expect(await shows(users.dispatcher, 'monitor')).toBe(true);
    await users.dispatcher.post('assign', { ids: [id], driverId: users.driver.uid, date: '2099-01-02' });
    expect(await readJob(id)).toMatchObject({ x_state: 'waiting', x_departed_at: null });
    expect(await shows(users.driver, 'my-jobs')).toBe(false);
    expect((await users.dispatcher.get('monitor', { date: '2099-01-02' })).body.jobs.map((job: Body) => job.id)).toEqual([id]);
    await users.dispatcher.post(`jobs/${id}/cancel`);
  });

  it('validates a sales delivery with the rights of the person who recorded it', async () => {
    const env = su();
    const [partner] = (await env.model('res.partner').search([['name', '=', 'ร้านหมูทอง']])).ids;
    const [currency] = (await env.model('res.currency').search([], { limit: 1 })).ids;
    const make = async (name: string) => {
      const [order] = (await env.model('x_sale_order').create({ x_name: `SO-${name}`, x_partner_id: partner!, x_user_id: users.admin.uid, x_currency_id: currency!, x_company_id: company })).ids;
      return (await env.model('x_sale_delivery').create({ x_name: name, x_order_id: order!, x_partner_id: partner!, x_company_id: company })).ids[0]!;
    };
    const state = async (id: number) => (await env.model('x_sale_delivery').browse(id).read(['x_state']))[0]!.x_state;
    const trip = async (delivery: number) => {
      const made = await users.admin.post('jobs/from-source', { items: [{ model: 'x_sale_delivery', id: delivery }], driverId: users.driver.uid });
      expect(made.status).toBe(200);
      await users.driver.post('depart', { ids: made.body.ids });
      return made.body.ids[0] as number;
    };
    const first = await make('DO-F1');
    // this driver has no sales role: the job closes, the office updates the document
    expect((await users.driver.post(`jobs/${await trip(first)}/done`, { photo })).body).toMatchObject({ state: 'done', document: 'not_updated' });
    expect(await state(first)).toBe('draft');
    const second = await make('DO-F2');
    expect((await users.admin.post(`jobs/${await trip(second)}/done`)).body).toMatchObject({ state: 'done', document: 'updated' });
    expect(await state(second)).toBe('done');
    // a fault inside the document never keeps the driver at the door
    const third = await make('DO-F3');
    const job = await trip(third);
    const run = vi.spyOn(TransitionService.prototype, 'run').mockRejectedValueOnce(new Error('broken effect'));
    try {
      expect((await users.driver.post(`jobs/${job}/done`, { photo })).body).toMatchObject({ state: 'done', document: 'not_updated' });
      expect(run).toHaveBeenCalledOnce();
    } finally { run.mockRestore(); }
  });

  it('hides the position at once when the driver takes the permission back, or when live is off', async () => {
    const id = await leaving();
    const { token } = (await users.dispatcher.post(`jobs/${id}/link`)).body as { token: string };
    const seen = async () => ({
      board: Boolean((await users.dispatcher.get('monitor')).body.drivers.find((driver: Body) => driver.id === users.driver.uid).last),
      customer: Boolean((await call('POST', 'field/public/read', { authorization: `Bearer ${token}` })).body.position),
      trail: (await users.dispatcher.get(`jobs/${id}`)).body.trail.length > 0,
    });
    await query('DELETE FROM nx_field_point WHERE kind = $1', ['live']);
    await users.driver.post('position', { position: near() });
    expect(await seen()).toEqual({ board: true, customer: true, trail: true });
    await users.driver.post('notice', { accepted: false });
    expect(await seen()).toEqual({ board: false, customer: false, trail: false });
    expect((await users.dispatcher.get('monitor')).body.drivers.find((driver: Body) => driver.id === users.driver.uid)).toMatchObject({ sharing: false, silent: false });
    await users.driver.post('notice', { accepted: true });
    // archiving the settings must not switch it on again
    await setConfig({ x_live_enabled: false, x_active: false });
    try {
      expect((await users.driver.get('config')).body.liveEnabled).toBe(false);
      expect(await seen()).toMatchObject({ customer: false });
    } finally {
      const all = su().withContext({ activeTest: false });
      await (await all.model('x_field_config').search([['x_company_id', '=', company]])).write({ x_live_enabled: true, x_active: true });
    }
    expect(await seen()).toMatchObject({ customer: true });
    await users.driver.post(`jobs/${id}/fail`, { reason: 'x' });
  });

  it('counts the day and puts late jobs in the problems', async () => {
    const id = await blank({ dueTime: '00:01', date: '2020-01-01' });
    const board = (await users.dispatcher.get('monitor')).body;
    expect(board.counts.late).toBeGreaterThanOrEqual(1);
    expect(board.jobs.find((job: Body) => job.id === id).problems).toContain('late');
    expect(board.counts.total).toBe(board.counts.waiting + board.counts.onWay + board.counts.done + board.counts.failed);
    expect((await users.dispatcher.get('monitor', { date: '2020-02-31' })).status).toBe(400);
    await users.dispatcher.post(`jobs/${id}/cancel`);
  });

  it('gives the customer a link to their own job only, and position only on the way', async () => {
    const day = await today();
    const first = await blank({ title: 'ร้านแรก', date: day });
    const mine = await blank({ title: 'ร้านของฉัน', date: day, vehicle: '1กข 1234' });
    await users.dispatcher.post('assign', { ids: [first, mine], driverId: users.driver.uid, round: 'z' });
    const { token } = (await users.dispatcher.post(`jobs/${mine}/link`)).body as { token: string };
    const read = (value = token) => call('POST', 'field/public/read', { authorization: `Bearer ${value}` });
    expect((await read()).body).toMatchObject({ state: 'waiting', position: null, stopsAhead: null });
    await query('DELETE FROM nx_field_point WHERE kind = $1', ['live']);
    await users.driver.post('depart', { ids: [first, mine] });
    await users.driver.post('position', { position: FAR });
    const queued = await read();
    expect(queued.body).toMatchObject({ state: 'on_way', stopsAhead: 1, position: null, title: 'ร้านของฉัน' });
    expect(queued.headers.get('cache-control')).toBe('no-store');
    expect(JSON.stringify(queued.body)).not.toMatch(/ร้านแรก|driver/);
    await users.driver.post(`jobs/${first}/done`, { position: near(), photo });
    // the previous customer's door is never the vehicle position
    expect((await read()).body).toMatchObject({ stopsAhead: 0, position: { lat: FAR.lat } });
    await users.driver.post(`jobs/${mine}/done`, { photo });
    expect((await read()).body).toMatchObject({ state: 'done', position: null, vehicle: null });
    const renewed = await leaving();
    const old = (await users.dispatcher.post(`jobs/${renewed}/link`)).body.token as string;
    const fresh = (await users.dispatcher.post(`jobs/${renewed}/link`)).body.token as string;
    expect((await read(old)).status).toBe(404);
    expect((await read(fresh)).status).toBe(200);
    await query("UPDATE nx_field_link SET expires_at = now() - interval '1 minute' WHERE job_id = $1", [renewed]);
    expect((await read(fresh)).status).toBe(404);
    const again = (await users.dispatcher.post(`jobs/${renewed}/link`)).body.token as string;
    expect((await users.dispatcher.post(`jobs/${renewed}/link/revoke`)).body.revoked).toBe(1);
    for (const bad of [again, 'x', again.replace(TENANT, 'no_such'), `${again}a`]) expect((await read(bad)).status).toBe(404);
    expect((await query('SELECT token_hash FROM nx_field_link')).some((row) => again.endsWith(String(row.token_hash)))).toBe(false);
    await users.driver.post(`jobs/${renewed}/fail`, { reason: 'x' });
  });

  it('gives every company vehicle types and lets only its manager change them', async () => {
    const types = (await users.dispatcher.get('config')).body.vehicleTypes as Body[];
    expect(types.map((type) => type.kind)).toEqual(['motorcycle', 'car', 'pickup', 'truck']);
    expect(types.filter((type) => type.first).map((type) => type.kind)).toEqual(['pickup']);
    expect(types[0]).toMatchObject({ avoidTolls: true, avoidHighways: true });
    const foreign = (await users.otherDispatcher.get('config')).body.vehicleTypes as Body[];
    expect(foreign).toHaveLength(4);
    expect(foreign.some((type) => types.some((own) => own.id === type.id))).toBe(false);
    const write = (uid: number, values: Body) => handle.env({ uid, companyIds: [company] }).model('x_field_vehicle_type').browse(types[3]!.id).write(values);
    await expect(write(users.dispatcher.uid, { x_height_m: 3 })).rejects.toThrow();
    await expect(write(users.manager.uid, { x_height_m: 99 })).rejects.toThrow();
    await write(users.manager.uid, { x_height_m: 3.2 });

    expect((await users.dispatcher.post('jobs', { title: 'x', vehicleTypeId: foreign[0]!.id })).status).toBeGreaterThanOrEqual(400);
    const id = await blank({ vehicleTypeId: types[0]!.id });
    expect((await users.dispatcher.post('assign', { ids: [id], driverId: null, vehicleTypeId: foreign[0]!.id })).status).toBeGreaterThanOrEqual(400);
    const view = async () => (await users.dispatcher.get(`jobs/${id}`)).body.job as Body;
    expect((await view()).vehicleType).toMatchObject({ id: types[0]!.id, kind: 'motorcycle', avoidTolls: true });
    // another driver changes nothing about the vehicle; another vehicle makes the chosen route meaningless
    await users.dispatcher.post('assign', { ids: [id], driverId: users.driver.uid, routeOption: 'shortest' });
    await users.dispatcher.post('assign', { ids: [id], driverId: users.driver2.uid });
    expect(await view()).toMatchObject({ vehicleType: { kind: 'motorcycle' }, routeOption: 'shortest' });
    await users.dispatcher.post('assign', { ids: [id], driverId: users.driver.uid, vehicleTypeId: types[1]!.id });
    expect(await view()).toMatchObject({ vehicleType: { kind: 'car' }, routeOption: null });

    await users.dispatcher.post('assign', { ids: [id], driverId: users.driver.uid, vehicleTypeId: null });
    expect(await view()).toMatchObject({ vehicleType: null, routeOption: null });
    await users.dispatcher.post('assign', { ids: [id], driverId: users.driver.uid, vehicleTypeId: types[1]!.id });

    // an archived type stays on its job, and is not offered or given to new ones
    await users.dispatcher.post('assign', { ids: [id], driverId: users.driver.uid, routeOption: 'fastest' });
    await su().model('x_field_vehicle_type').browse(types[1]!.id).write({ x_active: false });
    try {
      expect((await users.dispatcher.get('config')).body.vehicleTypes).toHaveLength(3);
      expect((await users.dispatcher.post('assign', { ids: [id], driverId: users.driver.uid, vehicleTypeId: types[1]!.id })).status).toBe(200);
      expect((await users.dispatcher.post('jobs', { title: 'x', vehicleTypeId: types[1]!.id })).status).toBeGreaterThanOrEqual(400);
      expect((await users.driver.get('my-jobs')).body.jobs.find((job: Body) => job.id === id).vehicleType.kind).toBe('car');
      await users.driver.post('depart', { ids: [id] });
      await users.driver.post(`jobs/${id}/fail`, { reason: 'x' });
      expect((await users.dispatcher.post(`jobs/${id}/retry`)).status).toBe(200);
      const next = (await su().model('x_field_job').search([['x_retry_of_id', '=', id]])).ids[0]!;
      expect((await users.dispatcher.get(`jobs/${next}`)).body.job).toMatchObject({ vehicleType: null, routeOption: null });
      await users.dispatcher.post(`jobs/${next}/cancel`);
    } finally { await su().model('x_field_vehicle_type').browse(types[1]!.id).write({ x_active: true }); }
  });

  it('shows routes to the right people, sends coordinates only and saves the choice', async () => {
    const [bike, , pickup] = (await users.dispatcher.get('config')).body.vehicleTypes as Body[];
    const id = await leaving({ vehicleTypeId: pickup!.id, phone: '0899999999', address: 'ถนนลับ' });
    const noPlace = await blank({ locationUrl: undefined, title: 'ไม่มีพิกัด' });
    const ask = (who: User, body: Body = {}) => who.post(`jobs/${id}/routes`, body);
    // off until the company switches it on
    expect((await users.dispatcher.get('config')).body).toMatchObject({ routes: false, driverRoutes: false });
    expect((await users.dispatcher.post('routes', { ids: [id], vehicleTypeId: pickup!.id })).status).toBeGreaterThanOrEqual(400);
    await setConfig({ x_routes_enabled: true, x_start_place: 'https://maps.app.goo.gl/abc' });
    expect((await users.dispatcher.get('config')).body.start).toBe('unreadable');
    await setConfig({ x_start_place: '13.70, 100.50' });
    try {
      routeCalls = [];
      expect((await users.dispatcher.get('config')).body).toMatchObject({ routes: true, driverRoutes: true, start: 'ok' });
      const planned = await users.dispatcher.post('routes', { ids: [id, noPlace], vehicleTypeId: pickup!.id });
      expect(planned.body).toMatchObject({ start: { lat: 13.7, lng: 100.5 }, missing: ['ไม่มีพิกัด'], stops: [{ title: 'ร้านทดสอบ', ...SHOP }] });
      expect(planned.body.options.map((option: Body) => option.key)).toEqual(['fastest', 'no_toll', 'no_highway', 'shortest']);
      expect(planned.body.options[0].path).toEqual([[13.7, 100.5], [SHOP.lat, SHOP.lng]]);
      expect(JSON.stringify(routeCalls)).not.toMatch(/ร้าน|ถนน|0899/);
      // the motorcycle never gets an extra route with a toll
      const byBike = await users.dispatcher.post('routes', { ids: [id], vehicleTypeId: bike!.id });
      expect(routeCalls.at(-1)).toMatchObject({ costing: 'motorcycle' });
      expect(byBike.body.options.every((option: Body) => !option.toll && !option.highway)).toBe(true);

      // the driver starts from where they are; without consent the shop is the start
      expect((await ask(users.driver, { position: FAR })).body.start).toEqual({ lat: FAR.lat, lng: FAR.lng });
      expect((await ask(users.driver)).body.start).toEqual({ lat: 13.7, lng: 100.5 });
      await users.driver.post('notice', { accepted: false });
      expect((await ask(users.driver, { position: FAR })).body.start).toEqual({ lat: 13.7, lng: 100.5 });
      await users.driver.post('notice', { accepted: true });
      expect((await ask(users.dispatcher, { position: FAR })).body.start).toEqual({ lat: 13.7, lng: 100.5 });
      for (const who of [users.driver2, users.otherDispatcher, users.status, users.viewer, users.nobody]) expect((await ask(who)).status).toBeGreaterThanOrEqual(400);
      for (const who of [users.driver, users.viewer]) expect((await who.post('routes', { ids: [id], vehicleTypeId: pickup!.id })).status).toBeGreaterThanOrEqual(400);
      expect((await users.otherDispatcher.post('routes', { ids: [id], vehicleTypeId: pickup!.id })).status).toBeGreaterThanOrEqual(400);

      expect((await users.driver.post(`jobs/${id}/route`, { routeOption: 'no_toll' })).body).toEqual({ routeOption: 'no_toll' });
      expect((await readJob(id)).x_route_option).toBe('no_toll');
      expect((await users.driver2.post(`jobs/${id}/route`, { routeOption: 'fastest' })).status).toBeGreaterThanOrEqual(400);
      expect((await users.driver.post(`jobs/${id}/route`, { routeOption: 'x' })).status).toBe(400);
      await setConfig({ x_driver_routes: false });
      expect((await ask(users.driver)).status).toBeGreaterThanOrEqual(400);
      expect((await ask(users.dispatcher)).status).toBe(200);
    } finally { await setConfig({ x_routes_enabled: false, x_start_place: null, x_driver_routes: true }); }
    await users.driver.post(`jobs/${id}/fail`, { reason: 'x' });
    await users.dispatcher.post(`jobs/${noPlace}/cancel`);
  });

  it('lets the office record a result without a position', async () => {
    const id = await leaving();
    expect((await users.dispatcher.post(`jobs/${id}/done`, { position: near() })).body).toMatchObject({ state: 'done', locationNote: 'office', distance: null });
    expect((await users.dispatcher.get(`jobs/${id}`)).body.recordedBy).toBe('dispatcher');
  });

  it('deletes locations after the company\'s own number of days', async () => {
    await query("INSERT INTO nx_field_point (company_id, driver_id, kind, lat, lng, at) VALUES ($1, 5, 'live', 1, 1, now() - interval '40 days'), ($2, 5, 'live', 1, 1, now() - interval '40 days')", [company, otherCompany]);
    await setConfig({ x_retention_days: 30 }, otherCompany);
    expect(await purgeFieldLocations(sql(), su())).toBe(1);
    expect(await query("SELECT company_id FROM nx_field_point WHERE at < now() - interval '30 days'")).toEqual([{ company_id: company }]);
  });
});
