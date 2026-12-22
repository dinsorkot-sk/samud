import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PoolConfig } from 'pg';

type FakePoolState = { options: PoolConfig };

const fake = { pools: [] as FakePoolState[], query: vi.fn(), spawn: vi.fn() };

vi.mock('pg', async (importOriginal) => {
  const actual = await importOriginal<typeof import('pg')>();
  class FakeClient {
    releasedWith?: Error;
    on() { return this; }
    removeListener() { return this; }
    query(sql: string, params: unknown[] = []) { return fake.query(sql, params, this); }
    release(error?: Error) { this.releasedWith = error; }
  }
  class FakePool {
    options: PoolConfig;
    constructor(options: PoolConfig) { this.options = options; fake.pools.push(this); }
    on() { return this; }
    query(sql: string, params: unknown[] = []) { return fake.query(sql, params, this); }
    async connect() { return new FakeClient(); }
    async end() {}
  }
  return { ...actual, Pool: FakePool, Client: FakeClient };
});

vi.mock('node:child_process', () => ({ spawn: fake.spawn }));

let api: typeof import('../src/index.js');

describe('PostgreSQL backup unit behavior with fake database and process boundaries', () => {
  let root: string;

  beforeAll(async () => { api = await import('../src/index.js'); });

  beforeEach(async () => {
    fake.pools.length = 0;
    fake.query.mockReset();
    fake.spawn.mockReset();
    fake.query.mockImplementation(async (sql: string, _params: unknown[], pool: FakePoolState) => {
      if (sql.includes('system_identifier')) return { rows: [{ id: pool.options.connectionString.includes('target.test') ? '2002' : '1001' }] };
      if (sql.includes("to_regclass('public.nx_model')")) return { rows: [{ metadata: 'nx_model', modules: 'nx_module' }] };
      if (sql.includes('pg_catalog.pg_database')) return { rows: [] };
      return { rows: [] };
    });
    root = await mkdtemp(join(tmpdir(), 'samud-pg-backup-unit-'));
  });

  it('backs up, verifies the archive hash, then restores to a different cluster', async () => {
    const archiveDir = join(root, 'tenant-archive');
    const dumpBytes = Buffer.from('fake pg custom archive');
    fake.spawn.mockImplementation((tool: string, args: string[]) => {
      const listeners: Record<string, ((value?: unknown) => void)[]> = {};
      const child = { on(event: string, listener: (value?: unknown) => void) { (listeners[event] ??= []).push(listener); return child; } };
      const emit = (event: string, value?: unknown) => listeners[event]?.forEach((listener) => listener(value));
      if (tool === 'pg_dump') {
        const fileIndex = args.indexOf('--file');
        void writeFile(args[fileIndex + 1], dumpBytes).then(() => emit('close', 0));
      } else {
        queueMicrotask(() => emit('close', 0));
      }
      return child;
    });

    await api.backupPgTenant('north-1', 'postgres://admin:secret@source.test:5432/postgres', archiveDir);
    const manifest = JSON.parse(await readFile(join(archiveDir, 'manifest.json'), 'utf8'));
    expect(manifest).toMatchObject({ version: 1, backend: 'postgres', tenant: 'north-1', sourceCluster: '1001' });
    expect(manifest.sha256).toBe(createHash('sha256').update(dumpBytes).digest('hex'));

    await api.recoverPgTenant('north-1', 'postgres://admin:secret@target.test:5432/postgres', archiveDir);
    expect(fake.spawn.mock.calls.map(([tool]) => tool)).toEqual(['pg_dump', 'pg_restore']);
    expect(fake.query.mock.calls.map(([sql]) => sql).filter((sql: string) => sql.startsWith('CREATE DATABASE'))).toHaveLength(1);
    expect(fake.query.mock.calls.map(([sql]) => sql).filter((sql: string) => sql.startsWith('REVOKE CONNECT'))).toHaveLength(1);
  });

  it('removes a partial archive and reports a process start error', async () => {
    fake.spawn.mockImplementation(() => {
      const listeners: Record<string, ((value?: unknown) => void)[]> = {};
      const child = { on(event: string, listener: (value?: unknown) => void) { (listeners[event] ??= []).push(listener); return child; } };
      queueMicrotask(() => listeners.error?.forEach((listener) => listener(new Error('spawn ENOENT'))));
      return child;
    });
    const archiveDir = join(root, 'failed-archive');
    await expect(api.backupPgTenant('north-1', 'postgres://admin:secret@source.test:5432/postgres', archiveDir))
      .rejects.toThrow(/Could not start pg_dump/);
    await expect(access(archiveDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects an archive whose checksum no longer matches', async () => {
    const archiveDir = join(root, 'tampered-archive');
    const dumpPath = join(archiveDir, 'tenant.dump');
    const manifestPath = join(archiveDir, 'manifest.json');
    const dumpBytes = Buffer.from('original archive');
    await mkdir(archiveDir);
    await writeFile(dumpPath, 'tampered archive');
    await writeFile(manifestPath, JSON.stringify({ version: 1, backend: 'postgres', tenant: 'north-1', sourceCluster: '1001', sha256: createHash('sha256').update(dumpBytes).digest('hex') }));
    await expect(api.recoverPgTenant('north-1', 'postgres://admin@target.test:5432/postgres', archiveDir))
      .rejects.toThrow(/tenant or file checksum/);
  });

  afterEach(async () => { await rm(root, { recursive: true, force: true }); });
});
