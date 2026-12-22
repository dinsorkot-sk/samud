import { randomBytes } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AttachmentService, backupPgTenant, MetadataStore, PgTenantManager, recoverPgTenant,
} from '../../src/index.js';
import { pgUrl } from './helpers.js';

const run = process.env.SAMUD_RUN_PG_RECOVERY === '1';

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => typeof address === 'object' && address ? resolve(address.port) : reject(new Error('No test port')));
    });
  });
}

describe.skipIf(!run)('PostgreSQL tenant recovery exercise', () => {
  it('recovers the archive to a distinct PostgreSQL cluster without replacing any tenant', async () => {
    if (!pgUrl || process.env.SAMUD_TEST_PG_URL) throw new Error('Recovery exercise requires two isolated local PostgreSQL clusters');
    const { default: EmbeddedPostgres } = await import('embedded-postgres');
    const workspace = await mkdtemp(join(tmpdir(), 'samud-pg-recovery-'));
    const port = await freePort();
    const password = randomBytes(12).toString('hex');
    const scratch = new EmbeddedPostgres({
      databaseDir: join(workspace, 'pg'), port, user: 'postgres', password,
      persistent: false, authMethod: 'scram-sha-256',
      onLog: () => undefined, onError: () => undefined,
    });
    const targetUrl = `postgres://postgres:${password}@127.0.0.1:${port}/postgres`;
    const source = new PgTenantManager({ url: pgUrl });
    const target = new PgTenantManager({ url: targetUrl });
    const tenant = 'rehearsal';
    const archive = join(workspace, 'archive');
    try {
      await scratch.initialise();
      await scratch.start();
      const handle = await source.open(tenant);
      await MetadataStore.for(handle).createModel({ name: 'x_document', fields: { x_state: { type: 'char' } } });
      const env = handle.env({ uid: 1 });
      const doc = await env.model('x_document').create({ x_state: 'posted' });
      const attachment = await new AttachmentService(env).add({
        model: 'x_document', recordId: doc.ids[0]!, name: 'proof.bin',
        mimetype: 'application/octet-stream', data: new Uint8Array([0, 255, 127]),
      });
      const started = performance.now();
      await backupPgTenant(tenant, pgUrl, archive);
      const backedUp = performance.now();
      const occupied = join(workspace, 'occupied');
      await mkdir(occupied);
      await writeFile(join(occupied, 'tenant.dump'), 'leave this file intact');
      await expect(backupPgTenant(tenant, pgUrl, occupied)).rejects.toMatchObject({ code: 'EEXIST' });
      expect(await readFile(join(occupied, 'tenant.dump'), 'utf8')).toBe('leave this file intact');
      await expect(recoverPgTenant(tenant, pgUrl, archive)).rejects.toThrow(/different PostgreSQL cluster/);
      await expect(recoverPgTenant('other', targetUrl, archive)).rejects.toThrow(/tenant or file checksum/);
      await doc.write({ x_state: 'reversed' });
      const recovering = performance.now();
      await recoverPgTenant(tenant, targetUrl, archive);
      console.info({ backupMs: Math.round(backedUp - started), restoreMs: Math.round(performance.now() - recovering) });
      await expect(recoverPgTenant(tenant, targetUrl, archive)).rejects.toThrow(/already exists/);
      const restored = await target.open(tenant);
      expect(await restored.env({ uid: 1 }).model('x_document').browse(doc.ids[0]!).read(['x_state']))
        .toEqual([{ id: doc.ids[0], x_state: 'posted' }]);
      expect(await restored.driver.query({
        text: "SELECT encode(data, 'hex') AS bytes FROM nx_attachment WHERE id = $1", params: [attachment],
      })).toEqual([{ bytes: '00ff7f' }]);
      expect((await doc.read(['x_state']))[0]?.x_state).toBe('reversed');
      await appendFile(join(archive, 'tenant.dump'), 'corrupted');
      await expect(recoverPgTenant(tenant, targetUrl, archive)).rejects.toThrow(/checksum/);
    } finally {
      await Promise.all([source.closeAll(), target.closeAll()]);
      await scratch.stop().catch(() => undefined);
      await rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 120_000);
});
