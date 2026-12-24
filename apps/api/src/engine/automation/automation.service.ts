import { randomBytes } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import {
  AccessError, ActivityService, allowSystemRuleChange, COMPANY_RULE_PREFIX, COMPANY_RULE_TIME_ZONE, EnvImpl, ensureServiceTables, fillText, getMenus, isColumn, mailInstalled,
  localClock, MailTemplateService, MissingRecordError, runPreview, ServerActionService, userSecurity, userTimeZone, ValidationError,
  type Domain, type Env, type MenuNode,
} from '@samud/engine';
import {
  canSet, canWatch, compileDraft, conditionDomain, DAY_MINUTES, draftDomain, draftSchema, nextRun, operatorsFor, UNPAID,
  type Compiled, type CompileRefs, type FieldInfo, type ModelInfo, type RuleDraft,
} from './automation-draft';
import { RULE_TEMPLATES } from './automation-templates';

type Row = Record<string, unknown>;
type RuleModel = 'ir.automation' | 'ir.cron';

const FIELD_TYPES = new Set(['char', 'text', 'integer', 'float', 'monetary', 'boolean', 'selection', 'many2one', 'date', 'datetime']);
const HIDDEN_FIELD = /^(id|display_name|create_uid|create_date|write_uid|write_date|message_.*|activity_.*|parent_path)$/;
/** configuration and system records are not documents */
const HIDDEN_MODEL = /^(ir\.|mail\.|bus\.|res\.(users|groups|lang|company|config))/;
const HISTORY_PAGE = 50;
/** the dry run saves its copy of the rule here, inside a transaction that is always undone */
const TEST_KEY = `${COMPANY_RULE_PREFIX}test`;
const RECENT_DAYS = 30;

const has = (error: unknown): string => (error instanceof Error && error.message ? error.message : 'Failed').slice(0, 1000);
const same = (stored: unknown, wanted: unknown): boolean => (stored === undefined || stored === false && wanted === null ? null : stored) === wanted;
const isoTime = (value: unknown): string | null => (value ? new Date(value as string).toISOString() : null);

export interface RuleRef { model: RuleModel; id: number }
/** `a12` is a rule about documents, `c3` a routine. */
export function ruleRef(value: string): RuleRef {
  const match = /^([ac])([1-9]\d{0,9})$/.exec(value);
  if (!match || Number(match[2]) > 2_147_483_647) throw new MissingRecordError('ไม่พบกฎนี้ / This rule does not exist');
  return { model: match[1] === 'a' ? 'ir.automation' : 'ir.cron', id: Number(match[2]) };
}
const ruleId = (ref: RuleRef): string => `${ref.model === 'ir.automation' ? 'a' : 'c'}${ref.id}`;

export interface FieldView {
  name: string; type: string; string: string; relation?: string; selection?: [string, string][]; operators: string[]; settable: boolean; watchable: boolean;
}
interface Labels {
  models: Record<string, string>;
  /** the status field of a document, when it has one */
  states: Record<string, string>;
  fields: Record<string, Record<string, FieldView>>;
  /** `model:id` → name */
  records: Record<string, string>;
}
interface RunView { id: number; at: string; ok: boolean; error: string | null; count: number; times: number }

/** The Automation page: rules as people write them, stored as ordinary automation records. Administrators only. */
export class AutomationStudio {
  private readonly infos = new Map<string, Promise<ModelInfo>>();
  private documentModels?: Promise<Map<string, { action: string; name: string }>>;

  private constructor(private readonly env: EnvImpl, private readonly company: number, private readonly mailReady: boolean) {}

  static async open(env: Env, company: number, mailReady: boolean): Promise<AutomationStudio> {
    if (!(await userSecurity(env as EnvImpl)).groups.has('base.group_system')) {
      throw new AccessError('เฉพาะผู้ดูแลระบบเท่านั้น / Administrators only');
    }
    await ensureServiceTables(env);
    return new AutomationStudio(env as EnvImpl, company, mailReady);
  }

  // ---------- what a rule can be about ----------

  /** Documents people open from a menu, with the action that opens them. */
  private documents(): Promise<Map<string, { action: string; name: string }>> {
    return this.documentModels ??= (async () => {
      const rows = await this.env.db.query<{ model: string; action: string; name: string; domain: unknown }>({
        text: `SELECT a.model, a.xml_id AS action, m.name, a.domain FROM nx_menu m JOIN nx_action a ON a.xml_id = m.action
          WHERE a.model IS NOT NULL ORDER BY (a.domain IS NOT NULL AND a.domain::text <> '[]'), m.sequence, m.id`, params: [],
      });
      const out = new Map<string, { action: string; name: string }>();
      for (const row of rows) {
        const meta = this.env.registry.models.get(row.model);
        if (!out.has(row.model) && meta?.table && !meta.def.transient && !HIDDEN_MODEL.test(row.model)) out.set(row.model, { action: row.action, name: row.name });
      }
      return out;
    })();
  }

