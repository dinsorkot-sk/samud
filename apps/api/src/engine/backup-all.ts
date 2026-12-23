import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import {
  backupOfflinePgliteTenant, backupPgTenant, PgliteTenantManager, PgTenantManager, recoverOfflinePgliteTenant, ValidationError,
} from '@samud/engine';
import type { EngineConfig } from './config';
import { PlatformTenantRegistry } from './platform-tenants';

export const REGISTRY_FILE = 'platform-tenants.json';
/** the licence activated in the app; without it a restored server falls back to the starter limits */
const LICENSE_FILE = 'license.json';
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
  /** left out because of `ignore` */
  ignored: string[];
  licensed: boolean;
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

const readIfExists = (path: string): Promise<Buffer | null> => readFile(path).catch((error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT') return null;
  throw error;
});

async function readSet(path: string): Promise<SetContent | null> {
  if (!await exists(join(path, SET_FILE))) return null;
  const content = JSON.parse(await readFile(join(path, SET_FILE), 'utf8')) as SetContent;
  return content.version === 1 && Array.isArray(content.saved) && Array.isArray(content.failed) ? content : null;
}

/**
 * Backs up every workspace and the list of sign-ups into a new dated folder of `folder`, then keeps the `keep` newest
 * complete sets. One failed workspace does not stop the others, but the set then stays `.partial` and nothing old is
 * removed. A workspace that is known, or is in an older set, but has no data any more counts as failed: the settings may
 * point to the wrong server. `ignore` names workspaces that were removed or left over on purpose; one that is in use
 * (listed, with data) is saved anyway, because a leftover name can later belong to a real customer.
 */
export async function backupAll(
  config: BackupConfig, folder: string, keep: number, now = new Date(), ignore: ReadonlySet<string> = new Set(),
): Promise<BackupSetResult> {
  if (!Number.isInteger(keep) || keep < 1) throw new ValidationError('SAMUD_BACKUP_KEEP must be a whole number of 1 or more');
  if (config.db === 'pglite' && (!config.dataDir || !await exists(config.dataDir))) {
    throw new ValidationError(`No data folder at ${config.dataDir ?? ':memory:'}; set SAMUD_DATA_DIR to the full path the API uses`);
  }
  const root = absolute(folder);
  // read before the workspaces are listed: a sign-up during the backup must not be in the list without its data
  const signedUp = new PlatformTenantRegistry(config.registryDir).list().map((tenant) => tenant.slug);
  const registry = config.registryDir ? await readIfExists(join(config.registryDir, REGISTRY_FILE)) : null;
  const license = config.dataDir && config.dataDir !== ':memory:' ? await readIfExists(join(config.dataDir, LICENSE_FILE)) : null;
  const inUse = new Set([...config.tenants, ...signedUp]);
  const found = await storedTenants(config);
  const stored = found.filter((tenant) => !ignore.has(tenant) || inUse.has(tenant));
  const ignored = found.filter((tenant) => !stored.includes(tenant));
  if (!stored.length) throw new ValidationError('No workspace has data to back up; check that the settings are the ones the API uses');

  await mkdir(root, { recursive: true, mode: 0o700 });
  const sets = (await readdir(root, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  const complete = sets.filter((name) => SET_NAME.test(name));
  const savedBefore = new Set((await Promise.all(complete.map((name) => readSet(join(root, name))))).flatMap((set) => set?.saved ?? []));

  const content: SetContent = { version: 1, saved: [], empty: [], failed: [] };
  for (const tenant of new Set([...config.tenants, ...signedUp, ...savedBefore])) {
    if (stored.includes(tenant) || ignore.has(tenant)) continue;
    if (signedUp.includes(tenant) || savedBefore.has(tenant)) content.failed.push({ tenant, reason: 'its data is missing here; check that the settings are the ones the API uses, or restore it from an older backup. Removed on purpose? Add it to SAMUD_BACKUP_IGNORE' });
    else content.empty.push(tenant);
  }
  const unlisted = stored.filter((tenant) => !config.tenants.has(tenant));
  const hadRegistry = complete.length > 0 && await exists(join(root, complete.at(-1)!, REGISTRY_FILE));
  if (!registry && (unlisted.length || hadRegistry)) {
    content.failed.push({
      tenant: REGISTRY_FILE,
      reason: `the list of sign-ups is not in ${config.registryDir ?? 'any folder'}; set SAMUD_REGISTRY_DIR to the full path the API uses.`
        + (unlisted.length ? ` Not in SAMUD_TENANTS: ${unlisted.join(', ')}. If one is an unused leftover, add it to SAMUD_BACKUP_IGNORE` : ''),
    });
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
  if (registry) await writeFile(join(partial, REGISTRY_FILE), registry, { mode: 0o600 });
  if (license) await writeFile(join(partial, LICENSE_FILE), license, { mode: 0o600 });
  await writeFile(join(partial, SET_FILE), JSON.stringify(content, null, 2), { flag: 'wx', mode: 0o600 });
  if (content.failed.length) return { ...content, path: partial, ignored, licensed: license !== null, removed: [] };

  const path = join(root, name);
  await rename(partial, path);
  const kept = [...complete, name].slice(-keep);
  // an incomplete set is removed only when it is older than every complete one that stays
  const old = sets.filter((set) => !kept.includes(set) && (SET_NAME.test(set) || (PARTIAL_NAME.test(set) && set < kept[0]!)));
  for (const set of old) await rm(join(root, set), { recursive: true, force: true });
  return { ...content, path, ignored, licensed: license !== null, removed: old };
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
    for (const file of [REGISTRY_FILE, LICENSE_FILE]) {
      const bytes = await readIfExists(join(source, file));
      if (bytes) await writeFile(join(target, file), bytes, { mode: 0o600 });
    }
  } catch (error) {
    await rm(target, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  return content.saved;
}
