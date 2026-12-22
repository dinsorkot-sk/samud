import 'reflect-metadata';
import { generateKeyPairSync } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { SUPERUSER_ID } from '@samud/engine';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/engine/auth.service';
import { EngineService } from '../src/engine/engine.service';
import {
  PLAN_FEATURES,
  signLicenseKey,
  verifyLicenseKey,
  type LicensePayload,
} from '../src/engine/license.service';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const PUBLIC_PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const PRIVATE_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

let app: INestApplication;
let base: URL;
let dataDir: string;
let adminToken: string;

async function request(
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const response = await fetch(new URL(`/api/${path}`, base), {
    method,
    headers: {
      connection: 'close',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const content = await response.text();
  return { status: response.status, body: content ? (JSON.parse(content) as Record<string, unknown>) : {} };
}

beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'samud-license-test-'));
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('SAMUD_DATA_DIR', dataDir);
  vi.stubEnv('SAMUD_TENANTS', 'default');
  vi.stubEnv('SAMUD_LICENSE_PUBLIC_KEY', PUBLIC_PEM);

  app = await NestFactory.create(AppModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  base = new URL(await app.getUrl());

  const engine = app.get(EngineService);
  const auth = app.get(AuthService);
  const handle = await engine.tenant('default');
  const suEnv = handle.env({ uid: SUPERUSER_ID });
  const [companyId] = (await suEnv.model('res.company').search([])).ids;
  const [adminGroupId] = (await suEnv.model('res.groups').search([['code', '=', 'base.group_system']])).ids;
  const created = await suEnv.model('res.users').create({
    name: 'License Admin',
    login: 'license-admin@example.com',
    company_id: companyId,
    company_ids: companyId !== undefined ? [companyId] : [],
    group_ids: adminGroupId !== undefined ? [adminGroupId] : [],
  });
  adminToken = (await auth.issueSession('default', created.ids[0]!, 'license-test')).token;
}, 60_000);

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

describe('SAMUD Ed25519 Licensing & Entitlements', () => {
  it('signs and verifies an NX1 license key offline and rejects tampered keys', () => {
    const payload: LicensePayload = {
      licenseId: 'lic_unit_1',
      edition: 'pro',
      holder: 'Acme Co., Ltd.',
      maxUsers: 25,
      maxCompanies: 5,
      features: [...PLAN_FEATURES.pro],
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      graceDays: 14,
    };

    const key = signLicenseKey(payload, PRIVATE_PEM);
    expect(key.startsWith('NX1.')).toBe(true);

    const decoded = verifyLicenseKey(key, PUBLIC_PEM);
    expect(decoded.edition).toBe('pro');
    expect(decoded.holder).toBe('Acme Co., Ltd.');
    expect(decoded.maxUsers).toBe(25);

    const tampered = `${key.slice(0, -4)}AAAA`;
    expect(() => verifyLicenseKey(tampered, PUBLIC_PEM)).toThrow();
  });

  it('activates a valid NX1 key over HTTP and updates /api/platform/tenant entitlements', async () => {
    const key = signLicenseKey(
      {
        licenseId: 'lic_http_pro',
        edition: 'pro',
        holder: 'Siam Trading Co.',
        maxUsers: 30,
        maxCompanies: 6,
        features: [...PLAN_FEATURES.pro],
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        graceDays: 14,
      },
      PRIVATE_PEM,
    );

    const bad = await request(
      'POST',
      'platform/license/activate',
      { key: 'NX1.invalid.sig' },
      { Authorization: `Bearer ${adminToken}` },
    );
    expect(bad.status).toBe(401);

    const ok = await request(
      'POST',
      'platform/license/activate',
      { key },
      { Authorization: `Bearer ${adminToken}` },
    );
    expect(ok.status).toBe(200);
    expect((ok.body.license as Record<string, unknown>).edition).toBe('pro');
    expect((ok.body.license as Record<string, unknown>).holder).toBe('Siam Trading Co.');

    const info = await request('GET', 'platform/tenant', undefined, {
      Authorization: `Bearer ${adminToken}`,
    });
    expect(info.status).toBe(200);
    expect(info.body.plan).toBe('pro');
    expect((info.body.limits as Record<string, unknown>).users).toBe(30);
    expect((info.body.limits as Record<string, unknown>).companies).toBe(6);
    expect((info.body.license as Record<string, unknown>).source).toBe('license_key');
  });

  it('degrades an expired key past grace period to starter limits', async () => {
    const expiredKey = signLicenseKey(
      {
        licenseId: 'lic_expired',
        edition: 'enterprise',
        holder: 'Expired Corp',
        maxUsers: 500,
        maxCompanies: 50,
        features: [...PLAN_FEATURES.enterprise],
        issuedAt: '2020-01-01T00:00:00.000Z',
        expiresAt: '2020-02-01T00:00:00.000Z',
        graceDays: 14,
      },
      PRIVATE_PEM,
    );

    const res = await request(
      'POST',
      'platform/license/activate',
      { key: expiredKey },
      { Authorization: `Bearer ${adminToken}` },
    );
    expect(res.status).toBe(200);
    const lic = res.body.license as Record<string, unknown>;
    expect(lic.expired).toBe(true);
    expect(lic.edition).toBe('starter');
    expect(lic.features).toEqual([]);
  });
});
