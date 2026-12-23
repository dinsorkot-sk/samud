import {
  AccessError, AttachmentService, ConcurrencyError, localClock, MissingRecordError, UserError, userSecurity, ValidationError,
  type Env, type SqlDriver, type TenantHandle,
} from '@samud/engine';
import { readFieldConfig, readVehicleTypes, routeOption, type FieldConfig, type FieldState, type VehicleType } from './field-config';
import { coordinatesFromUrl, distanceMeters, validLatLng, type LatLng } from './field-geo';
import { cleanImage } from './field-image';
import { findRoutes, MAX_ROUTE_POINTS, routingServer, type RouteOption } from './field-routing';
import { closedSources, knownSource, loadSources, markSourceDelivered, readySources, type SourceDocument } from './field-sources';
import { envDb, FieldStore, hasModel, type FieldPoint, type Position } from './field-store';

const JOB = 'x_field_job';
const PLACE = 'x_field_place';
const MAX_BOARD = 500;
/** a vehicle that reports live but has been silent this long is shown as "no signal" */
const SILENT_MS = 5 * 60_000;
/** worse than this, a position says nothing about being at the customer */
const MAX_LEARN_ACCURACY_M = 100;

type Row = Record<string, unknown>;
type Values = Record<string, unknown>;

interface Access { driver: boolean; status: boolean; viewer: boolean; dispatcher: boolean; manager: boolean; any: boolean; map: boolean }

export interface AssignInput {
  ids: number[]; driverId: number | null; round?: string | null; date?: string; vehicle?: string | null;
  vehicleTypeId?: number | null; routeOption?: RouteOption | null;
}
export type RoutesInput = { vehicleTypeId: number } & ({ items: Array<{ model: string; id: number }> } | { ids: number[] });
export interface BlankJobInput {
  /** the same key twice makes one job */
  requestKey?: string;
  title: string; partnerId?: number; address?: string; phone?: string; locationUrl?: string; lat?: number; lng?: number;
  date?: string; dueTime?: string; round?: string; vehicle?: string; vehicleTypeId?: number; driverId?: number; note?: string;
}
export interface FinishInput { position?: Position; noLocationReason?: string; receiver?: string; note?: string; photo?: string; signature?: string }
export interface FailInput { reason: string; position?: Position; photo?: string }

const FIELDS = [
  'id', 'x_name', 'x_company_id', 'x_title', 'x_partner_id', 'x_address', 'x_phone', 'x_location_url', 'x_dest_lat', 'x_dest_lng', 'x_place_key',
  'x_date', 'x_due_at', 'x_round', 'x_sequence', 'x_driver_id', 'x_vehicle', 'x_state', 'x_departed_at', 'x_finished_at', 'x_finished_by_id', 'x_fail_reason',
  'x_receiver', 'x_distance_m', 'x_location_note', 'x_no_location_reason', 'x_note', 'x_source_model', 'x_source_id', 'x_source_name', 'x_document_result',
];

/** these came with a later version of the pack */
const ROUTE_FIELDS = ['x_vehicle_type_id', 'x_route_option'];
const jobFields = (env: Env): string[] => (hasModel(env, 'x_field_vehicle_type') ? [...FIELDS, ...ROUTE_FIELDS] : FIELDS);

const idOf = (value: unknown): number | null => (Array.isArray(value) ? Number(value[0]) : typeof value === 'number' ? value : null);
const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);
const isoOrNull = (value: unknown): string | null => (value instanceof Date || (typeof value === 'string' && value) ? new Date(value).toISOString() : null);
const dayOf = (value: unknown): string => (value instanceof Date ? value.toISOString().slice(0, 10) : String(value ?? '').slice(0, 10));
const destination = (row: Row): LatLng | null => {
  const at = { lat: Number(row.x_dest_lat), lng: Number(row.x_dest_lng) };
  return row.x_dest_lat !== null && row.x_dest_lng !== null && validLatLng(at.lat, at.lng) ? at : null;
};
const sourceKey = (model: unknown, id: unknown): string => `${String(model)}:${String(id)}`;

const deny = () => new AccessError('คุณไม่มีสิทธิ์ทำรายการนี้ / You are not allowed to do this');
const missing = () => new MissingRecordError('ไม่พบงานนี้ / This job was not found');

function publicPoint(at: FieldPoint) {
  return { lat: at.lat, lng: at.lng, accuracy: at.accuracy, at: at.at, kind: at.kind };
}

/** Field jobs of one company for one signed-in user. */
export class FieldService {
  private readonly su: Env;
  private readonly store: FieldStore;

  private constructor(
    private readonly env: Env,
    private readonly companyId: number,
    private readonly access: Access,
    private readonly config: FieldConfig,
    private readonly now: Date,
    /** archived ones too: old jobs still name them */
    private readonly types: readonly VehicleType[],
  ) {
    this.su = env.sudo();
    this.store = new FieldStore(envDb(env));
  }

  static async open(handle: TenantHandle, env: Env, companyId: number, now = new Date()): Promise<FieldService> {
    if (!hasModel(env, JOB) || !hasModel(env, PLACE)) {
      throw new MissingRecordError('ยังไม่ได้ติดตั้งระบบติดตามการส่ง / Field tracking is not installed');
    }
    const security = await userSecurity(env as Parameters<typeof userSecurity>[0]);
    const has = (group: string) => security.groups.has(`th_field_tracking.${group}`);
    const system = security.groups.has('base.group_system');
    const manager = system || has('manager');
    const dispatcher = manager || has('dispatcher');
    const viewer = has('viewer');
    const status = has('status');
    const driver = has('driver');
    if (!driver && !status && !viewer && !dispatcher) throw deny();
    await FieldStore.ensure(handle.driver);
    const [config, types] = await Promise.all([readFieldConfig(env, companyId), readVehicleTypes(env, companyId)]);
    return new FieldService(env, companyId, {
      driver, status, viewer, dispatcher, manager, any: status || viewer || dispatcher, map: dispatcher || (viewer && config.viewerMap),
    }, config, now, types);
  }

  /** Runs the work as one change: `this` inside it is a service bound to the transaction. */
  private atomic<T>(work: (this: FieldService) => Promise<T>): Promise<T> {
    return this.env.transaction((tx) => work.call(new FieldService(tx, this.companyId, this.access, this.config, this.now, this.types)));
  }

