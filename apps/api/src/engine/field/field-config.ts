import type { Env } from '@samud/engine';
import { hasModel } from './field-store';

export type FieldState = 'waiting' | 'on_way' | 'done' | 'failed' | 'cancelled';

export interface FieldConfig {
  labels: Record<'job' | 'waiting' | 'on_way' | 'done' | 'failed', string | null>;
  proof: 'none' | 'photo' | 'signature' | 'both';
  locationPolicy: 'off' | 'optional' | 'reason';
  arrivalRadiusM: number;
  lateMinutes: number;
  outMinutes: number;
  retentionDays: number;
  viewerMap: boolean;
  liveEnabled: boolean;
  liveSeconds: number;
  linkHours: number;
  publicMap: 'off' | 'next' | 'on_way';
  tileUrl: string;
  tileAttribution: string;
  driverNotice: string | null;
}

const OSM = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const OSM_CREDIT = '© OpenStreetMap contributors';

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);
const number = (value: unknown, fallback: number, min: number, max: number): number => {
  const parsed = typeof value === 'number' && Number.isFinite(value) && value !== 0 ? Math.round(value) : fallback;
  return Math.min(max, Math.max(min, parsed));
};
const choice = <T extends string>(value: unknown, options: readonly T[], fallback: T): T => options.find((option) => option === value) ?? fallback;

/** Settings of a company; every missing or unusable value falls back to the shipped default. */
export async function readFieldConfig(env: Env, companyId: number): Promise<FieldConfig> {
  // an archived record still counts: archiving must not turn the live position or the customer's map back on
  const su = env.sudo().withContext({ activeTest: false });
  const [row = {}] = hasModel(su, 'x_field_config')
    ? await su.model('x_field_config').search([['x_company_id', '=', companyId]], { limit: 1, order: 'x_active desc, id' }).then((r) => r.read()) as Array<Record<string, unknown>>
    : [];
  const tile = text(row.x_tile_url);
  const usable = tile !== null && /^https?:\/\/[^\s"'<>]+$/i.test(tile) && tile.length <= 500 && ['{z}', '{x}', '{y}'].every((part) => tile.includes(part));
  return {
    labels: { job: text(row.x_label_job), waiting: text(row.x_label_waiting), on_way: text(row.x_label_on_way), done: text(row.x_label_done), failed: text(row.x_label_failed) },
    proof: choice(row.x_proof, ['none', 'photo', 'signature', 'both'], 'photo'),
    locationPolicy: choice(row.x_location_policy, ['off', 'optional', 'reason'], 'optional'),
    arrivalRadiusM: number(row.x_arrival_radius_m, 200, 20, 20_000),
    lateMinutes: number(row.x_late_minutes, 30, 1, 1440),
    outMinutes: number(row.x_out_minutes, 120, 5, 2880),
    retentionDays: number(row.x_retention_days, 90, 1, 730),
    viewerMap: row.x_viewer_map === undefined || row.x_viewer_map === null ? true : Boolean(row.x_viewer_map),
    liveEnabled: row.x_live_enabled === undefined || row.x_live_enabled === null ? true : Boolean(row.x_live_enabled),
    liveSeconds: number(row.x_live_seconds, 30, 10, 600),
    linkHours: number(row.x_link_hours, 48, 1, 720),
    publicMap: choice(row.x_public_map, ['off', 'next', 'on_way'], 'next'),
    tileUrl: usable ? tile : OSM,
    tileAttribution: usable ? text(row.x_tile_attribution)?.slice(0, 200) ?? '' : OSM_CREDIT,
    driverNotice: text(row.x_driver_notice),
  };
}
