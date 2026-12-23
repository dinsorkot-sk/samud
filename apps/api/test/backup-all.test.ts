import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MetadataStore, PgliteTenantManager } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { backupAll, recoverAll } from '../src/engine/backup-all';

// opens and copies real database folders on disk, which is slow on a busy machine
const slow = 180_000;

describe('backup of every workspace', () => {
  let work: string;
  let live: string;
  const config = () => ({ db: 'pglite' as const, pgUrl: null, dataDir: live, registryDir: live, tenants: new Set(['never-opened']) });

  beforeAll(async () => {
    work = await mkdtemp(join(tmpdir(), 'samud-backup-all-'));
    live = join(work, 'live');
    await mkdir(live);
    const manager = new PgliteTenantManager({ rootDir: live });
    const handle = await manager.open('shop-a');
    await MetadataStore.for(handle).createModel({ name: 'x_document', fields: { x_state: { type: 'char' } } });
    await handle.env({ uid: 1 }).model('x_document').create({ x_state: 'posted' });
    await manager.closeAll();
    await writeFile(join(live, 'platform-tenants.json'), JSON.stringify([
      { slug: 'shop-a', name: 'Shop A', plan: 'pro', status: 'active', createdAt: '2026-01-01T00:00:00.000Z' },
    ]));
    await writeFile(join(live, 'license.json'), JSON.stringify({ key: 'example' }));
  }, slow);
  afterAll(() => rm(work, { recursive: true, force: true }));

  it('saves workspaces made by sign-up, restores them elsewhere, and keeps only the newest sets', async () => {
    const folder = join(work, 'backups');
    await mkdir(join(folder, 'my own files'), { recursive: true });
    const first = await backupAll(config(), folder, 2, new Date('2026-01-01T00:00:00Z'));
    expect(first).toMatchObject({ saved: ['shop-a'], empty: ['never-opened'], failed: [], removed: [] });
    await backupAll(config(), folder, 2, new Date('2026-01-02T00:00:00Z'));
    const third = await backupAll(config(), folder, 2, new Date('2026-01-03T00:00:00Z'));
    expect(third.removed).toEqual(['samud-20260101-000000']);
    expect((await readdir(folder)).sort()).toEqual(['my own files', 'samud-20260102-000000', 'samud-20260103-000000']);

    const target = join(work, 'restored');
    expect(await recoverAll(config(), third.path, target)).toEqual(['shop-a']);
    expect((await readdir(target)).sort()).toEqual(['license.json', 'platform-tenants.json', 'shop-a']);
    expect(await readFile(join(target, 'platform-tenants.json'), 'utf8')).toContain('Shop A');
    const restored = new PgliteTenantManager({ rootDir: target });
    try {
      const documents = (await restored.open('shop-a')).env({ uid: 1 }).model('x_document');
      expect(await (await documents.search([])).read(['x_state'])).toMatchObject([{ x_state: 'posted' }]);
    } finally {
      await restored.closeAll();
    }
    await expect(recoverAll(config(), third.path, target)).rejects.toMatchObject({ code: 'EEXIST' });
  }, slow);

  it('does not count a set as a backup when a workspace fails or its data is gone', async () => {
    const folder = join(work, 'partial');
    await backupAll(config(), folder, 1, new Date('2026-01-01T00:00:00Z'));
    const registry = join(work, 'registry');
    await mkdir(registry);
    await writeFile(join(registry, 'platform-tenants.json'), JSON.stringify([{ slug: 'shop-a' }, { slug: 'lost-shop' }]));
    const result = await backupAll({ ...config(), registryDir: registry }, folder, 1, new Date('2026-01-02T00:00:00Z'));
    expect(result.saved).toEqual(['shop-a']);
    expect(result.failed.map((f) => f.tenant)).toEqual(['lost-shop']);
    expect(result.removed).toEqual([]);
    expect((await readdir(folder)).sort()).toEqual(['samud-20260101-000000', 'samud-20260102-000000.partial']);
    await expect(recoverAll(config(), result.path, join(work, 'from-partial'))).rejects.toThrow(/not complete \(lost-shop\)/);

    // the wrong folder for the list of sign-ups is an error, not a silent gap
    const noList = await backupAll({ ...config(), registryDir: join(work, 'nowhere') }, folder, 1, new Date('2026-01-03T00:00:00Z'));
    expect(noList.failed.map((f) => f.tenant)).toEqual(['platform-tenants.json']);
    // settings that point to another server must not push the real backups out
    const other = join(work, 'other');
    const manager = new PgliteTenantManager({ rootDir: other });
    await manager.open('dev');
    await manager.closeAll();
    const wrong = { ...config(), dataDir: other, registryDir: other, tenants: new Set(['dev']) };
    const wrongServer = await backupAll(wrong, folder, 1, new Date('2026-01-03T12:00:00Z'));
    expect(wrongServer.failed.map((f) => f.tenant)).toEqual(['shop-a', 'platform-tenants.json']);
    expect(await readdir(folder)).toContain('samud-20260101-000000');

    // the next complete set replaces the old one and the incomplete ones before it
    const good = await backupAll(config(), folder, 1, new Date('2026-01-04T00:00:00Z'));
    expect(good.removed).toHaveLength(4);
    expect(await readdir(folder)).toEqual(['samud-20260104-000000']);
  }, slow);

  it('skips a workspace that was removed on purpose', async () => {
    const registry = join(work, 'registry');
    const result = await backupAll({ ...config(), registryDir: registry }, join(work, 'ignored'), 1, new Date(), new Set(['lost-shop']));
    expect(result).toMatchObject({ saved: ['shop-a'], failed: [], ignored: [], licensed: true });
  }, slow);

  it('leaves out an ignored leftover, but never a workspace that is in use', async () => {
    const other = join(work, 'leftover');
    const manager = new PgliteTenantManager({ rootDir: other });
    await manager.open('dev');
    await manager.open('shop-x');
    await manager.closeAll();
    const server = { ...config(), dataDir: other, registryDir: other, tenants: new Set(['dev']) };
    const ignore = new Set(['shop-x']);
    const before = await backupAll(server, join(work, 'leftover-1'), 1, new Date(), ignore);
    expect(before).toMatchObject({ saved: ['dev'], ignored: ['shop-x'], failed: [], licensed: false });
    await writeFile(join(other, 'platform-tenants.json'), JSON.stringify([{ slug: 'shop-x' }]));
    const after = await backupAll(server, join(work, 'leftover-2'), 1, new Date(), ignore);
    expect([...after.saved].sort()).toEqual(['dev', 'shop-x']);
    expect(after.ignored).toEqual([]);
  }, slow);

  it('refuses relative folders and restores on a server that has no data yet', async () => {
    await expect(backupAll(config(), 'backups', 1)).rejects.toThrow(/full path/);
    const set = await backupAll(config(), join(work, 'moved'), 1);
    expect(await recoverAll({ ...config(), dataDir: join(work, 'new-server') }, set.path, join(work, 'on-new-server'))).toEqual(['shop-a']);
  }, slow);
});