  // ---------------------------------------------------------------- settings

  settings() {
    const { labels, proof, locationPolicy, liveEnabled, liveSeconds, linkHours, publicMap, tileUrl, tileAttribution } = this.config;
    const { access } = this;
    return {
      labels, proof, locationPolicy, liveEnabled, liveSeconds,
      today: localClock(this.env, this.now).today,
      can: { drive: access.driver, watch: access.any, map: access.map, dispatch: access.dispatcher, manage: access.manager },
      vehicleTypes: this.types.filter((type) => type.active).map(({ id, name, kind, avoidTolls, avoidHighways, maxStops, first }) => ({ id, name, kind, avoidTolls, avoidHighways, maxStops, first })),
      routes: this.routesReady, driverRoutes: this.routesReady && this.config.driverRoutes, start: this.config.start ? 'ok' : this.config.startUnreadable ? 'unreadable' : 'none',
      ...(access.map ? { tileUrl, tileAttribution } : {}),
      ...(access.dispatcher ? { linkHours, publicMap } : {}),
    };
  }

  private get usesLocation(): boolean {
    return this.config.locationPolicy !== 'off' || this.config.liveEnabled;
  }

  private get routesReady(): boolean {
    return this.config.routesEnabled && routingServer() !== null;
  }

  // ---------------------------------------------------------------- driver

  async myJobs() {
    if (!this.access.driver) throw deny();
    const { today } = localClock(this.env, this.now);
    const rows = await this.jobs([
      ['x_driver_id', '=', this.env.uid],
      // a job on the way stays on the list whatever its date
      '|', '|', ['x_state', '=', 'on_way'], '&', ['x_state', '=', 'waiting'], ['x_date', '<=', today],
      '&', ['x_state', 'in', ['done', 'failed']], ['x_finished_at', '>=', this.dayStart(today).toISOString()],
    ]);
    const closed = await this.closedJobs(rows);
    return {
      jobs: rows.map((row) => this.jobView(row, closed)),
      notice: { needed: this.usesLocation, text: this.config.driverNotice, accepted: await this.store.notice(this.companyId, this.env.uid), retentionDays: this.config.retentionDays },
    };
  }

  async answerNotice(accepted: boolean) {
    if (!this.access.driver) throw deny();
    await this.store.answerNotice(this.companyId, this.env.uid, accepted);
    return { accepted };
  }

  async depart(ids: number[], position?: Position) {
    if (!this.access.driver) throw deny();
    return this.atomic(async function () {
      const rows = await this.locked(ids);
      if (rows.some((row) => idOf(row.x_driver_id) !== this.env.uid)) throw missing();
      // a second tap or a retry after a lost answer: the jobs that already left stay as they are
      const waiting = rows.filter((row) => row.x_state === 'waiting');
      if (rows.some((row) => row.x_state !== 'waiting' && row.x_state !== 'on_way')) throw this.changed();
      if (waiting.length) {
        await this.su.model(JOB).browse(waiting.map((row) => Number(row.id))).write({ x_state: 'on_way', x_departed_at: this.now.toISOString() });
        const allowed = await this.allowedPosition(position);
        if (allowed) await this.store.addPoint({ companyId: this.companyId, driverId: this.env.uid, kind: 'depart', position: allowed });
      }
      return { departed: waiting.length };
    });
  }

  /** Live position. It is kept only while the driver has a job on the way. */
  async live(position: Position) {
    if (!this.access.driver) throw deny();
    if (!this.config.liveEnabled || await this.store.notice(this.companyId, this.env.uid) !== true) return { stored: false, active: false };
    const active = await this.su.model(JOB).searchCount([['x_company_id', '=', this.companyId], ['x_driver_id', '=', this.env.uid], ['x_state', '=', 'on_way']]);
    if (!active) return { stored: false, active: false };
    const stored = await this.store.addLive(this.companyId, this.env.uid, position, Math.max(5, Math.floor(this.config.liveSeconds / 2)));
    return { stored, active: true };
  }

  async finish(id: number, input: FinishInput) {
    const photo = input.photo ? cleanImage(input.photo) : null;
    const signature = input.signature ? cleanImage(input.signature) : null;
    return this.atomic(async function () {
      const { row, own } = await this.finishable(id);
      if (row.x_state === 'done' && own) return this.result(row); // the first answer was lost on the way
      if (row.x_state !== 'on_way') throw this.changed();
      const { proof, locationPolicy } = this.config;
      const values: Values = {
        x_state: 'done', x_finished_at: this.now.toISOString(), x_finished_by_id: this.env.uid,
        x_receiver: text(input.receiver), ...(text(input.note) ? { x_note: [text(row.x_note), text(input.note)].filter(Boolean).join('\n') } : {}),
      };
      let position: Position | null = null;
      if (own) {
        if (!photo && (proof === 'photo' || proof === 'both')) throw new ValidationError('ต้องถ่ายรูปก่อน / A photo is required');
        if (!signature && (proof === 'signature' || proof === 'both')) throw new ValidationError('ต้องมีลายเซ็นผู้รับก่อน / A signature is required');
        position = locationPolicy === 'off' ? null : await this.allowedPosition(input.position);
        const declined = !position && locationPolicy !== 'off' && await this.store.notice(this.companyId, this.env.uid) !== true;
        if (!position && !declined && locationPolicy === 'reason' && !text(input.noLocationReason)) {
          throw new ValidationError('ไม่มีพิกัด กรุณาบอกเหตุผล / No coordinates: a reason is required');
        }
        Object.assign(values, this.checkIn(row, position, declined), position ? {} : { x_no_location_reason: text(input.noLocationReason) });
      } else {
        Object.assign(values, { x_location_note: 'office' });
      }
      await this.attach(id, photo, 'photo');
      await this.attach(id, signature, 'signature');
      if (position) {
        await this.store.addPoint({ companyId: this.companyId, driverId: this.env.uid, jobId: id, kind: 'done', position });
        await this.learnPlace(row, position);
      }
      const sourceId = idOf(row.x_source_id);
      if (text(row.x_source_model) && sourceId) values.x_document_result = await markSourceDelivered(this.env, String(row.x_source_model), sourceId);
      await this.su.model(JOB).browse(id).write(values);
      return this.result({ ...row, ...values });
    });
  }

