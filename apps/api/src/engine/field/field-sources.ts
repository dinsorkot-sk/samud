import { Logger } from '@nestjs/common';
import { AccessError, EngineError, TransitionService, type Env } from '@samud/engine';
import { hasModel } from './field-store';

type Row = Record<string, unknown>;
const logger = new Logger('Field');
/** the whole request must fail or run again: connection lost, serialization failure, deadlock */
const RETRYABLE = /^(08|40|57P)/;

/** What a job needs from the document it delivers. */
export interface SourceDocument {
  model: string;
  id: number;
  name: string;
  title: string;
  /** which customer location this is: a customer may have several delivery profiles */
  placeKey: string | null;
  partnerId: number | null;
  address: string | null;
  phone: string | null;
  locationUrl: string | null;
  /** last local time of the delivery window, HH:MM */
  dueTime: string | null;
  sequence: number;
  zone: string | null;
  note: string | null;
}

interface SourceAdapter {
  model: string;
  /** documents that are ready to go out */
  ready: unknown[];
  fields: string[];
  build(env: Env, rows: Row[]): Promise<SourceDocument[]>;
  /** states in which the document needs no more delivery */
  closed: string[];
  /** Moves the document forward after the delivery, with the rights of the person who recorded it. */
  delivered?(env: Env, id: number): Promise<boolean>;
}

const idOf = (value: unknown): number | null => (Array.isArray(value) ? Number(value[0]) : typeof value === 'number' ? value : null);
const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);
const unique = (values: Array<number | null>): number[] => [...new Set(values.filter((value): value is number => value !== null))];

async function byId(env: Env, model: string, ids: number[], fields: string[]): Promise<Map<number, Row>> {
  if (!ids.length) return new Map();
  return new Map((await env.model(model).browse(ids).read(fields) as Row[]).map((row) => [Number(row.id), row]));
}

/** End of a delivery window such as "05:00-07:00" or "ก่อน 9.30". */
export function windowEnd(window: unknown): string | null {
  if (typeof window !== 'string') return null;
  const times = [...window.matchAll(/(?<!\d)([01]?\d|2[0-3])[:.]([0-5]\d)(?!\d)/g)];
  const last = times.at(-1);
  return last ? `${last[1]!.padStart(2, '0')}:${last[2]}` : null;
}

const ADDRESS = ['name', 'street', 'street2', 'city', 'zip', 'phone'];

function addressOf(partner: Row | undefined): string | null {
  return ['street', 'street2', 'city', 'zip'].map((field) => text(partner?.[field])).filter(Boolean).join(' ') || null;
}

const prepOrder: SourceAdapter = {
  model: 'x_prep_order',
  ready: [['x_state', '=', 'billed']],
  closed: ['delivered', 'cancelled'],
  fields: ['x_name', 'x_customer_profile_id', 'x_delivery_sequence'],
  async build(env, rows) {
    const profiles = await byId(env, 'x_customer_profile', unique(rows.map((row) => idOf(row.x_customer_profile_id))),
      ['x_name', 'x_partner_id', 'x_location_url', 'x_contact_phone', 'x_delivery_window', 'x_drop_off_note', 'x_route_zone']);
    const partners = await byId(env, 'res.partner', unique([...profiles.values()].map((row) => idOf(row.x_partner_id))), ADDRESS);
    return rows.map((row) => {
      const profileId = idOf(row.x_customer_profile_id);
      const profile = profileId === null ? undefined : profiles.get(profileId);
      const partnerId = idOf(profile?.x_partner_id);
      return {
        model: 'x_prep_order', id: Number(row.id), name: String(row.x_name), title: text(profile?.x_name) ?? String(row.x_name),
        placeKey: profileId === null ? null : `x_customer_profile:${profileId}`, partnerId,
        address: addressOf(partnerId === null ? undefined : partners.get(partnerId)), phone: text(profile?.x_contact_phone),
        locationUrl: text(profile?.x_location_url), dueTime: windowEnd(profile?.x_delivery_window),
        sequence: Number(row.x_delivery_sequence) || 0, zone: text(profile?.x_route_zone), note: text(profile?.x_drop_off_note),
      };
    });
  },
  async delivered(env, id) {
    const [row] = await env.sudo().model('x_prep_order').browse(id).read(['x_state']) as Row[];
    if (row?.x_state === 'delivered') return true;
    if (row?.x_state !== 'billed') return false;
    await new TransitionService(env).run('x_prep_order', [id], 'deliver');
    return true;
  },
};

