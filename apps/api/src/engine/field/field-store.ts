import { createHash, randomBytes } from 'node:crypto';
import type { Env, SqlDriver } from '@samud/engine';

export type PointKind = 'live' | 'depart' | 'done' | 'fail';
export interface Position { lat: number; lng: number; accuracy?: number | null }
export interface FieldPoint { driverId: number; jobId: number | null; kind: PointKind; lat: number; lng: number; accuracy: number | null; at: string }

const TABLES = [
  `CREATE TABLE IF NOT EXISTS nx_field_point (
    id BIGSERIAL PRIMARY KEY,
    company_id INTEGER NOT NULL,
    job_id INTEGER,
    driver_id INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('live', 'depart', 'done', 'fail')),
    lat DOUBLE PRECISION NOT NULL CHECK (lat BETWEEN -90 AND 90),
    lng DOUBLE PRECISION NOT NULL CHECK (lng BETWEEN -180 AND 180),
    accuracy REAL,
    at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  'CREATE INDEX IF NOT EXISTS nx_field_point_driver ON nx_field_point (company_id, driver_id, at DESC)',
  'CREATE INDEX IF NOT EXISTS nx_field_point_age ON nx_field_point (company_id, at)',
  'CREATE INDEX IF NOT EXISTS nx_field_point_job ON nx_field_point (job_id) WHERE job_id IS NOT NULL',
  `CREATE TABLE IF NOT EXISTS nx_field_link (
    id SERIAL PRIMARY KEY,
    company_id INTEGER NOT NULL,
    job_id INTEGER NOT NULL,
    token_hash CHAR(64) NOT NULL UNIQUE,
    issuer_uid INTEGER NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ
  )`,
  'CREATE INDEX IF NOT EXISTS nx_field_link_job ON nx_field_link (job_id)',
  `CREATE TABLE IF NOT EXISTS nx_field_notice (
    id SERIAL PRIMARY KEY,
    company_id INTEGER NOT NULL,
    driver_id INTEGER NOT NULL,
    accepted BOOLEAN NOT NULL,
    at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  'CREATE INDEX IF NOT EXISTS nx_field_notice_driver ON nx_field_notice (company_id, driver_id, id DESC)',
];

interface PointRow { driver_id: number; job_id: number | null; kind: PointKind; lat: number; lng: number; accuracy: number | null; at: Date | string }

const POINT = 'driver_id, job_id, kind, lat, lng, accuracy, at';
const iso = (value: Date | string): string => new Date(value).toISOString();
const point = (row: PointRow): FieldPoint => ({
  driverId: row.driver_id, jobId: row.job_id, kind: row.kind, lat: Number(row.lat), lng: Number(row.lng),
  accuracy: row.accuracy === null ? null : Number(row.accuracy), at: iso(row.at),
});
const hash = (secret: string): string => createHash('sha256').update(secret, 'ascii').digest('hex');

export function envDb(env: Env): SqlDriver {
  return (env as Env & { db: SqlDriver }).db;
}

export function hasModel(env: Env, model: string): boolean {
  return (env as Env & { registry: { models: ReadonlyMap<string, unknown> } }).registry.models.has(model);
}

/**
 * Positions, customer links and the drivers' answers about location use. These are plain tables and not models, so no
 * generic screen, export or API can read or change them.
 */
export class FieldStore {
  private static readonly ready = new WeakMap<SqlDriver, Promise<void>>();

  constructor(private readonly db: SqlDriver) {}

  /** Creates the tables once. Call it with the tenant's own driver, before a transaction starts. */
  static ensure(driver: SqlDriver): Promise<void> {
    let ready = FieldStore.ready.get(driver);
    if (!ready) {
      ready = driver.transaction(async (tx) => {
        // two API processes may start together: CREATE ... IF NOT EXISTS alone can still collide
        await tx.query({ text: "SELECT pg_advisory_xact_lock(hashtext('nx_field_tables'))", params: [] });
        for (const text of TABLES) await tx.query({ text, params: [] });
      }).then(() => undefined);
      ready.catch(() => FieldStore.ready.delete(driver));
      FieldStore.ready.set(driver, ready);
    }
    return ready;
  }

  static async exists(driver: SqlDriver): Promise<boolean> {
    if (FieldStore.ready.has(driver)) return true;
    const [row] = await driver.query<{ found: boolean }>({ text: "SELECT to_regclass('nx_field_point') IS NOT NULL AND to_regclass('nx_field_link') IS NOT NULL AS found", params: [] });
    return Boolean(row?.found);
  }

  async addPoint(input: { companyId: number; driverId: number; jobId?: number | null; kind: PointKind; position: Position }): Promise<void> {
    await this.db.query({
      text: 'INSERT INTO nx_field_point (company_id, job_id, driver_id, kind, lat, lng, accuracy) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      params: [input.companyId, input.jobId ?? null, input.driverId, input.kind, input.position.lat, input.position.lng, input.position.accuracy ?? null],
    });
  }

  /** Stores a live position unless this driver already sent one within `seconds`. */
  async addLive(companyId: number, driverId: number, position: Position, seconds: number): Promise<boolean> {
    const rows = await this.db.query<{ id: number }>({
      text: `INSERT INTO nx_field_point (company_id, driver_id, kind, lat, lng, accuracy)
        SELECT $1::int, $2::int, 'live', $3::float8, $4::float8, $5::real
        WHERE NOT EXISTS (SELECT 1 FROM nx_field_point WHERE company_id = $1::int AND driver_id = $2::int AND kind = 'live' AND at > now() - ($6::int * interval '1 second'))
        RETURNING id`,
      params: [companyId, driverId, position.lat, position.lng, position.accuracy ?? null, seconds],
    });
    return rows.length > 0;
  }

  async lastPoints(companyId: number, driverIds: readonly number[], from: Date, to: Date): Promise<FieldPoint[]> {
    if (!driverIds.length) return [];
    return (await this.db.query<PointRow>({
      text: `SELECT DISTINCT ON (driver_id) ${POINT} FROM nx_field_point
        WHERE company_id = $1 AND driver_id = ANY($2::int[]) AND at >= $3 AND at < $4 ORDER BY driver_id, at DESC, id DESC`,
      params: [companyId, [...driverIds], from.toISOString(), to.toISOString()],
    })).map(point);
  }

  /** Newest position of a moving vehicle. Check-ins are left out: they are another customer's door. */
  async vehicle(companyId: number, driverId: number, since: Date): Promise<FieldPoint | null> {
    const [row] = await this.db.query<PointRow>({
      text: `SELECT ${POINT} FROM nx_field_point WHERE company_id = $1 AND driver_id = $2 AND kind IN ('live', 'depart') AND at >= $3 ORDER BY at DESC, id DESC LIMIT 1`,
      params: [companyId, driverId, since.toISOString()],
    });
    return row ? point(row) : null;
  }

  async checkIn(jobId: number): Promise<FieldPoint | null> {
    const [row] = await this.db.query<PointRow>({
      text: `SELECT ${POINT} FROM nx_field_point WHERE job_id = $1 AND kind IN ('done', 'fail') ORDER BY id DESC LIMIT 1`, params: [jobId],
    });
    return row ? point(row) : null;
  }

  /** The way driven for a job, at most about `max` points. */
  async trail(companyId: number, driverId: number, from: Date, to: Date, max = 300): Promise<FieldPoint[]> {
    return (await this.db.query<PointRow>({
      text: `SELECT ${POINT} FROM (
          SELECT ${POINT}, id, row_number() OVER (ORDER BY at, id) AS n, count(*) OVER () AS total
          FROM nx_field_point WHERE company_id = $1 AND driver_id = $2 AND at >= $3 AND at <= $4
        ) p WHERE n = total OR kind <> 'live' OR n % GREATEST(1, CEIL(total::numeric / $5::int)::int) = 0 ORDER BY at, id LIMIT 1000`,
      params: [companyId, driverId, from.toISOString(), to.toISOString(), max],
    })).map(point);
  }

  async answerNotice(companyId: number, driverId: number, accepted: boolean): Promise<void> {
    await this.db.query({ text: 'INSERT INTO nx_field_notice (company_id, driver_id, accepted) VALUES ($1, $2, $3)', params: [companyId, driverId, accepted] });
  }

  /** The driver's latest answer, null before the first one. */
  async notice(companyId: number, driverId: number): Promise<boolean | null> {
    const [row] = await this.db.query<{ accepted: boolean }>({
      text: 'SELECT accepted FROM nx_field_notice WHERE company_id = $1 AND driver_id = $2 ORDER BY id DESC LIMIT 1', params: [companyId, driverId],
    });
    return row ? row.accepted : null;
  }

  /** The drivers whose latest answer allows the use of their location. */
  async sharing(companyId: number, driverIds: readonly number[]): Promise<Set<number>> {
    if (!driverIds.length) return new Set();
    const rows = await this.db.query<{ driver_id: number; accepted: boolean }>({
      text: 'SELECT DISTINCT ON (driver_id) driver_id, accepted FROM nx_field_notice WHERE company_id = $1 AND driver_id = ANY($2::int[]) ORDER BY driver_id, id DESC',
      params: [companyId, [...driverIds]],
    });
    return new Set(rows.filter((row) => row.accepted).map((row) => row.driver_id));
  }

  async issueLink(companyId: number, jobId: number, issuerUid: number, hours: number): Promise<{ secret: string; expiresAt: string }> {
    await this.revokeLinks(jobId);
    const secret = randomBytes(32).toString('base64url');
    const [row] = await this.db.query<{ expires_at: Date | string }>({
      text: `INSERT INTO nx_field_link (company_id, job_id, token_hash, issuer_uid, expires_at)
        VALUES ($1, $2, $3, $4, now() + ($5::int * interval '1 hour')) RETURNING expires_at`,
      params: [companyId, jobId, hash(secret), issuerUid, hours],
    });
    return { secret, expiresAt: iso(row!.expires_at) };
  }

  async revokeLinks(jobId: number): Promise<number> {
    return (await this.db.query<{ id: number }>({
      text: 'UPDATE nx_field_link SET revoked_at = now() WHERE job_id = $1 AND revoked_at IS NULL AND expires_at > now() RETURNING id', params: [jobId],
    })).length;
  }

  async activeLink(jobId: number): Promise<string | null> {
    const [row] = await this.db.query<{ expires_at: Date | string }>({
      text: 'SELECT expires_at FROM nx_field_link WHERE job_id = $1 AND revoked_at IS NULL AND expires_at > now() ORDER BY id DESC LIMIT 1', params: [jobId],
    });
    return row ? iso(row.expires_at) : null;
  }

  async findLink(secret: string): Promise<{ companyId: number; jobId: number; expiresAt: string } | null> {
    const raw = Buffer.from(secret, 'base64url');
    if (raw.length !== 32 || raw.toString('base64url') !== secret) return null;
    const [row] = await this.db.query<{ company_id: number; job_id: number; expires_at: Date | string }>({
      text: 'SELECT company_id, job_id, expires_at FROM nx_field_link WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()', params: [hash(secret)],
    });
    return row ? { companyId: row.company_id, jobId: row.job_id, expiresAt: iso(row.expires_at) } : null;
  }

  async companies(): Promise<number[]> {
    return (await this.db.query<{ company_id: number }>({ text: 'SELECT DISTINCT company_id FROM nx_field_point', params: [] })).map((row) => row.company_id);
  }

  async purge(companyId: number, days: number): Promise<number> {
    return (await this.db.query<{ id: number }>({
      text: "DELETE FROM nx_field_point WHERE company_id = $1 AND at < now() - ($2::int * interval '1 day') RETURNING id", params: [companyId, days],
    })).length;
  }

  async purgeLinks(): Promise<void> {
    await this.db.query({ text: "DELETE FROM nx_field_link WHERE LEAST(expires_at, COALESCE(revoked_at, expires_at)) < now() - interval '30 days'", params: [] });
  }
}
