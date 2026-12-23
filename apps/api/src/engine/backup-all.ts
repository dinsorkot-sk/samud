import { copyFile, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import {
  backupOfflinePgliteTenant, backupPgTenant, PgliteTenantManager, PgTenantManager, recoverOfflinePgliteTenant, ValidationError,
} from '@samud/engine';
import type { EngineConfig } from './config';
import { PlatformTenantRegistry } from './platform-tenants';

export const REGISTRY_FILE = 'platform-tenants.json';
const SET_FILE = 'backup.json';
const SET_NAME = /^samud-\d{8}-\d{6}$/;
/** a set still being written, or one in which something failed: never counted as a backup and never restored as a whole */
const PARTIAL_NAME = /^samud-\d{8}-\d{6}\.partial$/;

interface SetContent {
  version: 1;
  saved: string[];
  /** listed in SAMUD_TENANTS but never opened, so there is no data yet */
  empty: string[];
  failed: { tenant: string; reason: string }[];
}

export interface BackupSetResult extends Omit<SetContent, 'version'> {
  path: string;
  /** older sets removed */
  removed: string[];
}

type BackupConfig = Pick<EngineConfig, 'db' | 'dataDir' | 'pgUrl' | 'registryDir' | 'tenants'>;

const exists = (path: string): Promise<boolean> => lstat(path).then(() => true, (error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT') return false;
  throw error;
});

function absolute(path: string): string {
  // pnpm runs the command in apps/api, so a relative folder would not be where the operator expects it
  if (!isAbsolute(path)) throw new ValidationError(`Use a full path, not a relative one: ${path}`);
  return path;
}

/** Workspaces that really have data on this server, whether or not anything lists them. */
async function storedTenants(config: BackupConfig): Promise<string[]> {
  const manager = config.db === 'postgres'
    ? new PgTenantManager({ url: config.pgUrl! })
    : new PgliteTenantManager({ rootDir: config.dataDir! });
  try {
    return await manager.list();
  } finally {
    await manager.closeAll();
  }
}

async function readSet(path: string): Promise<SetContent | null> {
  if (!await exists(join(path, SET_FILE))) return null;
  const content = JSON.parse(await readFile(join(path, SET_FILE), 'utf8')) as SetContent;
  return content.version === 1 && Array.isArray(content.saved) && Array.isArray(content.failed) ? content : null;
}

/**
 * Backs up every workspace and the list of sign-ups into a new dated folder of `folder`, then keeps the `keep` newest
 * complete sets. One failed workspace does not stop the others, but the set then stays `.partial` and nothing old is
 * removed. A workspace that is known but has no data any more counts as failed.
 */
export async function backupAll(config: BackupConfig, folder: string, keep: number, now = new Date()): Promise<BackupSetResult> {
  if (!Number.isInteger(keep) || keep < 1) throw new ValidationError('SAMUD_BACKUP_KEEP must be a whole number of 1 or more');
  if (config.db === 'pglite' && (!config.dataDir || !await exists(config.dataDir))) {
    throw new ValidationError(`No data folder at ${config.dataDir ?? ':memory:'}; set SAMUD_DATA_DIR to the full path the API uses`);
  }
  const root = absolute(folder);
  const stored = await storedTenants(config);
  if (!stored.length) throw new ValidationError('No workspace has data to back up; check that the settings are the ones the API uses');
  const signedUp = new PlatformTenantRegistry(config.registryDir).list().map((tenant) => tenant.slug);
  const registry = config.registryDir ? join(config.registryDir, REGISTRY_FILE) : null;
  const hasRegistry = registry !== null && await exists(registry);

  await mkdir(root, { recursive: true, mode: 0o700 });
  const sets = (await readdir(root, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  const complete = sets.filter((name) => SET_NAME.test(name));
  const savedBefore = new Set((await Promise.all(complete.map((name) => readSet(join(root, name))))).flatMap((set) => set?.saved ?? []));

  const content: SetContent = { version: 1, saved: [], empty: [], failed: [] };
  for (const tenant of new Set([...config.tenants, ...signedUp])) {
    if (stored.includes(tenant)) continue;
    if (signedUp.includes(tenant) || savedBefore.has(tenant)) content.failed.push({ tenant, reason: 'its data is missing; restore it from an older backup' });
    else content.empty.push(tenant);
  }
  if (!hasRegistry && stored.some((tenant) => !config.tenants.has(tenant))) {
    content.failed.push({ tenant: REGISTRY_FILE, reason: `the list of sign-ups is not in ${config.registryDir ?? 'any folder'}; set SAMUD_REGISTRY_DIR to the full path the API uses` });
  }

  const name = `samud-${now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}`;
  const partial = join(root, `${name}.partial`);
  await mkdir(partial, { mode: 0o700 });
  for (const tenant of stored) {
    try {
      if (config.db === 'postgres') await backupPgTenant(tenant, config.pgUrl!, join(partial, tenant));
      else await backupOfflinePgliteTenant(tenant, config.dataDir!, join(partial, tenant));
      content.saved.push(tenant);
    } catch (error) {
      content.failed.push({ tenant, reason: error instanceof ValidationError ? error.message : 'check permissions, disk space and database health' });
    }
  }
  if (hasRegistry) await copyFile(registry, join(partial, REGISTRY_FILE));
  await writeFile(join(partial, SET_FILE), JSON.stringify(content, null, 2), { flag: 'wx', mode: 0o600 });
  if (content.failed.length) return { ...content, path: partial, removed: [] };

  const path = join(root, name);
  await rename(partial, path);
  const kept = [...complete, name].slice(-keep);
  // an incomplete set is removed only when it is older than every complete one that stays
  const old = sets.filter((set) => !kept.includes(set) && (SET_NAME.test(set) || (PARTIAL_NAME.test(set) && set < kept[0]!)));
  for (const set of old) await rm(join(root, set), { recursive: true, force: true });
  return { ...content, path, removed: old };
}

/** Restores every workspace of a complete PGlite backup set into a new data folder. The live data is never touched. */
export async function recoverAll(config: BackupConfig, set: string, newDataRoot: string): Promise<string[]> {
  if (config.db !== 'pglite' || !config.dataDir) throw new ValidationError('recover-all is for PGlite; use recover-postgres for each workspace');
  const source = absolute(set);
  const target = absolute(newDataRoot);
  const content = await readSet(source);
  if (!content) throw new ValidationError(`Not a finished backup: ${SET_FILE} is missing in the folder`);
  if (content.failed.length) {
    throw new ValidationError(`This backup is not complete (${content.failed.map((f) => f.tenant).join(', ')}). Use a complete one, or recover-staged for one workspace.`);
  }
  await mkdir(target, { mode: 0o700 });
  try {
    for (const tenant of content.saved) {
      const part = join(target, `.restoring-${tenant}`);
      await recoverOfflinePgliteTenant(tenant, config.dataDir, join(source, tenant), part);
      await rename(join(part, tenant), join(target, tenant));
      await rm(part, { recursive: true, force: true });
    }
    if (await exists(join(source, REGISTRY_FILE))) await copyFile(join(source, REGISTRY_FILE), join(target, REGISTRY_FILE));
  } catch (error) {
    await rm(target, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  return content.saved;
}
