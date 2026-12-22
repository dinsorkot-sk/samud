import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PgliteTenantManager, type ModelDef, type SqlDriver } from '@samud/engine';
import { expect, it } from 'vitest';
import { reserveAuthAttempt } from '../src/engine/auth-rate';
import { advanceTotpStep, ensureAuthStore, sealAuthValue } from '../src/engine/auth-store';

const models = async (): Promise<ModelDef[]> => [
  { name: 'res.users', origin: 'module', fields: { active: { type: 'boolean' }, login: { type: 'char' } } },
];
const tenant = 'authstore';
const key = { id: 'test', secret: Buffer.alloc(32, 3) };
const generation = '00000000-0000-4000-8000-000000000100';

const query = (db: SqlDriver, text: string, params: unknown[] = []) => db.query({ text, params });

it('upgrades a persisted PGlite tenant without changing existing credentials or token behavior', async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'samud-authstore-'));
  let manager = new PgliteTenantManager({ rootDir, models });
  try {
    const legacy = (await manager.open(tenant)).driver;
    await query(legacy, 'INSERT INTO res_users(id, active) VALUES (2, TRUE)');
    await query(legacy, `CREATE TABLE nx_auth_password (
      user_id INTEGER PRIMARY KEY REFERENCES res_users(id) ON DELETE CASCADE,
      salt TEXT NOT NULL, password_hash TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    await query(legacy, "INSERT INTO nx_auth_password(user_id, salt, password_hash) VALUES (2, 'old-salt', 'old-hash')");
    await manager.closeAll();
    manager = new PgliteTenantManager({ rootDir, models });
    const db = (await manager.open(tenant)).driver;
    await Promise.all(Array.from({ length: 5 }, () => ensureAuthStore(db)));
    expect(await query(db, 'SELECT salt, password_hash FROM nx_auth_password WHERE user_id=2'))
      .toEqual([{ salt: 'old-salt', password_hash: 'old-hash' }]);
    expect(await query(db, 'SELECT user_id FROM nx_auth_mfa')).toEqual([]);
    await query(db, `INSERT INTO nx_auth_token(user_id, token_hash, kind, name, expires_at)
      VALUES (2, 'sample', 'session', 'sample', now() + interval '1 day')`);
    await manager.closeAll();
    manager = new PgliteTenantManager({ rootDir, models });
    const reopened = (await manager.open(tenant)).driver;
    await ensureAuthStore(reopened);
    expect(await query(reopened, 'SELECT token_hash FROM nx_auth_token WHERE revoked_at IS NULL'))
      .toEqual([{ token_hash: 'sample' }]);
    await query(reopened, 'UPDATE res_users SET active=FALSE WHERE id=2');
    expect(await query(reopened, 'SELECT token_hash FROM nx_auth_token WHERE revoked_at IS NOT NULL'))
      .toEqual([{ token_hash: 'sample' }]);
  } finally {
    await manager.closeAll();
    await rm(rootDir, { recursive: true, force: true });
  }
}, 120_000);

it('bounds and expires rate counters and rolls back TOTP step claims together with caller changes', async () => {
  const manager = new PgliteTenantManager({ models });
  try {
    const db = (await manager.open(tenant)).driver;
    await expect(db.transaction(() => ensureAuthStore(db))).rejects.toThrow(/outside a transaction/);
    await ensureAuthStore(db);
    const attempt = () => reserveAuthAttempt(db, key, tenant, [
      { scope: 'rate-account', id: '2' }, { scope: 'rate-challenge', id: 'challenge1' }, { scope: 'rate-client', id: 'client1' },
    ]);
    const allowed = await Promise.all(Array.from({ length: 12 }, attempt));
    expect(allowed.filter(Boolean)).toHaveLength(5);
    expect(await query(db, 'SELECT attempts FROM nx_auth_rate')).toEqual([{ attempts: 5 }, { attempts: 5 }, { attempts: 5 }]);
    await expect(db.transaction(attempt)).rejects.toThrow(/before starting/);
    await query(db, "UPDATE nx_auth_rate SET expires_at = now() - interval '1 second'");
    expect(await attempt()).toBe(true);
    await query(db, `INSERT INTO nx_auth_rate(bucket_digest, attempts, expires_at)
      SELECT sha256(convert_to(g::text, 'UTF8')), 1, now() + interval '1 hour' FROM generate_series(1, 9997) g`);
    expect(await reserveAuthAttempt(db, key, tenant, [{ scope: 'rate-account', id: '3' }])).toBe(false);
    expect(await attempt()).toBe(true);
    await query(db, 'INSERT INTO res_users(id, active) VALUES (2, TRUE)');
    await query(db, `INSERT INTO nx_auth_mfa(user_id, generation, state, seal_key_id, seed_envelope)
      VALUES (2, $1, 'enabled', $2, $3)`, [generation, key.id, sealAuthValue(key, tenant, 'totp-seed', '2:' + generation, Buffer.alloc(20, 9))]);
    await expect(advanceTotpStep(db, 2, generation, 500)).rejects.toThrow(/inside the authentication transaction/);
    await expect(db.transaction(async (tx) => {
      expect(await advanceTotpStep(tx, 2, generation, 500)).toBe(true);
      throw new Error('rollback synthetic');
    })).rejects.toThrow('rollback synthetic');
    expect(await db.transaction((tx) => advanceTotpStep(tx, 2, generation, 500))).toBe(true);
    expect(await db.transaction((tx) => advanceTotpStep(tx, 2, generation, 500))).toBe(false);
    expect(await db.transaction((tx) => advanceTotpStep(tx, 2, generation, 499))).toBe(false);
  } finally {
    await manager.closeAll();
  }
}, 60_000);