  async fail(id: number, input: FailInput) {
    const photo = input.photo ? cleanImage(input.photo) : null;
    return this.atomic(async function () {
      const { row, own } = await this.finishable(id);
      if (row.x_state === 'failed' && own) return this.result(row);
      if (row.x_state !== 'on_way') throw this.changed();
      const values: Values = { x_state: 'failed', x_finished_at: this.now.toISOString(), x_finished_by_id: this.env.uid, x_fail_reason: input.reason };
      if (own) {
        const position = this.config.locationPolicy === 'off' ? null : await this.allowedPosition(input.position);
        const declined = !position && this.config.locationPolicy !== 'off' && await this.store.notice(this.companyId, this.env.uid) !== true;
        Object.assign(values, this.checkIn(row, position, declined));
        if (position) await this.store.addPoint({ companyId: this.companyId, driverId: this.env.uid, jobId: id, kind: 'fail', position });
      } else {
        values.x_location_note = 'office';
      }
      await this.attach(id, photo, 'photo');
      await this.su.model(JOB).browse(id).write(values);
      return this.result({ ...row, ...values });
    });
  }

  // ---------------------------------------------------------------- board

  async monitor(date?: string) {
    if (!this.access.any) throw deny();
    const { today } = localClock(this.env, this.now);
    const day = date ?? today;
    const start = this.dayStart(day);
    const end = this.dayStart(nextDay(day));
    const isToday = day === today;
    const rows = await this.jobs(isToday
      ? ['|', '|', '|', ['x_date', '=', day], ['x_state', '=', 'on_way'], '&', ['x_date', '<', day], ['x_state', '=', 'waiting'], '&', ['x_finished_at', '>=', start.toISOString()], ['x_state', 'in', ['done', 'failed']]]
      : [['x_date', '=', day]]);
    const closed = await this.closedJobs(rows);
    const live = rows.filter((row) => row.x_state !== 'cancelled');
    const jobs = rows.map((row) => this.jobView(row, closed));
    const people = await this.drivers();
    const names = new Map(people.map((person) => [person.id, person.name]));
    for (const row of rows) {
      const id = idOf(row.x_driver_id);
      if (id !== null && !names.has(id)) names.set(id, Array.isArray(row.x_driver_id) ? String(row.x_driver_id[1]) : `#${id}`);
    }
    // names of drivers who left the group, still on old jobs
    const unnamed = [...names].filter(([, name]) => name.startsWith('#')).map(([id]) => id);
    if (unnamed.length) for (const user of await this.su.model('res.users').browse(unnamed).read(['id', 'name']) as Row[]) names.set(Number(user.id), String(user.name));
    // a driver who took the permission back disappears from the map at once
    const sharing = this.access.map ? await this.store.sharing(this.companyId, [...names.keys()]) : new Set<number>();
    const points = await this.store.lastPoints(this.companyId, [...sharing], start, end);
    const pointOf = new Map(points.map((at) => [at.driverId, at]));
    const drivers = [...names].map(([id, name]) => {
      const own = live.filter((row) => idOf(row.x_driver_id) === id);
      const moving = own.some((row) => row.x_state === 'on_way');
      const last = pointOf.get(id);
      return {
        id, name, active: people.some((person) => person.id === id),
        total: own.length, finished: own.filter((row) => row.x_state === 'done' || row.x_state === 'failed').length, moving,
        ...(this.access.map ? {
          last: last ? publicPoint(last) : null,
          sharing: sharing.has(id),
          silent: isToday && moving && sharing.has(id) && this.config.liveEnabled && (!last || this.now.getTime() - new Date(last.at).getTime() > Math.max(SILENT_MS, this.config.liveSeconds * 3000)),
        } : {}),
      };
    }).sort((a, b) => Number(b.moving) - Number(a.moving) || b.total - a.total || a.name.localeCompare(b.name, 'th'));
    const count = (state: FieldState) => live.filter((row) => row.x_state === state).length;
    return {
      date: day, today, now: this.now.toISOString(), limited: rows.length >= MAX_BOARD,
      counts: { total: live.length, waiting: count('waiting'), onWay: count('on_way'), done: count('done'), failed: count('failed'), late: jobs.filter((job) => job.problems.includes('late')).length },
      jobs: jobs.map((job) => ({ ...job, driverName: job.driverId === null ? null : names.get(job.driverId) ?? null })),
      drivers: drivers.filter((driver) => driver.total > 0 || driver.active),
    };
  }

  async detail(id: number) {
    // read with the caller's own rights: a driver sees only their own jobs
    const visible = await this.env.model(JOB).search([['id', '=', id], ['x_company_id', '=', this.companyId]], { limit: 1 });
    if (!visible.ids.length) throw missing();
    const [row] = await this.jobs([['id', '=', id]]);
    if (!row) throw missing();
    const attachments = await new AttachmentService(this.env).list(JOB, id);
    const driverId = idOf(row.x_driver_id);
    const names = new Map((await this.su.model('res.users').browse([...new Set([driverId, idOf(row.x_finished_by_id)].filter((user): user is number => user !== null))]).read(['id', 'name']) as Row[])
      .map((user) => [Number(user.id), String(user.name)]));
    const departed = isoOrNull(row.x_departed_at);
    const finished = isoOrNull(row.x_finished_at);
    const checkIn = this.access.map ? await this.store.checkIn(id) : null;
    const showTrail = this.access.map && driverId !== null && (row.x_state !== 'on_way' || await this.store.notice(this.companyId, driverId) === true);
    return {
      job: { ...this.jobView(row, await this.closedJobs([row])), driverName: driverId === null ? null : names.get(driverId) ?? null },
      recordedBy: idOf(row.x_finished_by_id) === null ? null : names.get(idOf(row.x_finished_by_id)!) ?? null,
      attachments: attachments.map((file) => ({ id: file.id, name: file.name, mimetype: file.mimetype })).reverse(),
      ...(this.access.map ? {
        checkIn: checkIn ? publicPoint(checkIn) : null,
        trail: departed && driverId !== null && showTrail
          ? (await this.store.trail(this.companyId, driverId, new Date(departed), finished ? new Date(finished) : this.now)).map(publicPoint) : [],
      } : {}),
      ...(this.access.dispatcher ? { linkExpiresAt: await this.store.activeLink(id) } : {}),
    };
  }

