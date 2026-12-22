import { randomUUID } from 'node:crypto';
import { PgTenantManager, type ModelDef } from '@samud/engine';
import { expect, inject, it } from 'vitest';
import { reserveAuthAttempt } from '../../src/engine/auth-rate';
import { advanceTotpStep, ensureAuthStore, sealAuthValue } from '../../src/engine/auth-store';

const pgUrl = inject('pgUrl' as never) as string | null;
const models = async (): Promise<ModelDef[]> => [
  { name: 'res.users', origin: 'module', fields: { active: { type: 'boolean' }, login: { type: 'char' } } },
];

it('upgrades existing PostgreSQL auth tables and serializes concurrent migrations, attempts and TOTP step claims', async () => {
  if (!pgUrl) throw new Error('Requires the isolated PostgreSQL test cluster');
  const tenant = 'authstore';
  const dbPrefix = 'auth_' + randomUUID().replaceAll('-', '').slice(0, 10) + '_';
  const opts = { url: pgUrl, dbPrefix, models, poolMax: 3 };
  const first = new PgTenantManager(opts);
  const second = new PgTenantManager(opts);
  const key = { id: 'test', secret: Buffer.alloc(32, 4) };
  try {
    const db = (await first.open(tenant)).driver;
    await db.query({ text: 'INSERT INTO res_users(id, active) VALUES (2, TRUE)', params: [] });
    await db.query({
      text: `CREATE TABLE nx_auth_password (
        user_id INTEGER PRIMARY KEY REFERENCES res_users(id) ON DELETE CASCADE, salt TEXT NOT NULL,
        password_hash TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`, params: [],
    });
    await db.query({
      text: `CREATE TABLE nx_auth_token (
        id BIGSERIAL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES res_users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE, kind TEXT NOT NULL CHECK (kind IN ('session', 'api_key')), name TEXT NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), last_used_at TIMESTAMPTZ, revoked_at TIMESTAMPTZ
      )`, params: [],
    });
    await db.query({ text: "INSERT INTO nx_auth_password VALUES (2,'legacy-salt','legacy-hash',now())", params: [] });
    await db.query({
      text: `INSERT INTO nx_auth_token (user_id,token_hash,kind,name,expires_at)
        VALUES (2,'legacy-token','session','legacy',now()+interval '1 day')`, params: [],
    });
    const other = (await second.open(tenant)).driver;
    expect(db).not.toBe(other);
    await Promise.all([ensureAuthStore(db), ensureAuthStore(other), ensureAuthStore(db)]);
    expect(await other.query({ text: 'SELECT salt,password_hash FROM nx_auth_password', params: [] }))
      .toEqual([{ salt: 'legacy-salt', password_hash: 'legacy-hash' }]);
    expect(await other.query({ text: 'SELECT token_hash FROM nx_auth_token WHERE revoked_at IS NULL', params: [] }))
      .toEqual([{ token_hash: 'legacy-token' }]);
    expect(await other.query({ text: 'SELECT user_id FROM nx_auth_mfa', params: [] })).toEqual([]);

    const attempts = await Promise.all(Array.from({ length: 16 }, (_, i) => reserveAuthAttempt(i % 2 ? db : other, key, tenant, [
      { scope: 'rate-challenge', id: 'same-challenge' }, { scope: 'rate-client', id: 'same-client' },
    ])));
    expect(attempts.filter(Boolean)).toHaveLength(5);
    const generation = randomUUID();
    await db.query({
      text: "INSERT INTO nx_auth_mfa(user_id,generation,state,seal_key_id,seed_envelope) VALUES(2,$1,'enabled',$2,$3)",
      params: [generation, key.id, sealAuthValue(key, tenant, 'totp-seed', '2:' + generation, Buffer.alloc(20, 9))],
    });
    const steps = await Promise.all([db, other].map((driver) => driver.transaction(async (tx) => {
      await tx.query({ text: 'SELECT id FROM res_users WHERE id = 2 FOR UPDATE', params: [] });
      return advanceTotpStep(tx, 2, generation, 1000);
    })));
    expect(steps.filter(Boolean)).toHaveLength(1);
    expect(await db.transaction((tx) => advanceTotpStep(tx, 2, randomUUID(), 1001))).toBe(false);

    await other.query({ text: 'UPDATE res_users SET active=FALSE WHERE id=2', params: [] });
    expect(await db.query({ text: 'SELECT token_hash FROM nx_auth_token WHERE revoked_at IS NOT NULL', params: [] }))
      .toEqual([{ token_hash: 'legacy-token' }]);
  } finally {
    await Promise.all([first.closeAll(), second.closeAll()]);
  }
}, 120_000);