  private modelLabel(model: string): string { return this.env.registry.models.get(model)?.def.description ?? model; }

  private info(model: string): Promise<ModelInfo> {
    let info = this.infos.get(model);
    if (!info) this.infos.set(model, info = this.loadInfo(model));
    return info;
  }

  private async loadInfo(model: string): Promise<ModelInfo> {
    const meta = this.env.registry.models.get(model);
    if (!meta?.table) throw new ValidationError('เอกสารนี้ไม่มีในระบบแล้ว / This document type is not installed any more');
    const described = await this.env.model(model).fieldsGet();
    const [policy] = this.env.registry.models.has('ir.lifecycle')
      ? await this.env.sudo().model('ir.lifecycle').searchRead([['model', '=', model], ['active', '=', true]], ['state_field', 'engine_fields', 'transition_only'], { limit: 1 })
      : [];
    const names = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
    const locked = new Set([...names(policy?.engine_fields), ...names(policy?.transition_only)]);
    const fields = new Map<string, FieldInfo>();
    for (const [name, field] of Object.entries(described)) {
      const def = meta.fields.get(name);
      if (!def || HIDDEN_FIELD.test(name) || !FIELD_TYPES.has(String(field.type)) || field.companyDependent) continue;
      if (field.type === 'selection' && !Array.isArray(field.selection)) continue;
      fields.set(name, {
        name, type: String(field.type), string: String(field.string), readonly: field.readonly === true || locked.has(name), stored: isColumn(def), required: field.required === true,
        computed: Boolean(def.compute ?? def.computeExpr ?? def.related),
        ...(typeof field.relation === 'string' ? { relation: field.relation } : {}),
        ...(Array.isArray(field.selection) ? { selection: field.selection as [string, string][] } : {}),
      });
    }
    const state = [policy?.state_field, 'x_state', 'state'].find((name): name is string => {
      const field = typeof name === 'string' ? fields.get(name) : undefined;
      return field?.type === 'selection' && canWatch(field);
    });
    return { model, string: this.modelLabel(model), stateField: state ?? null, fields, unpaid: this.unpaidDomain(model) };
  }

  /** The paid state of an invoice is computed; what is still open on its receivable lines is stored. */
  private unpaidDomain(model: string): Domain | null {
    const { models } = this.env.registry;
    const line = models.get('x_move_line')?.fields;
    if (!line?.has('x_role') || !line.has('x_residual') || models.get('x_move')?.fields.get('x_line_ids')?.comodel !== 'x_move_line') return null;
    const open: Domain = [['x_role', '=', 'receivable'], ['x_residual', '>', 0.005]];
    if (model === 'x_move') return [['x_line_ids', 'any', open]] as unknown as Domain;
    if (models.get(model)?.fields.get('x_move_id')?.comodel === 'x_move') return [['x_move_id.x_line_ids', 'any', open]] as unknown as Domain;
    return null;
  }

  private fieldView(info: ModelInfo, field: FieldInfo): FieldView {
    return {
      name: field.name, type: field.type, string: field.string, operators: operatorsFor(field), settable: canSet(info, field), watchable: canWatch(field),
      ...(field.relation ? { relation: field.relation } : {}), ...(field.selection ? { selection: field.selection } : {}),
    };
  }

  async meta() {
    const documents = await this.documents();
    const users = await this.env.model('res.users').searchRead([['active', '=', true], ['id', '!=', 1]], ['display_name'], { limit: 500, order: 'id asc' });
    const templates = mailInstalled(this.env) ? await this.env.model('mail.template').searchRead([['active', '=', true]], ['name', 'model_name'], { limit: 500 }) : [];
    return {
      models: [...documents].map(([model, { action, name }]) => ({ model, string: this.modelLabel(model), menu: name, action })),
      users: users.map((user) => ({ id: user.id as number, name: String(user.display_name ?? user.id) })), me: this.env.uid,
      templates: templates.map((item) => ({ id: item.id as number, name: String(item.name), model: String(item.model_name) })),
      todos: mailInstalled(this.env), mailReady: this.mailReady, timezone: await this.zone(),
    };
  }

  async fields(model: string) {
    await this.assertDocument(model);
    const info = await this.info(model);
    return {
      model, string: info.string, stateField: info.stateField, unpaid: info.unpaid !== null,
      fields: [...info.fields.values()].map((field) => this.fieldView(info, field)),
    };
  }

  async records(model: string, text: string) {
    if (!this.env.registry.models.get(model)?.table) throw new ValidationError('Unknown model');
    const rows = await this.env.model(model).nameSearch(text, [], { limit: 20, order: 'id desc' });
    return { records: rows.map((row) => ({ id: row.id, name: row.display_name })) };
  }

  private async assertDocument(model: string): Promise<void> {
    if (!(await this.documents()).has(model)) throw new ValidationError('ตั้งกฎกับเอกสารนี้ไม่ได้ / Rules cannot be about this document');
  }

