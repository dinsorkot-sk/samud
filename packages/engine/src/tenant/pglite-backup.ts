import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ValidationError } from '../contracts/index.js';
import { PgliteDriver } from '../driver/pglite.js';
import { validTenant } from './manager.js';

interface ArchiveFile {
  path: string;
  sha256: string;
}

async function directory(path: string): Promise<string> {
  if (!(await lstat(path)).isDirectory()) throw new ValidationError('Backup paths must be real directories');
  return realpath(path);
}

/** The live folder a recovery must stay out of. On a new server it does not exist yet. */
async function liveRoot(path: string): Promise<string> {
  try {
    return await directory(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return resolve(path);
    throw error;
  }
}

function contains(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === '' || (path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path));
}

async function files(root: string, prefix = ''): Promise<ArchiveFile[]> {
  const result: ArchiveFile[] = [];
  const entries = await readdir(join(root, prefix), { withFileTypes: true });
  entries.sort((a, b) => a.name < b.name ? -1 : Number(a.name > b.name));
  for (const entry of entries) {
    const path = prefix ? prefix + '/' + entry.name : entry.name;
    if (entry.isDirectory()) {
      result.push(...await files(root, path));
    } else if (entry.isFile()) {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(join(root, path))) hash.update(chunk);
      result.push({ path, sha256: hash.digest('hex') });
    } else {
      throw new ValidationError('Backup data must contain regular files and directories only');
    }
  }
  return result;
}

async function copyData(source: string, target: string): Promise<void> {
  await mkdir(target, { mode: 0o700 });
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    if (entry.isDirectory()) await copyData(from, to);
    else if (entry.isFile()) await copyFile(from, to, constants.COPYFILE_EXCL);
    else throw new ValidationError('Backup data must contain regular files and directories only');
  }
}

async function verifyDatabase(path: string): Promise<void> {
  const driver = await PgliteDriver.open(path);
  try {
    const [row] = await driver.query<{ metadata: string | null; modules: string | null }>({
      text: "SELECT to_regclass('public.nx_model') AS metadata, to_regclass('public.nx_module') AS modules",
      params: [],
    });
    if (!row?.metadata || !row.modules) throw new ValidationError('Backup does not contain a SAMUD database');
  } finally {
    await driver.close();
  }
}

/** The operator must stop every process using the source PGlite data root before running a backup. */
export async function backupOfflinePgliteTenant(tenant: string, dataRoot: string, archiveDir: string): Promise<void> {
  if (!validTenant(tenant)) throw new ValidationError('Invalid tenant name');
  const root = await directory(dataRoot);
  const source = await directory(join(root, tenant));
  // Refuse accidental nested copies or archives that the application could discover as tenants.
  const target = await newPathOutside(archiveDir, root);
  const before = await files(source);
  await mkdir(target, { mode: 0o700 });
  try {
    const data = join(target, 'data');
    await copyData(source, data);
    const copied = await files(data);
    if (JSON.stringify(copied) !== JSON.stringify(before) || JSON.stringify(await files(source)) !== JSON.stringify(before)) {
      throw new ValidationError('PGlite data changed during backup; stop all writers before retrying');
    }
    await verifyDatabase(data);
    const manifest = { version: 1, backend: 'pglite', tenant, files: await files(data) };
    await writeFile(join(target, 'manifest.json'), JSON.stringify(manifest), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    await rm(target, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/** Recover into a new isolated data root. The caller must separately authorize any activation. */
export async function recoverOfflinePgliteTenant(tenant: string, dataRoot: string, archiveDir: string, recoveryRoot: string): Promise<void> {
  if (!validTenant(tenant)) throw new ValidationError('Invalid tenant name');
  const archive = await directory(archiveDir);
  const source = await directory(join(archive, 'data'));
  const manifestPath = join(archive, 'manifest.json');
  if (!(await lstat(manifestPath)).isFile()) throw new ValidationError('Invalid backup manifest');
  const manifest: unknown = JSON.parse(await readFile(manifestPath, 'utf8'));
  const expected = { version: 1, backend: 'pglite', tenant, files: await files(source) };
  if (JSON.stringify(manifest) !== JSON.stringify(expected)) throw new ValidationError('Backup tenant or file checksums do not match');
  const target = await newPathOutside(recoveryRoot, await liveRoot(dataRoot));
  if (contains(archive, target)) throw new ValidationError('Recovery must be outside the backup directory');
  await mkdir(target, { mode: 0o700 });
  try {
    const data = join(target, tenant);
    await copyData(source, data);
    if (JSON.stringify(await files(data)) !== JSON.stringify(expected.files)) {
      throw new ValidationError('Backup checksum changed during recovery');
    }
    await verifyDatabase(data);
  } catch (error) {
    await rm(target, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

async function newPathOutside(path: string, root: string): Promise<string> {
  const absolute = resolve(path);
  const parent = await directory(resolve(absolute, '..'));
  const target = join(parent, relative(resolve(absolute, '..'), absolute));
  if (contains(root, target)) throw new ValidationError('Backup and recovery paths must be outside the live data root');
  return target;
}
