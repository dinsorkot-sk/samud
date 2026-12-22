import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { createServer, type Socket } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { AuthInviteWorker } from '../src/engine/auth-invite-worker';
import { AuthService } from '../src/engine/auth.service';
import { sealAuthValue } from '../src/engine/auth-store';
import { generateTotp } from '../src/engine/auth-totp';
import { EngineService } from '../src/engine/engine.service';
import { SmtpMailService } from '../src/engine/smtp-mail.service';


// Test transport policy only: the real Nodemailer client still speaks SMTP to the loopback fixture.
vi.mock('nodemailer', async (importOriginal) => {
  const real = await importOriginal<typeof import('nodemailer')>();
  return {
    ...real,
    createTransport(options: { host?: string; port?: number; secure?: boolean; auth?: unknown }) {
      if (options.host !== '127.0.0.1' || options.port !== Number(process.env.SAMUD_SMTP_PORT) || options.auth || options.secure) {
        throw new Error('Refused SMTP transport outside the loopback fixture');
      }
      return real.createTransport({ ...options, auth: undefined, requireTLS: false, ignoreTLS: true });
    },
  };
});

const password = 'synthetic-invite-admin-password';
const userPassword = 'synthetic-invite-member-password';

async function smtpMock() {
  const messages: string[] = [];
  const sockets = new Set<Socket>();
  let reject = false;
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => sockets.delete(socket));
    socket.setEncoding('utf8');
    socket.write('220 localhost synthetic SMTP\r\n');
    let buffer = '', data = '', reading = false;
    socket.on('data', (piece: string) => {
      buffer += piece;
      for (;;) {
        const next = buffer.indexOf('\r\n');
        if (next < 0) break;
        const line = buffer.slice(0, next);
        buffer = buffer.slice(next + 2);
        if (reading) {
          if (line !== '.') { data += line + '\r\n'; continue; }
          reading = false;
          messages.push(data);
          data = '';
          socket.write('250 queued\r\n');
        } else if (/^(EHLO|HELO|MAIL FROM)/i.test(line)) socket.write('250 localhost\r\n');
        else if (/^RCPT TO/i.test(line)) socket.write(reject ? '451 synthetic retry\r\n' : '250 accepted\r\n');
        else if (line === 'DATA') { reading = true; socket.write('354 end with dot\r\n'); }
        else if (line === 'QUIT') socket.end('221 bye\r\n');
        else socket.write('250 OK\r\n');
      }
    });
  });
  await new Promise<void>((resolve, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('SMTP fixture did not bind');
  return {
    port: addr.port, messages, reject: (value: boolean) => { reject = value; },
    close: () => new Promise<void>((resolve, fail) => {
      for (const socket of sockets) socket.destroy();
      server.close((error) => error ? fail(error) : resolve());
    }),
  };
}

type Body = { id?: string; status?: string; accessToken?: string; expiresAt?: string; ok?: boolean };

export function authInvitationsSuite(pgUrl?: string) {
  describe('protected invitations with loopback-only SMTP', () => {
    const primary = 'invite_primary';
    const secondary = 'invite_secondary';
    let app: INestApplication;
    let base: string;
    let smtp: Awaited<ReturnType<typeof smtpMock>>;
    let engine: EngineService;
    let admin: string, secondaryAdmin: string, member: string, delegate: string;
    let companyId: number, outsideCompanyId: number, delegateId: number, stepUpId: number;
    const req = async (path: string, input: unknown, bearer?: string) => {
      const response = await fetch(base + '/api/auth/' + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(bearer ? { authorization: 'Bearer ' + bearer } : {}) },
        body: JSON.stringify(input),
      });
      return { status: response.status, body: await response.json() as Body, cache: response.headers.get('cache-control') };
    };
    const login = (tenant: string, name: string, secret = password) => req('login', { tenant, login: name, password: secret });
    const create = (email: string, bearer = admin, extra: Record<string, unknown> = {}) =>
      req('invitations', { email, companyId, role: 'internal', password, ...extra }, bearer);
    const accept = (invitationToken: string) => req('invitations/accept', { invitationToken, name: 'Invited user', password: userPassword });
    const tick = () => app.get(AuthInviteWorker).tick();
    const db = async () => (await engine.tenant(primary)).driver;
    const getToken = (origin = 'https://invite.example.test') => {
      const mail = smtp.messages.at(-1)?.replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
      const candidate = mail?.match(/href="([^"]+)"/)?.[1];
      if (!candidate) throw new Error('Synthetic SMTP did not receive an invitation link');
      const link = new URL(candidate);
      expect(link.origin).toBe(origin);
      expect(link.pathname).toBe('/auth/invitations/accept');
      expect(link.search).toBe('');
      const token = new URLSearchParams(link.hash.slice(1)).get('token');
      if (!token) throw new Error('Synthetic invitation fragment missing');
      return token;
    };

    beforeAll(async () => {
      smtp = await smtpMock();
      vi.stubEnv('NODE_ENV', 'test');
      vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
      vi.stubEnv('SAMUD_TENANTS', primary + ',' + secondary);
      vi.stubEnv('SAMUD_DB', pgUrl ? 'postgres' : 'pglite');
      if (pgUrl) vi.stubEnv('SAMUD_PG_URL', pgUrl);
      vi.stubEnv('SAMUD_DEV_AUTH', '0');
      vi.stubEnv('SAMUD_MODULES', 'base');
      vi.stubEnv('SAMUD_AUTH_KEYRING', JSON.stringify({ active: 'fixture', keys: { fixture: Buffer.alloc(32, 11).toString('base64url') } }));
      vi.stubEnv('SAMUD_AUTH_INVITE_ORIGINS', JSON.stringify({ [primary]: 'https://invite.example.test', [secondary]: 'https://other.example.test' }));
      vi.stubEnv('SAMUD_AUTH_INVITE_WORKER', '0');
      vi.stubEnv('SAMUD_SMTP_TENANT', primary);
      vi.stubEnv('SAMUD_SMTP_HOST', '127.0.0.1');
      vi.stubEnv('SAMUD_SMTP_PORT', String(smtp.port));
      vi.stubEnv('SAMUD_SMTP_FROM', 'sender@example.test');
      vi.stubEnv('SAMUD_SMTP_USER', undefined);
      vi.stubEnv('SAMUD_SMTP_PASSWORD', undefined);
      app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
      await app.listen(0, '127.0.0.1');
      base = await app.getUrl();
      engine = app.get(EngineService);
      const auth = app.get(AuthService);
      for (const tenant of [primary, secondary]) await auth.provisionPassword(tenant, 'admin', password);
      const su = (await engine.tenant(primary)).env({ uid: 1 });
      [companyId] = (await su.model('res.company').search([])).ids;
      [outsideCompanyId] = (await su.model('res.company').create({ name: 'Outside scope' })).ids;
      for (const [name, role] of [['member', 'base.group_user'], ['delegate', 'base.group_system'], ['stepup', 'base.group_system']]) {
        const [groupId] = (await su.model('res.groups').search([['code', '=', role]])).ids;
        const [id] = (await su.model('res.users').create({ login: name, name, company_id: companyId, company_ids: [companyId], group_ids: [groupId] })).ids;
        if (name === 'delegate') delegateId = id!;
        if (name === 'stepup') stepUpId = id!;
        await auth.provisionPassword(primary, name, password);
      }
      admin = (await login(primary, 'admin')).body.accessToken!;
      secondaryAdmin = (await login(secondary, 'admin')).body.accessToken!;
      member = (await login(primary, 'member')).body.accessToken!;
      delegate = (await login(primary, 'delegate')).body.accessToken!;
      expect([admin, secondaryAdmin, member, delegate].every(Boolean)).toBe(true);
    }, 120_000);

    beforeEach(async () => {
      const driver = await db();
      await driver.query({ text: 'UPDATE nx_auth_rate SET expires_at = clock_timestamp()', params: [] });
    });

    afterAll(async () => {
      try { await app?.close(); } finally { await smtp?.close(); vi.unstubAllEnvs(); }
    });

    it('checks admin/password/scope, queues encrypted mail and accepts once on the correct tenant', async () => {
      expect((await create('member-denied@example.test', member)).status).toBe(403);
      expect((await create('wrong-password@example.test', admin, { password: 'synthetic-incorrect' })).status).toBe(401);
      expect((await create('outside@example.test', admin, { companyId: outsideCompanyId })).status).toBe(403);
      expect((await create('administrator@example.test', admin, { role: 'settings' })).status).toBe(400);
      const queued = await create('Welcome@Example.Test');
      expect(queued.status).toBe(202);
      expect(queued.cache).toBe('no-store');
      expect(Object.keys(queued.body).sort()).toEqual(['expiresAt', 'id', 'status']);
      const driver = await db();
      expect(await driver.query({
        text: 'SELECT octet_length(payload_envelope) > 40 AS sealed, sent_at IS NULL AS pending FROM nx_auth_outbox WHERE invitation_id = $1', params: [queued.body.id],
      })).toEqual([{ sealed: true, pending: true }]);
      expect((await login(primary, 'welcome@example.test', userPassword)).status).toBe(401);
      await tick();
      const token = getToken();
      expect(await driver.query({
        text: 'SELECT payload_envelope IS NULL AS scrubbed, sent_at IS NOT NULL AS sent FROM nx_auth_outbox WHERE invitation_id = $1', params: [queued.body.id],
      })).toEqual([{ scrubbed: true, sent: true }]);
      expect((await req('invitations/' + queued.body.id + '/revoke', { password }, secondaryAdmin)).status).toBe(404);
      const accepted = await Promise.all([accept(token), accept(token)]);
      expect(accepted.map(({ status }) => status).sort()).toEqual([200, 401]);
      expect((await login(secondary, 'welcome@example.test', userPassword)).status).toBe(401);
      expect((await login(primary, 'welcome@example.test', userPassword)).status).toBe(200);
    });

    it('keeps invitation email length within the login contract, including previously queued invitations', async () => {
      const atLimit = 'a'.repeat(60) + '@' + 'b'.repeat(54) + '.test';
      const overLimit = 'a' + atLimit;
      expect([atLimit.length, overLimit.length]).toEqual([120, 121]);
      expect((await create(overLimit)).status).toBe(400);
      expect((await create(atLimit)).status).toBe(202);
      await tick();
      expect((await accept(getToken())).status).toBe(200);
      expect((await login(primary, atLimit, userPassword)).status).toBe(200);

      // Simulate a pending invitation stored before the email limit was aligned.
      const legacy = await create('legacy-length@example.test');
      expect(legacy.status).toBe(202);
      await tick();
      const token = getToken();
      const driver = await db();
      await driver.query({
        text: 'UPDATE nx_auth_invitation SET email = $1 WHERE id = $2', params: [overLimit, legacy.body.id],
      });
      expect((await accept(token)).status).toBe(401);
      expect(await driver.query({
        text: 'SELECT consumed_at IS NULL AS pending FROM nx_auth_invitation WHERE id = $1', params: [legacy.body.id],
      })).toEqual([{ pending: true }]);
      const su = (await engine.tenant(primary)).env({ uid: 1 });
      expect(await su.model('res.users').searchCount([['login', '=', overLimit]])).toBe(0);
    });

    it('leaves invitation mail untouched until a worker with matching SMTP handles the tenant', async () => {
      const tenant = await engine.tenant(secondary);
      const [company] = (await tenant.env({ uid: 1 }).model('res.company').search([])).ids;
      const messageCount = smtp.messages.length;
      try {
        vi.stubEnv('SAMUD_SMTP_TENANT', secondary);
        const queued = await create('secondary-worker@example.test', secondaryAdmin, { companyId: company });
        expect(queued.status).toBe(202);
        const outbox = () => tenant.driver.query<{ attempts: number; payload: string | null; leased: boolean; sent: boolean; canceled: boolean }>({
          text: `SELECT attempts, encode(payload_envelope, 'hex') AS payload, lease_id IS NOT NULL AS leased,
            sent_at IS NOT NULL AS sent, canceled_at IS NOT NULL AS canceled FROM nx_auth_outbox WHERE invitation_id = $1`,
          params: [queued.body.id],
        });
        const before = await outbox();
        expect(before).toEqual([{ attempts: 0, payload: expect.any(String), leased: false, sent: false, canceled: false }]);

        vi.stubEnv('SAMUD_SMTP_TENANT', primary);
        await tick();
        expect(await outbox()).toEqual(before);
        expect(smtp.messages).toHaveLength(messageCount);

        vi.stubEnv('SAMUD_SMTP_TENANT', secondary);
        const matchingWorker = new AuthInviteWorker(engine, app.get(SmtpMailService));
        await matchingWorker.tick();
        expect(await outbox()).toEqual([{ attempts: 1, payload: null, leased: false, sent: true, canceled: false }]);
        expect(smtp.messages).toHaveLength(messageCount + 1);
        expect(getToken('https://other.example.test')).toMatch(/^nxi1\.invite_secondary\./);
      } finally {
        vi.stubEnv('SAMUD_SMTP_TENANT', primary);
      }
    });

    it('resends with a replacement link, revokes, and cancels expired delivery', async () => {
      const first = await create('replace@example.test');
      expect(first.status).toBe(202);
      await tick();
      const old = getToken();
      const resend = await req('invitations/' + first.body.id + '/resend', { password }, admin);
      expect(resend.status).toBe(202);
      expect(resend.body.id).not.toBe(first.body.id);
      expect((await accept(old)).status).toBe(401);
      await tick();
      const replacement = getToken();
      expect(replacement).not.toBe(old);
      expect((await req('invitations/' + resend.body.id + '/revoke', { password }, admin)).status).toBe(200);
      expect((await accept(replacement)).status).toBe(401);

      const expires = await create('expired@example.test');
      expect(expires.status).toBe(202);
      await tick();
      const expiredToken = getToken();
      const driver = await db();
      await driver.query({
        text: "UPDATE nx_auth_invitation SET created_at = now() - interval '2 days', expires_at = now() - interval '1 day' WHERE id = $1",
        params: [expires.body.id],
      });
      expect((await accept(expiredToken)).status).toBe(401);
      const pending = await create('pending-expired@example.test');
      expect(pending.status).toBe(202);
      await driver.query({
        text: "UPDATE nx_auth_invitation SET created_at = now() - interval '2 days', expires_at = now() - interval '1 day' WHERE id = $1",
        params: [pending.body.id],
      });
      const delivered = smtp.messages.length;
      await tick();
      expect(smtp.messages.length).toBe(delivered);
      expect(await driver.query({
        text: 'SELECT payload_envelope IS NULL AS scrubbed FROM nx_auth_outbox WHERE invitation_id = $1', params: [pending.body.id],
      })).toEqual([{ scrubbed: true }]);
    });

    it('checks current privileges and never attaches a token to an existing account', async () => {
      const active = await create('lost-scope@example.test', delegate);
      expect(active.status).toBe(202);
      await tick();
      const token = getToken();
      const su = (await engine.tenant(primary)).env({ uid: 1 });
      const [normalGroup] = (await su.model('res.groups').search([['code', '=', 'base.group_user']])).ids;
      await su.model('res.users').browse(delegateId).write({ group_ids: [normalGroup] });
      expect((await accept(token)).status).toBe(403);
      await su.model('res.users').create({
        login: 'Existing@Example.Test', name: 'Existing', company_id: companyId, company_ids: [companyId], group_ids: [normalGroup],
      });
      expect((await create('existing@example.test')).status).toBe(409);
    });

    it('rolls back account creation and token consumption if saving the password fails', async () => {
      const queued = await create('rollback@example.test');
      expect(queued.status).toBe(202);
      await tick();
      const token = getToken();
      const driver = await db();
      await driver.query({
        text: "CREATE FUNCTION nx_test_refuse_invite_password() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic credential failure'; END $$",
        params: [],
      });
      await driver.query({
        text: 'CREATE TRIGGER nx_test_refuse_invite_password BEFORE INSERT ON nx_auth_password FOR EACH ROW EXECUTE FUNCTION nx_test_refuse_invite_password()',
        params: [],
      });
      try {
        const result = await accept(token);
        expect(result.status).toBe(500);
        expect(result.body).toEqual({ error: { type: 'internal', message: 'Authentication unavailable' } });
        expect(await driver.query({ text: 'SELECT id FROM res_users WHERE login = $1', params: ['rollback@example.test'] })).toEqual([]);
        expect(await driver.query({
          text: 'SELECT consumed_at IS NULL AS unused FROM nx_auth_invitation WHERE id = $1', params: [queued.body.id],
        })).toEqual([{ unused: true }]);
      } finally {
        await driver.query({ text: 'DROP TRIGGER nx_test_refuse_invite_password ON nx_auth_password', params: [] });
        await driver.query({ text: 'DROP FUNCTION nx_test_refuse_invite_password()', params: [] });
      }
      expect((await accept(token)).status).toBe(200);
    });

    it('limits SMTP retries and scrubs canceled payloads', async () => {
      const queued = await create('retry@example.test');
      const canceled = await create('canceled@example.test');
      expect([queued.status, canceled.status]).toEqual([202, 202]);
      expect((await req('invitations/' + canceled.body.id + '/revoke', { password }, admin)).status).toBe(200);
      const count = smtp.messages.length;
      const driver = await db();
      const mail = (id: string) => driver.query({
        text: 'SELECT attempts, payload_envelope IS NULL AS scrubbed, canceled_at IS NOT NULL AS canceled FROM nx_auth_outbox WHERE invitation_id = $1',
        params: [id],
      });
      smtp.reject(true);
      try {
        for (const attempt of [1, 2, 3]) {
          await tick();
          expect(await mail(queued.body.id!)).toEqual([{ attempts: attempt, scrubbed: attempt === 3, canceled: attempt === 3 }]);
          await driver.query({
            text: 'UPDATE nx_auth_outbox SET next_attempt_at = clock_timestamp() WHERE invitation_id = $1', params: [queued.body.id],
          });
        }
        expect(await mail(canceled.body.id!)).toEqual([{ attempts: 0, scrubbed: true, canceled: true }]);
        expect(smtp.messages.length).toBe(count);
      } finally { smtp.reject(false); }
    });

    it('requires an unused TOTP step for a Settings admin with MFA enabled', async () => {
      const { body } = await login(primary, 'stepup');
      const driver = await db();
      const authKey = { id: 'fixture', secret: Buffer.alloc(32, 11) };
      const seed = Buffer.alloc(20, 41);
      const generation = randomUUID();
      // Set the synthetic second-factor state directly to isolate the invitation step-up contract.
      await driver.query({
        text: "INSERT INTO nx_auth_mfa(user_id, generation, state, seal_key_id, seed_envelope) VALUES ($1, $2, 'enabled', $3, $4)",
        params: [stepUpId, generation, authKey.id, sealAuthValue(authKey, primary, 'totp-seed', stepUpId + ':' + generation, seed)],
      });
      expect((await create('step-up-required@example.test', body.accessToken)).status).toBe(401);
      const code = generateTotp(seed, Date.now());
      expect((await create('step-up-confirmed@example.test', body.accessToken, { code })).status).toBe(202);
      expect((await create('step-up-reused@example.test', body.accessToken, { code })).status).toBe(401);
    });
  });
}