  // ---------- translation ----------

  private async activityType(): Promise<number | null> {
    if (!mailInstalled(this.env)) return null;
    const [row] = await this.env.db.query<{ id: number | string }>({
      text: `SELECT res_id AS id FROM nx_model_data WHERE module = 'mail' AND name = 'mail_activity_data_todo' AND model = 'mail.activity.type'`, params: [],
    });
    return row ? Number(row.id) : null;
  }

  private async refs(): Promise<CompileRefs> { return { activityType: await this.activityType(), company: this.company, user: this.env.uid }; }

  private async compile(key: string, draft: RuleDraft, refs?: CompileRefs): Promise<{ compiled: Compiled; info: ModelInfo | null }> {
    const info = draft.kind === 'schedule' || !draft.model ? null : await this.info(draft.model);
    return { compiled: compileDraft(key, draft, info, refs ?? await this.refs()), info };
  }

  /** What only the database can tell: the people, documents and templates of the draft exist. */
  private async checkDraft(draft: RuleDraft, info: ModelInfo | null): Promise<void> {
    if (draft.model && draft.kind !== 'schedule') await this.assertDocument(draft.model);
    const wanted = new Map<string, Set<number>>();
    const want = (model: string, id: number): void => { (wanted.get(model) ?? wanted.set(model, new Set()).get(model)!).add(id); };
    for (const item of [...draft.conditions, ...draft.steps.filter((step) => step.type === 'set')]) {
      const field = info?.fields.get(item.field);
      if (field?.type === 'many2one' && field.relation && typeof item.value === 'number') want(field.relation, item.value);
    }
    for (const step of draft.steps) {
      if (step.type === 'todo' && step.user.kind === 'user') want('res.users', step.user.id);
      if (step.type === 'email') {
        const [template] = mailInstalled(this.env) ? await this.env.model('mail.template').searchRead([['id', '=', step.template]], ['model_name']) : [];
        if (template?.model_name !== info?.model) throw new ValidationError('แบบอีเมลนี้ใช้กับเอกสารนี้ไม่ได้ / This email template is for another document');
      }
    }
    for (const [model, ids] of wanted) {
      // archived users cannot get work; other archived records are still valid values
      const scope = model === 'res.users' ? this.env : this.env.withContext({ ...this.env.context, activeTest: false });
      if ((await scope.model(model).search([['id', 'in', [...ids]], ...(model === 'res.users' ? [['active', '=', true] as const] : [])])).ids.length !== ids.size) {
        throw new ValidationError(model === 'res.users' ? 'ผู้ใช้ที่เลือกไว้ไม่ได้ใช้งานแล้ว / The chosen user is not active any more' : 'ข้อมูลที่เลือกไว้ไม่มีแล้ว / A chosen record does not exist any more');
      }
    }
  }

  // ---------- list ----------

  private async stored(ref: RuleRef): Promise<Row> {
    const [row] = await this.everything().model(ref.model).searchRead([['id', '=', ref.id]]);
    if (!row) throw new MissingRecordError('ไม่พบกฎนี้ / This rule does not exist');
    return row;
  }

  private everything(): Env { return this.env.withContext({ ...this.env.context, activeTest: false }); }

  private async systemKeys(): Promise<Set<string>> {
    return new Set((await this.env.db.query<{ key: string }>({ text: `SELECT key FROM nx_automation WHERE system`, params: [] })).map((row) => row.key));
  }

  private async lastRuns(): Promise<Map<string, RunView>> {
    const rows = await this.env.db.query<Row>({
      text: `SELECT DISTINCT ON (rule) id, rule, ok, error, record_count, times, created_at FROM nx_automation_run ORDER BY rule, created_at DESC, id DESC`, params: [],
    });
    return new Map(rows.map((row) => [String(row.rule), {
      id: Number(row.id), at: isoTime(row.created_at)!, ok: row.ok === true, error: (row.error as string | null) ?? null, count: Number(row.record_count), times: Number(row.times),
    }]));
  }

  private async rows(): Promise<Array<{ ref: RuleRef; row: Row }>> {
    const automations = await this.everything().model('ir.automation').searchRead([], undefined, { order: 'id asc' });
    const crons = await this.everything().model('ir.cron').searchRead([['builder_json', '!=', false]], undefined, { order: 'id asc' });
    return [
      ...automations.map((row) => ({ ref: { model: 'ir.automation' as const, id: row.id as number }, row })),
      ...crons.map((row) => ({ ref: { model: 'ir.cron' as const, id: row.id as number }, row })),
    ];
  }

  private async actionsByKey(): Promise<Map<string, Row>> {
    const rows = await this.everything().model('ir.actions.server').searchRead([['key', '=like', `${COMPANY_RULE_PREFIX}%`]]);
    return new Map(rows.map((row) => [String(row.key), row]));
  }

