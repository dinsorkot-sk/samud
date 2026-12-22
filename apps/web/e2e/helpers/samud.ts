import type { APIRequestContext, Page } from '@playwright/test';

export type TenantPlan = 'starter' | 'pro' | 'enterprise';

export interface SignupTenantOptions {
  prefix?: string;
  slug?: string;
  name?: string;
  email?: string;
  password?: string;
  plan?: TenantPlan;
}

export interface SignedUpTenant {
  slug: string;
  name: string;
  email: string;
  password: string;
  plan: TenantPlan;
  accessToken: string;
  expiresAt: string;
  uid: number;
  companyId: number;
  companyIds: number[];
}

export interface InjectAuthSessionOptions {
  baseURL?: string;
  locale?: 'en' | 'th';
  companyId?: number;
}

export interface CreateUserOptions {
  name: string;
  login: string;
  password: string;
  /** Required by POST /api/auth/users/:id/password to confirm the admin caller's identity. */
  adminPassword: string;
  groupCodes: string[];
  companyId: number;
  companyIds?: number[];
}

export interface CreatedUser {
  id: number;
  name: string;
  login: string;
  password: string;
  groupCodes: string[];
  companyId: number;
}

export interface LoginViaApiOptions {
  tenant: string;
  login: string;
  password: string;
}

export interface LoginViaApiResult {
  accessToken: string;
  expiresAt: string;
}

function authHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
}

function buildUniqueSlug(prefix = 't'): string {
  const cleanPrefix = prefix.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 't';
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 6);
  return `e2e-${cleanPrefix}-${ts}-${rand}`.slice(0, 32).replace(/-+$/, '');
}

async function assertJsonOk<T>(res: Awaited<ReturnType<APIRequestContext['post']>>, label: string): Promise<T> {
  if (!res.ok()) {
    const body = await res.text().catch(() => '');
    throw new Error(`${label} failed with HTTP ${res.status()}: ${body}`);
  }
  return (await res.json()) as T;
}

/**
 * Provision a fresh isolated tenant via POST /api/platform/signup and resolve its admin `uid` and `companyId`.
 */
export async function signupTenantViaApi(
  request: APIRequestContext,
  opts: SignupTenantOptions = {},
): Promise<SignedUpTenant> {
  const slug = (opts.slug ?? buildUniqueSlug(opts.prefix)).toLowerCase();
  const name = opts.name ?? 'E2E Admin';
  const email = (opts.email ?? `admin+${slug}@example.com`).toLowerCase();
  const password = opts.password ?? 'SamudE2ePass!1234';
  const plan: TenantPlan = opts.plan ?? 'pro';

  const signupRes = await request.post('/api/platform/signup', {
    headers: {
      'Content-Type': 'application/json',
      'x-samud-tenant': slug,
    },
    data: {
      tenant: slug,
      name,
      email,
      password,
      plan,
    },
  });

  const signup = await assertJsonOk<{
    tokenType: string;
    accessToken: string;
    expiresAt: string;
    tenant: string;
    plan: TenantPlan;
  }>(signupRes, `POST /api/platform/signup (${slug})`);

  const meRes = await request.get('/api/auth/me', {
    headers: { Authorization: `Bearer ${signup.accessToken}` },
  });
  const me = await assertJsonOk<{
    uid: number;
    name: string;
    groups: string[];
    companyId: number | null;
    companyIds: number[];
  }>(meRes, `GET /api/auth/me (${slug})`);

  const companyId = me.companyId ?? me.companyIds[0];
  if (companyId === undefined) {
    throw new Error(`Tenant ${slug} has no companyId in /api/auth/me`);
  }

  return {
    slug,
    name,
    email,
    password,
    plan: signup.plan,
    accessToken: signup.accessToken,
    expiresAt: signup.expiresAt,
    uid: me.uid,
    companyId,
    companyIds: me.companyIds,
  };
}

/**
 * Inject `samud_token` (and optional `samud_locale` / `samud_company_id`) cookies into the Playwright browser context
 * so tests can navigate directly to authenticated routes.
 */
export async function injectAuthSession(
  page: Page,
  accessToken: string,
  opts: InjectAuthSessionOptions = {},
): Promise<void> {
  const baseURL = opts.baseURL || process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:3000';
  const domain = new URL(baseURL).hostname;

  const cookies: Array<{ name: string; value: string; domain: string; path: string }> = [
    { name: 'samud_token', value: accessToken, domain, path: '/' },
    { name: 'samud_locale', value: opts.locale ?? 'en', domain, path: '/' },
    ...(opts.companyId !== undefined
      ? [{ name: 'samud_company_id', value: String(opts.companyId), domain, path: '/' }]
      : []),
  ];

  await page.context().addCookies(cookies);
}

/**
 * Activate THB on `res.currency` (inactive by default on fresh tenants) and assign it to the target `res.company`.
 * Required before applying `th_accounting`.
 */
