import { appendFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';
import { AttachmentService, backupOfflinePgliteTenant, MetadataStore, PgliteTenantManager, recoverOfflinePgliteTenant } from '../src/index.js';

// Both tests open real disk-backed PGlite tenants (about 8 s to bootstrap a new one when the machine is idle) and copy or
// dump the data directory, so they are I/O and CPU bound and several times slower under load. Measured alone: first test
// about 40 s, second about 12 s. A shared bootstrapped template copied per test was tried and was not cheaper: dumping a
// freshly copied data directory costs more than the bootstrap it saves. So the limit is explicit, not the 30 s default.
const diskBackedRestoreTimeoutMs = 180_000;

describe('PGlite tenant snapshot proof', () => {
  it('backs up and recovers a disk-backed tenant into a new root with manifest checks', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'samud-offline-recovery-'));
    const live = join(workspace, 'live');
    const archive = join(workspace, 'archive');
    const staging = join(workspace, 'staging');
    const name = 'tenant-offline';
    const manager = new PgliteTenantManager({ rootDir: live });
    const recovered = new PgliteTenantManager({ rootDir: staging });
    try {
      await mkdir(live);
      const handle = await manager.open(name);
      await MetadataStore.for(handle).createModel({ name: 'x_document', fields: { x_state: { type: 'char' } } });
      const env = handle.env({ uid: 1 });
      const id = (await env.model('x_document').create({ x_state: 'posted' })).ids[0]!;
      const attachment = await new AttachmentService(env).add({
        model: 'x_document', recordId: id, name: 'proof.bin',
        mimetype: 'application/octet-stream', data: new Uint8Array([0, 255, 127]),
      });
      await manager.closeAll();
      await expect(backupOfflinePgliteTenant(name, live, join(live, 'unsafe'))).rejects.toThrow(/outside/);
      await backupOfflinePgliteTenant(name, live, archive);
      await expect(backupOfflinePgliteTenant(name, live, archive)).rejects.toMatchObject({ code: 'EEXIST' });
      await expect(recoverOfflinePgliteTenant('other-tenant', live, archive, staging)).rejects.toThrow(/tenant or file checksums/);
      await recoverOfflinePgliteTenant(name, live, archive, staging);
      await expect(recoverOfflinePgliteTenant(name, live, archive, staging)).rejects.toMatchObject({ code: 'EEXIST' });
      const restored = await recovered.open(name);
      expect(await restored.env({ uid: 1 }).model('x_document').browse(id).read(['x_state']))
        .toEqual([{ id, x_state: 'posted' }]);
      expect(await restored.driver.query({
        text: "SELECT encode(data, 'hex') AS bytes FROM nx_attachment WHERE id = $1", params: [attachment],
      })).toEqual([{ bytes: '00ff7f' }]);
      const manifest = JSON.parse(await readFile(join(archive, 'manifest.json'), 'utf8')) as { files: { path: string }[] };
      await appendFile(join(archive, 'data', manifest.files[0]!.path), 'corrupted');
      await expect(recoverOfflinePgliteTenant(name, live, archive, join(workspace, 'corrupted'))).rejects.toThrow(/checksums/);
    } finally {
      await recovered.closeAll();
      await manager.closeAll();
      await rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, diskBackedRestoreTimeoutMs);

  it('restores engine metadata, posted data and attachment bytes from offline storage', async () => {
    const rootDir = await mkdtemp(join(tmpdir(), 'samud-snapshot-proof-'));
    const tenant = 'snapshot-source';
    const manager = new PgliteTenantManager({ rootDir });
    try {
      const source = await manager.open(tenant);
      await MetadataStore.for(source).createModel({
        name: 'x_snapshot_document',
        fields: { x_state: { type: 'char', required: true } },
      });
      const env = source.env({ uid: 1 });
      const model = env.model('x_snapshot_document');
      const [documentId] = (await model.create({ x_state: 'posted' })).ids;
      const attachmentId = await new AttachmentService(env).add({
        model: 'x_snapshot_document',
        recordId: documentId!,
        name: 'proof.bin',
        mimetype: 'application/octet-stream',
        data: new Uint8Array([0, 255, 127]),
      });

      await manager.closeAll();
      const offlineSource = await PGlite.create(join(rootDir, tenant));
      let snapshot: Blob;
      try {
        snapshot = await offlineSource.dumpDataDir('gzip');
      } finally {
        await offlineSource.close();
      }

      const reopened = (await manager.open(tenant)).env({ uid: 1 });
      const original = reopened.model('x_snapshot_document').browse(documentId!);
      await original.write({ x_state: 'reversed' });

      // Only this test's self-produced archive is loaded and only into memory.
      const target = await PGlite.create({ loadDataDir: snapshot });
      try {
        expect((await target.query('SELECT name FROM nx_model WHERE name = $1', ['x_snapshot_document'])).rows)
          .toEqual([{ name: 'x_snapshot_document' }]);
        expect((await target.query('SELECT x_state FROM x_snapshot_document WHERE id = $1', [documentId])).rows)
          .toEqual([{ x_state: 'posted' }]);
        expect((await target.query("SELECT encode(data, 'hex') AS bytes FROM nx_attachment WHERE id = $1", [attachmentId])).rows)
          .toEqual([{ bytes: '00ff7f' }]);
        expect(await original.read(['x_state'])).toEqual([{ id: documentId, x_state: 'reversed' }]);
      } finally {
        await target.close();
      }
    } finally {
      await manager.closeAll();
      await rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, diskBackedRestoreTimeoutMs);
});
