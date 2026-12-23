import { UserError } from '@samud/engine';
import { z } from 'zod';
import { distanceMeters, type LatLng } from './field-geo';

export const VEHICLE_KINDS = ['motorcycle', 'car', 'pickup', 'truck', 'bicycle'] as const;
export type VehicleKind = (typeof VEHICLE_KINDS)[number];
export const ROUTE_OPTIONS = ['fastest', 'no_toll', 'no_highway', 'shortest'] as const;
export type RouteOption = (typeof ROUTE_OPTIONS)[number];

export interface RouteVehicle {
  kind: VehicleKind; avoidTolls: boolean; avoidHighways: boolean;
  heightM: number | null; widthM: number | null; lengthM: number | null; weightT: number | null;
}
/** toll and highway are null when the server does not say */
export interface RouteChoice { key: RouteOption; meters: number; seconds: number; toll: boolean | null; highway: boolean | null; path: Array<[number, number]> }

/** Points of one request; a longer trip is asked in parts that share a stop. */
const POINTS_PER_CALL = 20;
export const MAX_ROUTE_POINTS = 60;
const MAX_PATH_POINTS = 2000;
const CALL_TIMEOUT_MS = 8000;
const TOTAL_TIMEOUT_MS = 25_000;
const MAX_ANSWER_BYTES = 10_000_000;
const CACHE_MS = 10 * 60_000;
const CACHE_ENTRIES = 200;
const PARALLEL = 2;
const MAX_WAITING = 40;

const answerSchema = z.object({
  trip: z.object({
    summary: z.object({ time: z.number().min(0), length: z.number().min(0), has_toll: z.boolean().optional(), has_highway: z.boolean().optional() }),
    legs: z.array(z.object({ shape: z.string() })).min(1),
  }),
});
interface Part { meters: number; seconds: number; toll: boolean | null; highway: boolean | null; path: Array<[number, number]> }

/** The operator's Valhalla server. A tenant can never choose this address. */
export function routingServer(env: NodeJS.ProcessEnv = process.env): { url: string; clientId: string | null } | null {
  const raw = env.SAMUD_ROUTING_URL?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return null;
    return { url: `${url.origin}${url.pathname.replace(/\/+$/, '')}/route`, clientId: env.SAMUD_ROUTING_CLIENT_ID?.trim() || null };
  } catch {
    return null;
  }
}

/** Encoded polyline with six decimals, as the server writes it. */
export function decodePath(shape: string): Array<[number, number]> {
  const path: Array<[number, number]> = [];
  let index = 0;
  const next = (): number => {
    let value = 0;
    let factor = 1;
    for (;;) {
      const byte = shape.charCodeAt(index++) - 63;
      if (!(byte >= 0) || factor > 2 ** 35) throw new Error('Unreadable path');
      value += (byte & 31) * factor;
      if (byte < 32) break;
      factor *= 32;
    }
    return value % 2 ? -(value + 1) / 2 : value / 2;
  };
  let lat = 0;
  let lng = 0;
  while (index < shape.length) {
    lat += next();
    lng += next();
    path.push([Math.round(lat / 10) / 1e5, Math.round(lng / 10) / 1e5]);
  }
  return path;
}

function thin(path: Array<[number, number]>): Array<[number, number]> {
  if (path.length <= MAX_PATH_POINTS) return path;
  const step = Math.ceil(path.length / (MAX_PATH_POINTS - 1));
  return path.filter((_, index) => index % step === 0 || index === path.length - 1);
}

/** What the server is asked. No name, number or id of a customer is in it. */
export function routeRequest(points: readonly LatLng[], vehicle: RouteVehicle, option: RouteOption) {
  const costing = { motorcycle: 'motorcycle', car: 'auto', pickup: 'auto', truck: 'truck', bicycle: 'bicycle' }[vehicle.kind];
  const sized = vehicle.kind !== 'motorcycle' && vehicle.kind !== 'bicycle';
  const options: Record<string, number | boolean> = {};
  if (vehicle.kind !== 'bicycle') {
    if (vehicle.avoidTolls || option === 'no_toll') options.use_tolls = 0;
    if (vehicle.avoidHighways || option === 'no_highway') options.use_highways = 0;
  }
  if (option === 'shortest') options.shortest = true;
  if (sized) {
    for (const [key, value] of [['height', vehicle.heightM], ['width', vehicle.widthM], ['length', vehicle.lengthM], ['weight', vehicle.weightT]] as const) if (value) options[key] = value;
  }
  return {
    locations: points.map((at) => ({ lat: Number(at.lat.toFixed(5)), lon: Number(at.lng.toFixed(5)), type: 'break' })),
    costing, costing_options: { [costing]: options }, units: 'kilometers', directions_type: 'none',
  };
}

const down = () => new UserError('คำนวณเส้นทางไม่ได้ตอนนี้ ลองใหม่ภายหลัง หรือกดนำทางได้ตามปกติ / Routes are not available right now. Try again later, or use Navigate as usual');
const noRoad = () => new UserError('ไม่พบเส้นทางสำหรับรถแบบนี้ ตรวจพิกัดและขนาดรถ / No route was found for this vehicle. Check the coordinates and the vehicle size');
/** the server understood the question and has no road for it */
class NoPath extends Error {}