  private async view(ref: RuleRef, row: Row, system: Set<string>, actions: Map<string, Row>, last?: Map<string, RunView>) {
    const key = String(row.key);
    const own = await this.readDraft(ref, row, actions);
    return {
      id: ruleId(ref), key, name: String(row.name || key), active: row.active === true, kind: system.has(key) ? 'system' as const : 'company' as const,
      model: (row.model_name as string | null) ?? null, trigger: ref.model === 'ir.cron' ? 'schedule' : String(row.trigger),
      watched: String(row.trigger_field_names || '').split(',').map((name) => name.trim()).filter(Boolean),
      ...own, lastRun: last?.get(key) ?? null, nextRun: ref.model === 'ir.cron' && row.active ? isoTime(row.nextcall) : null,
    };
  }

  /** The draft as it was saved; null when there is none or it is not readable any more. */
  private storedDraft(row: Row): RuleDraft | null {
    try {
      return draftSchema.safeParse(JSON.parse(String(row.builder_json || 'null'))).data ?? null;
    } catch {
      return null;
    }
  }

  /** The draft of a rule, and whether the stored records are still exactly what it says. */
  private async readDraft(ref: RuleRef, row: Row, actions: Map<string, Row>): Promise<{ draft: RuleDraft | null; customised: boolean; problem: string | null }> {
    if (!row.builder_json) return { draft: null, customised: false, problem: null };
    const draft = this.storedDraft(row);
    if (!draft) return { draft: null, customised: true, problem: null };
    const key = String(row.key);
    // who saved it and in which company are not differences
    const first = draft.steps.findIndex((step) => step.type === 'todo');
    let values: Row = {};
    try { values = JSON.parse(String(actions.get(`${key}.s${first + 1}`)?.values_json ?? '{}')) as Row; } catch { /* compared below */ }
    const id = (value: unknown, fallback: number): number => (/^[1-9]\d{0,9}$/.test(String(value)) ? Number(value) : fallback);
    try {
      const { compiled } = await this.compile(key, draft, {
        activityType: id(values.activity_type_id, 0) || await this.activityType(), company: id(values.res_id, this.company), user: id(row.user_id, this.env.uid),
      });
      const intact = compiled.target === ref.model
        && Object.entries(compiled.rule).every(([field, value]) => same(row[field], value))
        && compiled.actions.every((action) => {
          const found = actions.get(String(action.key));
          return found !== undefined && Object.entries(action).every(([field, value]) => same(found[field], value));
        })
        && [...actions.keys()].filter((name) => name.startsWith(`${key}.`)).length === compiled.actions.length;
      return { draft, customised: !intact, problem: null };
    } catch (error) {
      return { draft, customised: false, problem: has(error) };
    }
  }

  async list() {
    const [rows, system, actions, last] = [await this.rows(), await this.systemKeys(), await this.actionsByKey(), await this.lastRuns()];
    const rules = [];
    for (const { ref, row } of rows) rules.push(await this.view(ref, row, system, actions, last));
    return { rules, labels: await this.labels(rules) };
  }

  async load(id: string) {
    const ref = ruleRef(id);
    const rule = await this.view(ref, await this.stored(ref), await this.systemKeys(), await this.actionsByKey(), await this.lastRuns());
    return { rule, labels: await this.labels([rule]) };
  }

  /** Names for everything the rules mention, so that the page can write each rule as a sentence. */
  private async labels(rules: Array<{ model: string | null; draft: RuleDraft | null; watched?: string[] }>): Promise<Labels> {
    const out: Labels = { models: {}, states: {}, fields: {}, records: {} };
    const wanted = new Map<string, Set<number>>();
    const want = (model: string, id: number): void => { (wanted.get(model) ?? wanted.set(model, new Set()).get(model)!).add(id); };
    for (const { model, draft, watched } of rules) {
      const name = draft?.model ?? model;
      if (name) out.models[name] ??= this.modelLabel(name);
      let info: ModelInfo | null = null;
      try { info = name ? await this.info(name) : null; } catch { /* the document type is gone or not readable: technical names remain */ }
      if (info) {
        if (info.stateField) out.states[info.model] = info.stateField;
        const used = [...(watched ?? []), info.stateField, draft?.changeField, draft?.date?.field, ...(draft?.conditions ?? []).map((item) => item.field),
          ...(draft?.steps ?? []).flatMap((step) => (step.type === 'set' ? [step.field] : step.type === 'todo' && step.user.kind === 'field' ? [step.user.field] : []))];
        const known = out.fields[info.model] ??= {};
        for (const field of used) {
          const found = field ? info.fields.get(field) : undefined;
          if (found) known[found.name] ??= this.fieldView(info, found);
        }
      }
      for (const item of [...(draft?.conditions ?? []), ...(draft?.steps ?? []).filter((step) => step.type === 'set')]) {
        const relation = info?.fields.get(item.field)?.relation;
        if (relation && typeof item.value === 'number') want(relation, item.value);
      }
      for (const step of draft?.steps ?? []) {
        if (step.type === 'todo' && step.user.kind === 'user') want('res.users', step.user.id);
        if (step.type === 'email') want('mail.template', step.template);
      }
    }
    for (const [model, ids] of wanted) for (const [id, name] of await this.names(model, [...ids])) out.records[`${model}:${id}`] = name;
    return out;
  }

