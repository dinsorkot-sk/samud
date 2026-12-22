import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import type { SchemaLockableSqlDriver, SqlDriver } from '@samud/engine';

export interface AuthKey {
  /** Identifier for selecting an externally configured key. Database rows never contain the key itself. */
  id: string;
  secret: Uint8Array;
}

export type AuthDigestPurpose = 'invitation' | 'login-challenge' | 'recovery-enrollment' | 'recovery-code' | 'password-binding'
  | 'rate-account' | 'rate-challenge' | 'rate-client';
export type AuthSealPurpose = 'totp-seed' | 'totp-enrollment' | 'invitation-outbox';

const IV_BYTES = 12;
const TAG_BYTES = 16;
const MAX_SEALED_BYTES = 16_384;

function subkey(key: AuthKey, usage: 'encrypt' | 'digest'): Buffer {
  if (!key.id || key.id.length > 64 || /[^A-Za-z0-9_-]/.test(key.id) || key.secret.byteLength !== 32) {
    throw new RangeError('Invalid authentication key configuration');
  }
  return Buffer.from(hkdfSync('sha256', key.secret, 'samud-auth-v1', usage, 32));
}

function authContext(key: AuthKey, tenant: string, purpose: string, subject: string): string {
  if (!/^[a-z0-9]/.test(tenant) || tenant.length > 63 || /[^a-z0-9_-]/.test(tenant) || !subject || subject.length > 256) {
    throw new RangeError('Invalid authentication context');
  }
  return JSON.stringify(['samud-auth-v1', key.id, tenant, purpose, subject]);
}

export function generateAuthSecret(): string {
  return randomBytes(32).toString('base64url');
}

export function authDigest(key: AuthKey, tenant: string, purpose: AuthDigestPurpose, value: string): Buffer {
  if (!value || value.length > 1_024) throw new RangeError('Invalid authentication digest input');
  return createHmac('sha256', subkey(key, 'digest')).update(authContext(key, tenant, purpose, 'digest'))
    .update(JSON.stringify(value)).digest();
}