const cache = new Map<string, { until: number; part: Part }>();
const waiting: Array<() => void> = [];
let running = 0;

async function slot(): Promise<void> {
  if (running < PARALLEL) { running += 1; return; }
  if (waiting.length >= MAX_WAITING) throw new Error('The route queue is full');
  await new Promise<void>((resolve) => waiting.push(resolve));
}
function release(): void {
  const next = waiting.shift();
  if (next) next();
  else running -= 1;
}

async function readLimited(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  // leaving the loop early also closes the connection
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_ANSWER_BYTES) throw new Error('The route answer is too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const PER_USER = 2;
const PER_TENANT = 6;
const turns = new Map<string, number>();
/** The route server is shared by all tenants: one person or company cannot fill its queue. */
export async function routeTurn<T>(tenant: string, uid: number, work: () => Promise<T>): Promise<T> {
  const keys = [[`${tenant}:${uid}`, PER_USER], [tenant, PER_TENANT]] as const;
  if (keys.some(([key, most]) => (turns.get(key) ?? 0) >= most)) throw new UserError('กำลังคำนวณเส้นทางอยู่ รอสักครู่แล้วลองใหม่ / Routes are being worked out. Wait a moment and try again');
  for (const [key] of keys) turns.set(key, (turns.get(key) ?? 0) + 1);
  try {
    return await work();
  } finally {
    for (const [key] of keys) {
      const left = (turns.get(key) ?? 1) - 1;
      if (left > 0) turns.set(key, left);
      else turns.delete(key);
    }
  }
}

const either = (a: boolean | null, b: boolean | null): boolean | null => (a || b ? true : a === null || b === null ? null : false);

async function ask(server: { url: string; clientId: string | null }, body: string, deadline: number): Promise<Part> {
  const key = `${server.url}\n${body}`;
  const known = cache.get(key);
  if (known && known.until > Date.now()) return known.part;
  await slot();
  try {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error('Out of time');
    const response = await fetch(server.url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(Math.min(CALL_TIMEOUT_MS, left)), body,
      headers: { 'content-type': 'application/json', ...(server.clientId ? { 'x-client-id': server.clientId } : {}) },
    });
    if (response.status === 400) { await response.body?.cancel(); throw new NoPath(); }
    if (!response.ok) { await response.body?.cancel(); throw new Error(`Route server answered ${response.status}`); }
    const { trip } = answerSchema.parse(JSON.parse(await readLimited(response)));
    const part: Part = {
      meters: Math.round(trip.summary.length * 1000), seconds: Math.round(trip.summary.time), toll: trip.summary.has_toll ?? null, highway: trip.summary.has_highway ?? null,
      path: thin(trip.legs.flatMap((leg) => decodePath(leg.shape))),
    };
    cache.delete(key);
    cache.set(key, { until: Date.now() + CACHE_MS, part });
    while (cache.size > CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
    return part;
  } finally {
    release();
  }
}

/** The different ways to drive through the points in this order, the fastest first. */
export async function findRoutes(points: readonly LatLng[], vehicle: RouteVehicle, server = routingServer()): Promise<{ options: RouteChoice[]; incomplete: boolean }> {
  if (!server) throw down();
  // two stops at one address are one point for the road
  const stops = points.filter((at, index) => index === 0 || distanceMeters(at, points[index - 1]!) > 5);
  if (stops.length < 2) return { options: [], incomplete: false };
  const deadline = Date.now() + TOTAL_TIMEOUT_MS;
  const route = async (key: RouteOption): Promise<RouteChoice> => {
    const whole: RouteChoice = { key, meters: 0, seconds: 0, toll: false, highway: false, path: [] };
    for (let from = 0; from < stops.length - 1; from += POINTS_PER_CALL - 1) {
      const part = await ask(server, JSON.stringify(routeRequest(stops.slice(from, from + POINTS_PER_CALL), vehicle, key)), deadline);
      whole.meters += part.meters;
      whole.seconds += part.seconds;
      whole.toll = either(whole.toll, part.toll);
      whole.highway = either(whole.highway, part.highway);
      whole.path.push(...part.path);
    }
    return { ...whole, path: thin(whole.path) };
  };
  let first: RouteChoice;
  try {
    first = await route('fastest');
  } catch (error) {
    throw error instanceof NoPath ? noRoad() : down();
  }
  const choices = [first];
  let incomplete = false;
  const others: RouteOption[] = [
    ...(first.toll && !vehicle.avoidTolls ? ['no_toll' as const] : []),
    ...(first.highway && !vehicle.avoidHighways ? ['no_highway' as const] : []),
    'shortest',
  ];
  for (const key of others) {
    let choice: RouteChoice;
    // the fastest route is already an answer: a missing extra one is no reason to fail
    try { choice = await route(key); } catch (error) { if (!(error instanceof NoPath)) incomplete = true; continue; }
    if (choice.toll && (vehicle.avoidTolls || key === 'no_toll')) continue;
    if (choice.highway && (vehicle.avoidHighways || key === 'no_highway')) continue;
    if (choices.some((other) => Math.abs(other.meters - choice.meters) < 50 && Math.abs(other.seconds - choice.seconds) < 30)) continue;
    choices.push(choice);
  }
  return { options: choices, incomplete };
}