  private async names(model: string, ids: number[]): Promise<Map<number, string>> { return recordNames(this.env, model, ids); }

  // ---------- changes ----------

  private async zone(): Promise<string> { return await userTimeZone(this.env) || COMPANY_RULE_TIME_ZONE; }

  async save(draft: RuleDraft, active: boolean, id?: string) {
    const ref = id ? ruleRef(id) : null;
    const saved = await this.env.transaction(async () => {
      let key = `${COMPANY_RULE_PREFIX}${randomBytes(8).toString('hex')}`;
      let existing: Row | null = null;
      if (ref) {
        await this.env.lock(ref.model, [ref.id]);
        existing = await this.stored(ref);
        key = String(existing.key);
        const own = await this.readDraft(ref, existing, await this.actionsByKey());
        if (!key.startsWith(COMPANY_RULE_PREFIX) || !own.draft || own.customised) {
          throw new ConflictException('กฎนี้ถูกแก้จากหน้าขั้นสูง แก้ต่อได้ที่หน้านั้น / This rule was changed on the advanced page. Edit it there');
        }
      }
      const { compiled, info } = await this.compile(key, draft);
      await this.checkDraft(draft, info);
      // from a document rule to a routine or back: another kind of record
      if (ref && ref.model !== compiled.target) {
        await this.env.model(ref.model).browse(ref.id).unlink();
        existing = null;
      }
      const actions = this.everything().model('ir.actions.server');
      for (const action of compiled.actions) {
        const [found] = (await actions.search([['key', '=', action.key as string]])).ids;
        if (found) await this.env.model('ir.actions.server').browse(found).write(action);
        else await this.env.model('ir.actions.server').create(action);
      }
      const values = {
        ...compiled.rule, active, ...(compiled.target === 'ir.cron' ? { nextcall: nextRun(draft.schedule!, await this.zone()).toISOString() } : {}),
      };
      let recordId = existing ? ref!.id : 0;
      if (existing) await this.env.model(compiled.target).browse(recordId).write(values);
      else recordId = (await this.env.model(compiled.target).create(values)).ids[0]!;
      await this.dropActions(key, new Set(compiled.actions.map((action) => String(action.key))));
      if (active && draft.kind === 'date') await this.ensureTimeJob();
      return ruleId({ model: compiled.target, id: recordId });
    });
    return this.load(saved);
  }

  private async dropActions(key: string, keep: ReadonlySet<string> = new Set()): Promise<void> {
    const rows = await this.everything().model('ir.actions.server').searchRead([['key', '=like', `${key}.%`]], ['key']);
    const gone = rows.filter((row) => String(row.key).startsWith(`${key}.`) && !keep.has(String(row.key)));
    // the action that runs the steps goes before the steps it names
    gone.sort((a, b) => Number(String(b.key).endsWith('.run')) - Number(String(a.key).endsWith('.run')));
    for (const row of gone) await this.env.model('ir.actions.server').browse(row.id as number).unlink();
  }

  /** Date rules are looked at by a scheduled job; without one they would never run. */
  private async ensureTimeJob(): Promise<void> {
    const jobs = await this.everything().model('ir.cron').searchRead([['builtin', '=', 'automation.on_time']], ['active'], { order: 'id asc' });
    if (jobs.some((job) => job.active === true)) return;
    if (jobs[0]) {
      await this.env.model('ir.cron').browse(jobs[0].id as number).write({ active: true });
      return;
    }
    await this.env.model('ir.cron').create({
      key: 'automation.on_time', name: 'Date rules', interval_number: 15, interval_type: 'minutes', builtin: 'automation.on_time', user_id: this.env.uid, active: true,
    });
  }

  async toggle(id: string, active: boolean, confirm: boolean) {
    const ref = ruleRef(id);
    const row = await this.stored(ref);
    const system = (await this.systemKeys()).has(String(row.key));
    if (system && !active && !confirm) {
      throw new ConflictException('กฎของระบบต้องยืนยันก่อนปิด / Confirm before you switch off a system rule');
    }
    const draft = this.storedDraft(row) ?? undefined;
    await this.env.transaction(async () => {
      if (active && ref.model === 'ir.cron' && draft?.schedule) {
        await this.env.model(ref.model).browse(ref.id).write({ active, nextcall: nextRun(draft.schedule, await this.zone()).toISOString() });
      } else {
        const write = () => this.env.model(ref.model).browse(ref.id).write({ active });
        await (system ? allowSystemRuleChange(write) : write());
      }
      if (active && row.trigger === 'on_time') await this.ensureTimeJob();
      if (system) {
        await this.env.db.query({
          text: `INSERT INTO nx_audit_log(model, record_id, event, uid, payload) VALUES ('ir.automation', $1, $2, $3, $4::jsonb)`,
          params: [ref.id, active ? 'system_rule_on' : 'system_rule_off', this.env.uid, JSON.stringify({ rule: row.key })],
        });
      }
    });
    return this.load(id);
  }