  // ---------------------------------------------------------------- planning

  async planning() {
    this.dispatchOnly();
    const active = await this.jobs([['x_source_id', '!=', false], ['x_state', 'in', ['waiting', 'on_way', 'done']]], ['x_source_model', 'x_source_id'], 5000, 'id desc');
    const { documents, denied, limited } = await readySources(this.env, this.companyId, new Set(active.map((row) => sourceKey(row.x_source_model, row.x_source_id))));
    return {
      documents: documents.map(({ model, id, name, title, address, phone, dueTime, sequence, zone }) => ({ model, id, name, title, address, phone, dueTime, sequence, zone })),
      denied, limited, drivers: await this.drivers(),
    };
  }

  async createFromSources(items: Array<{ model: string; id: number }>, plan: Omit<AssignInput, 'ids'>) {
    this.dispatchOnly();
    await this.checkDriver(plan.driverId);
    this.checkType(plan.vehicleTypeId);
    if (items.some((item) => !knownSource(this.env, item.model))) throw new ValidationError('ไม่รู้จักเอกสารชนิดนี้ / Unknown document type');
    return this.atomic(async function () {
      await this.sourceLock();
      const documents: SourceDocument[] = [];
      for (const model of new Set(items.map((item) => item.model))) {
        const ids = [...new Set(items.filter((item) => item.model === model).map((item) => item.id))];
        const found = await loadSources(this.env, this.companyId, model, ids);
        const taken = await this.su.model(JOB).searchCount([['x_company_id', '=', this.companyId], ['x_source_model', '=', model], ['x_source_id', 'in', ids], ['x_state', 'in', ['waiting', 'on_way', 'done']]]);
        if (found.length !== ids.length || taken) {
          throw new ConcurrencyError('บางใบถูกจัดหรือส่งไปแล้ว กรุณาเปิดรายการใหม่ / Some documents were already planned or delivered; refresh the list');
        }
        documents.push(...found);
      }
      const order = new Map(items.map((item, index) => [sourceKey(item.model, item.id), index]));
      documents.sort((a, b) => order.get(sourceKey(a.model, a.id))! - order.get(sourceKey(b.model, b.id))!);
      const date = plan.date ?? localClock(this.env, this.now).today;
      const places = await this.places(documents.map((doc) => doc.placeKey));
      const ids: number[] = [];
      for (const [index, doc] of documents.entries()) {
        const at = (doc.placeKey ? places.get(doc.placeKey) : undefined) ?? coordinatesFromUrl(doc.locationUrl);
        ids.push(await this.createJob({
          x_title: doc.title, x_partner_id: doc.partnerId, x_address: doc.address, x_phone: doc.phone, x_location_url: doc.locationUrl,
          x_dest_lat: at?.lat ?? null, x_dest_lng: at?.lng ?? null, x_place_key: doc.placeKey, x_date: date,
          x_due_at: doc.dueTime ? this.localTime(date, doc.dueTime).toISOString() : null, x_note: doc.note, x_sequence: (index + 1) * 10,
          x_source_model: doc.model, x_source_id: doc.id, x_source_name: doc.name,
          x_driver_id: plan.driverId, x_round: text(plan.round), x_vehicle: text(plan.vehicle), ...this.vehicleValues(plan.vehicleTypeId ?? null, plan.routeOption ?? null),
        }));
      }
      return { ids };
    });
  }

  async createBlank(input: BlankJobInput) {
    this.dispatchOnly();
    await this.checkDriver(input.driverId ?? null);
    this.checkType(input.vehicleTypeId);
    if (input.partnerId) {
      const found = await this.env.model('res.partner').search([['id', '=', input.partnerId]], { limit: 1 });
      if (!found.ids.length) throw new ValidationError('ไม่พบลูกค้านี้ / This customer was not found');
    }
    if ((input.lat === undefined) !== (input.lng === undefined)) throw new ValidationError('พิกัดไม่ครบ / Coordinates are incomplete');
    const date = input.date ?? localClock(this.env, this.now).today;
    const placeKey = input.partnerId ? `res.partner:${input.partnerId}` : null;
    return this.atomic(async function () {
      if (input.requestKey) {
        // the first answer was lost on the way and the form was sent again
        await this.sourceLock();
        const [made] = await this.jobs([['x_request_key', '=', input.requestKey]], ['id'], 1);
        if (made) return { ids: [Number(made.id)] };
      }
      const given = input.lat !== undefined && input.lng !== undefined ? { lat: input.lat, lng: input.lng } : null;
      const at = given ?? coordinatesFromUrl(input.locationUrl) ?? (placeKey ? (await this.places([placeKey])).get(placeKey) : undefined) ?? null;
      const id = await this.createJob({
        x_title: input.title, x_partner_id: input.partnerId ?? null, x_address: text(input.address), x_phone: text(input.phone), x_location_url: text(input.locationUrl),
        x_dest_lat: at?.lat ?? null, x_dest_lng: at?.lng ?? null, x_place_key: placeKey, x_date: date,
        x_due_at: input.dueTime ? this.localTime(date, input.dueTime).toISOString() : null, x_note: text(input.note),
        x_driver_id: input.driverId ?? null, x_round: text(input.round), x_vehicle: text(input.vehicle), ...this.vehicleValues(input.vehicleTypeId ?? null, null), x_sequence: 10, x_request_key: input.requestKey ?? null,
      });
      return { ids: [id] };
    });
  }

