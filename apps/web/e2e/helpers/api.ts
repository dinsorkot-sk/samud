import { createHmac } from 'node:crypto';
import { expect, request as pwRequest, type APIRequestContext, type Page } from '@playwright/test';

export const BASE_URL = process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:3000';
export const PASSWORD = 'SamudE2E-Passw0rd!';

export type Values = Record<string, unknown>;
export type Domain = unknown[];

/** Unique, short, lowercase suffix for tenant slugs and document names (tests are independent). */
export function uid(prefix = ''): string {
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export const oneId = (v: unknown): number => (Array.isArray(v) ? v[0] : v) as number;
export const today = (): string => new Date().toISOString().slice(0, 10);

/** Error raised by the SAMUD API with its HTTP status and message (codes like CN-POSTED-LOCKED live in the message). */
export class SamudApiError extends Error {
  constructor(public readonly status: number, message: string, public readonly body: unknown) {
    super(message);
  }
}

/** Thin JSON client for the SAMUD engine API, authenticated with a bearer token, through the web proxy (/api). */
export class SamudApi {
  constructor(private readonly ctx: APIRequestContext, public readonly token: string, public readonly tenant: string) {}

  static async create(token: string, tenant: string): Promise<SamudApi> {
    return new SamudApi(await pwRequest.newContext({ baseURL: BASE_URL }), token, tenant);
  }

  async dispose(): Promise<void> {
    await this.ctx.dispose();
  }

  async raw(method: 'GET' | 'POST', path: string, body?: unknown) {
    return this.ctx.fetch(`/api${path}`, {
      method,
      headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
      ...(body !== undefined ? { data: body as Values } : {}),
    });
  }

  async call<T = Values>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const res = await this.raw(method, path, body);
    const text = await res.text();
    const json = text ? (JSON.parse(text) as Values) : {};
    if (!res.ok()) {
      const err = (json.error ?? json) as { message?: unknown };
      throw new SamudApiError(res.status(), String(err.message ?? text), json);
    }
    return json as T;
  }

  post<T = Values>(path: string, body: unknown = {}): Promise<T> {
    return this.call<T>('POST', path, body);
  }

  get<T = Values>(path: string): Promise<T> {
    return this.call<T>('GET', path);
  }

  async create(model: string, values: Values): Promise<number> {
    return (await this.post<{ ids: number[] }>(`/model/${model}/create`, { values })).ids[0]!;
  }

  async write(model: string, ids: number[], values: Values): Promise<void> {
    await this.post(`/model/${model}/write`, { ids, values });
  }

  async unlink(model: string, ids: number[]): Promise<void> {
    await this.post(`/model/${model}/unlink`, { ids });
  }

  async read(model: string, id: number, fields: string[]): Promise<Values> {
    return (await this.post<{ records: Values[] }>(`/model/${model}/read`, { ids: [id], fields })).records[0]!;
  }

  async searchRead(model: string, domain: Domain, fields: string[], extra: Values = {}): Promise<Values[]> {
    return (await this.post<{ records: Values[] }>(`/model/${model}/search_read`, { domain, fields, ...extra })).records;
  }

  async searchOne(model: string, domain: Domain): Promise<number> {
    const [row] = await this.searchRead(model, domain, ['id'], { limit: 1 });
    expect(row, `${model} ${JSON.stringify(domain)}`).toBeTruthy();
    return row!.id as number;
  }

  async button(model: string, ids: number[], action: string): Promise<unknown> {
    return this.post(`/model/${model}/button`, { ids, action });
  }

  async me(): Promise<{ uid: number; groups: string[]; companyId: number }> {
    return this.get('/auth/me');
  }
}

/** A fresh workspace created through the public signup API (admin = base.group_system). */
export interface Workspace {
  tenant: string;
  email: string;
  password: string;
  token: string;
  companyId: number;
}

export async function signupWorkspace(name = 'บริษัท ทดสอบ อีทูอี จำกัด', plan = 'pro'): Promise<Workspace> {
  const ctx = await pwRequest.newContext({ baseURL: BASE_URL });
  const tenant = uid('e2e-');
  const email = `admin@${tenant}.example.com`;
  const res = await ctx.post('/api/platform/signup', { data: { tenant, name, email, password: PASSWORD, plan } });
  expect(res.status(), await res.text()).toBe(201);
  const body = (await res.json()) as { accessToken: string };
  await ctx.dispose();
  const api = await SamudApi.create(body.accessToken, tenant);
  const me = await api.me();
  await api.dispose();
  return { tenant, email, password: PASSWORD, token: body.accessToken, companyId: me.companyId };
}

/** Password login through the API (no UI); returns a session token. */
export async function apiLogin(tenant: string, login: string, password: string, code?: string): Promise<string> {
  const ctx = await pwRequest.newContext({ baseURL: BASE_URL });
  try {
    const res = await ctx.post('/api/auth/login', { data: { tenant, login, password } });
    const body = (await res.json()) as { accessToken?: string; challengeToken?: string };
    expect(res.ok(), JSON.stringify(body)).toBeTruthy();
    if (body.accessToken) return body.accessToken;
    const v = await ctx.post('/api/auth/login/verify', { data: { challengeToken: body.challengeToken, code } });
    expect(v.ok(), await v.text()).toBeTruthy();
    return ((await v.json()) as { accessToken: string }).accessToken;
  } finally {
    await ctx.dispose();
  }
}

/** Put a session token in the browser (same cookies the login page sets) and pick the UI language. */
export async function useSession(page: Page, token: string, locale: 'th' | 'en' = 'th'): Promise<void> {
  await page.context().addCookies([
    { name: 'samud_token', value: token, url: BASE_URL },
    { name: 'samud_locale', value: locale, url: BASE_URL },
  ]);
}

/** RFC 6238 TOTP (SHA-1, 6 digits, 30 s) from a Base32 secret, `offsetSteps` steps from now. */
export function totp(secret: string, offsetSteps = 0): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of secret.replace(/=+$/, '').toUpperCase()) {
    value = (value << 5) | alphabet.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + offsetSteps));
  const mac = createHmac('sha1', Buffer.from(bytes)).update(counter).digest();
  const offset = mac[mac.length - 1]! & 15;
  return ((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).toString().padStart(6, '0');
}