  async remove(id: string) {
    const ref = ruleRef(id);
    const row = await this.stored(ref);
    const key = String(row.key);
    if ((await this.systemKeys()).has(key)) throw new AccessError('ลบกฎของระบบไม่ได้ / A system rule cannot be deleted');
    if (ref.model === 'ir.cron' && !row.builder_json) throw new AccessError('ลบงานตามเวลานี้ได้จากหน้าขั้นสูง / Delete this job on the advanced page');
    await this.env.transaction(async () => {
      await this.env.model(ref.model).browse(ref.id).unlink();
      if (key.startsWith(COMPANY_RULE_PREFIX)) await this.dropActions(key);
    });
    return { ok: true };
  }

  // ---------- try it ----------

  /** Runs the rule on a real document and undoes everything. Nothing is saved, numbered or sent. */
  async tryOut(draft: RuleDraft, recordId?: number) {
    const { compiled, info } = await this.compile(TEST_KEY, draft);
    await this.checkDraft(draft, info);
    const labels = await this.labels([{ model: info?.model ?? null, draft }]);
    if (!info) {
      const at = nextRun(draft.schedule!, await this.zone());
      return { labels, matched: true, record: null, checks: [], state: null, date: null, recent: null, nextRun: at.toISOString(), effects: await this.effects(draft, compiled, null, null) };
    }
    if (!recordId) throw new ValidationError('เลือกเอกสารที่จะลองก่อน / Choose a document to try');
    const scope = this.everything();
    const [row] = await scope.model(info.model).searchRead([['id', '=', recordId]], ['display_name']);
    if (!row) throw new MissingRecordError('ไม่พบเอกสารนี้ / This document does not exist');
    const matches = async (domain: Domain): Promise<boolean> => (await scope.model(info.model).search([['id', '=', recordId], ...domain])).ids.length > 0;
    const actual = (field: string): Promise<string> => fillText(this.env, `{${field}}`, info.model, recordId);
    const checks = [];
    for (const item of draft.conditions) {
      checks.push({ ok: await matches(conditionDomain(info, item)), actual: item.field === UNPAID ? null : await actual(item.field) });
    }
    const byState = draft.kind === 'event' && draft.event === 'state' && info.stateField !== null;
    const matched = await matches(draftDomain(draft, info));
    return {
      labels, matched, record: { id: recordId, name: String(row.display_name ?? recordId) }, checks,
      state: byState ? { ok: await matches([[info.stateField!, '=', draft.stateValue!]]), actual: await actual(info.stateField!) } : null,
      date: draft.kind === 'date' ? await this.dueDay(draft, info, recordId) : null,
      recent: await this.recent(draft, info), nextRun: null, effects: matched ? await this.effects(draft, compiled, info, recordId) : [],
    };
  }

  private async dueDay(draft: RuleDraft, info: ModelInfo, id: number): Promise<{ due: string | null; past: boolean }> {
    const [row] = await this.everything().model(info.model).browse(id).read([draft.date!.field]);
    const value = row?.[draft.date!.field];
    if (!value) return { due: null, past: false };
    const due = new Date(new Date(value as string).getTime() + draft.date!.offsetDays * DAY_MINUTES * 60_000);
    if (info.fields.get(draft.date!.field)?.type === 'date') {
      const day = due.toISOString().slice(0, 10);
      return { due: day, past: day <= await this.localDay(new Date()) };
    }
    return { due: await this.localDay(due), past: due.getTime() <= Date.now() };
  }

  private async localDay(at: Date): Promise<string> { return localClock(this.env.withContext({ tz: await this.zone() }), at).today; }

  /** How many documents of the last 30 days fit the rule, as a feel for how often it will run. */
  private async recent(draft: RuleDraft, info: ModelInfo): Promise<{ days: number; count: number }> {
    const start = new Date(Date.now() - RECENT_DAYS * 86_400_000);
    let window: Domain = [[draft.event === 'create' ? 'create_date' : 'write_date', '>=', start.toISOString()]];
    if (draft.kind === 'date') {
      const shift = draft.date!.offsetDays * DAY_MINUTES * 60_000;
      const point = async (at: number): Promise<string> => {
        const moment = new Date(at - shift);
        return info.fields.get(draft.date!.field)?.type === 'date' ? this.localDay(moment) : moment.toISOString();
      };
      window = [[draft.date!.field, '>', await point(start.getTime())], [draft.date!.field, '<=', await point(Date.now())]];
    }
    return { days: RECENT_DAYS, count: await this.everything().model(info.model).searchCount([...window, ...draftDomain(draft, info)]) };
  }