  /** Puts jobs in the given order on a driver's trip. A job that already left goes back to waiting when the driver or the date changes. */
  async assign(input: AssignInput) {
    this.dispatchOnly();
    await this.checkDriver(input.driverId);
    return this.atomic(async function () {
      const rows = new Map((await this.locked(input.ids)).map((row) => [Number(row.id), row]));
      if ([...rows.values()].some((row) => row.x_state !== 'waiting' && row.x_state !== 'on_way')) throw this.changed();
      for (const [index, id] of [...new Set(input.ids)].entries()) {
        const row = rows.get(id)!;
        const moved = idOf(row.x_driver_id) !== input.driverId;
        const type = input.vehicleTypeId === undefined ? idOf(row.x_vehicle_type_id) : input.vehicleTypeId;
        const otherType = type !== idOf(row.x_vehicle_type_id);
        // a job may keep a type that was archived after it was planned
        if (otherType) this.checkType(type);
        // a route chosen for one kind of vehicle says nothing about another
        const option = input.routeOption !== undefined ? input.routeOption : otherType ? null : routeOption(row.x_route_option);
        const dueAt = isoOrNull(row.x_due_at);
        const oldDay = dayOf(row.x_date);
        const postponed = input.date !== undefined && input.date !== oldDay;
        await this.su.model(JOB).browse(id).write({
          x_driver_id: input.driverId, x_sequence: (index + 1) * 10,
          ...(input.round === undefined ? {} : { x_round: text(input.round) }),
          ...(input.vehicle === undefined ? {} : { x_vehicle: text(input.vehicle) }),
          ...(otherType || option !== routeOption(row.x_route_option) ? this.vehicleValues(type, option) : {}),
          ...(!postponed ? {} : {
            x_date: input.date,
            // the same time of day on the new date
            ...(dueAt ? { x_due_at: new Date(new Date(dueAt).getTime() + this.dayStart(input.date!).getTime() - this.dayStart(oldDay).getTime()).toISOString() } : {}),
          }),
          ...((moved || postponed) && row.x_state === 'on_way' ? { x_state: 'waiting', x_departed_at: null } : {}),
        });
      }
      return { ok: true };
    });
  }

  async cancel(id: number) {
    this.dispatchOnly();
    return this.atomic(async function () {
      const [row] = await this.locked([id]);
      if (row!.x_state !== 'waiting' && row!.x_state !== 'on_way') throw this.changed();
      await this.su.model(JOB).browse(id).write({ x_state: 'cancelled', x_finished_at: this.now.toISOString(), x_finished_by_id: this.env.uid });
      await this.store.revokeLinks(id);
      return { ok: true };
    });
  }

  /** A new attempt for a failed job; the failed one stays in the history. */
  async retry(id: number, date?: string) {
    this.dispatchOnly();
    return this.atomic(async function () {
      await this.sourceLock();
      const [row] = await this.locked([id]);
      if (row!.x_state !== 'failed') throw this.changed();
      const model = text(row!.x_source_model);
      const newer = await this.su.model(JOB).searchCount([['x_company_id', '=', this.companyId], ['x_retry_of_id', '=', id], ['x_state', '!=', 'cancelled']]) || (model
        ? await this.su.model(JOB).searchCount([['x_company_id', '=', this.companyId], ['x_source_model', '=', model], ['x_source_id', '=', idOf(row!.x_source_id)], ['x_state', 'in', ['waiting', 'on_way', 'done']]])
        : 0);
      if (newer) throw new ConcurrencyError('งานนี้จัดส่งใหม่ไปแล้ว / This job was already planned again');
      const same = ['x_title', 'x_address', 'x_phone', 'x_location_url', 'x_dest_lat', 'x_dest_lng', 'x_place_key', 'x_note', 'x_source_model', 'x_source_id', 'x_source_name', 'x_vehicle', 'x_round', 'x_sequence'];
      const driverId = idOf(row!.x_driver_id);
      const type = idOf(row!.x_vehicle_type_id);
      const stillUsed = this.types.some((item) => item.id === type && item.active);
      const stillDrives = (await this.drivers()).some((driver) => driver.id === driverId);
      const next = await this.createJob({
        ...Object.fromEntries(same.map((field) => [field, row![field]])), x_partner_id: idOf(row!.x_partner_id), x_retry_of_id: id,
        x_driver_id: stillDrives ? driverId : null, x_date: date ?? localClock(this.env, this.now).today, x_due_at: null,
        ...(stillUsed ? this.vehicleValues(type, routeOption(row!.x_route_option)) : {}),
      });
      return { ids: [next] };
    });
  }

  // ---------------------------------------------------------------- routes

  /** Ways to drive a trip that is being planned. Nothing is saved. */
  async planRoutes(input: RoutesInput) {
    this.dispatchOnly();
    const type = this.types.find((item) => item.id === input.vehicleTypeId);
    if (!type) throw this.unknownType();
    let stops: Array<{ title: string; at: LatLng | null }>;
    if ('items' in input) {
      const found = new Map<string, SourceDocument>();
      for (const model of new Set(input.items.map((item) => item.model))) {
        if (!knownSource(this.env, model)) throw new ValidationError('ไม่รู้จักเอกสารชนิดนี้ / Unknown document type');
        const ids = [...new Set(input.items.filter((item) => item.model === model).map((item) => item.id))];
        for (const doc of await loadSources(this.env, this.companyId, model, ids)) found.set(sourceKey(model, doc.id), doc);
      }
      const documents = [...new Set(input.items.map((item) => sourceKey(item.model, item.id)))].map((key) => found.get(key));
      if (documents.some((doc) => !doc)) throw new ConcurrencyError('บางใบถูกจัดหรือส่งไปแล้ว กรุณาเปิดรายการใหม่ / Some documents were already planned or delivered; refresh the list');
      const places = await this.places(documents.map((doc) => doc!.placeKey));
      stops = documents.map((doc) => ({ title: doc!.title, at: (doc!.placeKey ? places.get(doc!.placeKey) : undefined) ?? coordinatesFromUrl(doc!.locationUrl) }));
    } else {
      const ids = [...new Set(input.ids)];
      const rows = new Map((await this.jobs([['id', 'in', ids]], undefined, ids.length, 'id')).map((row) => [Number(row.id), row]));
      if (rows.size !== ids.length) throw missing();
      stops = ids.map((id) => ({ title: String(rows.get(id)!.x_title), at: destination(rows.get(id)!) }));
    }
    return this.routesFor(type, this.config.start, stops);
  }

  /** Ways to drive to one job, from where the driver is or else from the company's start point. */
  async jobRoutes(id: number, position?: Position) {
    const row = await this.routeJob(id);
    const type = this.types.find((item) => item.id === idOf(row.x_vehicle_type_id)) ?? this.types.find((item) => item.active && item.first) ?? this.types.find((item) => item.active);
    if (!type) throw this.unknownType();
    const own = idOf(row.x_driver_id) === this.env.uid;
    const here = own ? await this.allowedPosition(position) : null;
    return this.routesFor(type, here ?? this.config.start, [{ title: String(row.x_title), at: destination(row) }]);
  }