export async function activateThbCurrency(
  request: APIRequestContext,
  token: string,
  companyId: number,
): Promise<number> {
  const headers = authHeaders(token);

  const searchRes = await request.post('/api/model/res.currency/search_read', {
    headers,
    data: {
      domain: [['name', '=', 'THB']],
      fields: ['id', 'name', 'active'],
      limit: 1,
      context: { activeTest: false },
    },
  });
  const search = await assertJsonOk<{ records: Array<{ id: number; name: string; active?: boolean }> }>(
    searchRes,
    'POST /api/model/res.currency/search_read (THB)',
  );

  const thb = search.records[0];
  if (!thb) {
    throw new Error('THB currency not found in res.currency');
  }

  if (!thb.active) {
    const activateRes = await request.post('/api/model/res.currency/write', {
      headers,
      data: {
        ids: [thb.id],
        values: { active: true },
        context: { activeTest: false },
      },
    });
    await assertJsonOk<{ ok: boolean }>(activateRes, 'POST /api/model/res.currency/write (activate THB)');
  }

  const companyRes = await request.post('/api/model/res.company/write', {
    headers,
    data: {
      ids: [companyId],
      values: { currency_id: thb.id },
    },
  });
  await assertJsonOk<{ ok: boolean }>(companyRes, 'POST /api/model/res.company/write (set THB)');

  return thb.id;
}

/**
 * Apply starter packs sequentially in the given dependency order for `companyId`.
 */
export async function applyPacks(
  request: APIRequestContext,
  token: string,
  companyId: number,
  packs: string[],
): Promise<Record<string, unknown>[]> {
  const headers = authHeaders(token);
  const results: Record<string, unknown>[] = [];

  for (const pack of packs) {
    const res = await request.post(`/api/packs/${encodeURIComponent(pack)}/apply`, {
      headers,
      data: { params: { company: companyId } },
    });
    results.push(await assertJsonOk<Record<string, unknown>>(res, `POST /api/packs/${pack}/apply`));
  }

  return results;
}

/**
 * Create a real tenant user in `res.users` with the specified `groupCodes` and provision their password
 * via POST /api/auth/users/:id/password.
 */
export async function createUserViaApi(
  request: APIRequestContext,
  adminToken: string,
  opts: CreateUserOptions,
): Promise<CreatedUser> {
  const headers = authHeaders(adminToken);

  const groupIds: number[] = [];
  if (opts.groupCodes.length > 0) {
    const groupsRes = await request.post('/api/model/res.groups/search_read', {
      headers,
      data: {
        domain: [['code', 'in', opts.groupCodes]],
        fields: ['id', 'code'],
        limit: Math.max(opts.groupCodes.length, 20),
      },
    });
    const groups = await assertJsonOk<{ records: Array<{ id: number; code: string }> }>(
      groupsRes,
      'POST /api/model/res.groups/search_read',
    );
    const byCode = new Map(groups.records.map((g) => [g.code, g.id]));
    const missing = opts.groupCodes.filter((code) => !byCode.has(code));
    if (missing.length > 0) {
      throw new Error(`Unknown group code(s): ${missing.join(', ')}`);
    }
    for (const code of opts.groupCodes) {
      groupIds.push(byCode.get(code)!);
    }
  }

  const companyIds = opts.companyIds ?? [opts.companyId];
  const createRes = await request.post('/api/model/res.users/create', {
    headers,
    data: {
      values: {
        name: opts.name,
        login: opts.login,
        company_id: opts.companyId,
        company_ids: companyIds,
        group_ids: groupIds,
      },
    },
  });
  const created = await assertJsonOk<{ ids: number[] }>(createRes, `POST /api/model/res.users/create (${opts.login})`);
  const userId = created.ids[0];
  if (userId === undefined) {
    throw new Error(`res.users/create did not return an id for ${opts.login}`);
  }

  const pwdRes = await request.post(`/api/auth/users/${userId}/password`, {
    headers,
    data: {
      currentPassword: opts.adminPassword,
      password: opts.password,
    },
  });
  await assertJsonOk<{ ok: boolean }>(pwdRes, `POST /api/auth/users/${userId}/password`);

  return {
    id: userId,
    name: opts.name,
    login: opts.login,
    password: opts.password,
    groupCodes: opts.groupCodes,
    companyId: opts.companyId,
  };
}

/**
 * Log in as an existing tenant user via POST /api/auth/login and return the issued bearer session.
 */
export async function loginViaApi(
  request: APIRequestContext,
  opts: LoginViaApiOptions,
): Promise<LoginViaApiResult> {
  const res = await request.post('/api/auth/login', {
    headers: { 'Content-Type': 'application/json' },
    data: {
      tenant: opts.tenant,
      login: opts.login,
      password: opts.password,
    },
  });
  const data = await assertJsonOk<{ accessToken?: string; expiresAt?: string }>(
    res,
    `POST /api/auth/login (${opts.tenant}/${opts.login})`,
  );
  if (!data.accessToken || !data.expiresAt) {
    throw new Error(`Unexpected login response for ${opts.login}: missing accessToken`);
  }
  return {
    accessToken: data.accessToken,
    expiresAt: data.expiresAt,
  };
}

/**
 * Stub the SSE event bus (`/api/bus`) so mocked Playwright tests do not hang waiting for `networkidle`.
 */
export async function mockSseBus(page: Page): Promise<void> {
  await page.route('**/api/bus', (route) =>
    route.fulfill({
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
      },
      body: 'event: bus.ready\ndata: {}\n\n',
    }),
  );
}
