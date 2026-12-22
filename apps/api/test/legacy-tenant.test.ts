import 'reflect-metadata';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ValidationError } from '@samud/engine';
import { Logger } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EngineService } from '../src/engine/engine.service';
import { PacksService, parseStarterPack } from '../src/engine/packs.service';

const SIMPLE_PACK = parseStarterPack(
  JSON.stringify({
    name: 'legacy_check',
    version: '1.0.0',
    title: 'Legacy check',
    description: 'Verifies removed legacy modules are refused',
    modules: ['base'],
    params: {},
    steps: [{ model: { name: 'x_legacy_probe', description: 'Probe' } }],
  }),
  'legacy-check.json',
);

describe('Legacy tenants with removed modules (#36)', () => {
  const dirs: string[] = [];
  const engines: EngineService[] = [];

  afterEach(async () => {
    for (const e of engines.splice(0)) await e.onApplicationShutdown();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('logs an unsupported warning at boot and refuses pack apply', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'samud-legacy-'));
    dirs.push(dataDir);
    const tenant = `legacy_${process.pid}`;
    process.env.SAMUD_DB = 'pglite';
    process.env.SAMUD_DATA_DIR = dataDir;
    process.env.SAMUD_TENANTS = tenant;
    process.env.SAMUD_MODULES = 'base';

    const first = new EngineService();
    engines.push(first);
    const h1 = await first.tenant(tenant);
    await h1.driver.query({
      text: `INSERT INTO nx_module (name, version, state, install_date) VALUES ($1, $2, 'installed', now())`,
      params: ['uom', '1.0.0'],
    });
    await first.onApplicationShutdown();
    engines.pop();

    const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const second = new EngineService();
    engines.push(second);
    const h2 = await second.tenant(tenant);

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("Legacy module 'uom' was removed in the generic-engine release and is unsupported; recreate this tenant instead of migrating"),
    );

    const packs = new PacksService();
    await expect(
      packs.apply(h2, async () => h2.env({ uid: 1 }), SIMPLE_PACK, {}),
    ).rejects.toThrow(ValidationError);
    await expect(
      packs.apply(h2, async () => h2.env({ uid: 1 }), SIMPLE_PACK, {}),
    ).rejects.toThrow(/uom.*create a new tenant/i);
  }, 60_000);
});