  async chooseRoute(id: number, option: RouteOption | null) {
    await this.routeJob(id);
    return this.atomic(async function () {
      const [row] = await this.locked([id]);
      this.checkRouteJob(row!);
      await this.su.model(JOB).browse(id).write({ x_route_option: option });
      return { routeOption: option };
    });
  }

  private async routeJob(id: number): Promise<Row> {
    if (!this.access.driver && !this.access.dispatcher) throw deny();
    const [row] = await this.jobs([['id', '=', id]], undefined, 1);
    if (!row) throw missing();
    this.checkRouteJob(row);
    return row;
  }

  private checkRouteJob(row: Row): void {
    const own = this.access.driver && idOf(row.x_driver_id) === this.env.uid;
    if (!own && !this.access.dispatcher) throw missing();
    if (!this.routesReady || (!this.access.dispatcher && !this.config.driverRoutes)) throw deny();
    if (row.x_state !== 'waiting' && row.x_state !== 'on_way') throw this.changed();
  }

  /** Asks the route server. It gets coordinates only, and never inside a transaction. */
  private async routesFor(type: VehicleType, start: LatLng | null, stops: Array<{ title: string; at: LatLng | null }>) {
    if (!this.routesReady) throw new UserError('ยังไม่ได้เปิดการคำนวณเส้นทาง / Route choices are not switched on');
    const known = stops.flatMap(({ title, at }) => (at ? [{ title, lat: at.lat, lng: at.lng }] : []));
    const points = [...(start ? [start] : []), ...known];
    if (points.length > MAX_ROUTE_POINTS) throw new UserError(`ดูเส้นทางได้ครั้งละไม่เกิน ${MAX_ROUTE_POINTS} จุด / Routes can be shown for up to ${MAX_ROUTE_POINTS} points at a time`);
    return {
      ...(await findRoutes(points, type)), vehicleType: { name: type.name, kind: type.kind }, start: start ? { lat: start.lat, lng: start.lng } : null, stops: known,
      missing: stops.filter((stop) => stop.at === null).map((stop) => stop.title),
      tileUrl: this.config.tileUrl, tileAttribution: this.config.tileAttribution,
    };
  }

  // ---------------------------------------------------------------- customer locations

  async listPlaces() {
    if (!this.access.manager) throw deny();
    const rows = await this.su.model(PLACE).search([['x_company_id', '=', this.companyId]], { limit: 1000, order: 'x_state desc, x_name' }).then((records) => records.read()) as Row[];
    return {
      places: rows.map((row) => ({
        id: Number(row.id), name: String(row.x_name), lat: Number(row.x_lat), lng: Number(row.x_lng), state: String(row.x_state),
        accuracy: row.x_accuracy_m === null ? null : Number(row.x_accuracy_m),
      })),
    };
  }

  async decidePlace(id: number, input: { accept: boolean; lat?: number; lng?: number }) {
    if (!this.access.manager) throw deny();
    if ((input.lat === undefined) !== (input.lng === undefined)) throw new ValidationError('พิกัดไม่ครบ / Coordinates are incomplete');
    return this.atomic(async function () {
      const find = async () => {
        const [found] = await this.su.model(PLACE).search([['id', '=', id], ['x_company_id', '=', this.companyId]], { limit: 1 }).then((records) => records.read()) as Row[];
        if (!found) throw new MissingRecordError('ไม่พบตำแหน่งนี้ / This location was not found');
        return found;
      };
      const waiting = (place: Row) => this.su.model(JOB).search([['x_company_id', '=', this.companyId], ['x_place_key', '=', String(place.x_key)], ['x_state', 'in', ['waiting', 'on_way']]]);
      // jobs before the location, the same order as a driver finishing a job there
      const { ids } = await waiting(await find());
      if (ids.length) await this.su.lock(JOB, [...ids].sort((a, b) => a - b));
      await this.su.lock(PLACE, [id]);
      const row = await find();
      const at = { lat: input.lat ?? Number(row.x_lat), lng: input.lng ?? Number(row.x_lng) };
      await this.su.model(PLACE).browse(id).write({ x_state: input.accept ? 'confirmed' : 'rejected', x_lat: at.lat, x_lng: at.lng });
      if (input.accept) {
        const open = await waiting(row);
        if (open.ids.length) await open.write({ x_dest_lat: at.lat, x_dest_lng: at.lng });
      }
      return { ok: true };
    });
  }

  // ---------------------------------------------------------------- customer link

  async issueLink(id: number) {
    this.dispatchOnly();
    return this.atomic(async function () {
      const [row] = await this.locked([id]);
      if (row!.x_state !== 'waiting' && row!.x_state !== 'on_way') throw this.changed();
      return this.store.issueLink(this.companyId, id, this.env.uid, this.config.linkHours);
    });
  }

  async revokeLink(id: number) {
    this.dispatchOnly();
    return this.atomic(async function () {
      await this.locked([id]);
      return { revoked: await this.store.revokeLinks(id) };
    });
  }

  // ---------------------------------------------------------------- shared parts

  private dispatchOnly(): void {
    if (!this.access.dispatcher) throw deny();
  }

  private changed(): UserError {
    return new UserError('สถานะงานเปลี่ยนไปแล้ว กรุณาเปิดใหม่ / The job has changed, please refresh');
  }

  private jobs(domain: unknown[], fields: string[] = jobFields(this.env), limit = MAX_BOARD, order = 'x_date, x_round, x_sequence, id'): Promise<Row[]> {
    return this.su.model(JOB).search([['x_company_id', '=', this.companyId], ...domain] as never, { limit, order }).then((records) => records.read(fields)) as Promise<Row[]>;
  }

  /** Locks jobs of this company for a change; any other id is "not found". */
  private async locked(rawIds: number[]): Promise<Row[]> {
    const ids = [...new Set(rawIds)].sort((a, b) => a - b);
    await this.su.lock(JOB, ids);
    const rows = await this.jobs([['id', 'in', ids]], undefined, ids.length, 'id');
    if (rows.length !== ids.length) throw missing();
    return rows;
  }

