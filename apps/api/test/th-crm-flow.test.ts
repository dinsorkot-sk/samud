import 'reflect-metadata';
import { ButtonService, ServerActionService, type Env, type TenantHandle } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineService } from '../src/engine/engine.service';
import { PacksService } from '../src/engine/packs.service';

describe('th_crm V06-T5 pipeline depth', { timeout: 120_000 }, () => {
  const TENANT = `crm_flow_${Date.now().toString(36)}`;
  const TENANT_NO_SALES = `${TENANT}_no_sales`;
  let engine: EngineService;
  let packs: PacksService;
  let handle: TenantHandle;
  let su: Env;
  let companyA: number;
  let companyB: number;
  let crmGroupId: number;
  let salesGroupId: number;
  let baseGroupId: number;
  let crmUserA: Env;
  let crmUserB: Env;
  let crmSalesUserA: Env;
  let crmSalesUserB: Env;
  let salesOtherUserA: Env;
  let nonCrmUserA: Env;
  let partnerId: number;
  let stageNewId: number;
  let stageLostId: number;

  beforeAll(async () => {
    vi.stubEnv('SAMUD_DB', 'pglite');
    vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
    vi.stubEnv('SAMUD_TENANTS', `${TENANT},${TENANT_NO_SALES}`);
    vi.stubEnv('SAMUD_MODULES', 'base');

    engine = new EngineService();
    packs = new PacksService();
    handle = await engine.tenant(TENANT);
    su = handle.env({ uid: 1 });

    [companyA] = (await su.model('res.company').search([], { limit: 1, order: 'id' })).ids;
    const [thbId] = (await su.model('res.currency').search([['name', '=', 'THB']], { limit: 1 })).ids;
    if (thbId) await su.model('res.company').browse(companyA!).write({ currency_id: thbId });

    [companyB] = (await su.model('res.company').create({
      name: 'Other Company Ltd.',
      ...(thbId ? { currency_id: thbId } : {}),
    })).ids;

    const freshEnv = async () => handle.env({ uid: 1 });
    // th_sales >= 1.5.0 requires th_accounting >= 1.1.0 and th_inventory >= 2.1.0 (plus th_product)
    for (const packName of ['th_accounting', 'th_product', 'th_inventory', 'th_sales', 'th_crm'] as const) {
      const pack = await packs.load(packName);
      await packs.apply(handle, freshEnv, pack, { company: companyA! });
    }

    [crmGroupId] = (await su.model('res.groups').search([['code', '=', 'th_crm.user']], { limit: 1 })).ids;
    expect(crmGroupId).toBeGreaterThan(0);
    [salesGroupId] = (await su.model('res.groups').search([['code', '=', 'th_sales.user']], { limit: 1 })).ids;
    expect(salesGroupId).toBeGreaterThan(0);
    [baseGroupId] = (await su.model('res.groups').search([['code', '=', 'base.group_user']], { limit: 1 })).ids;
    expect(baseGroupId).toBeGreaterThan(0);

    const [uidA] = (await su.model('res.users').create({
      name: 'CRM Rep A',
      login: 'crm.a@samud.test',
      company_id: companyA,
      company_ids: [companyA!],
      group_ids: [{ op: 'set', ids: [crmGroupId!] }],
    })).ids;
    const [uidB] = (await su.model('res.users').create({
      name: 'CRM Rep B',
      login: 'crm.b@samud.test',
      company_id: companyB,
      company_ids: [companyB!],
      group_ids: [{ op: 'set', ids: [crmGroupId!] }],
    })).ids;
    const [uidCrmSalesA] = (await su.model('res.users').create({
      name: 'CRM+Sales Rep A',
      login: 'crm.sales.a@samud.test',
      company_id: companyA,
      company_ids: [companyA!],
      group_ids: [{ op: 'set', ids: [crmGroupId!, salesGroupId!] }],
    })).ids;
    const [uidCrmSalesB] = (await su.model('res.users').create({
      name: 'CRM+Sales Rep B',
      login: 'crm.sales.b@samud.test',
      company_id: companyB,
      company_ids: [companyB!],
      group_ids: [{ op: 'set', ids: [crmGroupId!, salesGroupId!] }],
    })).ids;
    const [uidSalesOtherA] = (await su.model('res.users').create({
      name: 'Sales Rep Other A',
      login: 'sales.other.a@samud.test',
      company_id: companyA,
      company_ids: [companyA!],
      group_ids: [{ op: 'set', ids: [salesGroupId!] }],
    })).ids;
    const [uidNoCrm] = (await su.model('res.users').create({
      name: 'Warehouse Clerk',
      login: 'nocrm@samud.test',
      company_id: companyA,
      company_ids: [companyA!],
      group_ids: [{ op: 'set', ids: [baseGroupId!] }],
    })).ids;

    crmUserA = handle.env({ uid: uidA!, companyIds: [companyA!] });
    crmUserB = handle.env({ uid: uidB!, companyIds: [companyB!] });
    crmSalesUserA = handle.env({ uid: uidCrmSalesA!, companyIds: [companyA!] });
    crmSalesUserB = handle.env({ uid: uidCrmSalesB!, companyIds: [companyB!] });
    salesOtherUserA = handle.env({ uid: uidSalesOtherA!, companyIds: [companyA!] });
    nonCrmUserA = handle.env({ uid: uidNoCrm!, companyIds: [companyA!] });

    [partnerId] = (await su.model('res.partner').create({ name: 'Bangkok Retail Co.', email: 'buyer@bkk.test' })).ids;
    [stageNewId] = (await su.model('x_crm_stage').search([['x_name', '=', 'New']], { limit: 1 })).ids;
    [stageLostId] = (await su.model('x_crm_stage').search([['x_name', '=', 'Lost']], { limit: 1 })).ids;
    expect(stageNewId).toBeGreaterThan(0);
    expect(stageLostId).toBeGreaterThan(0);
  }, 360_000);

  afterAll(async () => {
    await engine?.onApplicationShutdown();
    vi.unstubAllEnvs();
  });

  it('computes lead score and weighted revenue, enforces constraints, and converts lead to opportunity', async () => {
    const [leadId] = (await crmUserA.model('x_crm_lead').create({
      x_name: 'Inbound Website Inquiry',
      x_type: 'lead',
      x_stage_id: stageNewId,
      x_priority: '0',
      x_expected_revenue: 0,
      x_probability: 10,
      x_company_id: companyA,
    })).ids;

    const [initial] = await crmUserA.model('x_crm_lead').browse(leadId!).read(['x_score', 'x_weighted_revenue', 'x_type']);
    expect(initial?.x_score).toBe(0);
    expect(initial?.x_weighted_revenue).toBeCloseTo(0, 2);
    expect(initial?.x_type).toBe('lead');

    await crmUserA.model('x_crm_lead').browse(leadId!).write({
      x_partner_id: partnerId,
      x_email: 'buyer@bkk.test',
      x_expected_revenue: 100000,
      x_probability: 40,
      x_date_deadline: '2026-12-31',
      x_priority: '3',
    });

    const [scored] = await crmUserA.model('x_crm_lead').browse(leadId!).read(['x_score', 'x_weighted_revenue']);
    expect(scored?.x_score).toBe(100);
    expect(scored?.x_weighted_revenue).toBeCloseTo(40000, 2);

    await expect(crmUserA.model('x_crm_lead').browse(leadId!).write({ x_expected_revenue: -50 }))
      .rejects.toThrow(/revenue|positive/i);
    await expect(crmUserA.model('x_crm_lead').browse(leadId!).write({ x_probability: 120 }))
      .rejects.toThrow(/probability/i);

    await new ServerActionService(crmUserA).run('th_crm.convert_to_opportunity', {
      model: 'x_crm_lead',
      ids: [leadId!],
    });
    const [converted] = await crmUserA.model('x_crm_lead').browse(leadId!).read(['x_type']);
    expect(converted?.x_type).toBe('opportunity');
  });

  it('schedules activities, enforces lifecycle transitions/locks, and rejects cross-company links', async () => {
    const [oppId] = (await crmUserA.model('x_crm_lead').create({
      x_name: 'ERP Rollout Deal',
      x_partner_id: partnerId,
      x_stage_id: stageNewId,
      x_company_id: companyA,
    })).ids;

    const [actId] = (await crmUserA.model('x_crm_activity').create({
      x_lead_id: oppId,
      x_summary: 'Discovery call with CFO',
      x_activity_type: 'call',
      x_date_deadline: '2026-12-15',
      x_company_id: companyA,
    })).ids;

    await expect(crmUserA.model('x_crm_activity').browse(actId!).write({ x_state: 'done' }))
      .rejects.toThrow(/transition/i);

    const [uidAB] = (await su.model('res.users').create({
      name: 'CRM Multi-Company',
      login: 'crm.ab@samud.test',
      company_id: companyA,
      company_ids: [companyA!, companyB!],
      group_ids: [{ op: 'set', ids: [crmGroupId!] }],
    })).ids;
    const crmUserAB = handle.env({ uid: uidAB!, companyIds: [companyA!, companyB!] });
    await expect(crmUserAB.model('x_crm_activity').create({
      x_lead_id: oppId,
      x_summary: 'Mismatched company activity',
      x_activity_type: 'todo',
      x_date_deadline: '2026-12-15',
      x_company_id: companyB,
    })).rejects.toThrow(/company/i);

    await new ServerActionService(crmUserA).run('th_crm.activity_mark_done', {
      model: 'x_crm_activity',
      ids: [actId!],
    });
    const [doneAct] = await crmUserA.model('x_crm_activity').browse(actId!).read(['x_state', 'x_done_date']);
    expect(doneAct?.x_state).toBe('done');
    // the `set` effect evaluates the NX-Expr `today` to a date (not the literal string 'today')
    expect(String(doneAct?.x_done_date)).toMatch(/^\d{4}-\d{2}-\d{2}/);
    expect(String(doneAct?.x_done_date)).not.toBe('today');

    await expect(crmUserA.model('x_crm_activity').browse(actId!).write({ x_summary: 'Tampered' }))
      .rejects.toThrow(/lock|frozen|read-only/i);

    const [act2Id] = (await crmUserA.model('x_crm_activity').create({
      x_lead_id: oppId,
      x_summary: 'Follow-up demo',
      x_activity_type: 'meeting',
      x_date_deadline: '2026-12-20',
      x_company_id: companyA,
    })).ids;
    await new ServerActionService(crmUserA).run('th_crm.activity_cancel', {
      model: 'x_crm_activity',
      ids: [act2Id!],
    });
    const [cancelledAct] = await crmUserA.model('x_crm_activity').browse(act2Id!).read(['x_state']);
    expect(cancelledAct?.x_state).toBe('cancelled');
    await expect(crmUserA.model('x_crm_activity').browse(act2Id!).write({ x_summary: 'Reopen' }))
      .rejects.toThrow(/lock|frozen|read-only/i);
  });

  it('creates a draft x_sale_order quotation via button/guard path and rejects invalid states', async () => {
    const [noPartnerOppId] = (await crmSalesUserA.model('x_crm_lead').create({
      x_name: 'Missing Customer Deal',
      x_stage_id: stageNewId,
      x_company_id: companyA,
    })).ids;
    await expect(new ButtonService(crmSalesUserA).execute('x_crm_lead', [noPartnerOppId!], {
      action: 'th_crm.create_quotation',
    })).rejects.toThrow(/customer/i);

    const [lostOppId] = (await crmSalesUserA.model('x_crm_lead').create({
      x_name: 'Lost Deal',
      x_partner_id: partnerId,
      x_stage_id: stageLostId,
      x_company_id: companyA,
    })).ids;
    await expect(new ButtonService(crmSalesUserA).execute('x_crm_lead', [lostOppId!], {
      action: 'th_crm.create_quotation',
    })).rejects.toThrow(/current state|guard|lost/i);

    const [oppId] = (await crmSalesUserA.model('x_crm_lead').create({
      x_name: 'Annual Support Contract',
      x_type: 'lead',
      x_partner_id: partnerId,
      x_user_id: crmUserA.uid,
      x_stage_id: stageNewId,
      x_company_id: companyA,
    })).ids;

    await new ButtonService(crmSalesUserA).execute('x_crm_lead', [oppId!], {
      action: 'th_crm.create_quotation',
    });

    const [linkedOpp] = await crmSalesUserA.model('x_crm_lead').browse(oppId!).read(['x_quotation_id', 'x_type']);
    const quotationId = Array.isArray(linkedOpp?.x_quotation_id)
      ? (linkedOpp.x_quotation_id[0] as number)
      : (linkedOpp?.x_quotation_id as number);
    expect(quotationId).toBeGreaterThan(0);
    expect(linkedOpp?.x_type).toBe('opportunity');

    const [quote] = await crmSalesUserA.model('x_sale_order').browse(quotationId).read([
      'x_state', 'x_partner_id', 'x_note', 'x_company_id', 'x_user_id',
    ]);
    expect(quote?.x_state).toBe('draft');
    const qPartner = Array.isArray(quote?.x_partner_id) ? quote.x_partner_id[0] : quote?.x_partner_id;
    const qCompany = Array.isArray(quote?.x_company_id) ? quote.x_company_id[0] : quote?.x_company_id;
    const qUser = Array.isArray(quote?.x_user_id) ? quote.x_user_id[0] : quote?.x_user_id;
    expect(qPartner).toBe(partnerId);
    expect(qCompany).toBe(companyA);
    // x_sale_order.x_user_id is intentionally set to the clicking user (user.id) rather than
    // the lead's salesperson because th_sales.user record rules require x_user_id == uid.
    expect(qUser).toBe(crmSalesUserA.uid);
    expect(quote?.x_note).toBe('Annual Support Contract');

    await expect(new ButtonService(crmSalesUserA).execute('x_crm_lead', [oppId!], {
      action: 'th_crm.create_quotation',
    })).rejects.toThrow(/current state|guard|already created/i);
  });

  it('denies CRM-only users raw sales order access and blocks cross-company create_quotation', async () => {
    const [otherOrderId] = (await salesOtherUserA.model('x_sale_order').create({
      x_partner_id: partnerId,
      x_company_id: companyA,
    })).ids;

    // CRM-only user cannot read, write, unlink, or create x_sale_order (even with preset fields)
    await expect(crmUserA.model('x_sale_order').search([['id', '=', otherOrderId!]])).rejects.toThrow(/not allowed/i);
    await expect(crmUserA.model('x_sale_order').browse(otherOrderId!).read(['x_state'])).rejects.toThrow(/not allowed/i);
    await expect(crmUserA.model('x_sale_order').browse(otherOrderId!).write({ x_note: 'Tamper' })).rejects.toThrow(/not allowed/i);
    await expect(crmUserA.model('x_sale_order').browse(otherOrderId!).unlink()).rejects.toThrow(/not allowed/i);
    await expect(crmUserA.model('x_sale_order').create({
      x_partner_id: partnerId,
      x_company_id: companyA,
      x_user_id: salesOtherUserA.uid,
      x_signed_by: 'Spoofed Signer',
      x_signature: 'data:image/png;base64,AAAA',
    })).rejects.toThrow(/not allowed/i);

    const [leadAId] = (await crmUserA.model('x_crm_lead').create({
      x_name: 'CRM-Only Lead',
      x_partner_id: partnerId,
      x_stage_id: stageNewId,
      x_company_id: companyA,
    })).ids;

    // CRM-only user cannot run create_quotation button without th_sales.user (friendly message)
    await expect(new ButtonService(crmUserA).execute('x_crm_lead', [leadAId!], {
      action: 'th_crm.create_quotation',
    })).rejects.toThrow(/You need Sales access to create a quotation/);

    // Cross-company create_quotation is denied even with both CRM and Sales groups
    await expect(new ButtonService(crmSalesUserB).execute('x_crm_lead', [leadAId!], {
      action: 'th_crm.create_quotation',
    })).rejects.toThrow(/Record rules forbid read on some 'x_crm_lead' records/);
  });

  it('rejects applying th_crm alone without th_sales', async () => {
    const isolatedHandle = await engine.tenant(TENANT_NO_SALES);
    const crmPack = await packs.load('th_crm');
    await expect(
      packs.apply(isolatedHandle, async () => isolatedHandle.env({ uid: 1 }), crmPack, { company: 1 }),
    ).rejects.toThrow(/requires th_sales; apply th_sales first/i);
  });

  it('denies users without th_crm.user group and isolates records across companies', async () => {
    const [oppAId] = (await crmUserA.model('x_crm_lead').create({
      x_name: 'Company A Confidential Deal',
      x_partner_id: partnerId,
      x_stage_id: stageNewId,
      x_company_id: companyA,
    })).ids;
    const [actAId] = (await crmUserA.model('x_crm_activity').create({
      x_lead_id: oppAId,
      x_summary: 'Company A Private Call',
      x_activity_type: 'call',
      x_date_deadline: '2026-12-18',
      x_company_id: companyA,
    })).ids;

    // User without th_crm.user group is denied
    await expect(nonCrmUserA.model('x_crm_lead').search([])).rejects.toThrow(/not allowed/i);
    await expect(nonCrmUserA.model('x_crm_lead').create({
      x_name: 'Unauthorized Lead',
      x_stage_id: stageNewId,
      x_company_id: companyA,
    })).rejects.toThrow(/not allowed/i);
    await expect(nonCrmUserA.model('x_crm_activity').search([])).rejects.toThrow(/not allowed/i);

    // User from another company cannot see or modify Company A records
    const visibleLeadsB = await crmUserB.model('x_crm_lead').search([['id', '=', oppAId!]]);
    expect(visibleLeadsB.ids).toEqual([]);
    const visibleActsB = await crmUserB.model('x_crm_activity').search([['id', '=', actAId!]]);
    expect(visibleActsB.ids).toEqual([]);
    await expect(crmUserB.model('x_crm_lead').browse(oppAId!).write({ x_name: 'Cross-company edit' }))
      .rejects.toThrow(/Record rules forbid write on some 'x_crm_lead' records/);
  });

  it('enforces server-side readonly guards, x_is_lost flag, required activity company, and cascade/lock on delete', async () => {
    // 60-L1: x_done_date cannot be set directly on create or write (transition_only)
    await expect(crmUserA.model('x_crm_activity').create({
      x_lead_id: (await crmUserA.model('x_crm_lead').create({
        x_name: 'Guard Test Lead',
        x_partner_id: partnerId,
        x_stage_id: stageNewId,
        x_company_id: companyA,
      })).ids[0],
      x_summary: 'Forged done date',
      x_activity_type: 'call',
      x_date_deadline: '2026-12-15',
      x_done_date: '2026-12-01',
      x_company_id: companyA,
    })).rejects.toThrow(/can only be set by a transition/i);

    const [leadId] = (await crmUserA.model('x_crm_lead').create({
      x_name: 'Lifecycle & Lost Flag Lead',
      x_partner_id: partnerId,
      x_stage_id: stageNewId,
      x_company_id: companyA,
    })).ids;

    // 60-L1: CRM-only user cannot write x_quotation_id directly (rule_lead_quotation_crm record rule).
    // The lead has no quotation yet, so this proves write rules are also checked against the values after the write
    // (recordset.ts checks rules again after the UPDATE), not only against the stored row.
    const [foreignOrderId] = (await salesOtherUserA.model('x_sale_order').create({
      x_partner_id: partnerId,
      x_company_id: companyA,
    })).ids;
    await expect(crmUserA.model('x_crm_lead').browse(leadId!).write({ x_quotation_id: foreignOrderId }))
      .rejects.toThrow(/Record rules forbid write on some 'x_crm_lead' records/);

    // #142: the quotation rules are limited to writes of x_quotation_id (ir.rule.field_names), so a CRM-only user can
    // still edit other fields of a lead whose quotation belongs to another user, including Mark Won / Mark Lost.
    const [quotedLeadId] = (await su.model('x_crm_lead').create({
      x_name: 'Lead quoted by another seller',
      x_partner_id: partnerId,
      x_stage_id: stageNewId,
      x_user_id: false,
      x_company_id: companyA,
      x_quotation_id: foreignOrderId,
    })).ids;
    await crmUserA.model('x_crm_lead').browse(quotedLeadId!).write({ x_name: 'Renamed by CRM-only user' });
    await crmSalesUserA.model('x_crm_lead').browse(quotedLeadId!).write({ x_name: 'Renamed by Sales user' });
    await new ButtonService(crmUserA).execute('x_crm_lead', [quotedLeadId!], { action: 'th_crm.mark_lost' });
    await new ButtonService(crmUserA).execute('x_crm_lead', [quotedLeadId!], { action: 'th_crm.mark_won' });
    const [quoted] = await crmUserA.model('x_crm_lead').browse(quotedLeadId!).read(['x_name', 'x_probability', 'x_quotation_id']);
    expect(quoted?.x_name).toBe('Renamed by Sales user');
    // the superuser env that created the lead sees the rename made through other users' envs (#157)
    expect((await su.model('x_crm_lead').browse(quotedLeadId!).read(['x_name']))[0]!.x_name).toBe('Renamed by Sales user');
    expect(quoted?.x_probability).toBe(100);
    expect(Array.isArray(quoted?.x_quotation_id) ? quoted.x_quotation_id[0] : quoted?.x_quotation_id).toBe(foreignOrderId);
    // ...but linking, unlinking or replacing another user's quotation is still refused, on write and on create
    await expect(crmUserA.model('x_crm_lead').browse(quotedLeadId!).write({ x_quotation_id: false }))
      .rejects.toThrow(/Record rules forbid write on some 'x_crm_lead' records/);
    await expect(crmUserA.model('x_crm_lead').browse(quotedLeadId!).write({ x_name: 'Sneaky', x_quotation_id: foreignOrderId }))
      .rejects.toThrow(/Record rules forbid write on some 'x_crm_lead' records/);
    await expect(crmUserA.model('x_crm_lead').create({
      x_name: 'Lead created with a foreign quotation',
      x_partner_id: partnerId,
      x_stage_id: stageNewId,
      x_company_id: companyA,
      x_quotation_id: foreignOrderId,
    })).rejects.toThrow(/Record rules forbid create on some 'x_crm_lead' records/);

    // 60-L1: valid_quotation_link rejects mismatched customer on x_quotation_id
    const [otherPartnerId] = (await su.model('res.partner').create({ name: 'Other Customer' })).ids;
    const [otherPartnerOrderId] = (await crmSalesUserA.model('x_sale_order').create({
      x_partner_id: otherPartnerId,
      x_company_id: companyA,
    })).ids;
    await expect(crmSalesUserA.model('x_crm_lead').browse(leadId!).write({ x_quotation_id: otherPartnerOrderId }))
      .rejects.toThrow(/Quotation must match the lead company and customer/);

    // 60-L2: Mark Lost and create_quotation match x_is_lost rather than stage name
    const [customLostId] = (await su.model('x_crm_stage').create({
      x_name: 'Disqualified',
      x_sequence: 9,
      x_is_lost: true,
      x_fold: true,
    })).ids;
    const [lostLeadId] = (await crmSalesUserA.model('x_crm_lead').create({
      x_name: 'Custom Lost Stage Lead',
      x_partner_id: partnerId,
      x_stage_id: customLostId,
      x_company_id: companyA,
    })).ids;
    await expect(new ButtonService(crmSalesUserA).execute('x_crm_lead', [lostLeadId!], {
      action: 'th_crm.create_quotation',
    })).rejects.toThrow(/This operation is not allowed for record/i);

    // 60-L3: x_crm_activity.x_company_id is required when explicitly cleared (company_required constraint;
    // the field definition stays optional so upgraded tenants keep applying the pack)
    await expect(su.model('x_crm_activity').create({
      x_lead_id: leadId,
      x_summary: 'No company activity',
      x_activity_type: 'todo',
      x_date_deadline: '2026-12-15',
      x_user_id: false,
      x_company_id: false,
    })).rejects.toThrow(/Activity company is required/);

    // 60-L4: deleting a lead with only planned activities cascades cleanly
    const [plannedActId] = (await crmUserA.model('x_crm_activity').create({
      x_lead_id: leadId,
      x_summary: 'Planned activity to cascade',
      x_activity_type: 'todo',
      x_date_deadline: '2026-12-15',
      x_company_id: companyA,
    })).ids;
    await crmUserA.model('x_crm_lead').browse(leadId!).unlink();
    const remainingPlanned = await crmUserA.model('x_crm_activity').search([['id', '=', plannedActId!]]);
    expect(remainingPlanned.ids).toEqual([]);

    // 60-L4: deleting a lead with a done (locked) activity is blocked
    const [lockedLeadId] = (await crmUserA.model('x_crm_lead').create({
      x_name: 'Lead With Done Activity',
      x_partner_id: partnerId,
      x_stage_id: stageNewId,
      x_company_id: companyA,
    })).ids;
    const [doneActId] = (await crmUserA.model('x_crm_activity').create({
      x_lead_id: lockedLeadId,
      x_summary: 'Completed call',
      x_activity_type: 'call',
      x_date_deadline: '2026-12-15',
      x_company_id: companyA,
    })).ids;
    await expect(crmUserA.model('x_crm_activity').browse(doneActId!).write({ x_done_date: '2026-12-15' }))
      .rejects.toThrow(/can only be changed by a transition/i);
    await new ServerActionService(crmUserA).run('th_crm.activity_mark_done', {
      model: 'x_crm_activity',
      ids: [doneActId!],
    });
    await expect(crmUserA.model('x_crm_lead').browse(lockedLeadId!).unlink())
      .rejects.toThrow(/locked x_crm_activity record references it/i);
  });
});