  private async effects(draft: RuleDraft, compiled: Compiled, info: ModelInfo | null, recordId: number | null): Promise<Row[]> {
    const effects: Row[] = [];
    const undo = new Error('dry run');
    try {
      await runPreview(() => this.env.transaction(async () => {
        for (const action of compiled.actions) await this.env.model('ir.actions.server').create(action);
        const actor = this.env.withAutomation(TEST_KEY);
        const target = info && recordId ? { model: info.model, ids: [recordId] } : {};
        for (const [index, step] of draft.steps.entries()) {
          const effect: Row = { type: step.type, ok: true };
          effects.push(effect);
          try {
            await this.env.transaction(async () => {
              const field = step.type === 'set' ? step.field : null;
              if (field) effect.before = await fillText(this.env, `{${field}}`, info!.model, recordId!);
              const result = await new ServerActionService(actor).run(`${TEST_KEY}.s${index + 1}`, target);
              if (step.type === 'todo') Object.assign(effect, await this.madeTodo((result as number[])[0]!, info?.model ?? null, recordId));
              if (step.type === 'message') effect.text = await fillText(this.env, step.text, info!.model, recordId!);
              if (field) effect.after = await fillText(this.env, `{${field}}`, info!.model, recordId!);
              if (step.type === 'email') Object.assign(effect, await this.madeMail(step.template, recordId!));
            });
          } catch (error) {
            effect.ok = false;
            effect.error = has(error);
            // the real rule stops here and undoes the change that started it
            break;
          }
        }
        throw undo;
      }));
    } catch (error) {
      if (error !== undo) throw error;
    }
    return effects;
  }

  /** Whether that person can open the document: a to-do about something they cannot see is hard to act on. */
  private async canOpen(uid: number, model: string, id: number): Promise<boolean> {
    const theirs = new EnvImpl({ tenant: this.env.tenant, uid, registry: this.env.registry, db: this.env.db, context: { activeTest: false } });
    try {
      return (await theirs.model(model).search([['id', '=', id]])).ids.length > 0;
    } catch (error) {
      if (error instanceof AccessError) return false;
      throw error;
    }
  }

  private async madeTodo(id: number, model: string | null, record: number | null): Promise<Row> {
    const [todo] = await this.env.sudo().model('mail.activity').browse(id).read(['summary', 'user_id', 'date_deadline']);
    const user = Number(todo!.user_id);
    const day = todo!.date_deadline;
    return {
      summary: todo!.summary, user: (await this.names('res.users', [user])).get(user) ?? String(user),
      date: day instanceof Date ? day.toISOString().slice(0, 10) : String(day).slice(0, 10),
      ...(model && record && !(await this.canOpen(user, model, record)) ? { blind: true } : {}),
    };
  }

  private async madeMail(template: number, id: number): Promise<Row> {
    const [mail] = await new MailTemplateService(this.env).render(template, [id]);
    const partners = mail!.partner_ids.length ? [...(await this.names('res.partner', mail!.partner_ids)).values()] : [];
    return { subject: mail!.subject, to: [mail!.email_to, ...partners].filter(Boolean).join(', ') };
  }

  // ---------- history ----------

  async history(filter: { rule?: string; status?: 'ok' | 'failed'; before?: string }) {
    const key = filter.rule ? String((await this.stored(ruleRef(filter.rule))).key) : null;
    // newest first by time: a failure that happens again moves up. The cursor is that time in microseconds and the id
    const [at, before] = filter.before?.split('-') ?? [null, null];
    const micros = 'floor(extract(epoch FROM created_at) * 1000000)::bigint';
    const rows = await this.env.db.query<Row>({
      text: `SELECT id, rule, model, record_ids, record_count, ok, error, uid, system, times, created_at, ${micros}::text AS at FROM nx_automation_run
        WHERE ($1::text IS NULL OR rule = $1) AND ($2::boolean IS NULL OR ok = $2) AND ($3::bigint IS NULL OR (${micros}, id) < ($3::bigint, $4::bigint))
        ORDER BY created_at DESC, id DESC LIMIT $5`,
      params: [key, filter.status ? filter.status === 'ok' : null, at, before, HISTORY_PAGE + 1],
    });
    const page = rows.slice(0, HISTORY_PAGE);
    const wanted = new Map<string, Set<number>>([['res.users', new Set()]]);
    const shown = (row: Row): number[] => (Array.isArray(row.record_ids) ? row.record_ids.slice(0, 3).map(Number) : []);
    for (const row of page) {
      if (row.uid) wanted.get('res.users')!.add(Number(row.uid));
      if (typeof row.model === 'string') for (const id of shown(row)) (wanted.get(row.model) ?? wanted.set(row.model, new Set()).get(row.model)!).add(id);
    }
    const names = new Map<string, Map<number, string>>();
    for (const [model, ids] of wanted) names.set(model, await this.names(model, [...ids]));
    const known = new Map((await this.rows()).map(({ ref, row }) => [String(row.key), { id: ruleId(ref), name: String(row.name || row.key) }]));
    const documents = await this.documents();
    const models: Record<string, string> = {};
    for (const row of page) if (typeof row.model === 'string') models[row.model] ??= this.modelLabel(row.model);
    return {
      runs: page.map((row) => {
        const model = typeof row.model === 'string' ? row.model : null;
        return {
          id: Number(row.id), at: isoTime(row.created_at), ok: row.ok === true, error: (row.error as string | null) ?? null, times: Number(row.times), count: Number(row.record_count),
          key: String(row.rule), rule: known.get(String(row.rule)) ?? null, system: row.system === true, model, action: model ? documents.get(model)?.action ?? null : null,
          records: model ? shown(row).map((id) => ({ id, name: names.get(model)?.get(id) ?? null })) : [],
          user: row.uid ? names.get('res.users')!.get(Number(row.uid)) ?? null : null,
        };
      }),
      models, next: rows.length > HISTORY_PAGE ? `${String(page.at(-1)!.at)}-${String(page.at(-1)!.id)}` : null,
    };
  }

