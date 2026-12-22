import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/engine/auth.service';
import { generateTotp } from '../src/engine/auth-totp';
import { EngineService } from '../src/engine/engine.service';

const password = 'synthetic-mfa-password';
type Result = { accessToken?: string; challengeToken?: string; expiresAt?: string; enrollmentId?: string; secret?: string;
  recoveryCodes?: string[]; recoveryToken?: string; token?: string; methods?: string[]; tokenType?: string; status?: string };

const stepNow = () => Math.floor(Date.now() / 30_000) * 30_000;
const nextCode = (seed: Buffer, confirmedStep: number) => generateTotp(seed, Math.max(stepNow(), confirmedStep + 30_000));

function seedFromBase32(secret: string): Buffer {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, accumulator = 0;
  const bytes: number[] = [];
  for (const char of secret) {
    accumulator = (accumulator << 5) | chars.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((accumulator >>> bits) & 255);
    }
  }
  return Buffer.from(bytes);
}

export function authE10Suite(pgUrl?: string) {
  describe('E10 Authenticator over HTTP', () => {
    const primary = 'mfa_primary';
    const secondary = 'mfa_secondary';
    let app: INestApplication;
    let base: string;
    let engine: EngineService;

    const raw = (path: string, body: unknown, bearer?: string) => fetch(base + '/api/' + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(bearer ? { authorization: 'Bearer ' + bearer } : {}) },
      body: JSON.stringify(body),
    });
    const post = async (path: string, body: unknown, status: number, token?: string): Promise<Result> => {
      const res = await raw(path, body, token);
      expect(res.status, path).toBe(status);
      if (path === 'auth/login' || path.startsWith('auth/login/') || path.startsWith('auth/mfa/')) {
        expect(res.headers.get('cache-control'), path).toBe('no-store');
      }
      return res.json() as Promise<Result>;
    };
    const login = (name: string, status: number, tenant = primary) =>
      post('auth/login', { tenant, login: name, password }, status);

    const getSelf = (token: string) => fetch(base + '/api/auth/me', { headers: { authorization: 'Bearer ' + token } });

    async function setup(name: string) {
      const { accessToken } = await login(name, 200);
      const issued = await post('auth/mfa/enroll', { password }, 200, accessToken);
      const seed = seedFromBase32(issued.secret!);
      const step = stepNow();
      const { recoveryCodes } = await post('auth/mfa/confirm', {
        enrollmentId: issued.enrollmentId, password, code: generateTotp(seed, step),
      }, 200, accessToken);
      return { seed, step, recoveryCodes: recoveryCodes!, accessToken: accessToken! };
    }

    beforeAll(async () => {
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
      vi.stubEnv('SAMUD_TENANTS', primary + ',' + secondary);
      vi.stubEnv('SAMUD_DB', pgUrl ? 'postgres' : 'pglite');
      if (pgUrl) vi.stubEnv('SAMUD_PG_URL', pgUrl);
      vi.stubEnv('SAMUD_DEV_AUTH', '0');
      vi.stubEnv('SAMUD_MODULES', 'base');
      vi.stubEnv('SAMUD_AUTH_KEYRING', JSON.stringify({ active: 'synthetic', keys: { synthetic: Buffer.alloc(32, 7).toString('base64url') } }));
      app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
      await app.listen(0, '127.0.0.1');
      base = await app.getUrl();
      engine = app.get(EngineService);
      const auth = app.get(AuthService);
      for (const [tenant, names] of [[primary, ['verify', 'recover', 'expiry', 'rate', 'rollback']], [secondary, ['verify']]] as const) {
        const su = (await engine.tenant(tenant)).env({ uid: 1 });
        const [company] = (await su.model('res.company').search([])).ids;
        const [group] = (await su.model('res.groups').search([['code', '=', 'base.group_user']])).ids;
        for (const name of names) {
          await su.model('res.users').create({ login: name, name, company_id: company, company_ids: [company], group_ids: [group] });
          await auth.provisionPassword(tenant, name, password);
        }
      }
    }, 120_000);
    afterAll(async () => { await app?.close(); vi.unstubAllEnvs(); });

    it('keeps legacy login and Studio-free user access, confirms enrollment, and consumes a login challenge once', async () => {
      const legacy = await login('verify', 200);
      expect(Object.keys(legacy).sort()).toEqual(['accessToken', 'expiresAt', 'tokenType']);
      expect(legacy.tokenType).toBe('Bearer');
      const { accessToken } = legacy;
      expect((await getSelf(accessToken!)).status).toBe(200);
      const enrollment = await post('auth/mfa/enroll', { password }, 200, accessToken);
      const seed = seedFromBase32(enrollment.secret!);
      let wrong = 0;
      const nearby = new Set([-60_000, -30_000, 0, 30_000, 60_000].map((offset) => generateTotp(seed, Date.now() + offset)));
      while (nearby.has(String(wrong).padStart(6, '0'))) wrong++;
      await post('auth/mfa/confirm', { password, enrollmentId: enrollment.enrollmentId, code: String(wrong).padStart(6, '0') }, 401, accessToken);
      expect((await getSelf(accessToken!)).status).toBe(200);
      const { accessToken: otherTenant } = await login('verify', 200, secondary);
      await post('auth/mfa/confirm', { password, enrollmentId: enrollment.enrollmentId, code: generateTotp(seed, Date.now()) }, 401, otherTenant);
      const keys = await post('auth/api-keys', { password, name: 'existing' }, 200, accessToken);
      const enrolledAt = stepNow();
      const activated = await post('auth/mfa/confirm', { password, enrollmentId: enrollment.enrollmentId, code: generateTotp(seed, enrolledAt) }, 200, accessToken);
      expect(activated.recoveryCodes).toHaveLength(8);
      expect((await getSelf(accessToken!)).status).toBe(401);
      expect((await getSelf(keys.token!)).status).toBe(200);
      expect((await getSelf(otherTenant!)).status).toBe(200);
      const challenge = await login('verify', 202);
      expect(challenge.status).toBe('mfa_required');
      expect(challenge.methods).toEqual(['totp', 'recovery_code']);
      expect(challenge.accessToken).toBeUndefined();
      expect((await getSelf(challenge.challengeToken!)).status).toBe(401);
      const code = nextCode(seed, enrolledAt);
      const answers = await Promise.all([0, 1].map(() => raw('auth/login/verify', { challengeToken: challenge.challengeToken, code })));
      expect(answers.map(({ status }) => status).sort()).toEqual([200, 401]);
      const result = await answers.find(({ status }) => status === 200)!.json() as Result;
      expect((await getSelf(result.accessToken!)).status).toBe(200);
    });

    it('recovers atomically, revokes other proofs and sessions, and accepts only the scoped replacement credential', async () => {
      const { seed, step, recoveryCodes } = await setup('recover');
      const first = await login('recover', 202);
      const { accessToken } = await post('auth/login/verify', { challengeToken: first.challengeToken, code: nextCode(seed, step) }, 200);
      const existing = await post('auth/api-keys', { password, name: 'persists' }, 200, accessToken);
      const second = await login('recover', 202);
      const other = await login('recover', 202);
      const attempts = await Promise.all([second, other].map((challenge) =>
        raw('auth/login/recover', { challengeToken: challenge.challengeToken, recoveryCode: recoveryCodes[0] })));
      expect(attempts.map(({ status }) => status).sort()).toEqual([200, 401]);
      const result = await attempts.find(({ status }) => status === 200)!.json() as Result;
      expect(result.accessToken).toBeUndefined();
      expect((await getSelf(accessToken!)).status).toBe(401);
      expect((await getSelf(existing.token!)).status).toBe(200);
      expect((await getSelf(result.recoveryToken!)).status).toBe(401);
      await post('auth/login/verify', { challengeToken: result.recoveryToken, code: generateTotp(seed, Date.now()) }, 401);
      const pending = await login('recover', 202);
      expect(pending.methods).toEqual(['recovery_code']);
      // Advance only the synthetic test's budget window between verifying/recovering and setup attempts.
      const db = (await engine.tenant(primary)).driver;
      await db.query({ text: 'UPDATE nx_auth_rate SET expires_at = clock_timestamp()', params: [] });
      const replacement = await post('auth/mfa/enroll', { recoveryToken: result.recoveryToken }, 200);
      await post('auth/login/verify', { challengeToken: pending.challengeToken, code: generateTotp(seed, Date.now()) }, 401);
      const codes = await post('auth/mfa/confirm', {
        enrollmentId: replacement.enrollmentId, recoveryToken: result.recoveryToken,
        code: generateTotp(seedFromBase32(replacement.secret!), Date.now()),
      }, 200);
      expect(codes.recoveryCodes).toHaveLength(8);
      await post('auth/mfa/enroll', { recoveryToken: result.recoveryToken }, 401);
      const again = await login('recover', 202);
      await post('auth/login/recover', { challengeToken: again.challengeToken, recoveryCode: recoveryCodes[0] }, 401);
    });

    it('rejects expired proof and binds challenges to the password version', async () => {
      const { seed } = await setup('expiry');
      const expired = await login('expiry', 202);
      const db = (await engine.tenant(primary)).driver;
      await db.query({
        text: `UPDATE nx_auth_challenge SET created_at = now() - interval '6 minutes', expires_at = now() - interval '1 minute' WHERE id = $1`,
        params: [expired.challengeToken!.split('.')[2]],
      });
      await post('auth/login/verify', { challengeToken: expired.challengeToken, code: generateTotp(seed, Date.now()) }, 401);
      const check = await login('expiry', 202);
      await app.get(AuthService).provisionPassword(primary, 'expiry', 'synthetic-replaced-password');
      await post('auth/login/verify', { challengeToken: check.challengeToken, code: generateTotp(seed, Date.now()) }, 401);
      const next = await post('auth/login', { tenant: primary, login: 'expiry', password: 'synthetic-replaced-password' }, 202);
      expect(next.challengeToken).toBeDefined();
    });

    it('counts failed factor checks outside the transaction and denies attempts after the budget', async () => {
      const { seed, step } = await setup('rate');
      const challenge = await login('rate', 202);
      const live = new Set([-60_000, -30_000, 0, 30_000, 60_000].map((offset) => generateTotp(seed, Date.now() + offset)));
      let wrong = 0;
      while (live.has(String(wrong).padStart(6, '0'))) wrong++;
      for (let i = 0; i < 3; i++) {
        await post('auth/login/verify', { challengeToken: challenge.challengeToken, code: String(wrong).padStart(6, '0') }, 401);
      }
      await post('auth/login/verify', { challengeToken: challenge.challengeToken, code: nextCode(seed, step) }, 401);
      const db = (await engine.tenant(primary)).driver;
      await db.query({ text: 'UPDATE nx_auth_rate SET expires_at = clock_timestamp()', params: [] });
      await post('auth/login/verify', { challengeToken: challenge.challengeToken, code: nextCode(seed, step) }, 200);
    });

    it('rolls back recovery consumption and revocation if replacement issuance fails', async () => {
      const { seed, step, recoveryCodes } = await setup('rollback');
      const challenge = await login('rollback', 202);
      const { accessToken } = await post('auth/login/verify', { challengeToken: challenge.challengeToken, code: nextCode(seed, step) }, 200);
      const recovery = await login('rollback', 202);
      const db = (await engine.tenant(primary)).driver;
      await db.query({
        text: `CREATE FUNCTION nx_test_refuse_recovery() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN IF NEW.purpose = 'recovery_enroll' THEN RAISE EXCEPTION 'synthetic internal failure'; END IF; RETURN NEW; END $$`,
        params: [],
      });
      await db.query({
        text: 'CREATE TRIGGER nx_test_refuse_recovery BEFORE INSERT ON nx_auth_challenge FOR EACH ROW EXECUTE FUNCTION nx_test_refuse_recovery()',
        params: [],
      });
      const body = { challengeToken: recovery.challengeToken, recoveryCode: recoveryCodes[0] };
      try {
        const failed = await raw('auth/login/recover', body);
        expect(failed.status).toBe(500);
        expect(await failed.json()).toEqual({ error: { type: 'internal', message: 'Authentication unavailable' } });
        expect((await getSelf(accessToken!)).status).toBe(200);
      } finally {
        await db.query({ text: 'DROP TRIGGER nx_test_refuse_recovery ON nx_auth_challenge', params: [] });
        await db.query({ text: 'DROP FUNCTION nx_test_refuse_recovery()', params: [] });
      }
      const result = await post('auth/login/recover', body, 200);
      expect(result.recoveryToken).toBeDefined();
      expect((await getSelf(accessToken!)).status).toBe(401);
    });
  });
}