  private async finishable(id: number): Promise<{ row: Row; own: boolean }> {
    if (!this.access.driver && !this.access.dispatcher) throw deny();
    const [row] = await this.locked([id]);
    const own = this.access.driver && idOf(row!.x_driver_id) === this.env.uid;
    if (!own && !this.access.dispatcher) throw missing();
    return { row: row!, own };
  }

  /** The position, unless this driver has not agreed to location use. */
  private async allowedPosition(position?: Position): Promise<Position | null> {
    if (!position || !this.usesLocation) return null;
    return await this.store.notice(this.companyId, this.env.uid) === true ? position : null;
  }

  private checkIn(row: Row, position: Position | null, declined: boolean): Values {
    if (this.config.locationPolicy === 'off') return { x_location_note: 'off' };
    if (!position) return { x_location_note: declined ? 'declined' : 'none' };
    const target = destination(row);
    if (!target) return { x_location_note: 'unknown_place' };
    const distance = Math.round(distanceMeters(position, target));
    // a phone that is unsure of itself gets the benefit of the doubt, up to 100 m
    const near = distance - Math.min(position.accuracy ?? 0, 100) <= this.config.arrivalRadiusM;
    return { x_distance_m: distance, x_location_note: near ? 'ok' : 'far' };
  }

  private async attach(jobId: number, image: ReturnType<typeof cleanImage> | null, name: string): Promise<void> {
    if (!image) return;
    await new AttachmentService(this.su).add({ model: JOB, recordId: jobId, name: `${name}.${image.extension}`, mimetype: image.mimetype, data: image.data });
  }

  /** The first good check-in proposes the customer's coordinates; a manager confirms them. */
  private async learnPlace(row: Row, position: Position): Promise<void> {
    const key = text(row.x_place_key);
    if (!key || destination(row) || position.accuracy === null || position.accuracy === undefined || position.accuracy > MAX_LEARN_ACCURACY_M) return;
    await envDb(this.env).query({ text: 'SELECT pg_advisory_xact_lock(hashtext($1))', params: [`nx_field_place:${this.companyId}:${key}`] });
    const values = { x_lat: position.lat, x_lng: position.lng, x_accuracy_m: Math.round(position.accuracy), x_job_id: Number(row.id), x_state: 'proposed' };
    const known = await this.su.model(PLACE).search([['x_company_id', '=', this.companyId], ['x_key', '=', key]], { limit: 1 });
    const [current] = await known.read(['x_state']) as Row[];
    if (current?.x_state === 'confirmed') return;
    if (current) await known.write(values);
    else await this.su.model(PLACE).create({ ...values, x_name: row.x_title, x_company_id: this.companyId, x_key: key, x_partner_id: idOf(row.x_partner_id) });
  }

  private async places(keys: Array<string | null>): Promise<Map<string, LatLng>> {
    const wanted = [...new Set(keys.filter((key): key is string => key !== null))];
    if (!wanted.length) return new Map();
    const rows = await this.su.model(PLACE).search([['x_company_id', '=', this.companyId], ['x_state', '=', 'confirmed'], ['x_key', 'in', wanted]]).then((records) => records.read(['x_key', 'x_lat', 'x_lng'])) as Row[];
    return new Map(rows.map((row) => [String(row.x_key), { lat: Number(row.x_lat), lng: Number(row.x_lng) }]));
  }

  private async createJob(values: Values): Promise<number> {
    const created = await this.su.model(JOB).create({ x_state: 'waiting', ...values, x_company_id: this.companyId });
    return created.ids[0]!;
  }

  private async sourceLock(): Promise<void> {
    await envDb(this.env).query({ text: 'SELECT pg_advisory_xact_lock(hashtext($1))', params: [`nx_field_source:${this.companyId}`] });
  }

  /** People who may drive: members of any group that includes the driver role, in this company. */
  private async drivers(): Promise<Array<{ id: number; name: string }>> {
    const groups = await this.su.model('res.groups').search([]).then((records) => records.read(['id', 'code', 'implied_ids'])) as Row[];
    const drivers = new Set(groups.filter((group) => group.code === 'th_field_tracking.driver').map((group) => Number(group.id)));
    for (let before = -1; before !== drivers.size;) {
      before = drivers.size;
      for (const group of groups) {
        if (Array.isArray(group.implied_ids) && group.implied_ids.some((implied) => drivers.has(Number(Array.isArray(implied) ? implied[0] : implied)))) drivers.add(Number(group.id));
      }
    }
    if (!drivers.size) return [];
    const users = await this.su.model('res.users').search([['group_ids', 'in', [...drivers]], ['company_ids', 'in', [this.companyId]], ['active', '=', true]] as never, { limit: 500, order: 'name' }).then((records) => records.read(['id', 'name'])) as Row[];
    return users.map((user) => ({ id: Number(user.id), name: String(user.name) }));
  }

  private async checkDriver(id: number | null): Promise<void> {
    if (id !== null && !(await this.drivers()).some((driver) => driver.id === id)) throw new ValidationError('คนนี้ไม่ได้เป็นคนขับของบริษัทนี้ / This person is not a driver of this company');
  }

  private unknownType(): ValidationError {
    return new ValidationError('ไม่พบประเภทรถนี้ / This vehicle type was not found');
  }

  private checkType(id: number | null | undefined): void {
    if (id && !this.types.some((type) => type.id === id && type.active)) throw this.unknownType();
  }

  /** Empty where the pack is older than vehicle types. */
  private vehicleValues(typeId: number | null, option: RouteOption | null): Values {
    return hasModel(this.env, 'x_field_vehicle_type') ? { x_vehicle_type_id: typeId, x_route_option: option } : {};
  }

  /** Unfinished jobs whose document was delivered or cancelled on another screen. */
  private async closedJobs(rows: Row[]): Promise<Set<number>> {
    const open = rows.filter((row) => (row.x_state === 'waiting' || row.x_state === 'on_way') && text(row.x_source_model));
    const result = new Set<number>();
    for (const model of new Set(open.map((row) => String(row.x_source_model)))) {
      const own = open.filter((row) => row.x_source_model === model);
      const closed = await closedSources(this.env, model, own.map((row) => Number(row.x_source_id)));
      for (const row of own) if (closed.has(Number(row.x_source_id))) result.add(Number(row.id));
    }
    return result;
  }

