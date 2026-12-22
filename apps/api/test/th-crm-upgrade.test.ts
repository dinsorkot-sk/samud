import 'reflect-metadata';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ServerActionService, type Env, type TenantHandle } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineService } from '../src/engine/engine.service';
import { PacksService, parseStarterPack } from '../src/engine/packs.service';

/**
 * #73 upgrade: a tenant on th_crm 1.1.0 (the stage seeds are noupdate, so the Lost stage keeps x_is_lost = false and
 * activities may have no company) is upgraded to the current pack. The data steps flag the Lost stage, give planned
 * activities without a company the pack's company, and stop the removed done-date actions from running.
 */
describe('th_crm upgrade from 1.1.0 (#73)', { timeout: 300_000 }, () => {
  const TENANT = `crm_upgrade_${Date.now().toString(36)}`;
  let engine: EngineService;
  let packs: PacksService;
  let handle: TenantHandle;
  let su: Env;
  let company: number;
  const fresh = async () => handle.env({ uid: 1 });

  beforeAll(async () => {
    vi.stubEnv('SAMUD_DB', 'pglite');
    vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
    vi.stubEnv('SAMUD_TENANTS', TENANT);
    vi.stubEnv('SAMUD_MODULES', 'base');
    engine = new EngineService();
    packs = new PacksService();
    handle = await engine.tenant(TENANT);
    su = handle.env({ uid: 1 });
    [company] = (await su.model('res.company').search([], { limit: 1, order: 'id' })).ids;
    for (const name of ['th_accounting', 'th_product', 'th_inventory', 'th_sales'] as const) {
      await packs.apply(handle, fresh, await packs.load(name), { company: company! });
    }
    const old = parseStarterPack(await readFile(join(__dirname, 'fixtures/packs/th-crm-1.1.0.json'), 'utf8'), 'th-crm-1.1.0.json');
    expect(old.version).toBe('1.1.0');
    await packs.apply(handle, fresh, old, { company: company! });
  }, 360_000);

  afterAll(async () => {
    await engine?.onApplicationShutdown();
    vi.unstubAllEnvs();
  });

  it('backfills x_is_lost, activity companies and neutralizes removed actions', async () => {
    const env = await fresh();
    const [newStage] = (await env.model('x_crm_stage').search([['x_name', '=', 'New']], { limit: 1 })).ids;
    const [leadId] = (await env.model('x_crm_lead').create({ x_name: 'Legacy lead', x_stage_id: newStage, x_user_id: false, x_company_id: company })).ids;
    const [planned] = (await env.model('x_crm_activity').create({ x_lead_id: leadId, x_summary: 'Legacy call', x_activity_type: 'call', x_date_deadline: '2026-12-15', x_user_id: false, x_company_id: false })).ids;
    const newAct = (vals: Record<string, unknown>) => env.model('x_crm_activity').create({
      x_summary: 'Legacy', x_activity_type: 'call', x_date_deadline: '2026-12-15', x_user_id: false, x_company_id: false, ...vals,
    }).then((r) => r.ids[0]!);
    // a lead without company and a done activity without company (x_lead_id is required, so every activity has a lead)
    const [noCompanyLead] = (await env.model('x_crm_lead').create({ x_name: 'No company lead', x_stage_id: newStage, x_user_id: false, x_company_id: false })).ids;
    const onNoCompanyLead = await newAct({ x_lead_id: noCompanyLead });
    const doneAct = await newAct({ x_lead_id: leadId });
    await new ServerActionService(env).run('th_crm.activity_mark_done', { model: 'x_crm_activity', ids: [doneAct] });
    // the Lost stage was renamed: the backfill still finds it through its external id
    const [lostStageId] = (await env.model('x_crm_stage').search([['x_name', '=', 'Lost']], { limit: 1 })).ids;
    await env.model('x_crm_stage').browse(lostStageId!).write({ x_name: 'Closed Lost' });

    const pack = await packs.load('th_crm');
    await packs.apply(handle, fresh, pack, { company: company! });
    const after = await fresh();
    const companyOf = async (id: number) => {
      const [row] = await after.model('x_crm_activity').browse(id).read(['x_company_id']);
      return Array.isArray(row?.x_company_id) ? row.x_company_id[0] : row?.x_company_id;
    };
    expect(await companyOf(planned!)).toBe(company);
    expect(await companyOf(onNoCompanyLead)).toBeFalsy();
    expect(await companyOf(doneAct)).toBeFalsy();
    // company_required only applies to planned activities, so the legacy activity can still be completed
    await new ServerActionService(after).run('th_crm.activity_mark_done', { model: 'x_crm_activity', ids: [onNoCompanyLead] });
    const [doneNow] = await after.model('x_crm_activity').browse(onNoCompanyLead).read(['x_state']);
    expect(doneNow?.x_state).toBe('done');
    await expect(after.model('x_crm_activity').create({
      x_lead_id: leadId, x_summary: 'New without company', x_activity_type: 'call', x_date_deadline: '2026-12-15', x_user_id: false, x_company_id: false,
    })).rejects.toThrow(/Activity company is required/);

    const [lost] = await after.model('x_crm_stage').searchRead([['id', '=', lostStageId!]], ['x_is_lost']);
    expect(lost?.x_is_lost).toBe(true);
    const [act] = await after.model('x_crm_activity').browse(planned!).read(['x_company_id']);
    const actCompany = Array.isArray(act?.x_company_id) ? act.x_company_id[0] : act?.x_company_id;
    expect(actCompany).toBe(company);
    const stale = await after.model('ir.actions.server').searchRead(
      [['key', 'in', ['th_crm.activity_set_done_date', 'th_crm.activity_done_transition']]], ['automation_only']);
    expect(stale.length).toBe(2);
    expect(stale.every((a) => a.automation_only === true)).toBe(true);

    // Mark Lost finds the backfilled stage on the upgraded tenant
    await after.model('x_crm_lead').browse(leadId!).write({ x_probability: 50 });
    await new ServerActionService(after).run('th_crm.mark_lost', { model: 'x_crm_lead', ids: [leadId!] });
    const [lead] = await after.model('x_crm_lead').browse(leadId!).read(['x_stage_id', 'x_probability']);
    const stageId = Array.isArray(lead?.x_stage_id) ? lead.x_stage_id[0] : lead?.x_stage_id;
    expect(stageId).toBe(lost?.id);

    // Mark Lost refuses clearly when no stage is flagged as lost
    await after.model('x_crm_stage').browse(lostStageId!).write({ x_is_lost: false });
    await expect(new ServerActionService(after).run('th_crm.mark_lost', { model: 'x_crm_lead', ids: [leadId!] }))
      .rejects.toThrow(/No CRM stage is marked as lost/);
    await after.model('x_crm_stage').browse(lostStageId!).write({ x_is_lost: true });

    // a second apply is a no-op for the data steps
    const again = await packs.apply(handle, fresh, pack, { company: company! });
    expect(again).toBeTruthy();

    // #142: the quotation rules are limited to x_quotation_id writes; a tenant whose rules are still record-wide
    // (th_crm 1.2.0) gets field_names written onto the existing records on upgrade
    const ruleNames = ['CRM users link only their own quotations', 'Sales users and administrators link quotations'];
    const quotationRules = async () => (await (await fresh()).model('ir.rule').searchRead([['name', 'in', ruleNames]], ['name', 'field_names']))
      .map((r) => r.field_names);
    expect(await quotationRules()).toEqual([['x_quotation_id'], ['x_quotation_id']]);
    const legacy = await fresh();
    const ruleIds = (await legacy.model('ir.rule').search([['name', 'in', ruleNames]])).ids;
    await legacy.model('ir.rule').browse([...ruleIds]).write({ field_names: null });
    expect(await quotationRules()).toEqual([null, null]);
    await packs.apply(handle, fresh, pack, { company: company! });
    expect(await quotationRules()).toEqual([['x_quotation_id'], ['x_quotation_id']]);
    const synced = await handle.driver.query<{ fields: string[] | null }>({
      text: `SELECT fields FROM nx_rule WHERE name = ANY($1) ORDER BY id`, params: [ruleIds.map((id) => `ir.rule.${id}`)],
    });
    expect(synced.map((r) => r.fields)).toEqual([['x_quotation_id'], ['x_quotation_id']]);
  });

  it('refuses domain updates without terms or on security and code models', async () => {
    const base = await packs.load('th_crm');
    const probe = (update: Record<string, unknown>) => ({ ...base, steps: [...base.steps, { update }] }) as typeof base;
    await expect(packs.apply(handle, fresh, probe({ model: 'res.users', domain: [['id', '>', 0]], values: { active: false } }), { company: company! }))
      .rejects.toThrow(/domain update may only write custom x_\* models/);
    await expect(packs.apply(handle, fresh, probe({ model: 'ir.actions.server', domain: [['key', '=', 'th_crm.mark_lost']], values: { code: 'raise(1)' } }), { company: company! }))
      .rejects.toThrow(/domain update may only write custom x_\* models/);
    expect(() => parseStarterPack(JSON.stringify({ ...base, steps: [{ update: { model: 'x_crm_stage', domain: [], values: { x_fold: true } } }] }), 'probe.json'))
      .toThrow(/invalid/);
  });
});