/** The stored envelope prefixes the random nonce and tag to the ciphertext. Store the key ID separately. */
export function sealAuthValue(key: AuthKey, tenant: string, purpose: AuthSealPurpose, subject: string, value: Uint8Array): Buffer {
  if (!value.byteLength || value.byteLength > MAX_SEALED_BYTES) throw new RangeError('Invalid authentication payload size');
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', subkey(key, 'encrypt'), iv);
  cipher.setAAD(Buffer.from(authContext(key, tenant, purpose, subject)));
  const encrypted = Buffer.concat([cipher.update(value), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
}

export function openAuthValue(key: AuthKey, tenant: string, purpose: AuthSealPurpose, subject: string, envelope: Uint8Array): Buffer {
  if (envelope.byteLength <= IV_BYTES + TAG_BYTES || envelope.byteLength > IV_BYTES + TAG_BYTES + MAX_SEALED_BYTES) {
    throw new RangeError('Invalid authentication envelope size');
  }
  const cipher = createDecipheriv('aes-256-gcm', subkey(key, 'encrypt'), envelope.subarray(0, IV_BYTES));
  cipher.setAAD(Buffer.from(authContext(key, tenant, purpose, subject)));
  cipher.setAuthTag(envelope.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  return Buffer.concat([cipher.update(envelope.subarray(IV_BYTES + TAG_BYTES)), cipher.final()]);
}

const AUTH_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS nx_auth_password (
    user_id INTEGER PRIMARY KEY REFERENCES res_users(id) ON DELETE CASCADE, salt TEXT NOT NULL,
    password_hash TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS nx_auth_token (
    id BIGSERIAL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES res_users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE, kind TEXT NOT NULL CHECK (kind IN ('session', 'api_key')), name TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), last_used_at TIMESTAMPTZ, revoked_at TIMESTAMPTZ
  )`,
  'CREATE INDEX IF NOT EXISTS nx_auth_token_user_idx ON nx_auth_token (user_id, kind, revoked_at)',
  `CREATE OR REPLACE FUNCTION nx_auth_revoke_user_tokens() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF OLD.active IS DISTINCT FROM NEW.active AND NEW.active IS NOT TRUE THEN
        UPDATE nx_auth_token SET revoked_at = now() WHERE user_id = NEW.id AND revoked_at IS NULL;
        UPDATE nx_auth_challenge SET revoked_at = now() WHERE user_id = NEW.id AND revoked_at IS NULL AND consumed_at IS NULL;
        DELETE FROM nx_auth_mfa_enrollment WHERE user_id = NEW.id;
      END IF;
      RETURN NEW;
    END $$`,
  `DO $$ BEGIN
    IF NOT EXISTS (
      SELECT 1 FROM pg_trigger WHERE tgrelid = 'res_users'::regclass AND tgname = 'nx_auth_revoke_user_tokens_trigger'
    ) THEN
      CREATE TRIGGER nx_auth_revoke_user_tokens_trigger AFTER UPDATE OF active ON res_users
        FOR EACH ROW EXECUTE FUNCTION nx_auth_revoke_user_tokens();
    END IF;
  END $$`,
  `CREATE TABLE IF NOT EXISTS nx_auth_invitation (
    id UUID PRIMARY KEY, inviter_id INTEGER NOT NULL REFERENCES res_users(id) ON DELETE CASCADE,
    email TEXT NOT NULL CHECK (char_length(email) BETWEEN 1 AND 320),
    defaults JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(defaults) = 'object'),
    digest_key_id VARCHAR(64) NOT NULL, token_digest BYTEA NOT NULL CHECK (octet_length(token_digest) = 32),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), expires_at TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ, revoked_at TIMESTAMPTZ,
    UNIQUE (digest_key_id, token_digest),
    CHECK (expires_at > created_at), CHECK (consumed_at IS NULL OR revoked_at IS NULL)
  )`,
  'CREATE INDEX IF NOT EXISTS nx_auth_invitation_expiry_idx ON nx_auth_invitation (expires_at)',
  'CREATE INDEX IF NOT EXISTS nx_auth_invitation_inviter_idx ON nx_auth_invitation (inviter_id)',
  `CREATE TABLE IF NOT EXISTS nx_auth_mfa (
    user_id INTEGER PRIMARY KEY REFERENCES res_users(id) ON DELETE CASCADE,
    generation UUID NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('enabled', 'recovery_pending')),
    seal_key_id VARCHAR(64), seed_envelope BYTEA,
    last_totp_step BIGINT CHECK (last_totp_step >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK ((state = 'enabled' AND seal_key_id IS NOT NULL AND seed_envelope IS NOT NULL
      AND octet_length(seed_envelope) = 48)
      OR (state = 'recovery_pending' AND seal_key_id IS NULL AND seed_envelope IS NULL))
  )`,
  `CREATE TABLE IF NOT EXISTS nx_auth_mfa_enrollment (
    user_id INTEGER PRIMARY KEY REFERENCES res_users(id) ON DELETE CASCADE,
    id UUID NOT NULL UNIQUE, seal_key_id VARCHAR(64) NOT NULL,
    seed_envelope BYTEA NOT NULL CHECK (octet_length(seed_envelope) = 48),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), expires_at TIMESTAMPTZ NOT NULL CHECK (expires_at > created_at)
  )`,
  'ALTER TABLE nx_auth_mfa_enrollment ADD COLUMN IF NOT EXISTS proof_ref TEXT',
  'CREATE INDEX IF NOT EXISTS nx_auth_mfa_enrollment_expiry_idx ON nx_auth_mfa_enrollment (expires_at)',
  `CREATE TABLE IF NOT EXISTS nx_auth_challenge (
    id UUID PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES res_users(id) ON DELETE CASCADE,
    generation UUID NOT NULL, purpose TEXT NOT NULL CHECK (purpose IN ('login', 'recovery_enroll')),
    digest_key_id VARCHAR(64) NOT NULL, token_digest BYTEA NOT NULL CHECK (octet_length(token_digest) = 32),
    password_binding BYTEA NOT NULL CHECK (octet_length(password_binding) = 32),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), expires_at TIMESTAMPTZ NOT NULL CHECK (expires_at > created_at),
    consumed_at TIMESTAMPTZ, revoked_at TIMESTAMPTZ,
    UNIQUE (digest_key_id, token_digest), CHECK (consumed_at IS NULL OR revoked_at IS NULL)
  )`,
  'CREATE INDEX IF NOT EXISTS nx_auth_challenge_expiry_idx ON nx_auth_challenge (expires_at)',
  'CREATE INDEX IF NOT EXISTS nx_auth_challenge_user_idx ON nx_auth_challenge (user_id)',
  `CREATE TABLE IF NOT EXISTS nx_auth_recovery_code (
    user_id INTEGER NOT NULL REFERENCES nx_auth_mfa(user_id) ON DELETE CASCADE,
    generation UUID NOT NULL, digest_key_id VARCHAR(64) NOT NULL,
    code_digest BYTEA NOT NULL CHECK (octet_length(code_digest) = 32),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), consumed_at TIMESTAMPTZ,
    PRIMARY KEY (user_id, generation, digest_key_id, code_digest)
  )`,
  `CREATE TABLE IF NOT EXISTS nx_auth_rate_gate (id SMALLINT PRIMARY KEY CHECK (id = 1))`,
  'INSERT INTO nx_auth_rate_gate (id) VALUES (1) ON CONFLICT DO NOTHING',
  `CREATE TABLE IF NOT EXISTS nx_auth_rate (
    bucket_digest BYTEA PRIMARY KEY CHECK (octet_length(bucket_digest) = 32),
    attempts INTEGER NOT NULL CHECK (attempts > 0), expires_at TIMESTAMPTZ NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS nx_auth_rate_expiry_idx ON nx_auth_rate (expires_at)',
  `CREATE TABLE IF NOT EXISTS nx_auth_outbox (
    id UUID PRIMARY KEY, invitation_id UUID NOT NULL REFERENCES nx_auth_invitation(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    lease_until TIMESTAMPTZ, attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    sent_at TIMESTAMPTZ, canceled_at TIMESTAMPTZ, seal_key_id VARCHAR(64), payload_envelope BYTEA,
    UNIQUE (invitation_id), CHECK (sent_at IS NULL OR canceled_at IS NULL),
    CHECK (((sent_at IS NOT NULL OR canceled_at IS NOT NULL) AND seal_key_id IS NULL AND payload_envelope IS NULL)
      OR (sent_at IS NULL AND canceled_at IS NULL AND seal_key_id IS NOT NULL AND payload_envelope IS NOT NULL
        AND octet_length(payload_envelope) BETWEEN 29 AND 16412))
  )`,
  'ALTER TABLE nx_auth_outbox ADD COLUMN IF NOT EXISTS lease_id UUID',
  `CREATE INDEX IF NOT EXISTS nx_auth_outbox_pending_idx ON nx_auth_outbox (next_attempt_at)
    WHERE sent_at IS NULL AND canceled_at IS NULL`,
];

