import 'reflect-metadata';
import { ButtonService, type Env, type TenantHandle } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineService } from '../src/engine/engine.service';
import { PacksService } from '../src/engine/packs.service';

describe('th_helpdesk & th_marketing V10-T2 starter packs', { timeout: 180_000 }, () => {
  const TENANT = `helpdesk_mkt_${Date.now().toString(36)}`;
  let engine: EngineService;
  let packs: PacksService;
  let handle: TenantHandle;
  let su: Env;
  let companyA: number;
  let companyB: number;

  let helpdeskUserA: Env;
  let helpdeskMgrA: Env;
  let helpdeskMgrB: Env;

  let mktUserA: Env;
  let mktMgrA: Env;
  let mktMgrB: Env;

  let stageNewId: number;
  let slaUrgentAId: number;
  let slaUrgentBId: number;

  beforeAll(async () => {
    vi.stubEnv('SAMUD_DB', 'pglite');
    vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
    vi.stubEnv('SAMUD_TENANTS', TENANT);
    vi.stubEnv('SAMUD_MODULES', 'base');

    engine = new EngineService();
    packs = new PacksService();
    handle = await engine.tenant(TENANT);
    su = handle.env({ uid: 1 });

    [companyA] = (await su.model('res.company').search([], { limit: 1, order: 'id' })).ids;
    [companyB] = (await su.model('res.company').create({ name: 'Chiang Mai Branch Co., Ltd.' })).ids;

    const freshEnv = async () => handle.env({ uid: 1 });
    for (const packName of ['th_helpdesk', 'th_marketing'] as const) {
      await packs.apply(handle, freshEnv, await packs.load(packName), { company: companyA! });
      await packs.apply(handle, freshEnv, await packs.load(packName), { company: companyB! });
    }

    const [hdUserGrp] = (await su.model('res.groups').search([['code', '=', 'th_helpdesk.user']], { limit: 1 })).ids;
    const [hdMgrGrp] = (await su.model('res.groups').search([['code', '=', 'th_helpdesk.manager']], { limit: 1 })).ids;
    const [mkUserGrp] = (await su.model('res.groups').search([['code', '=', 'th_marketing.user']], { limit: 1 })).ids;
    const [mkMgrGrp] = (await su.model('res.groups').search([['code', '=', 'th_marketing.manager']], { limit: 1 })).ids;
    expect(hdUserGrp).toBeGreaterThan(0);
    expect(hdMgrGrp).toBeGreaterThan(0);
    expect(mkUserGrp).toBeGreaterThan(0);
    expect(mkMgrGrp).toBeGreaterThan(0);

    const [uidHdUserA] = (await su.model('res.users').create({
      name: 'Support Agent A',
      login: 'hd.user.a@samud.test',
      company_id: companyA,
      company_ids: [companyA!],
      group_ids: [{ op: 'set', ids: [hdUserGrp!] }],
    })).ids;
    const [uidHdMgrA] = (await su.model('res.users').create({
      name: 'Support Manager A',
      login: 'hd.mgr.a@samud.test',
      company_id: companyA,
      company_ids: [companyA!],
      group_ids: [{ op: 'set', ids: [hdMgrGrp!] }],
    })).ids;
    const [uidHdMgrB] = (await su.model('res.users').create({
      name: 'Support Manager B',
      login: 'hd.mgr.b@samud.test',
      company_id: companyB,
      company_ids: [companyB!],
      group_ids: [{ op: 'set', ids: [hdMgrGrp!] }],
    })).ids;

    const [uidMkUserA] = (await su.model('res.users').create({
      name: 'Marketing User A',
      login: 'mk.user.a@samud.test',
      company_id: companyA,
      company_ids: [companyA!],
      group_ids: [{ op: 'set', ids: [mkUserGrp!] }],
    })).ids;
    const [uidMkMgrA] = (await su.model('res.users').create({
      name: 'Marketing Manager A',
      login: 'mk.mgr.a@samud.test',
      company_id: companyA,
      company_ids: [companyA!],
      group_ids: [{ op: 'set', ids: [mkMgrGrp!] }],
    })).ids;
    const [uidMkMgrB] = (await su.model('res.users').create({
      name: 'Marketing Manager B',
      login: 'mk.mgr.b@samud.test',
      company_id: companyB,
      company_ids: [companyB!],
      group_ids: [{ op: 'set', ids: [mkMgrGrp!] }],
    })).ids;

    helpdeskUserA = handle.env({ uid: uidHdUserA!, companyIds: [companyA!] });
    helpdeskMgrA = handle.env({ uid: uidHdMgrA!, companyIds: [companyA!] });
    helpdeskMgrB = handle.env({ uid: uidHdMgrB!, companyIds: [companyB!] });

    mktUserA = handle.env({ uid: uidMkUserA!, companyIds: [companyA!] });
    mktMgrA = handle.env({ uid: uidMkMgrA!, companyIds: [companyA!] });
    mktMgrB = handle.env({ uid: uidMkMgrB!, companyIds: [companyB!] });

    [stageNewId] = (await su.model('x_helpdesk_stage').search([['x_name', '=', 'New']], { limit: 1 })).ids;
    [slaUrgentAId] = (await helpdeskMgrA.model('x_helpdesk_sla').search([['x_name', '=', 'Urgent 4h']], { limit: 1 })).ids;
    [slaUrgentBId] = (await helpdeskMgrB.model('x_helpdesk_sla').search([['x_name', '=', 'Urgent 4h']], { limit: 1 })).ids;
    expect(stageNewId).toBeGreaterThan(0);
    expect(slaUrgentAId).toBeGreaterThan(0);
    expect(slaUrgentBId).toBeGreaterThan(0);
  }, 180_000);

  afterAll(async () => {
    await engine?.onApplicationShutdown();
    vi.unstubAllEnvs();
  });

  it('th_helpdesk: ticket lifecycle (Start -> Solve requires resolution -> Reopen manager-only -> Cancel)', async () => {
    const stages = await helpdeskUserA.model('x_helpdesk_stage').searchRead([], ['x_name'], { order: 'x_sequence asc' });
    expect(stages.map((s) => s.x_name)).toEqual(['New', 'In Progress', 'Waiting Customer', 'Solved', 'Cancelled']);

    const slas = await helpdeskUserA.model('x_helpdesk_sla').searchRead([], ['x_name']);
    expect(slas.map((s) => s.x_name).sort()).toEqual(['High 8h', 'Normal 24h', 'Urgent 4h']);

    const [ticketId] = (await helpdeskUserA.model('x_helpdesk_ticket').create({
      x_subject: 'POS terminal cannot print receipt',
      x_stage_id: stageNewId,
      x_sla_id: slaUrgentAId,
      x_priority: 'urgent',
      x_deadline: '2099-12-31',
      x_description: 'Paper jam or thermal head error.',
      x_company_id: companyA,
    })).ids;

    const [created] = await helpdeskUserA.model('x_helpdesk_ticket').browse(ticketId!).read(['x_name', 'x_state', 'x_sla_breached']);
    expect(String(created?.x_name)).toMatch(/^TKT\/\d{4}$/);
    expect(created?.x_state).toBe('open');
    expect(created?.x_sla_breached).toBe(false);

    // Start: open -> in_progress
    await new ButtonService(helpdeskUserA).execute('x_helpdesk_ticket', [ticketId!], { action: 'th_helpdesk.ticket_start' });
    const [started] = await helpdeskUserA.model('x_helpdesk_ticket').browse(ticketId!).read(['x_state']);
    expect(started?.x_state).toBe('in_progress');

    // Solve rejects when x_resolution is empty
    await expect(
      new ButtonService(helpdeskUserA).execute('x_helpdesk_ticket', [ticketId!], { action: 'th_helpdesk.ticket_solve' }),
    ).rejects.toThrow(/resolution/i);

    // Provide resolution and Solve
    await helpdeskUserA.model('x_helpdesk_ticket').browse(ticketId!).write({
      x_resolution: 'Cleared paper jam and replaced thermal roll.',
    });
    await new ButtonService(helpdeskUserA).execute('x_helpdesk_ticket', [ticketId!], { action: 'th_helpdesk.ticket_solve' });
    const [solved] = await helpdeskUserA.model('x_helpdesk_ticket').browse(ticketId!).read(['x_state']);
    expect(solved?.x_state).toBe('solved');

    // Non-manager cannot reopen
    await expect(
      new ButtonService(helpdeskUserA).execute('x_helpdesk_ticket', [ticketId!], { action: 'th_helpdesk.ticket_reopen' }),
    ).rejects.toThrow(/group|permission|access|allowed|forbidden/i);

    // Manager can reopen
    await new ButtonService(helpdeskMgrA).execute('x_helpdesk_ticket', [ticketId!], { action: 'th_helpdesk.ticket_reopen' });
    const [reopened] = await helpdeskMgrA.model('x_helpdesk_ticket').browse(ticketId!).read(['x_state']);
    expect(reopened?.x_state).toBe('in_progress');

    // Cancel
    await new ButtonService(helpdeskUserA).execute('x_helpdesk_ticket', [ticketId!], { action: 'th_helpdesk.ticket_cancel' });
    const [cancelled] = await helpdeskUserA.model('x_helpdesk_ticket').browse(ticketId!).read(['x_state']);
    expect(cancelled?.x_state).toBe('cancelled');
  });

  it('th_helpdesk: ir.cron run_now flags overdue tickets with x_sla_breached = true', async () => {
    const [overdueId] = (await helpdeskUserA.model('x_helpdesk_ticket').create({
      x_subject: 'Overdue server outage',
      x_stage_id: stageNewId,
      x_priority: 'urgent',
      x_deadline: '2020-01-01',
      x_company_id: companyA,
    })).ids;
    const [futureId] = (await helpdeskUserA.model('x_helpdesk_ticket').create({
      x_subject: 'Future maintenance request',
      x_stage_id: stageNewId,
      x_priority: 'low',
      x_deadline: '2099-12-31',
      x_company_id: companyA,
    })).ids;

    const cronRecs = await su.model('ir.cron').search([['key', '=', 'th_helpdesk.cron_check_sla_breach']]);
    expect(cronRecs.ids).toHaveLength(1);

    const results = (await cronRecs.call('run_now')) as Array<{ id: number; key: string; ok: boolean; error: string | null }>;
    expect(results).toHaveLength(1);
    expect(results[0]?.ok).toBe(true);
    expect(results[0]?.error).toBeNull();

    const [overdueAfter] = await helpdeskUserA.model('x_helpdesk_ticket').browse(overdueId!).read(['x_sla_breached']);
    const [futureAfter] = await helpdeskUserA.model('x_helpdesk_ticket').browse(futureId!).read(['x_sla_breached']);
    expect(overdueAfter?.x_sla_breached).toBe(true);
    expect(futureAfter?.x_sla_breached).toBe(false);
  });

  it('th_helpdesk: enforces multi-company isolation on SLA and Tickets', async () => {
    const [ticketBId] = (await helpdeskMgrB.model('x_helpdesk_ticket').create({
      x_subject: 'Company B secret ticket',
      x_stage_id: stageNewId,
      x_sla_id: slaUrgentBId,
      x_company_id: companyB,
    })).ids;

    expect((await helpdeskMgrA.model('x_helpdesk_sla').search([['id', '=', slaUrgentBId]])).ids).toEqual([]);
    expect((await helpdeskMgrA.model('x_helpdesk_ticket').search([['id', '=', ticketBId]])).ids).toEqual([]);
    expect((await helpdeskMgrB.model('x_helpdesk_sla').search([['id', '=', slaUrgentAId]])).ids).toEqual([]);
  });

  it('th_marketing: list + 3 contacts (1 unsubscribed) -> non-manager blocked -> manager sends -> counts 2 -> double-send rejected', async () => {
    const [listId] = (await mktUserA.model('x_marketing_list').create({
      x_name: 'Q4 Newsletter Subscribers',
      x_description: 'Active customers opted into product updates',
      x_company_id: companyA,
    })).ids;

    await mktUserA.model('x_marketing_contact').create({
      x_list_id: listId,
      x_name: 'Alice',
      x_email: 'alice@example.test',
      x_unsubscribed: false,
      x_company_id: companyA,
    });
    await mktUserA.model('x_marketing_contact').create({
      x_list_id: listId,
      x_name: 'Bob',
      x_email: 'bob@example.test',
      x_unsubscribed: false,
      x_company_id: companyA,
    });
    await mktUserA.model('x_marketing_contact').create({
      x_list_id: listId,
      x_name: 'Charlie (Opted Out)',
      x_email: 'charlie@example.test',
      x_unsubscribed: true,
      x_company_id: companyA,
    });

    const [campId] = (await mktUserA.model('x_marketing_campaign').create({
      x_subject: 'Year-End Promotion 2026',
      x_list_id: listId,
      x_body_html: '<h1>Save 20%</h1>',
      x_scheduled_at: '2026-12-20',
      x_company_id: companyA,
    })).ids;

    const [created] = await mktUserA.model('x_marketing_campaign').browse(campId!).read(['x_name', 'x_state']);
    expect(String(created?.x_name)).toMatch(/^CMP\/\d{4}$/);
    expect(created?.x_state).toBe('draft');

    // User can schedule
    await new ButtonService(mktUserA).execute('x_marketing_campaign', [campId!], { action: 'th_marketing.campaign_schedule' });
    const [scheduled] = await mktUserA.model('x_marketing_campaign').browse(campId!).read(['x_state']);
    expect(scheduled?.x_state).toBe('scheduled');

    // Non-manager cannot send
    await expect(
      new ButtonService(mktUserA).execute('x_marketing_campaign', [campId!], { action: 'th_marketing.campaign_send' }),
    ).rejects.toThrow(/group|permission|access|allowed|forbidden/i);

    // Manager sends
    await new ButtonService(mktMgrA).execute('x_marketing_campaign', [campId!], { action: 'th_marketing.campaign_send' });
    const [sent] = await mktMgrA.model('x_marketing_campaign').browse(campId!).read([
      'x_state',
      'x_total_recipients',
      'x_sent_count',
      'x_sent_at',
    ]);
    expect(sent?.x_state).toBe('sent');
    expect(sent?.x_total_recipients).toBe(2);
    expect(sent?.x_sent_count).toBe(2);
    expect(String(sent?.x_sent_at)).toMatch(/^\d{4}-\d{2}-\d{2}/);

    // Double-send is rejected
    await expect(
      new ButtonService(mktMgrA).execute('x_marketing_campaign', [campId!], { action: 'th_marketing.campaign_send' }),
    ).rejects.toThrow(/state|guard|transition|already/i);

    // Sent campaign is locked against content tampering
    await expect(
      mktMgrA.model('x_marketing_campaign').browse(campId!).write({ x_subject: 'Tampered' }),
    ).rejects.toThrow(/lock|frozen|read-only/i);
  });

  it('th_marketing: enforces multi-company isolation across all 3 models', async () => {
    const [listBId] = (await mktMgrB.model('x_marketing_list').create({
      x_name: 'Company B VIP List',
      x_company_id: companyB,
    })).ids;
    const [contactBId] = (await mktMgrB.model('x_marketing_contact').create({
      x_list_id: listBId,
      x_name: 'VIP B',
      x_email: 'vip.b@example.test',
      x_company_id: companyB,
    })).ids;
    const [campBId] = (await mktMgrB.model('x_marketing_campaign').create({
      x_subject: 'Company B Promo',
      x_list_id: listBId,
      x_company_id: companyB,
    })).ids;

    expect((await mktMgrA.model('x_marketing_list').search([['id', '=', listBId]])).ids).toEqual([]);
    expect((await mktMgrA.model('x_marketing_contact').search([['id', '=', contactBId]])).ids).toEqual([]);
    expect((await mktMgrA.model('x_marketing_campaign').search([['id', '=', campBId]])).ids).toEqual([]);
  });
});
