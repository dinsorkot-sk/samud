import type { Env } from '@samud/engine';
import { coordinatesFromUrl, type LatLng } from './field-geo';
import { ROUTE_OPTIONS, VEHICLE_KINDS, type RouteOption, type RouteVehicle } from './field-routing';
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
  /** the company agreed to send coordinates to the route server */
  routesEnabled: boolean;
  driverRoutes: boolean;
  start: LatLng | null;
  /** something is written there, but it holds no coordinates */
  startUnreadable: boolean;
}

export interface VehicleType extends RouteVehicle { id: number; name: string; maxStops: number | null; first: boolean; active: boolean }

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
    routesEnabled: Boolean(row.x_routes_enabled),
    driverRoutes: Boolean(row.x_driver_routes),
    start: coordinatesFromUrl(row.x_start_place),
    startUnreadable: text(row.x_start_place) !== null && coordinatesFromUrl(row.x_start_place) === null,
  };
}

const size = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null);

/** Vehicle types of a company, archived ones too: old jobs still name them. */
export async function readVehicleTypes(env: Env, companyId: number): Promise<VehicleType[]> {
  const su = env.sudo().withContext({ activeTest: false });
  if (!hasModel(su, 'x_field_vehicle_type')) return [];
  const rows = await su.model('x_field_vehicle_type').search([['x_company_id', '=', companyId]], { limit: 200, order: 'x_active desc, x_sequence, id' }).then((r) => r.read()) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    id: Number(row.id), name: String(row.x_name), kind: choice(row.x_kind, VEHICLE_KINDS, 'car'), avoidTolls: Boolean(row.x_avoid_tolls), avoidHighways: Boolean(row.x_avoid_highways),
    heightM: size(row.x_height_m), widthM: size(row.x_width_m), lengthM: size(row.x_length_m), weightT: size(row.x_weight_t),
    maxStops: size(row.x_max_stops), first: Boolean(row.x_default), active: Boolean(row.x_active),
  }));
}

export const routeOption = (value: unknown): RouteOption | null => ROUTE_OPTIONS.find((option) => option === value) ?? null;
