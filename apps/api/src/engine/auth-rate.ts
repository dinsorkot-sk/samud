import type { SqlDriver } from '@samud/engine';
import { authDigest, type AuthKey } from './auth-store';

const MAX_BUCKETS = 10_000;
const LIMITS = { 'rate-account': 5, 'rate-challenge': 5, 'rate-client': 30 } as const;
type Scope = keyof typeof LIMITS;
export interface AuthRateSubject {
  scope: Scope;
  /** Server-resolved identifier, canonicalized by the caller. Store only its HMAC. */
  id: string;
}

/**
 * Reserve an attempt across the supplied scopes before doing credential work. A tenant-local
 * gate serializes expiry, capacity checks and increments even across independent PG pools.
 * Call outside the authentication transaction so failed credentials cannot roll this back.
 */
export async function reserveAuthAttempt(
  db: SqlDriver, key: AuthKey, tenant: string, subjects: readonly AuthRateSubject[],
): Promise<boolean> {
  if ((db as SqlDriver & { inTransaction?: boolean }).inTransaction) {
    throw new Error('Authentication attempts must be reserved before starting the authentication transaction');
  }
  if (!subjects.length || subjects.length > 3 || new Set(subjects.map(({ scope }) => scope)).size !== subjects.length
    || subjects.some(({ scope }) => !Object.hasOwn(LIMITS, scope))) {
    throw new RangeError('Invalid authentication attempt scopes');
  }
  const buckets = subjects.map(({ scope, id }) => ({ digest: authDigest(key, tenant, scope, id), limit: LIMITS[scope] }));
  return db.transaction(async (tx) => {
    const gate = await tx.query({ text: 'SELECT id FROM nx_auth_rate_gate WHERE id = 1 FOR UPDATE', params: [] });
    if (gate.length !== 1) throw new Error('Authentication rate store is not initialized');
    const [clock] = await tx.query<{ stamp: string }>({ text: 'SELECT clock_timestamp()::text AS stamp', params: [] });
    const now = clock!.stamp;
    const hashes = buckets.map(({ digest }) => digest);
    const placeholders = hashes.map((_, index) => '$' + (index + 2)).join(', ');
    const current = await tx.query<{ digest: string; attempts: number }>({
      text: `SELECT encode(bucket_digest, 'hex') AS digest, attempts FROM nx_auth_rate
        WHERE expires_at > $1::timestamptz AND bucket_digest IN (${placeholders})`,
      params: [now, ...hashes],
    });
    const counts = new Map(current.map(({ digest, attempts }) => [digest, attempts]));
    if (buckets.some(({ digest, limit }) => (counts.get(digest.toString('hex')) ?? 0) >= limit)) return false;
    const newBuckets = buckets.length - counts.size;
    if (newBuckets) {
      await tx.query({ text: 'DELETE FROM nx_auth_rate WHERE expires_at <= $1::timestamptz', params: [now] });
      const [row] = await tx.query<{ size: number }>({ text: 'SELECT count(*)::int AS size FROM nx_auth_rate', params: [] });
      if (row!.size + newBuckets > MAX_BUCKETS) return false;
    }
    for (const { digest } of buckets) {
      await tx.query({
        text: `INSERT INTO nx_auth_rate (bucket_digest, attempts, expires_at)
          VALUES ($1, 1, $2::timestamptz + interval '1 minute')
          ON CONFLICT (bucket_digest) DO UPDATE SET attempts = nx_auth_rate.attempts + 1`,
        params: [digest, now],
      });
    }
    return true;
  });
}
