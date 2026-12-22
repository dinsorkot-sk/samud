import 'reflect-metadata';
import type { TenantHandle } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineService } from '../src/engine/engine.service';
import { PacksService, type StarterPack } from '../src/engine/packs.service';

describe('th_accounting T1 seed accounts upgrade & adoption (#73)', { timeout: 120_000 }, () => {
  const TENANT = `acc_seeds_${Date.now().toString(36)}`;
  let engine: EngineService;
  let packs: PacksService;
  let handle: TenantHandle;
  let companyA: number;
  let companyB: number;

  beforeAll(async () => {
    vi.stubEnv('SAMUD_DB', 'pglite');
    vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
    vi.stubEnv('SAMUD_TENANTS', TENANT);
    vi.stubEnv('SAMUD_MODULES', 'base');

    engine = new EngineService();
    packs = new PacksService();
    handle = await engine.tenant(TENANT);
    const su = handle.env({ uid: 1 });
    [companyA] = (await su.model('res.company').search([], { limit: 1, order: 'id' })).ids;
    [companyB] = (await su.model('res.company').create({ name: 'Second Branch Co.' })).ids;
    expect(companyA).toBeGreaterThan(0);
    expect(companyB).toBeGreaterThan(0);
  }, 120_000);

  afterAll(async () => {
    await engine?.onApplicationShutdown();
    vi.unstubAllEnvs();
  });

  it('upgrades th_accounting from 1.0.0 for two companies, seeds 2110/5110/5120, and adopts manual accounts', async () => {
    const freshEnv = async () => handle.env({ uid: 1 });
    const latestPack = await packs.load('th_accounting');

    // Simulate v1.0.0 before T1 seeds (2110, 5110, 5120) were added
    const t1Ids = new Set(['acc_grir', 'acc_price_variance', 'acc_stock_adjustment']);
    const v1Pack: StarterPack = {
      ...latestPack,
      version: '1.0.0',
      steps: latestPack.steps.filter((s) => !('record' in s && t1Ids.has(s.record.id))),
    };

    await packs.apply(handle, freshEnv, v1Pack, { company: companyA! });
    await packs.apply(handle, freshEnv, v1Pack, { company: companyB! });

    const su = handle.env({ uid: 1 });
    // Before upgrade, 2110/5110/5120 do not exist in companyA
    const preA = await su.model('x_account').searchRead(
      [['x_company_id', '=', companyA], ['x_code', 'in', ['2110', '5110', '5120']]],
      ['x_code'],
    );
    expect(preA).toEqual([]);

    // 61-L1: Create a manual 2110 account in companyB before upgrading to verify adoptBy
    const [manualGrirId] = (await su.model('x_account').create({
      x_code: '2110',
      x_name: 'Manual GR/IR',
      x_type: 'liability',
      x_company_id: companyB,
    })).ids;
    expect(manualGrirId).toBeGreaterThan(0);

    // Upgrade both companies to current th_accounting (includes 1.1.0+ T1 seeds)
    await packs.apply(handle, freshEnv, latestPack, { company: companyA! });
    await packs.apply(handle, freshEnv, latestPack, { company: companyB! });

    for (const cid of [companyA!, companyB!]) {
      const rows = await su.model('x_account').searchRead(
        [['x_company_id', '=', cid], ['x_code', 'in', ['2110', '5110', '5120']]],
        ['x_code', 'x_type', 'x_name'],
      );
      const byCode = new Map(rows.map((r) => [r.x_code, r]));
      expect(byCode.get('2110')?.x_type).toBe('liability');
      expect(byCode.get('5110')?.x_type).toBe('expense');
      expect(byCode.get('5120')?.x_type).toBe('expense');
    }

    // Adopted manual account in companyB keeps its existing row/name (noupdate: true)
    const [adoptedB] = await su.model('x_account').browse(manualGrirId!).read(['x_name', 'x_type']);
    expect(adoptedB?.x_name).toBe('Manual GR/IR');
    expect(adoptedB?.x_type).toBe('liability');
  }, 120_000);
});