  private jobView(row: Row, closed: ReadonlySet<number>) {
    const state = String(row.x_state) as FieldState;
    const now = this.now.getTime();
    const due = isoOrNull(row.x_due_at);
    const departed = isoOrNull(row.x_departed_at);
    const finished = isoOrNull(row.x_finished_at);
    const open = state === 'waiting' || state === 'on_way';
    const own = this.access.driver && idOf(row.x_driver_id) === this.env.uid;
    const place = this.access.map || own;
    const problems: string[] = [];
    if (state === 'failed') problems.push('failed');
    if (open && due && now > new Date(due).getTime() + this.config.lateMinutes * 60_000) problems.push('late');
    if (state === 'on_way' && departed && now - new Date(departed).getTime() > this.config.outMinutes * 60_000) problems.push('out_long');
    if (place && row.x_location_note === 'far') problems.push('far');
    if (closed.has(Number(row.id))) problems.push('document_closed');
    if (row.x_document_result === 'not_updated') problems.push('document');
    const target = destination(row);
    const type = this.types.find((item) => item.id === idOf(row.x_vehicle_type_id));
    return {
      id: Number(row.id), name: String(row.x_name), title: String(row.x_title), address: text(row.x_address), phone: text(row.x_phone), locationUrl: text(row.x_location_url),
      destination: target, date: dayOf(row.x_date), dueAt: due, round: text(row.x_round), sequence: Number(row.x_sequence) || 0,
      driverId: idOf(row.x_driver_id), vehicle: text(row.x_vehicle),
      vehicleType: type ? { id: type.id, name: type.name, kind: type.kind, avoidTolls: type.avoidTolls, avoidHighways: type.avoidHighways } : null, routeOption: routeOption(row.x_route_option),
      state, departedAt: departed, finishedAt: finished,
      failReason: text(row.x_fail_reason), receiver: text(row.x_receiver), note: text(row.x_note), document: text(row.x_source_name), problems,
      ...(place ? { distance: row.x_distance_m === null ? null : Number(row.x_distance_m), locationNote: text(row.x_location_note), noLocationReason: text(row.x_no_location_reason) } : {}),
    };
  }

  private result(row: Row) {
    return { state: String(row.x_state), locationNote: text(row.x_location_note), distance: typeof row.x_distance_m === 'number' ? row.x_distance_m : null, document: text(row.x_document_result) };
  }

  /** The instant of a wall-clock time in the user's time zone. */
  private localTime(day: string, time: string): Date {
    return localInstant(this.env, day, time);
  }

  private dayStart(day: string): Date {
    return localInstant(this.env, day, '00:00');
  }
}

export function nextDay(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

/** The instant of a wall-clock time in the time zone of the env. */
export function localInstant(env: Env, day: string, time: string): Date {
  const wanted = Date.parse(`${day}T${time}:00Z`);
  let at = wanted;
  // the second round settles a day on which the clock changes
  for (let round = 0; round < 2; round += 1) at = wanted - (Date.parse(`${localClock(env, new Date(at)).localNow.replace(' ', 'T')}Z`) - at);
  return new Date(at);
}

/** What the holder of a customer link sees: their own job only, never a name or another stop. */
export async function readPublicJob(handle: TenantHandle, env: Env, secret: string, now = new Date()) {
  if (!hasModel(env, JOB) || !await FieldStore.exists(handle.driver)) return null;
  const store = new FieldStore(handle.driver);
  const link = await store.findLink(secret);
  if (!link) return null;
  const su = env.sudo();
  const [row] = await su.model(JOB).search([['id', '=', link.jobId], ['x_company_id', '=', link.companyId]], { limit: 1 }).then((records) => records.read(jobFields(su))) as Row[];
  if (!row || row.x_state === 'cancelled') return null;
  const config = await readFieldConfig(env, link.companyId);
  const [company] = await su.model('res.company').browse(link.companyId).read(['name']) as Row[];
  const typeId = idOf(row.x_vehicle_type_id);
  const type = typeId === null ? undefined : (await readVehicleTypes(env, link.companyId)).find((item) => item.id === typeId);
  const state = String(row.x_state) as FieldState;
  const driverId = idOf(row.x_driver_id);
  const departed = isoOrNull(row.x_departed_at);
  let ahead: number | null = null;
  let position: { lat: number; lng: number; at: string } | null = null;
  if (state === 'on_way' && driverId !== null && departed) {
    const trip = await su.model(JOB).search([['x_company_id', '=', link.companyId], ['x_driver_id', '=', driverId], ['x_state', '=', 'on_way']], { order: 'x_date, x_round, x_sequence, id', limit: MAX_BOARD });
    ahead = Math.max(0, trip.ids.indexOf(Number(row.id)));
    const shown = config.publicMap === 'on_way' || (config.publicMap === 'next' && ahead === 0);
    if (shown && config.liveEnabled && await store.notice(link.companyId, driverId) === true) {
      const at = await store.vehicle(link.companyId, driverId, new Date(departed));
      if (at) position = { lat: at.lat, lng: at.lng, at: at.at };
    }
  }
  return {
    company: String(company?.name ?? ''), labels: config.labels, title: String(row.x_title), document: text(row.x_source_name) ?? String(row.x_name),
    state, vehicle: state === 'on_way' ? text(row.x_vehicle) : null, vehicleType: state === 'on_way' && type ? { name: type.name, kind: type.kind } : null, dueAt: isoOrNull(row.x_due_at), departedAt: departed, finishedAt: isoOrNull(row.x_finished_at),
    stopsAhead: ahead, position, destination: destination(row), now: now.toISOString(), expiresAt: link.expiresAt,
    ...(position ? { tileUrl: config.tileUrl, tileAttribution: config.tileAttribution } : {}),
  };
}

/** Deletes locations older than each company keeps them. */
export async function purgeFieldLocations(driver: SqlDriver, env: Env): Promise<number> {
  if (!await FieldStore.exists(driver)) return 0;
  const store = new FieldStore(driver);
  let removed = 0;
  for (const companyId of await store.companies()) removed += await store.purge(companyId, (await readFieldConfig(env, companyId)).retentionDays);
  await store.purgeLinks();
  return removed;
}
