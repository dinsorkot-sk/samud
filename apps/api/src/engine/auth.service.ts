import { createHash, randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { AccessError, SUPERUSER_ID, userSecurity, ValidationError, type Env, type SqlDriver, type TenantHandle } from '@samud/engine';
import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { EngineService } from './engine.service';
import { advanceTotpStep, authDigest, ensureAuthStore, generateAuthSecret, openAuthValue, sealAuthValue, type AuthKey } from './auth-store';
import { loadAuthKeyRing, loadInviteOrigins, type AuthKeyRing } from './auth-config';
import { cancelInvitationMail, queueInvitation } from './auth-invite-mail';
import { MAX_LOGIN_LENGTH } from './auth-requests';
import { inviteSmtpConfigured } from './smtp-mail.service';
import { reserveAuthAttempt, type AuthRateSubject } from './auth-rate';
import { encodeTotpSeed, generateTotpSeed, matchTotpStep } from './auth-totp';

const PASSWORD_BYTES = 64;
const PASSWORD_MIN_LENGTH = 12;
const PASSWORD_MAX_LENGTH = 1024;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const API_KEY_MAX_TTL_MS = 365 * 24 * 60 * 60 * 1000;
const SCRYPT_OPTIONS = { N: 16_384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const DUMMY_SALT = Buffer.from('7d3bce1d9bd4ab57ed3128a64676e570', 'hex');

export interface AuthenticatedToken {
  tenant: string;
  uid: number;
  tokenId: number;
  tokenHash: string;
  kind: 'session' | 'api_key';
}

export interface IssuedToken {
  id: number;
  name: string;
  token: string;
  expiresAt: string;
}

interface TokenRow {
  id: number;
  user_id: number;
  kind: 'session' | 'api_key';
  name: string;
  expires_at: string;
  revoked_at: string | null;
}

type PasswordRow = { salt: string; password_hash: string };
type PasswordProof = { salt: string; passwordHash: string };
type ChallengePurpose = 'login' | 'recovery_enroll';
type ChallengeRow = {
  id: string; user_id: number; generation: string; digest_key_id: string;
  token_digest: Uint8Array; password_binding: Uint8Array; expires_at: string | Date;
};
type MfaRow = { generation: string; state: 'enabled' | 'recovery_pending'; seal_key_id: string | null; seed_envelope: Uint8Array | null };
type ChallengeContext = { tx: SqlDriver; tenant: string; row: ChallengeRow; mfa: MfaRow; credential: PasswordRow };
type EnrollmentContext = { tx: SqlDriver; tenant: string; uid: number; proofRef: string; recovery?: ChallengeRow };
type IssuedChallenge = { status: 'mfa_required'; challengeToken: string; expiresAt: string; methods: string[] };
export type EnrollmentProof = { token: AuthenticatedToken; password: string } | { recoveryToken: string };

const invalidMfa = () => new UnauthorizedException('Invalid or expired authentication proof');
const subject = (uid: number, id: string) => uid + ':' + id;
const matchesDigest = (a: Uint8Array, b: Uint8Array) => a.byteLength === b.byteLength && timingSafeEqual(a, b);

const INVITE_ROLES = { internal: 'base.group_user', portal: 'base.group_portal' } as const;
type InviteRole = keyof typeof INVITE_ROLES;
type InviteProof = { password: string; code?: string };
type InviteDefaults = { companyId: number; groupId: number; role: InviteRole };
type InvitationRow = { id: string; inviter_id: number; email: string; defaults: InviteDefaults; digest_key_id: string; token_digest: Uint8Array };
const invalidInvite = () => new UnauthorizedException('Invalid or expired invitation');

@Injectable()
export class AuthService {
  private readonly loginAttempts = new Map<string, { startedAt: number; count: number }>();
  private readonly maxConcurrentHashes = 4;
  private activeHashes = 0;
  private readonly mfaKeys = loadAuthKeyRing();
  private readonly inviteOrigins = loadInviteOrigins();

  constructor(@Inject(EngineService) private readonly engine: EngineService) {}

  async issueSession(tenant: string, uid: number, name = 'Signup session'): Promise<IssuedToken> {
    const handle = await this.engine.tenant(tenant);
    await ensureAuthStore(handle.driver);
    return handle.driver.transaction((tx) => this.insertToken(tx, tenant, uid, 'session', name, SESSION_TTL_MS));
  }

  async provisionPassword(tenant: string, login: string, password: string): Promise<void> {
    this.validatePassword(password);
    const handle = await this.engine.tenant(tenant);
    const uid = await this.findActiveUser(handle, login);
    if (uid === null) throw new AccessError('User was not found or is inactive');
    await this.storePassword(handle, uid, password);
  }

  /** A signed-in user replaces their own password. Every session and API key of the user is revoked. */
  async changePassword(token: AuthenticatedToken, currentPassword: string, newPassword: string, clientKey: string): Promise<void> {
    if (token.kind !== 'session') throw new UnauthorizedException('A login session is required');
    const accountKey = 'password:' + token.tenant + ':' + token.uid;
    this.checkLoginRate('ip:' + clientKey, 30);
    this.checkLoginRate(accountKey, 5);
    this.checkPasswordPolicy(newPassword);
    const handle = await this.engine.tenant(token.tenant);
    const credential = await this.verifyPassword(handle, token.uid, currentPassword);
    // 403, not 401: a mistyped current password must not end the caller's session in the client
    if (!credential) throw new AccessError('Current password is incorrect');
    await this.storePassword(handle, token.uid, newPassword, credential, token);
    this.clearLoginAttempts(accountKey);
  }

  /**
   * A Settings administrator sets the initial password of another user, or resets it.
   * Every session and API key of the target user is revoked.
   */
  async setUserPassword(
    token: AuthenticatedToken,
    adminPassword: string,
    targetUid: number,
    newPassword: string,
    clientKey: string,
  ): Promise<void> {
    if (token.kind !== 'session') throw new UnauthorizedException('A login session is required');
    const accountKey = 'password:' + token.tenant + ':' + token.uid;
    this.checkLoginRate('ip:' + clientKey, 30);
    this.checkLoginRate(accountKey, 5);
    const env = await this.engine.env(token.tenant, token.uid);
    if (!(await userSecurity(env as Parameters<typeof userSecurity>[0])).groups.has('base.group_system')) {
      throw new AccessError('Only Settings administrators can set user passwords');
    }
    if (targetUid === token.uid) throw new AccessError('Change your own password with your current password');
    this.checkPasswordPolicy(newPassword);
    const handle = await this.engine.tenant(token.tenant);
    // re-authenticate: a stolen admin session alone must not take over other accounts
    if (!(await this.verifyPassword(handle, token.uid, adminPassword))) throw new AccessError('Current password is incorrect');
    this.clearLoginAttempts(accountKey);
    if (targetUid <= SUPERUSER_ID) throw new NotFoundException('User was not found or is inactive');
    const [user] = await handle.driver.query<{ active: boolean }>({ text: 'SELECT active FROM res_users WHERE id = $1', params: [targetUid] });
    if (!user?.active) throw new NotFoundException('User was not found or is inactive');
    await this.storePassword(handle, targetUid, newPassword);
  }

  private async storePassword(
    handle: TenantHandle,
    uid: number,
    password: string,
    expectedCredential?: PasswordProof,
    expectedSession?: AuthenticatedToken,
  ): Promise<void> {
    const salt = randomBytes(16);
    const hash = await this.hashPassword(password, salt);
    await ensureAuthStore(handle.driver);
    await handle.driver.transaction(async (tx) => {
      const [user] = await tx.query<{ active: boolean }>({ text: 'SELECT active FROM res_users WHERE id = $1 FOR UPDATE', params: [uid] });
      if (!user?.active) throw new AccessError('User was not found or is inactive');
      if (expectedCredential) {
        const [current] = await tx.query<{ salt: string; password_hash: string }>({
          text: 'SELECT salt, password_hash FROM nx_auth_password WHERE user_id = $1',
          params: [uid],
        });
        if (!current || current.salt !== expectedCredential.salt || current.password_hash !== expectedCredential.passwordHash) {
          throw new UnauthorizedException('Credentials changed. Sign in again.');
        }
      }
      if (expectedSession) await this.requireLiveSession(tx, expectedSession);
      await tx.query({
        text: 'INSERT INTO nx_auth_password (user_id, salt, password_hash, updated_at) VALUES ($1, $2, $3, now()) ON CONFLICT (user_id) DO UPDATE SET salt = EXCLUDED.salt, password_hash = EXCLUDED.password_hash, updated_at = now()',
        params: [uid, salt.toString('hex'), hash.toString('hex')],
      });
      await tx.query({ text: 'DELETE FROM nx_auth_token WHERE user_id = $1', params: [uid] });
      await this.invalidateMfaProofs(tx, uid);
    });
  }

  async login(tenant: string, login: string, password: string, clientKey: string): Promise<IssuedToken | IssuedChallenge> {
    const accountKey = 'login:' + tenant + ':' + login.toLowerCase();
    this.checkLoginRate('ip:' + clientKey, 30);
    this.checkLoginRate(accountKey, 5);
    if (!this.engine.hasTenant(tenant)) {
      await this.hashPassword(password, DUMMY_SALT);
      throw new UnauthorizedException('Invalid login or password');
    }
    const db = await this.engine.tenant(tenant);
    await ensureAuthStore(db.driver);
    if (this.mfaKeys) await this.reserveMfa(db, clientKey, [{ scope: 'rate-account', id: 'password:' + login.toLowerCase() }]);
    const uid = await this.findActiveUser(db, login);
    if (uid === null) {
      await this.hashPassword(password, DUMMY_SALT);
      throw new UnauthorizedException('Invalid login or password');
    }
    const proof = await this.verifyPassword(db, uid, password);
    if (!proof) throw new UnauthorizedException('Invalid login or password');
    const result = await db.driver.transaction(async (tx) => {
      const current = await this.lockUser(tx, uid);
      this.requireCredential(current, proof);
      const mfa = await this.readMfa(tx, uid);
      if (mfa) return {
        ...await this.issueChallenge(tx, tenant, uid, current, mfa.generation, 'login'),
        status: 'mfa_required' as const,
        methods: mfa.state === 'enabled' ? ['totp', 'recovery_code'] : ['recovery_code'],
      };
      return this.insertToken(tx, tenant, uid, 'session', 'Login session', SESSION_TTL_MS);
    });
    this.clearLoginAttempts(accountKey);
    return result;
  }

  async verifyChallenge(challengeToken: string, code: string, clientKey: string): Promise<IssuedToken> {
    return this.withChallenge(challengeToken, 'login', clientKey, async ({ tx, tenant, row, mfa }) => {
      if (mfa.state !== 'enabled' || !mfa.seal_key_id || !mfa.seed_envelope) throw invalidMfa();
      const seed = openAuthValue(this.key(mfa.seal_key_id), tenant, 'totp-seed', subject(row.user_id, mfa.generation), mfa.seed_envelope);
      const step = matchTotpStep(seed, code, await this.dbTime(tx));
      if (step === null || !await advanceTotpStep(tx, row.user_id, mfa.generation, step)) throw invalidMfa();
      await this.consumeChallenge(tx, row.id);
      return this.insertToken(tx, tenant, row.user_id, 'session', 'Login session', SESSION_TTL_MS);
    });
  }

  async recover(challengeToken: string, recoveryCode: string, clientKey: string): Promise<{ recoveryToken: string; expiresAt: string }> {
    return this.withChallenge(challengeToken, 'login', clientKey, async ({ tx, tenant, row, mfa, credential }) => {
      const uid = row.user_id;
      const [pending] = await tx.query({
        text: `SELECT id FROM nx_auth_challenge WHERE user_id = $1 AND purpose = 'recovery_enroll'
          AND generation = $2 AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > clock_timestamp() LIMIT 1`,
        params: [uid, mfa.generation],
      });
      if (pending) throw invalidMfa();
      const keys = await tx.query<{ digest_key_id: string }>({
        text: 'SELECT DISTINCT digest_key_id FROM nx_auth_recovery_code WHERE user_id = $1 AND generation = $2 AND consumed_at IS NULL',
        params: [uid, mfa.generation],
      });
      let accepted = false;
      for (const { digest_key_id: id } of keys) {
        const key = this.keyRing().get(id);
        if (!key) continue;
        const [used] = await tx.query({
          text: `UPDATE nx_auth_recovery_code SET consumed_at = clock_timestamp()
            WHERE user_id = $1 AND generation = $2 AND digest_key_id = $3 AND code_digest = $4 AND consumed_at IS NULL RETURNING user_id`,
          params: [uid, mfa.generation, id, authDigest(key, tenant, 'recovery-code', recoveryCode)],
        });
        if (used) { accepted = true; break; }
      }
      if (!accepted) throw invalidMfa();
      await this.consumeChallenge(tx, row.id);
      await tx.query({
        text: `UPDATE nx_auth_mfa SET state = 'recovery_pending', seal_key_id = NULL, seed_envelope = NULL,
          last_totp_step = NULL, updated_at = clock_timestamp() WHERE user_id = $1`, params: [uid],
      });
      await this.invalidateMfaProofs(tx, uid);
      await this.revokeSessions(tx, uid);
      const issued = await this.issueChallenge(tx, tenant, uid, credential, mfa.generation, 'recovery_enroll');
      return { recoveryToken: issued.challengeToken, expiresAt: issued.expiresAt };
    });
  }

  async enrollMfa(proof: EnrollmentProof, clientKey: string): Promise<{ enrollmentId: string; secret: string; expiresAt: string }> {
    return this.withEnrollmentProof(proof, clientKey, async ({ tx, tenant, uid, proofRef, recovery }) => {
      const key = this.keyRing().active;
      const enrollmentId = randomUUID();
      const seed = generateTotpSeed();
      const envelope = sealAuthValue(key, tenant, 'totp-enrollment', subject(uid, enrollmentId), seed);
      const [row] = await tx.query<{ expires_at: Date | string }>({
        text: `INSERT INTO nx_auth_mfa_enrollment (user_id, id, seal_key_id, seed_envelope, proof_ref, expires_at)
          VALUES ($1, $2, $3, $4, $5, LEAST(clock_timestamp() + interval '5 minutes', $6::timestamptz))
          ON CONFLICT (user_id) DO UPDATE SET id = EXCLUDED.id, seal_key_id = EXCLUDED.seal_key_id,
            seed_envelope = EXCLUDED.seed_envelope, proof_ref = EXCLUDED.proof_ref,
            created_at = clock_timestamp(), expires_at = EXCLUDED.expires_at
          RETURNING expires_at`,
        params: [uid, enrollmentId, key.id, envelope, proofRef, recovery?.expires_at ?? null],
      });
      return { enrollmentId, secret: encodeTotpSeed(seed), expiresAt: new Date(row!.expires_at).toISOString() };
    });
  }

  async confirmMfa(proof: EnrollmentProof, enrollmentId: string, code: string, clientKey: string): Promise<{ recoveryCodes: string[] }> {
    return this.withEnrollmentProof(proof, clientKey, async ({ tx, tenant, uid, proofRef, recovery }) => {
      const [enrollment] = await tx.query<{ seal_key_id: string; seed_envelope: Uint8Array }>({
        text: `DELETE FROM nx_auth_mfa_enrollment WHERE user_id = $1 AND id = $2 AND proof_ref = $3
          AND expires_at > clock_timestamp() RETURNING seal_key_id, seed_envelope`,
        params: [uid, enrollmentId, proofRef],
      });
      if (!enrollment) throw invalidMfa();
      const seed = openAuthValue(this.key(enrollment.seal_key_id), tenant, 'totp-enrollment', subject(uid, enrollmentId), enrollment.seed_envelope);
      const step = matchTotpStep(seed, code, await this.dbTime(tx));
      if (step === null) throw invalidMfa();
      if (recovery) await this.consumeChallenge(tx, recovery.id);
      const key = this.keyRing().active;
      const generation = randomUUID();
      const envelope = sealAuthValue(key, tenant, 'totp-seed', subject(uid, generation), seed);
      await tx.query({
        text: `INSERT INTO nx_auth_mfa (user_id, generation, state, seal_key_id, seed_envelope, last_totp_step)
          VALUES ($1, $2, 'enabled', $3, $4, $5)
          ON CONFLICT (user_id) DO UPDATE SET generation = EXCLUDED.generation, state = EXCLUDED.state,
            seal_key_id = EXCLUDED.seal_key_id, seed_envelope = EXCLUDED.seed_envelope,
            last_totp_step = EXCLUDED.last_totp_step, updated_at = clock_timestamp()`,
        params: [uid, generation, key.id, envelope, step],
      });
      await tx.query({ text: 'DELETE FROM nx_auth_recovery_code WHERE user_id = $1', params: [uid] });
      const recoveryCodes = Array.from({ length: 8 }, generateAuthSecret);
      for (const secret of recoveryCodes) {
        await tx.query({
          text: 'INSERT INTO nx_auth_recovery_code (user_id, generation, digest_key_id, code_digest) VALUES ($1, $2, $3, $4)',
          params: [uid, generation, key.id, authDigest(key, tenant, 'recovery-code', secret)],
        });
      }
      await this.invalidateMfaProofs(tx, uid);
      await this.revokeSessions(tx, uid);
      return { recoveryCodes };
    });
  }

  async createInvitation(token: AuthenticatedToken, input: InviteProof & { email: string; companyId: number; role: InviteRole }, clientKey: string) {
    this.requireInviteDelivery(token.tenant);
    return this.withInviteAdmin(token, input, clientKey, async (tx, db) => {
      const defaults = await this.inviteDefaults(tx, db, token.uid, input.companyId, input.role);
      await this.requireUnusedLogin(tx, input.email);
      return this.insertInvitation(tx, token.tenant, token.uid, input.email, defaults);
    });
  }

  async resendInvitation(token: AuthenticatedToken, id: string, proof: InviteProof, clientKey: string) {
    this.requireInviteDelivery(token.tenant);
    return this.withInviteAdmin(token, proof, clientKey, async (tx, db) => {
      const previous = await this.managedInvitation(tx, token.uid, id);
      await this.checkInviteDefaults(tx, db, previous);
      await this.requireUnusedLogin(tx, previous.email);
      await this.revokeInvitationRecord(tx, id);
      return this.insertInvitation(tx, token.tenant, token.uid, previous.email, previous.defaults);
    });
  }

  async revokeInvitation(token: AuthenticatedToken, id: string, proof: InviteProof, clientKey: string) {
    return this.withInviteAdmin(token, proof, clientKey, async (tx) => {
      await this.managedInvitation(tx, token.uid, id);
      await this.revokeInvitationRecord(tx, id);
      return { id, status: 'revoked' };
    });
  }

  async acceptInvitation(input: { invitationToken: string; name: string; password: string }, clientKey: string) {
    const { invitationToken } = input;
    const parts = /^nxi1\.([a-z0-9][a-z0-9_-]{0,62})\.([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\.[A-Za-z0-9_-]{43}$/.exec(invitationToken);
    if (!parts || parts[0] !== invitationToken || !this.engine.hasTenant(parts[1])) throw invalidInvite();
    const [, tenant, id] = parts;
    const db = await this.engine.tenant(tenant);
    await ensureAuthStore(db.driver);
    await this.reserveMfa(db, clientKey, []);
    const hint = await this.readInvitation(db.driver, id, true);
    this.checkInvitationDigest(hint, tenant, invitationToken);
    await this.reserveAttempt(db, [{ scope: 'rate-challenge', id }]);
    this.validatePassword(input.password);
    const salt = randomBytes(16);
    const hash = await this.hashPassword(input.password, salt);
    return db.driver.transaction(async (tx) => {
      // Account creation also changes security memberships. Match the ORM's last-admin lock order
      // before taking the inviter row lock, so a concurrent privilege edit cannot interleave.
      await tx.query({
        text: 'LOCK TABLE res_users, res_groups, res_groups_users_rel, res_groups_implied_rel IN SHARE ROW EXCLUSIVE MODE',
        params: [],
      });
      await this.lockUser(tx, hint.inviter_id);
      const invite = await this.readInvitation(tx, id, true);
      this.checkInvitationDigest(invite, tenant, invitationToken);
      if (invite.inviter_id !== hint.inviter_id || invite.email.length > MAX_LOGIN_LENGTH) throw invalidInvite();
      const env = await this.checkInviteDefaults(tx, db, invite);
      await this.requireUnusedLogin(tx, invite.email);
      const [claimed] = await tx.query({
        text: `UPDATE nx_auth_invitation SET consumed_at = clock_timestamp()
          WHERE id = $1 AND expires_at > clock_timestamp() AND revoked_at IS NULL AND consumed_at IS NULL RETURNING id`,
        params: [id],
      });
      if (!claimed) throw invalidInvite();
      const { companyId, groupId } = invite.defaults;
      const account = await env.model('res.users').create({
        login: invite.email, name: input.name, company_id: companyId, company_ids: [companyId], group_ids: [groupId],
      });
      await tx.query({
        text: 'INSERT INTO nx_auth_password (user_id, salt, password_hash) VALUES ($1, $2, $3)',
        params: [account.ids[0], salt.toString('hex'), hash.toString('hex')],
      });
      await cancelInvitationMail(tx, id);
      return { ok: true };
    });
  }

  private requireInviteDelivery(tenant: string): void {
    if (!this.inviteOrigins.has(tenant) || !inviteSmtpConfigured(tenant)) throw new ServiceUnavailableException('Invitation delivery unavailable');
  }

  private async inviteAdmin(db: TenantHandle, uid: number): Promise<{ env: Env; companies: number[] }> {
    const env = db.env({ uid });
    const sec = await userSecurity(env as Parameters<typeof userSecurity>[0]);
    if (!sec.groups.has('base.group_system')) throw new ForbiddenException('Settings administrator access required');
    return { env, companies: sec.allowedCompanyIds };
  }

  private async withInviteAdmin<T>(
    token: AuthenticatedToken, proof: InviteProof, clientKey: string, work: (tx: SqlDriver, db: TenantHandle) => Promise<T>,
  ): Promise<T> {
    if (token.kind !== 'session') throw invalidMfa();
    const db = await this.engine.tenant(token.tenant);
    await ensureAuthStore(db.driver);
    await this.reserveMfa(db, clientKey, [{ scope: 'rate-account', id: 'invite:' + token.uid }]);
    await this.inviteAdmin(db, token.uid);
    const password = await this.verifyPassword(db, token.uid, proof.password);
    if (!password) throw invalidMfa();
    return db.driver.transaction(async (tx) => {
      this.requireCredential(await this.lockUser(tx, token.uid), password);
      await this.requireLiveSession(tx, token);
      await this.inviteAdmin(db, token.uid);
      const mfa = await this.readMfa(tx, token.uid);
      if (mfa) {
        if (mfa.state !== 'enabled' || !mfa.seal_key_id || !mfa.seed_envelope || !proof.code) throw invalidMfa();
        const key = this.key(mfa.seal_key_id);
        const seed = openAuthValue(key, token.tenant, 'totp-seed', subject(token.uid, mfa.generation), mfa.seed_envelope);
        const step = matchTotpStep(seed, proof.code, await this.dbTime(tx));
        if (step === null || !await advanceTotpStep(tx, token.uid, mfa.generation, step)) throw invalidMfa();
      }
      return work(tx, db);
    });
  }

  private async inviteDefaults(tx: SqlDriver, db: TenantHandle, uid: number, companyId: number, role: InviteRole) {
    const { env, companies } = await this.inviteAdmin(db, uid);
    if (!companies.includes(companyId) || !Object.hasOwn(INVITE_ROLES, role)) throw new ForbiddenException('Invitation scope is unavailable');
    const [company] = await tx.query({
      text: 'SELECT id FROM res_company WHERE id = $1 FOR SHARE', params: [companyId],
    });
    const [group] = await tx.query<{ id: number }>({
      text: 'SELECT id FROM res_groups WHERE code = $1 FOR SHARE', params: [INVITE_ROLES[role]],
    });
    if (!company || !group) throw new ForbiddenException('Invitation scope is unavailable');
    const [implied] = await tx.query({
      text: 'SELECT hid FROM res_groups_implied_rel WHERE gid = $1 LIMIT 1', params: [group.id],
    });
    if (implied) throw new ForbiddenException('Invitation role has additional inherited privileges');
    return { env, companyId, groupId: group.id, role };
  }

  private async checkInviteDefaults(tx: SqlDriver, db: TenantHandle, invite: InvitationRow): Promise<Env> {
    const { companyId, role, groupId } = invite.defaults;
    const scope = await this.inviteDefaults(tx, db, invite.inviter_id, companyId, role);
    if (scope.groupId !== groupId) throw new ForbiddenException('Invitation scope is unavailable');
    return scope.env;
  }

  private async requireUnusedLogin(tx: SqlDriver, email: string): Promise<void> {
    const [existing] = await tx.query({ text: 'SELECT id FROM res_users WHERE lower(login) = $1 LIMIT 1', params: [email] });
    if (existing) throw new ConflictException('An account already uses this email');
  }

  private async insertInvitation(tx: SqlDriver, tenant: string, uid: number, email: string, defaults: InviteDefaults) {
    if (email.length > MAX_LOGIN_LENGTH) throw new BadRequestException('Invalid authentication request');
    const key = this.keyRing().active;
    const id = randomUUID();
    const token = ['nxi1', tenant, id, generateAuthSecret()].join('.');
    const [invite] = await tx.query<{ expires_at: string | Date }>({
      text: `INSERT INTO nx_auth_invitation (id, inviter_id, email, defaults, digest_key_id, token_digest, expires_at)
        VALUES ($1, $2, $3, $4::jsonb, $5, $6, clock_timestamp() + interval '24 hours') RETURNING expires_at`,
      params: [id, uid, email, JSON.stringify({ companyId: defaults.companyId, groupId: defaults.groupId, role: defaults.role }),
        key.id, authDigest(key, tenant, 'invitation', token)],
    });
    await queueInvitation(tx, key, tenant, id, token);
    return { id, status: 'queued', expiresAt: new Date(invite!.expires_at).toISOString() };
  }

  private async readInvitation(tx: SqlDriver, id: string, live: boolean): Promise<InvitationRow | undefined> {
    const [row] = await tx.query<InvitationRow>({
      text: `SELECT id, inviter_id, email, defaults, digest_key_id, token_digest FROM nx_auth_invitation
        WHERE id = $1 AND consumed_at IS NULL AND revoked_at IS NULL${live ? ' AND expires_at > clock_timestamp()' : ''}`,
      params: [id],
    });
    return row;
  }

  private checkInvitationDigest(row: InvitationRow | undefined, tenant: string, token: string): asserts row is InvitationRow {
    const key = row && this.keyRing().get(row.digest_key_id);
    if (!row || !key || !matchesDigest(row.token_digest, authDigest(key, tenant, 'invitation', token))) throw invalidInvite();
  }

  private async managedInvitation(tx: SqlDriver, uid: number, id: string): Promise<InvitationRow> {
    const row = await this.readInvitation(tx, id, false);
    if (row?.inviter_id !== uid) throw new NotFoundException('Invitation unavailable');
    return row;
  }

  private async revokeInvitationRecord(tx: SqlDriver, id: string): Promise<void> {
    await tx.query({ text: 'UPDATE nx_auth_invitation SET revoked_at = clock_timestamp() WHERE id = $1', params: [id] });
    await cancelInvitationMail(tx, id);
  }

  async authenticate(token: string): Promise<AuthenticatedToken> {
    const match = /^nx1\.([a-z0-9][a-z0-9_-]{0,62})\.([A-Za-z0-9_-]{43})$/.exec(token);
    if (!match) throw new UnauthorizedException('Invalid bearer token');
    const tenantHint = match[1]!;
    if (!this.engine.hasTenant(tenantHint)) throw new UnauthorizedException('Invalid bearer token');
    const handle = await this.engine.tenant(tenantHint);
    await ensureAuthStore(handle.driver);
    const tokenHash = this.tokenHash(token);
    const [row] = await handle.driver.query<TokenRow>({
      text: 'SELECT id, user_id, kind, name, expires_at, revoked_at FROM nx_auth_token WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()',
      params: [tokenHash],
    });
    if (!row || row.user_id <= SUPERUSER_ID) throw new UnauthorizedException('Invalid bearer token');
    try {
      await this.engine.env(tenantHint, row.user_id);
    } catch (error) {
      if (!(error instanceof AccessError)) throw error;
      await handle.driver.query({ text: 'UPDATE nx_auth_token SET revoked_at = now() WHERE id = $1', params: [row.id] });
      throw new UnauthorizedException('Invalid bearer token');
    }
    const [live] = await handle.driver.query({
      text: `UPDATE nx_auth_token SET last_used_at = clock_timestamp() WHERE id = $1 AND token_hash = $2
        AND revoked_at IS NULL AND expires_at > clock_timestamp() RETURNING id`, params: [row.id, tokenHash],
    });
    if (!live) throw new UnauthorizedException('Invalid bearer token');
    return { tenant: tenantHint, uid: row.user_id, tokenId: row.id, tokenHash, kind: row.kind };
  }

  async logout(token: AuthenticatedToken): Promise<void> {
    if (token.kind !== 'session') throw new UnauthorizedException('Only a login session can be logged out');
    const handle = await this.engine.tenant(token.tenant);
    await handle.driver.query({
      text: 'UPDATE nx_auth_token SET revoked_at = now() WHERE id = $1 AND token_hash = $2 AND kind = $3',
      params: [token.tokenId, token.tokenHash, token.kind],
    });
  }

  async createApiKey(
    token: AuthenticatedToken,
    password: string,
    name: string,
    clientKey: string,
    expiresInDays?: number,
  ): Promise<IssuedToken> {
    if (token.kind !== 'session') throw new UnauthorizedException('A login session is required');
    const accountKey = 'key:' + token.tenant + ':' + token.uid;
    this.checkLoginRate('ip:' + clientKey, 30);
    this.checkLoginRate(accountKey, 5);
    const handle = await this.engine.tenant(token.tenant);
    const credential = await this.verifyPassword(handle, token.uid, password);
    if (!credential) throw new UnauthorizedException('Invalid password');
    const ttl = expiresInDays === undefined ? API_KEY_MAX_TTL_MS : expiresInDays * 24 * 60 * 60 * 1000;
    const issued = await this.createToken(handle, token.tenant, token.uid, 'api_key', name, ttl, credential, token);
    this.clearLoginAttempts(accountKey);
    return issued;
  }

  async revokeApiKey(token: AuthenticatedToken, keyId: number): Promise<void> {
    if (token.kind !== 'session') throw new UnauthorizedException('A login session is required');
    const handle = await this.engine.tenant(token.tenant);
    const result = await handle.driver.query({
      text: 'UPDATE nx_auth_token SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND kind = \'api_key\' AND revoked_at IS NULL',
      params: [keyId, token.uid],
    });
    if (!result.length) {
      const [row] = await handle.driver.query<{ id: number }>({
        text: 'SELECT id FROM nx_auth_token WHERE id = $1 AND user_id = $2 AND kind = \'api_key\'',
        params: [keyId, token.uid],
      });
      if (!row) throw new NotFoundException('API key was not found');
    }
  }

  validateApiKeyRequest(name: string, expiresInDays?: number): void {
    if (!name.trim() || name.length > 80) throw new UnauthorizedException('API key name must be between 1 and 80 characters');
    if (expiresInDays !== undefined && (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 365)) {
      throw new UnauthorizedException('API key expiry must be between 1 and 365 days');
    }
  }

  private async verifyPassword(
    handle: TenantHandle,
    uid: number,
    password: string,
  ): Promise<{ salt: string; passwordHash: string } | null> {
    if (password.length > PASSWORD_MAX_LENGTH) return null;
    await ensureAuthStore(handle.driver);
    const [credential] = await handle.driver.query<{ salt: string; password_hash: string }>({
      text: 'SELECT salt, password_hash FROM nx_auth_password WHERE user_id = $1',
      params: [uid],
    });
    if (!credential) {
      await this.hashPassword(password, DUMMY_SALT);
      return null;
    }
    const supplied = await this.hashPassword(password, Buffer.from(credential.salt, 'hex'));
    const expected = Buffer.from(credential.password_hash, 'hex');
    return expected.length === supplied.length && timingSafeEqual(expected, supplied)
      ? { salt: credential.salt, passwordHash: credential.password_hash }
      : null;
  }

  private async findActiveUser(handle: TenantHandle, login: string): Promise<number | null> {
    if (!login || login.length > MAX_LOGIN_LENGTH) return null;
    const rows = await handle.env({ uid: SUPERUSER_ID }).model('res.users').search([['login', '=', login]]);
    return rows.ids.length === 1 && rows.ids[0] !== SUPERUSER_ID ? rows.ids[0]! : null;
  }

  private keyRing(): AuthKeyRing {
    if (!this.mfaKeys) throw new ServiceUnavailableException('Authentication unavailable');
    return this.mfaKeys;
  }

  private key(id: string): AuthKey {
    const key = this.keyRing().get(id);
    if (!key) throw new ServiceUnavailableException('Authentication unavailable');
    return key;
  }

  private async reserveMfa(db: TenantHandle, clientKey: string, scopes: AuthRateSubject[]): Promise<void> {
    const subjects: AuthRateSubject[] = [{ scope: 'rate-client', id: clientKey }, ...scopes];
    await this.reserveAttempt(db, subjects);
  }

  private async reserveAttempt(db: TenantHandle, scopes: AuthRateSubject[]): Promise<void> {
    if (!await reserveAuthAttempt(db.driver, this.keyRing().rate, db.tenant, scopes)) throw invalidMfa();
  }

  private async lockUser(tx: SqlDriver, uid: number): Promise<PasswordRow> {
    if (uid <= SUPERUSER_ID) throw invalidMfa();
    const [user] = await tx.query<{ active: boolean }>({ text: 'SELECT active FROM res_users WHERE id = $1 FOR UPDATE', params: [uid] });
    if (!user?.active) throw invalidMfa();
    const [credential] = await tx.query<PasswordRow>({
      text: 'SELECT salt, password_hash FROM nx_auth_password WHERE user_id = $1', params: [uid],
    });
    if (!credential) throw invalidMfa();
    return credential;
  }

  private requireCredential(current: PasswordRow, proof: PasswordProof): void {
    if (current.salt !== proof.salt || current.password_hash !== proof.passwordHash) {
      throw new UnauthorizedException('Credentials changed. Sign in again.');
    }
  }

  private async requireLiveSession(tx: SqlDriver, proof: AuthenticatedToken): Promise<void> {
    const [session] = await tx.query({
      text: `SELECT id FROM nx_auth_token WHERE id = $1 AND user_id = $2 AND token_hash = $3 AND kind = 'session'
        AND revoked_at IS NULL AND expires_at > clock_timestamp() FOR SHARE`,
      params: [proof.tokenId, proof.uid, proof.tokenHash],
    });
    if (!session) throw new UnauthorizedException('Login session expired. Sign in again.');
  }

  private async readMfa(tx: SqlDriver, uid: number): Promise<MfaRow | undefined> {
    const [row] = await tx.query<MfaRow>({
      text: 'SELECT generation, state, seal_key_id, seed_envelope FROM nx_auth_mfa WHERE user_id = $1', params: [uid],
    });
    return row;
  }

  private async dbTime(tx: SqlDriver): Promise<number> {
    const [row] = await tx.query<{ now_ms: number }>({
      text: 'SELECT extract(epoch FROM clock_timestamp())::double precision * 1000 AS now_ms', params: [],
    });
    return Math.floor(row!.now_ms);
  }

  private async invalidateMfaProofs(tx: SqlDriver, uid: number): Promise<void> {
    await tx.query({
      text: `UPDATE nx_auth_challenge SET revoked_at = clock_timestamp()
        WHERE user_id = $1 AND revoked_at IS NULL AND consumed_at IS NULL`, params: [uid],
    });
    await tx.query({ text: 'DELETE FROM nx_auth_mfa_enrollment WHERE user_id = $1', params: [uid] });
  }

  private async revokeSessions(tx: SqlDriver, uid: number): Promise<void> {
    await tx.query({
      text: "UPDATE nx_auth_token SET revoked_at = clock_timestamp() WHERE user_id = $1 AND kind = 'session' AND revoked_at IS NULL",
      params: [uid],
    });
  }

  private passwordBinding(key: AuthKey, tenant: string, uid: number, credential: PasswordRow): Buffer {
    return authDigest(key, tenant, 'password-binding', JSON.stringify([uid, credential.salt, credential.password_hash]));
  }

  private tokenPurpose(purpose: ChallengePurpose) {
    return purpose === 'login' ? 'login-challenge' : 'recovery-enrollment';
  }

  private async issueChallenge(
    tx: SqlDriver, tenant: string, uid: number, credential: PasswordRow, generation: string, purpose: ChallengePurpose,
  ): Promise<{ challengeToken: string; expiresAt: string }> {
    const key = this.keyRing().active;
    const id = randomUUID();
    const token = ['nxm1', tenant, id, generateAuthSecret()].join('.');
    await tx.query({
      text: 'DELETE FROM nx_auth_challenge WHERE user_id = $1 AND expires_at <= clock_timestamp()', params: [uid],
    });
    const [row] = await tx.query<{ expires_at: string | Date }>({
      text: `INSERT INTO nx_auth_challenge (id, user_id, generation, purpose, digest_key_id, token_digest, password_binding, expires_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp() + interval '5 minutes') RETURNING expires_at`,
      params: [id, uid, generation, purpose, key.id, authDigest(key, tenant, this.tokenPurpose(purpose), token),
        this.passwordBinding(key, tenant, uid, credential)],
    });
    return { challengeToken: token, expiresAt: new Date(row!.expires_at).toISOString() };
  }

  private async findChallenge(tx: SqlDriver, id: string, purpose: ChallengePurpose): Promise<ChallengeRow | undefined> {
    const [row] = await tx.query<ChallengeRow>({
      text: `SELECT id, user_id, generation, digest_key_id, token_digest, password_binding, expires_at FROM nx_auth_challenge
        WHERE id = $1 AND purpose = $2 AND revoked_at IS NULL AND consumed_at IS NULL AND expires_at > clock_timestamp()`,
      params: [id, purpose],
    });
    return row;
  }

  private checkChallengeDigest(row: ChallengeRow | undefined, tenant: string, purpose: ChallengePurpose, token: string): asserts row is ChallengeRow {
    const key = row && this.keyRing().get(row.digest_key_id);
    if (!row || !key || !matchesDigest(row.token_digest, authDigest(key, tenant, this.tokenPurpose(purpose), token))) throw invalidMfa();
  }

  private async withChallenge<T>(
    token: string, purpose: ChallengePurpose, clientKey: string, work: (context: ChallengeContext) => Promise<T>,
  ): Promise<T> {
    const match = /^nxm1\.([a-z0-9][a-z0-9_-]{0,62})\.([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\.[A-Za-z0-9_-]{43}$/.exec(token);
    if (!match || match[0] !== token || !this.engine.hasTenant(match[1])) throw invalidMfa();
    const [, tenant, id] = match;
    const db = await this.engine.tenant(tenant);
    await ensureAuthStore(db.driver);
    await this.reserveMfa(db, clientKey, []);
    const hint = await this.findChallenge(db.driver, id, purpose);
    this.checkChallengeDigest(hint, tenant, purpose, token);
    await this.reserveAttempt(db, [{ scope: 'rate-account', id: 'mfa:' + hint.user_id }, { scope: 'rate-challenge', id }]);
    return db.driver.transaction(async (tx) => {
      const credential = await this.lockUser(tx, hint.user_id);
      const row = await this.findChallenge(tx, id, purpose);
      this.checkChallengeDigest(row, tenant, purpose, token);
      const mfa = await this.readMfa(tx, hint.user_id);
      if (row.user_id !== hint.user_id || !mfa || mfa.generation !== row.generation
        || (purpose === 'recovery_enroll' && mfa.state !== 'recovery_pending')
        || !matchesDigest(row.password_binding, this.passwordBinding(this.key(row.digest_key_id), tenant, hint.user_id, credential))) {
        throw invalidMfa();
      }
      return work({ tx, tenant, row, mfa, credential });
    });
  }

  private async consumeChallenge(tx: SqlDriver, id: string): Promise<void> {
    const [row] = await tx.query({
      text: `UPDATE nx_auth_challenge SET consumed_at = clock_timestamp()
        WHERE id = $1 AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > clock_timestamp() RETURNING id`,
      params: [id],
    });
    if (!row) throw invalidMfa();
  }

  private async withEnrollmentProof<T>(
    proof: EnrollmentProof, clientKey: string, work: (context: EnrollmentContext) => Promise<T>,
  ): Promise<T> {
    if ('recoveryToken' in proof) {
      return this.withChallenge(proof.recoveryToken, 'recovery_enroll', clientKey, ({ tx, tenant, row }) =>
        work({ tx, tenant, uid: row.user_id, recovery: row, proofRef: 'recovery:' + row.id }));
    }
    const { token, password } = proof;
    if (token.kind !== 'session') throw invalidMfa();
    const db = await this.engine.tenant(token.tenant);
    await ensureAuthStore(db.driver);
    await this.reserveMfa(db, clientKey, [{ scope: 'rate-account', id: 'mfa:' + token.uid }]);
    const verified = await this.verifyPassword(db, token.uid, password);
    if (!verified) throw invalidMfa();
    return db.driver.transaction(async (tx) => {
      const credential = await this.lockUser(tx, token.uid);
      this.requireCredential(credential, verified);
      await this.requireLiveSession(tx, token);
      if (await this.readMfa(tx, token.uid)) throw invalidMfa();
      return work({ tx, tenant: token.tenant, uid: token.uid, proofRef: 'session:' + token.tokenId });
    });
  }

  private async createToken(
    handle: TenantHandle, tenant: string, uid: number, kind: 'api_key', name: string, ttlMs: number,
    proof: PasswordProof, session: AuthenticatedToken,
  ): Promise<IssuedToken> {
    return handle.driver.transaction(async (tx) => {
      this.requireCredential(await this.lockUser(tx, uid), proof);
      await this.requireLiveSession(tx, session);
      return this.insertToken(tx, tenant, uid, kind, name, ttlMs);
    });
  }

  private async insertToken(
    tx: SqlDriver, tenant: string, uid: number, kind: 'session' | 'api_key', name: string, ttlMs: number,
  ): Promise<IssuedToken> {
    const expiresAt = new Date(Date.now() + ttlMs).toISOString();
    const token = 'nx1.' + tenant + '.' + generateAuthSecret();
    const [row] = await tx.query<{ id: number }>({
      text: 'INSERT INTO nx_auth_token (user_id, token_hash, kind, name, expires_at) VALUES ($1, $2, $3, $4, $5) RETURNING id',
      params: [uid, this.tokenHash(token), kind, name, expiresAt],
    });
    return { id: row!.id, name, token, expiresAt };
  }

  private async hashPassword(password: string, salt: Buffer): Promise<Buffer> {
    if (this.activeHashes >= this.maxConcurrentHashes) throw new UnauthorizedException('Authentication is busy');
    this.activeHashes += 1;
    try {
      return await new Promise<Buffer>((resolve, reject) => {
        scryptCallback(password, salt, PASSWORD_BYTES, SCRYPT_OPTIONS, (error, derivedKey) => {
          if (error) reject(error);
          else resolve(derivedKey as Buffer);
        });
      });
    } finally {
      this.activeHashes -= 1;
    }
  }

  private validatePassword(password: string): void {
    if (typeof password !== 'string' || password.length < PASSWORD_MIN_LENGTH || password.length > PASSWORD_MAX_LENGTH) {
      throw new UnauthorizedException('Password must be between ' + PASSWORD_MIN_LENGTH + ' and ' + PASSWORD_MAX_LENGTH + ' characters');
    }
  }

  /** Password policy for signed-in requests: a 422, so the client keeps its session. */
  private checkPasswordPolicy(password: string): void {
    if (password.length < PASSWORD_MIN_LENGTH || password.length > PASSWORD_MAX_LENGTH) {
      throw new ValidationError('Password must be between ' + PASSWORD_MIN_LENGTH + ' and ' + PASSWORD_MAX_LENGTH + ' characters');
    }
  }

  private tokenHash(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  private checkLoginRate(key: string, maximum: number): void {
    const now = Date.now();
    const current = this.loginAttempts.get(key);
    if (!current || now - current.startedAt >= 60_000) {
      if (!current && this.loginAttempts.size >= 10_000) {
        for (const [attemptKey, attempt] of this.loginAttempts) {
          if (now - attempt.startedAt >= 60_000) this.loginAttempts.delete(attemptKey);
        }
        if (this.loginAttempts.size >= 10_000) throw new UnauthorizedException('Invalid login or password');
      }
      this.loginAttempts.set(key, { startedAt: now, count: 1 });
      return;
    }
    if (current.count >= maximum) throw new UnauthorizedException('Invalid login or password');
    current.count += 1;
  }

  private clearLoginAttempts(key: string): void {
    this.loginAttempts.delete(key);
  }
}
