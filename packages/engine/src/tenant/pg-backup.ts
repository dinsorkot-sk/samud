import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { ValidationError } from '../contracts/index.js';
import { PgDriver } from '../driver/pg.js';
import { PgTenantManager } from './pg.js';

interface PgArchive {
  version: 1;
  backend: 'postgres';
  tenant: string;
  sourceCluster: string;
  sha256: string;
}

const ALLOWED_OPTIONS = new Set(['sslmode', 'sslrootcert', 'sslcert', 'sslkey']);

function connection(raw: string): URL {
  const url = new URL(raw);
  if (!['postgresql:', 'postgres:'].includes(url.protocol) || !url.hostname || !url.username || !url.pathname.slice(1)
    || url.hash || [...url.searchParams.keys()].some((key) => !ALLOWED_OPTIONS.has(key))) {
    throw new ValidationError('PostgreSQL backup requires a direct database URL with explicit host and user');
  }
  return url;
}

function tenantDatabase(server: URL, tenant: string): { name: string; url: URL } {
  const name = new PgTenantManager({ url: server.href }).databaseName(tenant);
  const url = new URL(server);
  url.pathname = '/' + name;
  return { name, url };
}

async function clusterId(driver: PgDriver): Promise<string> {
  const [row] = await driver.query<{ id: string }>({
    text: 'SELECT system_identifier::text AS id FROM pg_catalog.pg_control_system()', params: [],
  });
  if (!row?.id || !/^\d+$/.test(row.id)) throw new ValidationError('Cannot identify the PostgreSQL cluster');
  return row.id;
}

async function verifyDatabase(url: URL): Promise<void> {
  const driver = await PgDriver.open({ connectionString: url.href, max: 1 });
  try {
    const [row] = await driver.query<{ metadata: string | null; modules: string | null }>({
      text: "SELECT to_regclass('public.nx_model') AS metadata, to_regclass('public.nx_module') AS modules", params: [],
    });
    if (!row?.metadata || !row.modules) throw new ValidationError('Backup does not contain a SAMUD database');
  } finally {
    await driver.close();
  }
}

async function digest(path: string): Promise<string> {
  if (!(await lstat(path)).isFile()) throw new ValidationError('PostgreSQL archive must be a regular file');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function pgTool(tool: 'pg_dump' | 'pg_restore', url: URL, args: string[]): Promise<void> {
  const publicUrl = new URL(url);
  publicUrl.password = '';
  // Discard libpq environment defaults that could override which database a child targets.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^PG/i.test(key)));
  if (url.password) env.PGPASSWORD = decodeURIComponent(url.password);
  env.PGCONNECT_TIMEOUT = '15';
  await new Promise<void>((resolve, reject) => {
    const child = spawn(tool, ['--no-password', '--dbname', publicUrl.href, ...args], {
      env, stdio: 'ignore', windowsHide: true,
    });
    child.on('error', () => reject(new ValidationError(`Could not start ${tool}; check that it is installed and on PATH`)));
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new ValidationError(`${tool} failed; verify the client version, access and archive`));
    });
  });
}

/** PostgreSQL logical backup of an existing tenant. Archives contain sensitive data. */
export async function backupPgTenant(tenant: string, sourceAdminUrl: string, archiveDir: string): Promise<void> {
  const server = connection(sourceAdminUrl);
  const { url } = tenantDatabase(server, tenant);
  const admin = await PgDriver.open({ connectionString: server.href, max: 1 });
  let sourceCluster: string;
  try {
    sourceCluster = await clusterId(admin);
  } finally {
    await admin.close();
  }
  await verifyDatabase(url);
  const absolute = resolve(archiveDir);
  const target = join(await realpath(dirname(absolute)), basename(absolute));
  await mkdir(target, { mode: 0o700 });
  try {
    const dump = join(target, 'tenant.dump');
    await pgTool('pg_dump', url, ['--format=custom', '--no-tablespaces', '--file', dump]);
    const manifest: PgArchive = { version: 1, backend: 'postgres', tenant, sourceCluster, sha256: await digest(dump) };
    await writeFile(join(target, 'manifest.json'), JSON.stringify(manifest), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    await rm(target, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Restore a trusted archive into a newly created database on an isolated recovery cluster.
 * Failed databases are left for operator inspection and can never be overwritten by a retry.
 */
export async function recoverPgTenant(tenant: string, recoveryAdminUrl: string, archiveDir: string): Promise<void> {
  const server = connection(recoveryAdminUrl);
  const { name, url } = tenantDatabase(server, tenant);
  const archive = await realpath(archiveDir);
  const dump = join(archive, 'tenant.dump');
  const manifestPath = join(archive, 'manifest.json');
  if (!(await lstat(manifestPath)).isFile()) throw new ValidationError('Invalid PostgreSQL backup manifest');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Partial<PgArchive> | null;
  if (manifest?.version !== 1 || manifest.backend !== 'postgres' || manifest.tenant !== tenant
    || typeof manifest.sourceCluster !== 'string' || !/^\d+$/.test(manifest.sourceCluster)
    || manifest.sha256 !== await digest(dump)) {
    throw new ValidationError('Backup tenant or file checksum does not match');
  }
  const admin = await PgDriver.open({ connectionString: server.href, max: 1 });
  try {
    if (await clusterId(admin) === manifest.sourceCluster) throw new ValidationError('Recovery requires a different PostgreSQL cluster');
    const [found] = await admin.query({ text: 'SELECT 1 FROM pg_catalog.pg_database WHERE datname=$1', params: [name] });
    if (found) throw new ValidationError('Recovery database already exists');
    // PgTenantManager validates the complete name; identifiers cannot be bound as query parameters.
    await admin.query({ text: `CREATE DATABASE "${name}" TEMPLATE template0 ENCODING 'UTF8'`, params: [] });
    await admin.query({ text: `REVOKE CONNECT ON DATABASE "${name}" FROM PUBLIC`, params: [] });
    await pgTool('pg_restore', url, ['--single-transaction', '--exit-on-error', '--no-owner', '--no-acl', '--no-tablespaces', dump]);
    await verifyDatabase(url);
  } finally {
    await admin.close();
  }
}