const initialized = new WeakMap<SqlDriver, Promise<void>>();

/** Use the tenant driver's schema lock where supported and publish the schema in one transaction. */
export async function ensureAuthStore(db: SqlDriver): Promise<void> {
  if ((db as SqlDriver & { inTransaction?: boolean }).inTransaction) {
    throw new Error('Initialize the authentication store outside a transaction');
  }
  const existing = initialized.get(db);
  if (existing) return existing;
  const migrate = () => db.transaction(async (tx) => {
    for (const text of AUTH_SCHEMA) await tx.query({ text, params: [] });
  });
  const lockable = db as Partial<SchemaLockableSqlDriver>;
  const pending = lockable.withSchemaLock ? lockable.withSchemaLock(migrate) : migrate();
  initialized.set(db, pending);
  try {
    await pending;
  } catch (error) {
    initialized.delete(db);
    throw error;
  }
}

/** Call in the same transaction as challenge consumption/session issuance, after locking the user. */
export async function advanceTotpStep(tx: SqlDriver, uid: number, generation: string, step: number): Promise<boolean> {
  if ((tx as SqlDriver & { inTransaction?: boolean }).inTransaction === false) {
    throw new Error('Claim a TOTP step inside the authentication transaction');
  }
  if (!Number.isSafeInteger(step) || step < 0) throw new RangeError('Invalid TOTP step');
  const rows = await tx.query({
    text: `UPDATE nx_auth_mfa SET last_totp_step = $3, updated_at = clock_timestamp()
      WHERE user_id = $1 AND generation = $2 AND state = 'enabled'
        AND (last_totp_step IS NULL OR last_totp_step < $3) RETURNING user_id`,
    params: [uid, generation, step],
  });
  return rows.length === 1;
}