const saleDelivery: SourceAdapter = {
  model: 'x_sale_delivery',
  ready: [['x_state', '=', 'draft']],
  closed: ['done', 'cancel'],
  fields: ['x_name', 'x_partner_id'],
  async build(env, rows) {
    const partners = await byId(env, 'res.partner', unique(rows.map((row) => idOf(row.x_partner_id))), ADDRESS);
    return rows.map((row) => {
      const partnerId = idOf(row.x_partner_id);
      const partner = partnerId === null ? undefined : partners.get(partnerId);
      return {
        model: 'x_sale_delivery', id: Number(row.id), name: String(row.x_name), title: text(partner?.name) ?? String(row.x_name),
        placeKey: partnerId === null ? null : `res.partner:${partnerId}`, partnerId, address: addressOf(partner), phone: text(partner?.phone),
        locationUrl: null, dueTime: null, sequence: 0, zone: null, note: null,
      };
    });
  },
  async delivered(env, id) {
    const [row] = await env.sudo().model('x_sale_delivery').browse(id).read(['x_state']) as Row[];
    if (row?.x_state === 'done') return true;
    if (row?.x_state !== 'draft') return false;
    await new TransitionService(env).run('x_sale_delivery', [id], 'validate');
    return true;
  },
};

/** Documents a job can be made from. Another pack's document needs one more entry here. */
const ADAPTERS: readonly SourceAdapter[] = [prepOrder, saleDelivery];

function adapterFor(env: Env, model: string): SourceAdapter | undefined {
  return hasModel(env, model) ? ADAPTERS.find((adapter) => adapter.model === model) : undefined;
}

export function knownSource(env: Env, model: string): boolean {
  return adapterFor(env, model) !== undefined;
}

/** Ready documents the caller may read; `denied` lists document types the caller has no right to. */
export async function readySources(env: Env, companyId: number, taken: ReadonlySet<string>, limit = 200): Promise<{ documents: SourceDocument[]; denied: string[]; limited: boolean }> {
  let limited = false;
  const documents: SourceDocument[] = [];
  const denied: string[] = [];
  for (const adapter of ADAPTERS) {
    if (!hasModel(env, adapter.model)) continue;
    const used = [...taken].filter((key) => key.startsWith(`${adapter.model}:`)).map((key) => Number(key.slice(adapter.model.length + 1)));
    const domain = [...adapter.ready, ['x_company_id', '=', companyId], ...(used.length ? [['id', 'not in', used]] : [])];
    try {
      const rows = await env.model(adapter.model).search(domain as never, { limit: limit + 1, order: 'id' }).then((records) => records.read(adapter.fields)) as Row[];
      if (rows.length > limit) limited = true;
      documents.push(...await adapter.build(env, rows.slice(0, limit)));
    } catch (error) {
      if (!(error instanceof AccessError)) throw error;
      denied.push(adapter.model);
    }
  }
  return { documents, denied, limited };
}

/** The given documents when they are still ready to go out, read with the caller's own rights. */
export async function loadSources(env: Env, companyId: number, model: string, ids: number[]): Promise<SourceDocument[]> {
  const adapter = adapterFor(env, model);
  if (!adapter) return [];
  const rows = await env.model(model).search([...adapter.ready, ['x_company_id', '=', companyId], ['id', 'in', ids]] as never, { limit: ids.length })
    .then((records) => records.read(adapter.fields)) as Row[];
  return adapter.build(env, rows);
}

/** Ids of the documents that were closed somewhere else. */
export async function closedSources(env: Env, model: string, ids: number[]): Promise<Set<number>> {
  const adapter = adapterFor(env, model);
  if (!adapter || !ids.length) return new Set();
  const found = await env.sudo().model(model).search([['id', 'in', ids], ['x_state', 'in', adapter.closed]] as never);
  return new Set(found.ids);
}

/**
 * Moves the document of a finished job forward. A refusal never undoes the delivery: the goods are already with the
 * customer, so the job says that somebody must update the document by hand.
 */
export async function markSourceDelivered(env: Env, model: string, id: number): Promise<'updated' | 'not_updated'> {
  const adapter = adapterFor(env, model);
  if (!adapter?.delivered) return 'not_updated';
  try {
    return await env.transaction((tx) => adapter.delivered!(tx, id)) ? 'updated' : 'not_updated';
  } catch (error) {
    if (error instanceof EngineError) return 'not_updated';
    if (RETRYABLE.test(String((error as { code?: unknown } | null)?.code ?? ''))) throw error;
    logger.error(`${model} ${id} was not updated after its delivery: ${error instanceof Error ? error.message : String(error)}`);
    return 'not_updated';
  }
}