  // ---------- templates ----------

  /** Starting points that work with what this company installed. */
  async templates(lang: 'th' | 'en') {
    const refs = await this.refs();
    const documents = await this.documents();
    const out = [];
    for (const template of RULE_TEMPLATES) {
      for (const variant of template.variants) {
        const draft: RuleDraft = { version: 1, name: template.title[lang], ...variant.draft((th, en) => (lang === 'th' ? th : en), this.env.uid) };
        try {
          const info = draft.model ? documents.has(draft.model) ? await this.info(draft.model) : null : null;
          if (draft.model && (!info || variant.fields.some((field) => !this.env.registry.get(draft.model!).fields.has(field)))) continue;
          compileDraft(TEST_KEY, draft, info, refs);
        } catch (error) {
          if (error instanceof ValidationError || error instanceof AccessError) continue;
          throw error;
        }
        out.push({ id: template.id, area: template.area, icon: template.icon, title: template.title[lang], about: template.about[lang], draft });
        break;
      }
    }
    return { templates: out, labels: await this.labels(out.map((item) => ({ model: item.draft.model ?? null, draft: item.draft }))) };
  }
}

/** Display names the user may see; a record that is gone or hidden is left out. */
async function recordNames(env: Env, model: string, ids: number[]): Promise<Map<number, string>> {
  const known = ids.filter((id) => Number.isSafeInteger(id) && id > 0);
  if (!known.length || !(env as EnvImpl).registry.models.get(model)?.table) return new Map();
  try {
    const rows = await env.withContext({ ...env.context, activeTest: false }).model(model).searchRead([['id', 'in', known]], ['display_name']);
    return new Map(rows.map((row) => [row.id as number, String(row.display_name ?? row.id)]));
  } catch (error) {
    if (error instanceof AccessError) return new Map();
    throw error;
  }
}

/**
 * The caller's own to-dos, of all their companies, with the document each belongs to. Every user has this page.
 * `active` is limited to the company on screen: only its documents can be opened from there.
 */
export async function myTodos(env: Env, active: Env) {
  if (!mailInstalled(env)) return { todos: [] };
  const rows = await new ActivityService(env).mine();
  const models = new Map<string, Set<number>>();
  for (const row of rows) (models.get(row.res_model) ?? models.set(row.res_model, new Set()).get(row.res_model)!).add(row.res_id);
  const names = new Map<string, Map<number, string>>();
  const here = new Set<string>();
  for (const [model, ids] of models) {
    names.set(model, await recordNames(env, model, [...ids]));
    for (const id of (await recordNames(active, model, [...ids])).keys()) here.add(`${model}:${id}`);
  }
  const visible = new Set<string>();
  const walk = (nodes: MenuNode[]): void => { for (const node of nodes) { if (node.action) visible.add(node.action); walk(node.children); } };
  if (rows.length) walk(await getMenus(active));
  const actions = new Map<string, string>();
  const found = rows.length ? await (env as EnvImpl).db.query<{ xml_id: string; model: string }>({
    text: `SELECT xml_id, model FROM nx_action WHERE model = ANY($1) ORDER BY (domain IS NOT NULL AND domain::text <> '[]'), id`, params: [[...models.keys()]],
  }) : [];
  for (const action of found) if (visible.has(action.xml_id) && !actions.has(action.model)) actions.set(action.model, action.xml_id);
  return {
    todos: rows.map((row) => {
      // a routine hangs on the company itself: there is no document to open
      const name = row.res_model === 'res.company' ? null : names.get(row.res_model)?.get(row.res_id) ?? null;
      return { id: row.id, summary: row.summary, date: row.date_deadline, state: row.state, record: name, model: row.res_model, recordId: row.res_id, action: name === null || !here.has(`${row.res_model}:${row.res_id}`) ? null : actions.get(row.res_model) ?? null };
    }),
  };
}
