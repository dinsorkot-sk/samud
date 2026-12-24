import { Injectable, InternalServerErrorException } from '@nestjs/common';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { AccessError, allowSystemRuleChange, applyPatches, assertSlug, compileDomain, menuSlug, SLUG_RE, ConcurrencyError, ConfigParameterService, EngineError, EnvImpl, ExternalIdService, MetadataStore, ModelRegistry, ModuleService, parseExpression, PgDriver, RecordsetImpl, parseSelector, resolveModels, validateViews, ValidationError, VIEW_TYPES, type Domain, type Env, type MetadataWriter, type Registry, type ResolvedModel, type SqlDriver, type TenantHandle, type ViewNode, type ViewPatch } from '@samud/engine';
import { z } from 'zod';
import { loadEngineConfig } from './config';
import { assertStudioTarget, createStudioField, createStudioModel, modelName, studioExpressions, studioField, studioModel, studioRecName } from './studio-ops';

/** Built-in starter packs shipped with the API (apps/api/packs/*.json). */
const PACK_DIR = join(__dirname, '..', '..', 'packs');
/** Business modules removed in the generic-engine merge; tenants with them are unsupported for pack migration. */
const REMOVED_LEGACY_MODULES = new Set(['uom', 'product', 'account_core', 'sales_core']);
const PACK_NAME = /^[a-z][a-z0-9_]{0,40}$/;
const COMPANY_SUFFIX = /_c[0-9]+$/;
const RECORD_ID = /^[a-z0-9][a-z0-9_]{0,150}$/;
const MAX_STEPS = 2000;
/** largest JSON (characters) of one stored domain, context or view arch */
const MAX_UI_JSON = 60_000;
const MAX_ARCH_NODES = 600;
const MAX_UI_DEPTH = 8;

/** Characters of the JSON text of a value; Infinity when it cannot be written (too deep, cyclic). */
function jsonSize(value: unknown): number {
  try { return JSON.stringify(value)?.length ?? 0; } catch { return Number.POSITIVE_INFINITY; }
}
/** True when objects/arrays nest deeper than `max` (iterative, so a hostile value cannot overflow the stack). */
function nestsDeeperThan(value: unknown, max: number): boolean {
  const stack: [unknown, number][] = [[value, 1]];
  while (stack.length) {
    const [v, depth] = stack.pop()!;
    if (v && typeof v === 'object') {
      if (depth > max) return true;
      for (const child of Array.isArray(v) ? v : Object.values(v as Record<string, unknown>)) stack.push([child, depth + 1]);
    }
  }
  return false;
}
const MAX_ARCH_DEPTH = 16;
/** Pack file names in PACK_DIR; none when the directory is absent (no built-in packs shipped). */
async function packFiles(): Promise<string[]> {
  try {
    return await readdir(PACK_DIR);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}
const packVersion = z.string().max(40).regex(/^[0-9]+(\.[0-9]+){0,3}$/);
const packSearch = z.strictObject({ model: modelName, domain: z.array(z.unknown()).max(20) });

export async function resolvePackValue(
  value: unknown, path: string, params: Record<string, number>,
  ref: (raw: string, path: string) => Promise<number>, search: (arg: unknown, path: string) => Promise<number>,
  caller?: number,
): Promise<unknown> {
  const resolve = (v: unknown, at: string) => resolvePackValue(v, at, params, ref, search, caller);
  if (Array.isArray(value)) return Promise.all(value.map((v, i) => resolve(v, `${path}[${i}]`)));
  if (value === null || typeof value !== 'object') return value;
  const entries = Object.entries(value);
  if (entries.length === 1) {
    const [key, arg] = entries[0]!;
    if (key === '$param') {
      if (typeof arg !== 'string' || !Object.hasOwn(params, arg)) throw new ValidationError(`${path}: unknown parameter '${String(arg)}'`);
      return params[arg];
    }
    if (key === '$concat') {
      if (!Array.isArray(arg)) throw new ValidationError(`${path}: $concat needs a list of parts`);
      const parts: string[] = [];
      for (const [i, part] of arg.entries()) {
        const partPath = `${path}.$concat[${i}]`;
        const resolved = await resolve(part, partPath);
        if (typeof resolved !== 'string' && !(typeof resolved === 'number' && Number.isFinite(resolved))) {
          throw new ValidationError(`${partPath}: $concat parts must resolve to strings or finite numbers`);
        }
        parts.push(String(resolved));
      }
      return parts.join('');
    }
    if (key === '$jsonText') return JSON.stringify(await resolve(arg, path));
    if (key === '$refOptional') {
      // like $ref, but false when the external id is unbound or its record is gone (for upgrade backfills)
      if (typeof arg !== 'string' || !arg) throw new ValidationError(`${path}: $refOptional needs an external id`);
      try { return await ref(arg, path); } catch (err) { if (err instanceof ValidationError) return false; throw err; }
    }
    if (key === '$ref') {
      if (typeof arg !== 'string' || !arg) throw new ValidationError(`${path}: $ref needs an external id`);
      return ref(arg, path);
    }
    if (key === '$search') return search(arg, path);
    if (key === '$caller') {
      // the user applying the pack (e.g. the user a scheduled job runs as): logins differ per tenant, ids too
      if (arg !== 'uid') throw new ValidationError(`${path}: $caller supports only "uid"`);
      if (caller === undefined) throw new ValidationError(`${path}: $caller is not available here`);
      return caller;
    }
  }
  const out: Record<string, unknown> = {};
  for (const [key, child] of entries) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') throw new ValidationError(`${path}: invalid key '${key}'`);
    out[key] = await resolve(child, `${path}.${key}`);
  }
  return out;
}

const recordStep = z.strictObject({
  id: z.string().regex(RECORD_ID),
  model: modelName,
  values: z.record(z.string(), z.unknown()),
  /** keep administrator edits: an existing record is not rewritten on re-apply */
  noupdate: z.boolean().optional(),
  /** one record per target company (needs the `company` parameter) */
  perCompany: z.boolean().optional(),
  /** when no external id is bound yet, adopt an existing record matching these value fields */
  adoptBy: z.array(z.string().regex(/^[a-z][a-z0-9_]{0,62}$/)).min(1).max(10).optional(),
});
/**
 * A menu entry of the tenant, with the window action it opens when `model` is given. Stored as `nx_menu` / `nx_action`
 * rows named `pack_<name>.menu_<id>` / `pack_<name>.action_<id>`; visible only to `groups` (empty: everybody) and
 * only when the user may read the model (the engine checks that when the menu list is built).
 */
const menuObject = z.strictObject({
  id: z.string().regex(RECORD_ID),
  /** URL segment under the parent (`invoices` → /app/sales/invoices); derived from `id` when omitted */
  slug: z.string().regex(SLUG_RE).optional(),
  name: z.string().trim().min(1).max(120),
  /** a menu id of this pack, or an external id such as base.menu_settings */
  parent: z.string().regex(/^[a-z0-9_.]{1,150}$/).optional(),
  model: modelName.optional(),
  sequence: z.number().int().min(0).max(10_000).optional(),
  groups: z.array(z.string().regex(/^[a-z][a-z0-9_]*[.][a-z][a-z0-9_]*$/)).max(20).optional(),
  /** view types the action offers (default: list and form) */
  viewTypes: z.array(z.enum(VIEW_TYPES)).min(1).max(VIEW_TYPES.length).optional(),
  /** a domain (JSON terms) applied by the action; only with `model` */
  domain: z.array(z.unknown()).max(50).optional(),
  /** `defaults` (field values for new records), `lang`, or `nx_*` keys the screen reads (for example `nx_page`) */
  context: z.record(z.string(), z.unknown()).optional(),
  /** show a work-queue counter: how many records the action's domain matches for the user; only with `model` */
  badge: z.boolean().optional(),
});
const refineMenu = (m: z.infer<typeof menuObject>, ctx: z.RefinementCtx): void => {
  if ((m.domain || m.context || m.viewTypes || m.badge) && !m.model) ctx.addIssue({ code: 'custom', message: `menu '${m.id}': domain, context, viewTypes and badge need a model` });
  if (m.domain && nestsDeeperThan(m.domain, MAX_UI_DEPTH)) ctx.addIssue({ code: 'custom', message: `menu '${m.id}': domain is nested too deeply` });
  else if (m.domain && jsonSize(m.domain) > MAX_UI_JSON) ctx.addIssue({ code: 'custom', message: `menu '${m.id}': domain is too large` });
  if (m.context && nestsDeeperThan(m.context, MAX_UI_DEPTH)) {
    ctx.addIssue({ code: 'custom', message: `menu '${m.id}': context is nested too deeply (at most ${MAX_UI_DEPTH} levels)` });
  } else if (m.context) {
    for (const key of Object.keys(m.context)) {
      if (key !== 'defaults' && key !== 'lang' && !/^nx_[a-z0-9_]{1,40}$/.test(key)) ctx.addIssue({ code: 'custom', message: `menu '${m.id}': context key '${key}' is not allowed (defaults, lang or nx_*)` });
    }
    if (m.context.defaults !== undefined && (typeof m.context.defaults !== 'object' || m.context.defaults === null || Array.isArray(m.context.defaults))) {
      ctx.addIssue({ code: 'custom', message: `menu '${m.id}': context.defaults must be an object` });
    }
    if (jsonSize(m.context) > MAX_UI_JSON) ctx.addIssue({ code: 'custom', message: `menu '${m.id}': context is too large` });
  }
};
const menuStep = menuObject.superRefine(refineMenu);
/**
 * `POST studio/menu` (Settings administrators): a menu entry and window action for a model created in Studio, so the people
 * of the tenant can open it. Same limits as the pack `menu` step; `name` defaults to the model's description.
 */
export const studioMenuRequest = z.strictObject({
  model: modelName,
  slug: z.string().regex(SLUG_RE).optional(),
  name: z.string().trim().min(1).max(120).optional(),
  parent: z.string().regex(/^[a-z0-9_.]{1,150}$/).optional(),
  sequence: z.number().int().min(0).max(10_000).optional(),
  groups: z.array(z.string().regex(/^[a-z][a-z0-9_]*[.][a-z][a-z0-9_]*$/)).max(20).optional(),
  viewTypes: z.array(z.enum(VIEW_TYPES)).min(1).max(VIEW_TYPES.length).optional(),
  domain: z.array(z.unknown()).max(50).optional(),
  context: z.record(z.string(), z.unknown()).optional(),
}).superRefine((m, ctx) => refineMenu({ id: 'studio', name: m.name ?? m.model, ...m }, ctx));
export type StudioMenuRequest = z.infer<typeof studioMenuRequest>;
const viewNode: z.ZodType<ViewNode> = z.lazy(() => z.strictObject({
  tag: z.string().regex(/^[a-z][a-z0-9_]{0,30}$/),
  attrs: z.record(z.string(), z.unknown()).optional(),
  children: z.array(viewNode).max(200).optional(),
}));
/**
 * A view of a model (`nx_view` row `pack_<name>.view_<id>`): a primary `arch` tree, or an `inherit` of another view with
 * patches. `groups` limits it to those groups (empty: everybody); the lowest `priority` the user qualifies for wins.
 */
const viewStep = z.strictObject({
  id: z.string().regex(RECORD_ID),
  model: modelName,
  type: z.enum(VIEW_TYPES),
  priority: z.number().int().min(0).max(1000).optional(),
  groups: z.array(z.string().regex(/^[a-z][a-z0-9_]*[.][a-z][a-z0-9_]*$/)).max(20).optional(),
  arch: viewNode.optional(),
  inherit: z.strictObject({
    from: z.string().regex(/^[a-z0-9_.]{1,150}$/),
    patches: z.array(z.strictObject({
      target: z.string().min(1).max(200),
      position: z.enum(['before', 'after', 'inside', 'replace', 'attributes']),
      node: viewNode.optional(),
      attrs: z.record(z.string(), z.unknown()).optional(),
    })).min(1).max(100),
  }).optional(),
}).superRefine((v, ctx) => {
  if (!!v.arch === !!v.inherit) ctx.addIssue({ code: 'custom', message: `view '${v.id}': needs exactly one of arch or inherit` });
});
const step = z.union([
  z.strictObject({ model: studioModel }),
  z.strictObject({ field: studioField }),
  // names the records of a model the pack created (put it after the model's fields)
  z.strictObject({ recName: studioRecName }),
  // marks the stored boolean field that archives records of a model the pack created (put it after the model's fields);
  // null clears the flag. The field must default to true, otherwise records created without it would be archived at once.
  z.strictObject({ activeField: z.strictObject({ model: modelName, field: z.string().regex(/^x_[a-z0-9_]+$/).max(63).nullable() }) }),
  z.strictObject({ fieldGroups: z.strictObject({ model: modelName, field: z.string().regex(/^x_[a-z0-9_]+$/).max(63), groups: z.array(z.string().regex(/^[a-z][a-z0-9_]*[.][a-z][a-z0-9_]*$/)).min(1).max(20).nullable() }) }),
  z.strictObject({ expressions: studioExpressions.omit({ draft: true, revisionId: true }) }),
  z.strictObject({ record: recordStep }),
  z.strictObject({ menu: menuStep }),
  z.strictObject({ view: viewStep }),
  // `target` updates one record; `domain` instead updates every matching record (archived ones included), for data
  // backfills on upgrade. A domain update that matches nothing is a no-op.
  z.strictObject({ update: z.strictObject({ model: modelName, target: z.unknown().optional(), domain: z.array(z.unknown()).min(1).max(20).optional(), values: z.record(z.string(), z.unknown()) }) }),
]);
const requiredPack = z.union([
  z.string().regex(PACK_NAME),
  z.strictObject({ name: z.string().regex(PACK_NAME), minVersion: packVersion.optional() }),
]);
type RequiredPackSpec = { name: string; minVersion?: string };
function requiredPackSpec(entry: z.infer<typeof requiredPack>): RequiredPackSpec {
  return typeof entry === 'string' ? { name: entry } : entry;
}

const packSchema = z.strictObject({
  name: z.string().regex(PACK_NAME).refine((name) => !COMPANY_SUFFIX.test(name), { message: "Pack name cannot end with the reserved company suffix _c<number>" }),
  version: packVersion,
  /** tenants that applied an older version than this cannot be upgraded in place: they are refused */
  freshFrom: packVersion.optional(),
  title: z.string().max(200),
  description: z.string().max(2000),
  modules: z.array(z.string().max(80)).max(50),
  params: z.record(z.string().regex(/^[a-z][a-z0-9_]*$/), z.strictObject({ model: modelName, label: z.string().max(200) })),
  requires: z.strictObject({
    currency: z.string().regex(/^[A-Z][A-Z0-9]{0,7}$/).optional(),
    packs: z.array(requiredPack).max(50).optional(),
  }).optional(),
  /** what to do after installing (shown by the Marketplace): a title per language and an app path */
  checklist: z.array(z.strictObject({
    title: z.string().trim().min(1).max(160),
    title_th: z.string().trim().min(1).max(160).optional(),
    to: z.string().regex(/^\/[A-Za-z0-9/_.?=&-]{0,300}$/),
  })).max(12).optional(),
  /** other words people use as column titles in their files, per model and field: suggested when importing */
  importNames: z.record(modelName, z.record(z.string().regex(/^[a-z][a-z0-9_]{0,62}$/), z.array(z.string().trim().min(1).max(80)).min(1).max(30))).optional(),
  steps: z.array(step).max(MAX_STEPS),
}).refine(
  (pack) => !(pack.requires?.packs ?? []).some((dep) => requiredPackSpec(dep).name === pack.name),
  { message: 'Starter pack cannot require itself', path: ['requires', 'packs'] },
);
export type StarterPack = z.infer<typeof packSchema>;

export const applyPackRequest = z.strictObject({
  params: z.record(z.string(), z.number().int().positive().max(2_147_483_647)).default({}),
});

export interface PackSummary {
  name: string; version: string; title: string; description: string; modules: string[]; params: StarterPack['params'];
  /** names of the packs that must be applied first */
  requires: string[];
  checklist: NonNullable<StarterPack['checklist']>;
}
export interface PackResult {
  pack: string; version: string;
  created: { models: number; fields: number; records: number; menus: number; views: number };
  updated: number; unchanged: number;
}

type PackStep = StarterPack['steps'][number];
type SchemaStep = Extract<PackStep, { model: unknown } | { field: unknown } | { recName: unknown } | { activeField: unknown } | { fieldGroups: unknown } | { expressions: unknown }>;
/** Steps that only change metadata; a contiguous run of them is applied as one metadata batch. */
const isSchemaStep = (s: PackStep): s is SchemaStep => 'model' in s || 'field' in s || 'recName' in s || 'activeField' in s || 'fieldGroups' in s || 'expressions' in s;

function stepLabel(step: PackStep, index: number): string {
  const label = 'model' in step ? `model ${step.model.name}`
    : 'field' in step ? `field ${step.field.model}.${step.field.name}`
    : 'recName' in step ? `recName ${step.recName.model}`
    : 'activeField' in step ? `activeField ${step.activeField.model}`
    : 'fieldGroups' in step ? `fieldGroups ${step.fieldGroups.model}.${step.fieldGroups.field}`
    : 'expressions' in step ? `expressions ${step.expressions.model}`
    : 'record' in step ? `record ${step.record.id}`
    : 'menu' in step ? `menu ${step.menu.id}`
    : 'view' in step ? `view ${step.view.id}` : `update ${step.update.model}`;
  return `step ${index + 1} (${label})`;
}

function packFailure(pack: StarterPack, stage: string, completed: number, err: unknown): Error {
  const progress = completed === 0 ? 'no steps completed' : `completed steps 1-${completed} of ${pack.steps.length}`;
  const prefix = `Pack '${pack.name}' failed at ${stage}; ${progress}`;
  if (err instanceof EngineError) {
    const ErrorType = err.constructor as typeof EngineError;
    return new ErrorType(`${prefix}: ${err.message}`, { cause: err });
  }
  return new InternalServerErrorException(`${prefix}: Internal server error`, { cause: err });
}

function recordNamespace(record: { id: string; perCompany?: boolean }, module: string, companyModule: string | undefined, where: string): string {
  const ns = record.perCompany ? companyModule : module;
  if (!ns) throw new ValidationError(`${where}: per-company record '${record.id}' needs the 'company' parameter`);
  return ns;
}

function packRefCandidates(raw: string, module: string, companyModule?: string): [string, string][] {
  if (raw.includes('.')) return [[raw.slice(0, raw.indexOf('.')), raw.slice(raw.indexOf('.') + 1)]];
  return [...(companyModule ? [[companyModule, raw] as [string, string]] : []), [module, raw]];
}

/** A hidden record must not be mistaken for a deleted one and silently get a new id. */
async function boundRecord(env: Env, ids: ExternalIdService, module: string, id: string, model: string): Promise<number | undefined> {
  const bound = await ids.lookup(module, id);
  if (!bound) return undefined;
  if (bound.model !== model) throw new ValidationError(`External id '${module}.${id}' is already bound to '${bound.model}', expected '${model}'`);
  const domain = [['id', '=', bound.resId]] as const;
  const records = env.withContext({ activeTest: false });
  if ((await records.model(model).search(domain)).ids.length) return bound.resId;
  if ((await records.sudo().model(model).search(domain)).ids.length) throw new AccessError(`Pack record '${module}.${id}' is not readable`);
  return undefined;
}

function checkFieldDefinition(f: z.infer<typeof studioField>, existing: NonNullable<ReturnType<ResolvedModel['fields']['get']>>, where: string): void {
  const same = existing.type === f.type && f.comodel === existing.comodel && f.inverseName === existing.inverseName
    && f.computeExpr === existing.computeExpr && Boolean(f.required) === Boolean(existing.required)
    && Boolean(f.companyDependent) === Boolean(existing.companyDependent)
    // a re-apply cannot add or drop a lock or a write group on a live field: that would fail open or closed silently
    && Boolean(f.lockAfterCreate) === Boolean(existing.lockAfterCreate)
    && sameJson(f.writeGroups ?? [], existing.writeGroups ?? [])
    && (f.groups === undefined || sameJson(f.groups, existing.groups ?? []))
    && sameJson((f.selection ?? []).map(([key]) => key), (existing.selection ?? []).map(([key]) => key));
  if (!same) throw new ValidationError(`${where}: field '${f.model}.${f.name}' exists with a different definition`);
}

function packField(meta: ResolvedModel | undefined, name: string) {
  return meta?.fields.get(name) ?? meta?.companyDependentFields?.get(name);
}

async function recordPackVersion(env: Env, key: string, version: string): Promise<void> {
  await env.transaction(async (tx) => {
    await (tx as EnvImpl).db.query({ text: 'SELECT pg_advisory_xact_lock(hashtext($1))', params: [`nx.pack.version:${key}`] });
    const config = new ConfigParameterService(tx);
    const recorded = await config.get(key);
    if (recorded === null || compareVersions(recorded, version) < 0) await config.set(key, version);
  });
}

/**
 * Applies a declarative starter pack with the caller's own rights (a Settings administrator):
 * Studio models and fields go through the same checks as the Studio endpoints, records through
 * the ORM (ACL, record rules, constraints and policy guards apply). Re-applying is idempotent:
 * existing models and fields are kept, records are found again by their external id
 * (`pack_<name>.<id>`, per company `pack_<name>_c<company>.<id>`) and rewritten unless `noupdate`.
 * Record, update, menu and view steps commit on their own. A contiguous run of model, field, recName, activeField and
 * expressions steps commits as one metadata batch (one schema lock, migration, revision and registry reload);
 * if a batch fails it is replayed step by step, so earlier steps commit and the error names the failing step.
 * After a failure, fix the cause and replay the same pack and parameters.
 */
@Injectable()
export class PacksService {
  private readonly applyLocks = new Map<string, Promise<void>>();
  private importNameCache: Promise<{ pack: string; importNames: NonNullable<StarterPack['importNames']> }[]> | undefined;

  async list(): Promise<PackSummary[]> {
    const files = (await packFiles()).filter((f) => f.endsWith('.json')).sort();
    const packs = await Promise.all(files.map(async (f) => this.parse(await readFile(join(PACK_DIR, f), 'utf8'), f)));
    return packs.map(({ name, version, title, description, modules, params, requires, checklist }) => ({
      name, version, title, description, modules, params,
      requires: (requires?.packs ?? []).map((p) => requiredPackSpec(p).name),
      checklist: checklist ?? [],
    }));
  }

  /** Column titles for one model, from the packs applied in the tenant: title -> field name. */
  async importNames(env: Env, model: string): Promise<[string, string][]> {
    const entries = await this.importNameEntries(model);
    if (!entries.length) return [];
    const installed = await this.installedVersions(env, [...new Set(entries.map((e) => e.pack))]);
    return entries.filter((e) => installed[e.pack] !== undefined).map((e) => [e.title, e.field]);
  }

  private async importNameEntries(model: string): Promise<{ pack: string; field: string; title: string }[]> {
    const files = (await packFiles()).filter((f) => f.endsWith('.json')).sort();
    // pack files ship with the server and do not change while it runs
    this.importNameCache ??= Promise.all(files.map(async (f) => {
      const { name, importNames } = this.parse(await readFile(join(PACK_DIR, f), 'utf8'), f);
      return { pack: name, importNames: importNames ?? {} };
    })).catch((error: unknown) => { this.importNameCache = undefined; throw error; });
    return (await this.importNameCache).flatMap(({ pack, importNames }) =>
      Object.entries(Object.hasOwn(importNames, model) ? importNames[model]! : {}).flatMap(([field, titles]) => titles.map((title) => ({ pack, field, title }))));
  }

  /** Version of each pack applied in the tenant (tenant-wide, like `requires.packs`). */
  async installedVersions(env: Env, names: readonly string[]): Promise<Record<string, string>> {
    const config = new ConfigParameterService(env.sudo());
    const out: Record<string, string> = {};
    for (const name of names) {
      const v = await config.get(`pack.${name}.version`);
      if (v !== null) out[name] = v;
    }
    return out;
  }

  async load(name: string): Promise<StarterPack> {
    if (!PACK_NAME.test(name)) throw new ValidationError(`Unknown starter pack '${name}'`);
    const file = `${name.replace(/_/g, '-')}.json`;
    if (!(await packFiles()).includes(file)) throw new ValidationError(`Unknown starter pack '${name}'`);
    const pack = this.parse(await readFile(join(PACK_DIR, file), 'utf8'), file);
    if (pack.name !== name) throw new ValidationError(`Starter pack file '${file}' declares '${pack.name}'`);
    return pack;
  }

  /**
   * `freshEnv` must return a new Env for the caller: Studio steps rebuild the registry, and record
   * steps need an Env that sees the new models and fields.
   */
  async apply(handle: TenantHandle, freshEnv: () => Promise<Env>, pack: StarterPack, params: Record<string, number>): Promise<PackResult> {
    if (COMPANY_SUFFIX.test(pack.name)) throw new ValidationError('Pack name cannot end with the reserved company suffix _c<number>');
    const key = `${handle.tenant}:${pack.name}`;
    const previous = this.applyLocks.get(key) ?? Promise.resolve();
    let complete!: () => void;
    const current = new Promise<void>((resolve) => { complete = resolve; });
    this.applyLocks.set(key, current);
    await previous;
    try {
      if (!(handle.driver instanceof PgDriver)) return await allowSystemRuleChange(() => this.applyLocked(handle, freshEnv, pack, params));
      const [{ database }] = await handle.driver.query<{ database: string }>({ text: 'SELECT current_database() AS database', params: [] });
      const pgUrl = loadEngineConfig().pgUrl;
      if (!pgUrl) throw new EngineError('PostgreSQL pack lock requires the tenant server configuration');
      const url = new URL(pgUrl);
      url.pathname = `/${encodeURIComponent(database)}`;
      // Use a separate pool so the lock transaction cannot pin or roll back the pack's own step transactions.
      const lock = await PgDriver.open({ connectionString: url.toString(), max: 1 });
      try {
        return await lock.transaction(async (tx) => {
          await tx.query({ text: "SET LOCAL lock_timeout = '60s'; SET LOCAL idle_in_transaction_session_timeout = 0", params: [] });
          try {
            await tx.query({ text: "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", params: [`nx.pack.apply:${key}`] });
          } catch (err) {
            if ((err as { code?: string }).code === '55P03') throw new ConcurrencyError(`Pack '${pack.name}' is already being applied; try again`);
            throw err;
          }
          // Another worker may have committed schema steps while this worker waited.
          await handle.registry.reload();
          const assertLocked = async () => { await tx.query({ text: 'SELECT 1', params: [] }); };
          return await allowSystemRuleChange(() => this.applyLocked(handle, freshEnv, pack, params, assertLocked));
        });
      } finally {
        await lock.close();
      }
    } finally {
      complete();
      if (this.applyLocks.get(key) === current) this.applyLocks.delete(key);
    }
  }

  private async applyLocked(
    handle: TenantHandle, freshEnv: () => Promise<Env>, pack: StarterPack, params: Record<string, number>, assertLocked?: () => Promise<void>,
  ): Promise<PackResult> {
    let env = await freshEnv();
    await this.checkModules(handle, pack);
    await this.checkRequiredPacks(env, pack);
    for (const name of Object.keys(params)) if (!Object.hasOwn(pack.params, name)) throw new ValidationError(`Unknown pack parameter '${name}'`);
    for (const [name, spec] of Object.entries(pack.params)) {
      const id = params[name];
      if (id === undefined) throw new ValidationError(`Pack parameter '${name}' is required (${spec.label})`);
      if ((await env.model(spec.model).search([['id', '=', id]])).ids.length !== 1) {
        throw new ValidationError(`Pack parameter '${name}': no readable '${spec.model}' record ${id}`);
      }
    }
    if (pack.requires?.currency) {
      const companyId = params.company;
      if (companyId === undefined) throw new ValidationError(`Pack '${pack.name}' requires the 'company' parameter`);
      const [company] = await env.model('res.company').browse(companyId).read(['currency_id', 'name']) as { currency_id?: number; name?: string }[];
      if (!company?.currency_id) throw new ValidationError(`Pack '${pack.name}' requires company '${companyId}' to have the '${pack.requires.currency}' currency`);
      const [currency] = await env.model('res.currency').browse(company.currency_id).read(['name']);
      if (currency?.name !== pack.requires.currency) {
        throw new ValidationError(`Pack '${pack.name}' requires currency '${pack.requires.currency}', but company '${company.name ?? companyId}' uses '${String(currency?.name ?? 'unknown')}'`);
      }
    }
    const module = `pack_${pack.name}`;
    const companyModule = params.company !== undefined ? `pack_${pack.name}_c${params.company}` : undefined;
    const result: PackResult = { pack: pack.name, version: pack.version, created: { models: 0, fields: 0, records: 0, menus: 0, views: 0 }, updated: 0, unchanged: 0 };
    const advanceVersion = await this.checkVersion(env, pack);
    await this.preflight(handle, env, pack, params, module, companyModule, false);
    const versionKey = `pack.${pack.name}.version`;
    if (advanceVersion) {
      // Reserve the version before any step can commit, including on a partially completed upgrade.
      await assertLocked?.();
      try { await recordPackVersion(env, versionKey, pack.version); }
      catch (err) { throw packFailure(pack, 'version initialization', 0, err); }
    }
    let stale = false;
    const current = async () => { if (stale) { env = await freshEnv(); stale = false; } return env; };

    // $caller: the applying user; the superuser (scripts, tests) is not a login, so its jobs run as the oldest administrator
    let callerUid: number | undefined;
    const callerOf = async (e: Env): Promise<number | undefined> => {
      if (callerUid !== undefined) return callerUid;
      if (!e.su) return (callerUid = e.uid);
      const admins = await e.sudo().model('res.users').search([['group_ids.code', '=', 'base.group_system'], ['id', '!=', e.uid]], { order: 'id', limit: 1 });
      return (callerUid = admins.ids[0]);
    };
    const resolve = async (e: Env, value: unknown, path: string) => resolvePackValue(value, path, params,
      (raw, at) => this.ref(e, raw, module, companyModule, at), (arg, at) => this.search(e, arg, at), await callerOf(e));

    let completed = 0;
    type SchemaCounts = { models: number; fields: number; updated: number; unchanged: number };
    const newCounts = (): SchemaCounts => ({ models: 0, fields: 0, updated: 0, unchanged: 0 });
    const addCounts = (c: SchemaCounts): void => {
      result.created.models += c.models; result.created.fields += c.fields; result.updated += c.updated; result.unchanged += c.unchanged;
    };

    /** One metadata step. Reads go to `writer.models`: the staged map inside a batch, the live registry otherwise. */
    const schemaStep = async (
      s: SchemaStep, where: string, writer: MetadataWriter, getEnv: () => Promise<Env>, counts: SchemaCounts,
    ): Promise<boolean> => {
      if ('model' in s) {
        const existing = writer.models.get(s.model.name);
        if (existing) {
          if (existing.def.origin !== 'custom') throw new ValidationError(`${where}: '${s.model.name}' exists and is not a custom model`);
          counts.unchanged++;
          return false;
        }
        await createStudioModel(handle, s.model, 1, writer);
        counts.models++;
        return true;
      }
      if ('field' in s) {
        const existing = packField(writer.models.get(s.field.model), s.field.name);
        if (existing) {
          checkFieldDefinition(s.field, existing, where);
          counts.unchanged++;
          return false;
        }
        await createStudioField(await getEnv(), handle, s.field, writer);
        counts.fields++;
        return true;
      }
      if ('recName' in s) {
        const { model, field } = s.recName;
        const target = writer.models.get(model);
        if (!target || target.def.origin !== 'custom') throw new ValidationError(`${where}: '${model}' is not a custom model of this tenant`);
        if ((target.def.recName ?? null) === field) {
          counts.unchanged++;
          return false;
        }
        await writer.setModelRecName(model, field);
        counts.updated++;
        return true;
      }
      if ('activeField' in s) {
        const { model, field } = s.activeField;
        const target = writer.models.get(model);
        if (!target || target.def.origin !== 'custom') throw new ValidationError(`${where}: '${model}' is not a custom model of this tenant`);
        if ((target.def.activeField ?? null) === field) {
          counts.unchanged++;
          return false;
        }
        // staged in the same batch as the field steps: the writer backfills NULL to TRUE once the column exists
        await writer.setModelActiveField(model, field);
        counts.updated++;
        return true;
      }
      if ('fieldGroups' in s) {
        const { model, field, groups } = s.fieldGroups;
        const target = writer.models.get(model);
        const existing = packField(target, field);
        if (!target || target.def.origin !== 'custom' || !existing) {
          throw new ValidationError(`${where}: custom field '${model}.${field}' does not exist`);
        }
        if (sameJson(existing.groups ?? [], groups ?? [])) {
          counts.unchanged++;
          return false;
        }
        await writer.setFieldGroups(model, field, groups);
        counts.updated++;
        return true;
      }
      if ('expressions' in s) {
        const { model, onchange, constraints } = s.expressions;
        const target = writer.models.get(model);
        if (!target || target.def.origin !== 'custom') throw new ValidationError(`${where}: '${model}' is not a custom model of this tenant`);
        // Merge by key: the pack owns only the onchange fields and constraint names it declares;
        // hooks added in Studio or by another pack are kept.
        // custom models store onchange as NX-Expr strings only
        const currentOnchange = Object.fromEntries(Object.entries(target.def.onchange ?? {})
          .filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
        const currentConstraints = (target.def.constraints ?? [])
          .filter((c): c is typeof c & { expression: string } => typeof c.expression === 'string')
          .map((c) => ({ name: c.name, expression: c.expression, ...(c.fields ? { fields: c.fields } : {}), ...(c.message ? { message: c.message } : {}) }));
        const packNames = new Set((constraints ?? []).map((c) => c.name));
        const mergedOnchange = { ...currentOnchange, ...(onchange ?? {}) };
        const mergedConstraints = [...currentConstraints.filter((c) => !packNames.has(c.name)), ...(constraints ?? [])];
        const next = {
          ...(Object.keys(mergedOnchange).length ? { onchange: mergedOnchange } : {}),
          ...(mergedConstraints.length ? { constraints: mergedConstraints } : {}),
        };
        const currentHooks = {
          ...(Object.keys(currentOnchange).length ? { onchange: currentOnchange } : {}),
          ...(currentConstraints.length ? { constraints: currentConstraints } : {}),
        };
        if (sameJson(currentHooks, next)) {
          counts.unchanged++;
          return false;
        }
        await writer.setModelExpressions(model, next);
        counts.updated++;
        return true;
      }
      throw new EngineError(`${where}: not a metadata step`);
    };

    /**
     * Steps [start, end) are all metadata steps. Several of them run as ONE batch (one lock, migration,
     * revision and registry swap). If the batch fails for any reason but a lost pack lock, nothing of it
     * committed; the same steps are replayed one by one so earlier steps commit and the failure names
     * the exact step. A lost lock stops at once: no replay, nothing committed, completed stays at start.
     */
    const runSchemaRun = async (start: number, end: number): Promise<void> => {
      if (end - start > 1) {
        const batchEnv = await current();
        const counts = newCounts();
        let lockLost = false;
        const checkLock = async (): Promise<void> => {
          if (!assertLocked) return;
          try { await assertLocked(); } catch (err) { lockLost = true; throw err; }
        };
        try {
          await MetadataStore.for(handle).batch(async (writer) => {
            for (let i = start; i < end; i++) {
              const step = pack.steps[i]! as SchemaStep;
              await checkLock();
              await schemaStep(step, stepLabel(step, i), writer, async () => batchEnv, counts);
            }
            await checkLock();
          }, { summary: `Pack ${pack.name} steps ${start + 1}-${end}` });
          addCounts(counts);
          if (counts.models + counts.fields + counts.updated > 0) stale = true;
          completed = end;
          return;
        } catch (err) {
          // A lost lock committed nothing; a schema-lock timeout would only time out again, so neither is replayed.
          if (lockLost || err instanceof ConcurrencyError) throw err;
          // The batch may have committed before a post-commit failure; replay from the database state.
          try { await handle.registry.reload(); } catch { throw err; }
        }
      }
      for (let i = start; i < end; i++) {
        const step = pack.steps[i]! as SchemaStep;
        await assertLocked?.();
        const counts = newCounts();
        if (await schemaStep(step, stepLabel(step, i), MetadataStore.for(handle), current, counts)) stale = true;
        addCounts(counts);
        completed = i + 1;
      }
    };

    try {
      while (completed < pack.steps.length) {
        const s = pack.steps[completed]!;
        if (isSchemaStep(s)) {
          let end = completed + 1;
          while (end < pack.steps.length && isSchemaStep(pack.steps[end]!)) end++;
          await runSchemaRun(completed, end);
          continue;
        }
        const where = stepLabel(s, completed);
        await assertLocked?.();
        if ('record' in s) {
          const r = s.record;
          const ns = recordNamespace(r, module, companyModule, where);
          const e = await current();
          const outcome = await e.transaction(async (tx) => {
            // Serialize lookup + create + bind for this external id, including across PostgreSQL workers.
            await (tx as EnvImpl).db.query({ text: 'SELECT pg_advisory_xact_lock(hashtext($1))', params: [`nx.pack.record:${ns}.${r.id}`] });
            const ids = new ExternalIdService(tx);
            const existing = await boundRecord(tx, ids, ns, r.id, r.model);
            if (existing !== undefined && r.noupdate) return 'unchanged';
            const values = await resolve(tx, r.values, where) as Record<string, unknown>;
            let targetId = existing;
            if (targetId === undefined && r.adoptBy?.length) {
              const domain: Domain = r.adoptBy.map((field) => {
                if (!Object.hasOwn(values, field)) {
                  throw new ValidationError(`${where}: adoptBy field '${field}' is missing from resolved values`);
                }
                return [field, '=', values[field]];
              });
              const found = await tx.withContext({ activeTest: false }).model(r.model).search(domain, { limit: 2 });
              if (found.ids.length > 1) {
                throw new ValidationError(`${where}: adoptBy matched multiple existing '${r.model}' records`);
              }
              if (found.ids.length === 1) {
                targetId = found.ids[0]!;
                await ids.bind(ns, r.id, r.model, targetId, r.noupdate ?? false);
                if (r.noupdate) return 'unchanged';
              }
            }
            if (targetId !== undefined) {
              const records = tx.withContext({ activeTest: false }).model(r.model).browse(targetId);
              // Compare only readable values; a field omitted by ACLs still goes through normal write checks.
              const [stored] = await records.read(Object.keys(values));
              if (stored && Object.entries(values).every(([key, value]) => Object.hasOwn(stored, key) && sameJson(stored[key], value))) return 'unchanged';
              await records.write(values);
              return 'updated';
            }
            const created = (await tx.model(r.model).create(values)).ids[0]!;
            await ids.bind(ns, r.id, r.model, created, r.noupdate ?? false);
            return 'created';
          });
          if (outcome === 'created') result.created.records++; else result[outcome]++;
        } else if ('menu' in s) {
          const e = await current();
          const outcome = await e.transaction((tx) => upsertMenuEntry(tx, handle, s.menu, module, where));
          if (outcome === 'created') result.created.menus++; else result[outcome === 'updated' ? 'updated' : 'unchanged']++;
        } else if ('view' in s) {
          const e = await current();
          const view = s.view;
          const outcome = view.type === 'gantt' || view.type === 'map'
            ? await e.transaction(async (tx) => {
              const saved = await upsertView(tx, handle, view, module, where);
              await validateViews(tx, { model: view.model, type: view.type });
              return saved;
            })
            : await upsertView(e, handle, view, module, where);
          if (outcome === 'created') result.created.views++; else result[outcome === 'updated' ? 'updated' : 'unchanged']++;
        } else {
          const e = await current();
          const outcome = await e.transaction(async (tx) => {
            if (s.update.domain) {
              assertDomainUpdateAllowed(s.update.model, s.update.values, where);
              const domain = await resolve(tx, s.update.domain, `${where} domain`) as Domain;
              const values = await resolve(tx, s.update.values, where) as Record<string, unknown>;
              const model = tx.withContext({ activeTest: false }).model(s.update.model);
              const rows = await model.searchRead(domain, Object.keys(values));
              const stale = rows.filter((row) => !Object.entries(values).every(([k, v]) => Object.hasOwn(row, k) && sameJson(row[k], v)));
              if (!stale.length) return 'unchanged';
              await model.browse(stale.map((row) => Number(row.id))).write(values);
              return 'updated';
            }
            const target = await resolve(tx, s.update.target, `${where} target`);
            if (typeof target !== 'number') throw new ValidationError(`${where}: update target must resolve to a record id`);
            const values = await resolve(tx, s.update.values, where) as Record<string, unknown>;
            const [current] = await tx.model(s.update.model).browse(target).read(Object.keys(values));
            if (!current) throw new ValidationError(`${where}: update target ${target} is not readable`);
            if (Object.entries(values).every(([k, v]) => Object.hasOwn(current, k) && sameJson(current[k], v))) return 'unchanged';
            await tx.model(s.update.model).browse(target).write(values);
            return 'updated';
          });
          result[outcome]++;
        }
        completed++;
      }
      await assertLocked?.();
    } catch (err) {
      const next = pack.steps[completed];
      throw packFailure(pack, next ? stepLabel(next, completed) : 'version finalization', completed, err);
    }
    return result;
  }

  /** Validate deterministic references against the metadata that will exist at each step. */
  private async preflight(
    handle: TenantHandle, env: Env, pack: StarterPack, params: Record<string, number>, module: string, companyModule?: string, checkRequired = true,
  ): Promise<void> {
    if (checkRequired) await this.checkRequiredPacks(env, pack);
    const models = new Map(handle.registry.models);
    const registry = new ModelRegistry(async () => []);
    registry.swap(models);
    const db = (env as EnvImpl).db;
    const projected = new EnvImpl({ tenant: env.tenant, uid: env.uid, companyIds: env.companyIds, context: { ...env.context, activeTest: false }, registry, db });
    const ids = new ExternalIdService(env);
    const plannedRecords = new Set<string>();
    const plannedViews = new Map<string, ViewParent>();
    const plannedMenus = new Map<string, MenuLocation & { parent: string | null }>();
    const availableGroups = new Set<string>();

    const checkGroups: CheckGroups = async (codes, where) => {
      const missing = [...new Set(codes)].filter((code) => !availableGroups.has(code));
      await assertGroupsExist(env, missing, where);
      for (const code of missing) availableGroups.add(code);
    };
    const ref = async (raw: string, path: string) => {
      for (const [ns, id] of packRefCandidates(raw, module, companyModule)) {
        if (plannedRecords.has(`${ns}.${id}`)) return 1; // identity is assigned by the real record step
        const bound = await ids.lookup(ns, id);
        if (bound) return this.ref(env, `${ns}.${id}`, module, companyModule, path);
      }
      throw new ValidationError(`${path}: unknown reference '${raw}'`);
    };
    const search = async (arg: unknown, path: string) => {
      const spec = packSearch.safeParse(arg);
      if (!spec.success) throw new ValidationError(`${path}: $search needs { model, domain }`);
      packModel(registry, spec.data.model, path);
      try {
        await new RecordsetImpl(projected, spec.data.model, []).validateSearchDomain(spec.data.domain as Domain);
      } catch (err) {
        if (!(err instanceof EngineError)) throw err;
        throw new ValidationError(`${path}: invalid domain: ${err.message}`, { cause: err });
      }
      return 1; // matching rows can be changed by an earlier step; check cardinality at apply time
    };
    const resolve = (value: unknown, where: string) => resolvePackValue(value, where, params, ref, search, 1);

    for (const [index, step] of pack.steps.entries()) {
      const where = stepLabel(step, index);
      try {
        if ('model' in step) {
          const model = step.model;
          if (model.draft || model.revisionId !== undefined) throw new ValidationError('Starter pack models must be live');
          const existing = models.get(model.name);
          if (existing && existing.def.origin !== 'custom') throw new ValidationError(`'${model.name}' exists and is not a custom model`);
          if (!existing) models.set(model.name, resolveModels([{ name: model.name, origin: 'custom', fields: {} }]).get(model.name)!);
        } else if ('field' in step) {
          const f = step.field;
          if (f.draft || f.revisionId !== undefined) throw new ValidationError('Starter pack fields must be live');
          const meta = packModel(registry, f.model, where);
          const existing = packField(meta, f.name);
          if (existing) checkFieldDefinition(f, existing, where);
          else {
            assertStudioTarget({ ...handle, registry }, f.model, { field: true });
            if (f.comodel) packModel(registry, f.comodel, where);
            if (f.type === 'one2many') {
              const inverse = models.get(f.comodel!)?.fields.get(f.inverseName!);
              if (inverse?.type !== 'many2one' || inverse.comodel !== f.model || inverse.store === false || inverse.compute || inverse.computeExpr || inverse.related) {
                throw new ValidationError(`'${f.comodel}.${f.inverseName}' must be a stored many2one field to '${f.model}'`);
              }
            }
            const field = { ...f, model: f.model, name: f.name };
            const fields = new Map(meta.fields);
            const companyDependentFields = new Map(meta.companyDependentFields);
            (f.companyDependent ? companyDependentFields : fields).set(f.name, field);
            models.set(meta.name, { ...meta, fields, companyDependentFields });
          }
        } else if ('recName' in step) {
          const { model, field } = step.recName;
          const meta = packModel(registry, model, where);
          if (meta.def.origin !== 'custom') throw new ValidationError(`'${model}' is not a custom model of this tenant`);
          if (field !== null) {
            const f = meta.fields.get(field);
            if (!f || (f.type !== 'char' && f.type !== 'text') || f.store === false || f.computeExpr || f.companyDependent) {
              throw new ValidationError(`Record name field '${model}.${field}' must be a stored text (char or text) field`);
            }
          }
        } else if ('activeField' in step) {
          const { model, field } = step.activeField;
          const meta = packModel(registry, model, where);
          if (meta.def.origin !== 'custom') throw new ValidationError(`'${model}' is not a custom model of this tenant`);
          if (field !== null) {
            const f = meta.fields.get(field);
            // steps are checked in pack order, so a field added by a LATER step is not there yet
            if (!f) {
              throw new ValidationError(`Archive field '${model}.${field}' does not exist yet; put the activeField step after the field step that adds it`);
            }
            if (f.type !== 'boolean' || f.store === false || f.compute || f.computeExpr || f.related || f.companyDependent) {
              throw new ValidationError(`Archive field '${model}.${field}' must be a stored boolean field, defined by an earlier step`);
            }
            // a record that omits the flag would store NULL and be hidden by the active filter at once
            if (f.default !== true) throw new ValidationError(`Archive field '${model}.${field}' must have default: true, so new records are not archived`);
            // users archive a record by writing the flag, so it must stay writable for them
            if (f.readonly) throw new ValidationError(`Archive field '${model}.${field}' must not be readonly: users archive records by writing it`);
            if (f.writeGroups?.length) throw new ValidationError(`Archive field '${model}.${field}' must not have writeGroups: the groups would decide who can archive`);
            // switching to another field would leave rows archived under the old flag visible again; clearing first makes that explicit
            const current = meta.def.activeField;
            if (current !== undefined && current !== field) {
              throw new ValidationError(`'${model}' already archives with '${current}'; clear it first with { activeField: { model: '${model}', field: null } }, because rows archived under '${current}' become visible again when the flag changes`);
            }
          }
          models.set(model, { ...meta, def: { ...meta.def, activeField: field ?? undefined } });
        } else if ('fieldGroups' in step) {
          const { model, field, groups } = step.fieldGroups;
          const meta = packModel(registry, model, where);
          if (meta.def.origin !== 'custom') throw new ValidationError(`'${model}' is not a custom model of this tenant`);
          const existing = packField(meta, field);
          if (!existing) throw new ValidationError(`Custom field '${model}.${field}' does not exist yet`);
          if (groups !== null) {
            if (existing.required && existing.default === undefined && existing.defaultExpr === undefined) {
              throw new ValidationError(`'${model}.${field}' is required with groups, so it needs a default (other users could not create records)`);
            }
            await checkGroups(groups, where);
          }
          const fields = new Map(meta.fields);
          const companyDependentFields = new Map(meta.companyDependentFields);
          const updated = { ...existing, groups: groups ?? undefined };
          (existing.companyDependent ? companyDependentFields : fields).set(field, updated);
          models.set(meta.name, { ...meta, fields, companyDependentFields });
        } else if ('expressions' in step) {
          const { model, onchange, constraints } = step.expressions;
          const meta = packModel(registry, model, where);
          if (meta.def.origin !== 'custom') throw new ValidationError(`'${model}' is not a custom model of this tenant`);
          if (!pack.steps.some((other) => 'model' in other && other.model.name === model)) {
            throw new ValidationError(`'${model}' is not a model declared by this pack`);
          }
          for (const [name, expression] of Object.entries(onchange ?? {})) {
            if (!meta.fields.has(name) && !meta.companyDependentFields?.has(name)) throw new ValidationError(`Unknown onchange field '${model}.${name}'`);
            try { parseExpression(expression); } catch (err) { throw new ValidationError(`Invalid onchange '${model}.${name}': ${err instanceof Error ? err.message : 'invalid expression'}`); }
          }
          for (const constraint of constraints ?? []) {
            for (const name of constraint.fields ?? []) {
              if (!meta.fields.has(name) && !meta.companyDependentFields?.has(name)) throw new ValidationError(`Unknown constraint field '${model}.${name}'`);
            }
            try { parseExpression(constraint.expression); } catch (err) { throw new ValidationError(`Invalid constraint '${constraint.name}': ${err instanceof Error ? err.message : 'invalid expression'}`); }
          }
        } else if ('record' in step) {
          const r = step.record;
          const ns = recordNamespace(r, module, companyModule, where);
          const key = `${ns}.${r.id}`;
          if (plannedRecords.has(key)) throw new ValidationError(`Duplicate pack record '${key}'`);
          const meta = packModel(registry, r.model, where);
          for (const field of r.adoptBy ?? []) {
            if (!meta.fields.has(field)) throw new ValidationError(`${where}: adoptBy field '${r.model}.${field}' does not exist`);
            if (!Object.hasOwn(r.values, field)) throw new ValidationError(`${where}: adoptBy field '${field}' must be one of the record values`);
          }
          const keep = r.noupdate && handle.registry.models.has(r.model) && await boundRecord(env, ids, ns, r.id, r.model) !== undefined;
          if (!keep) {
            checkReplayValues(registry, meta, await resolve(r.values, where) as Record<string, unknown>);
            if (r.model === 'res.groups' && typeof r.values.code === 'string') availableGroups.add(r.values.code);
          }
          plannedRecords.add(key);
        } else if ('update' in step) {
          const meta = packModel(registry, step.update.model, where);
          if (step.update.domain) {
            if (step.update.target !== undefined) throw new ValidationError(`${where}: an update has either a target or a domain, not both`);
            assertDomainUpdateAllowed(step.update.model, step.update.values, where);
            assertDomain(registry, step.update.model, await resolve(step.update.domain, `${where} domain`) as unknown[], where);
          } else if (typeof await resolve(step.update.target, `${where} target`) !== 'number') throw new ValidationError('Update target must resolve to a record id');
          checkReplayValues(registry, meta, await resolve(step.update.values, where) as Record<string, unknown>);
          if (step.update.model === 'res.groups' && typeof step.update.values.code === 'string') availableGroups.add(step.update.values.code);
        } else if ('menu' in step) {
          const m = step.menu;
          if (m.model) packModel(registry, m.model, `${where}: menu '${m.id}' opens`);
          if (m.domain && m.model) assertDomain(registry, m.model, m.domain, where);
          await checkGroups(m.groups ?? [], where);
          const id = `${module}.menu_${m.id}`;
          const parent = menuParent(m, module);
          await validateMenuParent(id, parent, m.id, where, async (xmlId) => plannedMenus.get(xmlId) ?? await findMenuParent(db, xmlId));
          const siblings = (await menuSiblings(db, parent, id)).filter((sibling) => !plannedMenus.has(sibling.xml_id));
          for (const planned of plannedMenus.values()) if (planned.parent === parent && planned.xml_id !== id) siblings.push(planned);
          validateMenuSlug(m, id, siblings, where);
          plannedMenus.set(id, { xml_id: id, parent, slug: m.slug ?? null });
        } else {
          const v = step.view;
          const view = await validatePackView(registry, v, module, where, checkGroups, async (xmlId) =>
            plannedViews.get(xmlId) ?? await findViewParent(db, xmlId));
          plannedViews.set(`${module}.view_${v.id}`, { model: v.model, arch: view.arch });
        }
      } catch (err) {
        throw packFailure(pack, `preflight ${where}`, 0, err);
      }
    }
  }

  /**
   * A tenant that applied this pack before versions were recorded (it has pack records but no version parameter),
   * or at a version older than `freshFrom`, is refused: re-applying would keep its old access rights. A fresh tenant
   * (or an allowed upgrade) gets the version recorded before any step so a partial apply can be repeated.
   */
  private async checkVersion(env: Env, pack: StarterPack): Promise<boolean> {
    const config = new ConfigParameterService(env);
    const key = `pack.${pack.name}.version`;
    let stored = await config.get(key);
    if (stored === null) {
      const [row] = await (env as EnvImpl).db.query<{ n: number }>({
        text: `SELECT count(*)::int AS n FROM nx_model_data WHERE module = $1 OR module ~ $2`,
        params: [`pack_${pack.name}`, `^pack_${pack.name}_c[0-9]+$`],
      });
      if ((row?.n ?? 0) === 0) return true;
      stored = '0';
    }
    if (pack.freshFrom && compareVersions(stored, pack.freshFrom) < 0) {
      throw new ValidationError(
        `ไม่รองรับการอัปเกรด tenant ที่ติดตั้ง pack '${pack.name}' รุ่น ${stored === '0' ? 'เก่าที่ไม่ระบุรุ่น' : stored} เป็น ${pack.version}: ให้สร้าง tenant ใหม่ / ` +
        `Pack '${pack.name}' ${pack.version} cannot be applied over an older install (${stored === '0' ? 'unversioned' : stored}); create a new tenant`,
      );
    }
    const order = compareVersions(pack.version, stored);
    if (order < 0) throw new ValidationError(`Pack '${pack.name}' ${pack.version} cannot downgrade installed version ${stored}`);
    return order > 0;
  }

  private parse(text: string, file: string): StarterPack {
    return parseStarterPack(text, file);
  }

  private async checkModules(handle: TenantHandle, pack: StarterPack): Promise<void> {
    const svc = ModuleService.for(handle);
    const legacy = svc.warnings
      .filter((w) => w.kind === 'orphan_module' && w.module && REMOVED_LEGACY_MODULES.has(w.module))
      .map((w) => w.module!);
    if (legacy.length) {
      throw new ValidationError(
        `ไม่รองรับการติดตั้ง pack '${pack.name}' บน tenant ที่มีโมดูลเก่าที่ถูกถอดออกแล้ว (${legacy.join(', ')}): กรุณาสร้าง tenant ใหม่ / ` +
        `Tenant has removed legacy modules (${legacy.join(', ')}) and cannot be migrated to starter packs; create a new tenant`,
      );
    }
    const installed = new Set((await svc.list()).filter((m) => m.state !== 'uninstalled').map((m) => m.name));
    const missing = pack.modules.filter((m) => !installed.has(m));
    if (missing.length) throw new ValidationError(`Starter pack '${pack.name}' needs the modules: ${missing.join(', ')}`);
  }

  /**
   * Prerequisite check for `requires.packs`. Versions (`pack.<name>.version` in `ir.config_parameter`)
   * are tenant-wide — matching tenant-wide pack schemas, groups, and menus — so this check is tenant-wide.
   */
  private async checkRequiredPacks(env: Env, pack: StarterPack): Promise<void> {
    const required = pack.requires?.packs;
    if (!required?.length) return;
    const config = new ConfigParameterService(env);
    const missing: RequiredPackSpec[] = [];
    const outdated: { name: string; minVersion: string; installed: string }[] = [];
    for (const raw of required) {
      const spec = requiredPackSpec(raw);
      const installed = await config.get(`pack.${spec.name}.version`);
      if (installed === null) missing.push(spec);
      else if (spec.minVersion && compareVersions(installed, spec.minVersion) < 0) {
        outdated.push({ name: spec.name, minVersion: spec.minVersion, installed });
      }
    }
    if (missing.length) {
      const label = missing.map((d) => (d.minVersion ? `${d.name} >= ${d.minVersion}` : d.name)).join(', ');
      const applyFirst = missing.map((d) => d.name).join(', ');
      throw new ValidationError(
        `ต้องติดตั้ง pack ที่จำเป็น (${label}) ก่อนติดตั้ง '${pack.name}': กรุณา apply ${applyFirst} ก่อน / ` +
        `Starter pack '${pack.name}' requires ${label}; apply ${applyFirst} first`,
      );
    }
    if (outdated.length) {
      const label = outdated.map((d) => `${d.name} >= ${d.minVersion} (installed ${d.installed})`).join(', ');
      const applyFirst = outdated.map((d) => d.name).join(', ');
      throw new ValidationError(
        `pack ที่จำเป็น (${label}) มีรุ่นต่ำกว่าที่ '${pack.name}' ต้องการ: กรุณา apply ${applyFirst} รุ่นใหม่กว่าก่อน / ` +
        `Starter pack '${pack.name}' requires ${label}; apply ${applyFirst} first`,
      );
    }
  }

  /** `id` = a record of this pack (company scope first), `module.name` = any external id. */
  private async ref(env: Env, raw: string, module: string, companyModule: string | undefined, path: string): Promise<number> {
    const ids = new ExternalIdService(env);
    for (const [m, n] of packRefCandidates(raw, module, companyModule)) {
      const row = await ids.lookup(m, n);
      if (row) {
        if ((await env.withContext({ activeTest: false }).model(row.model).search([['id', '=', row.resId]])).ids.length !== 1) {
          throw new ValidationError(`${path}: reference '${raw}' points to a deleted or unreadable '${row.model}' record`);
        }
        return row.resId;
      }
    }
    throw new ValidationError(`${path}: unknown reference '${raw}'`);
  }

  private async search(env: Env, arg: unknown, path: string): Promise<number> {
    const spec = packSearch.safeParse(arg);
    if (!spec.success) throw new ValidationError(`${path}: $search needs { model, domain }`);
    const found = await env.withContext({ activeTest: false }).model(spec.data.model).search(spec.data.domain as never, { limit: 2 });
    if (found.ids.length !== 1) throw new ValidationError(`${path}: $search on '${spec.data.model}' must match exactly one record (found ${found.ids.length})`);
    return found.ids[0]!;
  }
}

/** Numeric dotted versions: '1.10.0' > '1.9'; missing parts count as 0. */
function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

type UiOutcome = 'created' | 'updated' | 'unchanged';
type MenuSpec = z.infer<typeof menuStep>;
type ViewSpec = z.infer<typeof viewStep>;
type CheckGroups = (codes: readonly string[], where: string) => Promise<void>;
type MenuLocation = { xml_id: string; slug: string | null };
type ViewParent = { model: string; arch: ViewNode | null };

function packModel(registry: Registry, model: string, where: string): ResolvedModel {
  const target = registry.models.get(model);
  if (!target || target.def.abstract || !target.table) {
    throw new ValidationError(`${where} ใช้โมเดลที่ไม่รู้จัก '${model}' / unknown model '${model}'`);
  }
  return target;
}

function checkReplayValues(registry: Registry, meta: ResolvedModel, values: Record<string, unknown>): void {
  for (const [name, value] of Object.entries(values)) {
    const field = packField(meta, name);
    if (!field) throw new ValidationError(`Unknown field '${meta.name}.${name}'`);
    if ((field.type !== 'one2many' && field.type !== 'many2many') || !Array.isArray(value)) continue;
    for (const command of value as unknown[]) {
      if (command === null || typeof command !== 'object' || !('op' in command)) continue;
      if (command.op === 'create') {
        throw new ValidationError(`Field '${meta.name}.${name}' cannot use a create command in a replayable step; declare the child as a pack record with an external ID`);
      }
      if (command.op === 'delete' || command.op === 'unlink') {
        throw new ValidationError(`Field '${meta.name}.${name}' cannot use a ${command.op} command in a replayable step; use the final list of related IDs to change the relation`);
      }
      if (command.op === 'update' && 'values' in command && command.values && typeof command.values === 'object') {
        checkReplayValues(registry, packModel(registry, field.comodel!, `${meta.name}.${name}`), command.values as Record<string, unknown>);
      }
    }
  }
}
/** JSON with object keys sorted: the database (jsonb) does not keep the key order we wrote. */
function canonical(value: unknown): string {
  return JSON.stringify(value ?? null, (_key, v: unknown) => (v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))) : v));
}
const sameJson = (a: unknown, b: unknown) => canonical(a) === canonical(b);

/** The domain must compile against the model (field names, operators): a bad one would only fail when somebody opens the screen. */
/**
 * A domain `update` bulk-writes existing rows, so it is limited to custom (`x_*`) models and to disabling server
 * actions (`ir.actions.server` with only `automation_only: true`). Security, user and code models can never be
 * bulk-written by a pack.
 */
function assertDomainUpdateAllowed(model: string, values: Record<string, unknown>, where: string): void {
  if (model.startsWith('x_')) return;
  if (model === 'ir.actions.server' && Object.keys(values).length === 1 && values.automation_only === true) return;
  throw new ValidationError(`${where}: a domain update may only write custom x_* models, or set automation_only: true on ir.actions.server`);
}

function assertDomain(registry: Registry, model: string, domain: unknown, where: string): void {
  const meta = packModel(registry, model, where);
  try { compileDomain(registry, meta, domain as never, []); } catch (err) {
    throw new ValidationError(`${where}: domain ไม่ถูกต้อง / invalid domain: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function assertGroupsExist(env: Env, codes: readonly string[], where: string): Promise<void> {
  for (const code of new Set(codes)) {
    if ((await env.sudo().model('res.groups').search([['code', '=', code]])).ids.length !== 1) throw new ValidationError(`${where}: ไม่พบกลุ่ม '${code}' / unknown group '${code}'`);
  }
}

function menuParent(menu: MenuSpec, module: string): string | null {
  return menu.parent ? (menu.parent.includes('.') ? menu.parent : `${module}.menu_${menu.parent}`) : null;
}

async function findMenuParent(db: SqlDriver, id: string): Promise<{ parent: string | null } | undefined> {
  return (await db.query<{ parent: string | null }>({ text: 'SELECT parent FROM nx_menu WHERE xml_id = $1', params: [id] }))[0];
}

function menuSiblings(db: SqlDriver, parent: string | null, id: string): Promise<MenuLocation[]> {
  return db.query<MenuLocation>({
    text: 'SELECT xml_id, slug FROM nx_menu WHERE parent IS NOT DISTINCT FROM $1 AND xml_id <> $2', params: [parent, id],
  });
}

function validateMenuSlug(menu: MenuSpec, id: string, siblings: readonly MenuLocation[], where: string): void {
  if (menu.slug) assertSlug(menu.slug, `${where}: menu '${menu.id}'`);
  const wanted = menuSlug(id, menu.slug);
  const clash = siblings.find((sibling) => menuSlug(sibling.xml_id, sibling.slug) === wanted);
  if (clash) throw new ValidationError(`${where}: เมนู '${menu.id}' ใช้ slug '${wanted}' ซ้ำกับเมนู '${clash.xml_id}' / slug '${wanted}' is already used by '${clash.xml_id}'`);
}

async function validateMenuParent(
  menuId: string, parent: string | null, name: string, where: string,
  getMenu: (id: string) => Promise<{ parent: string | null } | undefined>,
): Promise<void> {
  const seen = new Set([menuId]);
  for (let at = parent; at !== null;) {
    if (seen.has(at)) throw new ValidationError(`${where}: menu '${name}' cannot be placed under itself or a cyclic parent`);
    seen.add(at);
    const row = await getMenu(at);
    if (!row) throw new ValidationError(`${where}: เมนู '${name}' ไม่พบเมนูแม่ '${at}' / menu '${name}' has unknown parent '${at}'`);
    at = row.parent;
  }
}

/**
 * Creates or updates a menu entry (and the window action it opens when `model` is given) as `<module>.menu_<id>` /
 * `<module>.action_<id>`. Used by the pack `menu` step and by `POST studio/menu`. Idempotent: an identical entry is left alone.
 */
export async function upsertMenuEntry(env: Env, handle: TenantHandle, m: MenuSpec, module: string, where: string): Promise<UiOutcome> {
  if (m.model) {
    const target = handle.registry.models.get(m.model);
    if (!target || target.def.abstract || !target.table) throw new ValidationError(`${where}: เมนู '${m.id}' เปิดโมเดลที่ไม่รู้จัก '${m.model}' / menu '${m.id}' opens unknown model '${m.model}'`);
  }
  const db = (env as EnvImpl).db;
  await assertGroupsExist(env, m.groups ?? [], `${where}: menu '${m.id}'`);
  if (m.domain && m.model) assertDomain(handle.registry, m.model, m.domain, `${where}: menu '${m.id}'`);
  const menuId = `${module}.menu_${m.id}`;
  const actionId = m.model ? `${module}.action_${m.id}` : null;
  const parent = menuParent(m, module);
  await validateMenuParent(menuId, parent, m.id, where, (xmlId) => findMenuParent(db, xmlId));
  const groups = m.groups ?? [];
  const sequence = m.sequence ?? 10;
  const viewTypes = m.viewTypes ?? ['list', 'form'];
  const slug = m.slug ?? null;
  const badge = m.badge ?? false;
  validateMenuSlug(m, menuId, await menuSiblings(db, parent, menuId), where);
  const [before] = await db.query<{ name: string; parent: string | null; action: string | null; sequence: number; groups: string[]; slug: string | null; badge: boolean }>({
    text: 'SELECT name, parent, action, sequence, groups, slug, badge FROM nx_menu WHERE xml_id = $1', params: [menuId],
  });
  let actionChanged = false;
  if (actionId) {
    const [a] = await db.query<{ name: string; model: string | null; view_types: string[] | null; domain: unknown; context: unknown }>({
      text: 'SELECT name, model, view_types, domain, context FROM nx_action WHERE xml_id = $1', params: [actionId],
    });
    actionChanged = !a || a.name !== m.name || a.model !== m.model || !sameJson(a.view_types, viewTypes) || !sameJson(a.domain, m.domain) || !sameJson(a.context, m.context);
    if (actionChanged) {
      await db.query({
        text: `INSERT INTO nx_action (module, xml_id, type, name, model, view_types, domain, context) VALUES ($1, $2, 'window', $3, $4, $5, $6::jsonb, $7::jsonb)
               ON CONFLICT (xml_id) DO UPDATE SET name = EXCLUDED.name, model = EXCLUDED.model, view_types = EXCLUDED.view_types,
               domain = EXCLUDED.domain, context = EXCLUDED.context`,
        params: [module, actionId, m.name, m.model, viewTypes, m.domain ? JSON.stringify(m.domain) : null, m.context ? JSON.stringify(m.context) : null],
      });
    }
  }
  const same = before && before.name === m.name && before.parent === parent && before.action === actionId && Number(before.sequence) === sequence
    && JSON.stringify(before.groups) === JSON.stringify(groups) && (before.slug ?? null) === slug && Boolean(before.badge) === badge;
  if (same) return actionChanged ? 'updated' : 'unchanged';
  await db.query({
    text: `INSERT INTO nx_menu (module, xml_id, name, parent, action, sequence, groups, slug, badge) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (xml_id) DO UPDATE SET name = EXCLUDED.name, parent = EXCLUDED.parent, action = EXCLUDED.action,
           sequence = EXCLUDED.sequence, groups = EXCLUDED.groups, slug = EXCLUDED.slug, badge = EXCLUDED.badge`,
    params: [module, menuId, m.name, parent, actionId, sequence, groups, slug, badge],
  });
  return before ? 'updated' : 'created';
}

/** Walks an arch: size and depth limits, every `field` node names a field of the model, `attrs.groups` are existing group codes. */
async function checkViewTree(checkGroups: CheckGroups, node: ViewNode, fields: ReadonlySet<string>, model: string, where: string, budget: { nodes: number }, domainCheck: (domain: unknown) => void, depth = 1): Promise<void> {
  if (++budget.nodes > MAX_ARCH_NODES) throw new ValidationError(`${where}: view ใหญ่เกิน ${MAX_ARCH_NODES} node / view has more than ${MAX_ARCH_NODES} nodes`);
  if (depth > MAX_ARCH_DEPTH) throw new ValidationError(`${where}: view ซ้อนลึกเกิน ${MAX_ARCH_DEPTH} ชั้น / view is nested deeper than ${MAX_ARCH_DEPTH}`);
  if (node.tag === 'field') {
    const name = node.attrs?.name;
    if (typeof name !== 'string' || !fields.has(name)) throw new ValidationError(`${where}: ไม่พบฟิลด์ '${String(name)}' ในโมเดล '${model}' / unknown field '${String(name)}' on '${model}'`);
  }
  const groups = node.attrs?.groups;
  if (groups !== undefined) {
    if (!Array.isArray(groups) || !groups.every((g) => typeof g === 'string' && /^[a-z][a-z0-9_]*[.][a-z][a-z0-9_]*$/.test(g))) {
      throw new ValidationError(`${where}: attrs.groups ต้องเป็นรายการรหัสกลุ่ม เช่น ['th_acc.accountant'] / attrs.groups must be a list of group codes`);
    }
    await checkGroups(groups as string[], where);
  }
  if (node.tag === 'filter' && node.attrs?.domain !== undefined) domainCheck(node.attrs.domain);
  for (const child of node.children ?? []) await checkViewTree(checkGroups, child, fields, model, where, budget, domainCheck, depth + 1);
}

/**
 * Creates or updates a view as `<module>.view_<id>`. An arch is checked against the model (unknown fields, bad group codes) and
 * an inheriting view against its parent (the patch targets must exist), with Thai and English messages. Idempotent.
 */
async function validatePackView(
  registry: Registry, v: ViewSpec, module: string, where: string, checkGroups: CheckGroups,
  getParent: (id: string) => Promise<ViewParent | undefined>,
): Promise<{ inheritFrom: string | null; arch: ViewNode | null }> {
  const here = `${where}: view '${v.id}'`;
  const meta = packModel(registry, v.model, here);
  const fieldNames = new Set(meta.fields.keys());
  await checkGroups(v.groups ?? [], here);
  const budget = { nodes: 0 };
  const domainCheck = (domain: unknown) => assertDomain(registry, v.model, domain, here);
  let inheritFrom: string | null = null;
  let arch = v.arch ?? null;
  if (v.arch) {
    if (v.arch.tag !== v.type) throw new ValidationError(`${here}: view root must be '${v.type}'`);
    if (jsonSize(v.arch) > MAX_UI_JSON) throw new ValidationError(`${here}: view ใหญ่เกินไป / view is too large`);
    await checkViewTree(checkGroups, v.arch, fieldNames, v.model, here, budget, domainCheck);
  } else if (v.inherit) {
    if (jsonSize(v.inherit) > MAX_UI_JSON) throw new ValidationError(`${here}: view ใหญ่เกินไป / view is too large`);
    inheritFrom = v.inherit.from.includes('.') ? v.inherit.from : `${module}.view_${v.inherit.from}`;
    if (inheritFrom === `${module}.view_${v.id}`) throw new ValidationError(`${here}: a view cannot inherit itself`);
    const parent = await getParent(inheritFrom);
    if (!parent) throw new ValidationError(`${here}: ไม่พบ view แม่ '${v.inherit.from}' / unknown parent view '${v.inherit.from}'`);
    if (parent.model !== v.model) throw new ValidationError(`${here}: view แม่เป็นของโมเดล '${parent.model}' / the parent view belongs to '${parent.model}'`);
    for (const p of v.inherit.patches) {
      parseSelector(p.target);
      if (p.node) await checkViewTree(checkGroups, p.node, fieldNames, v.model, here, budget, domainCheck);
      if (p.attrs?.groups !== undefined) await checkViewTree(checkGroups, { tag: 'x', attrs: { groups: p.attrs.groups } }, fieldNames, v.model, here, budget, domainCheck);
    }
    if (parent.arch) {
      try { arch = applyPatches(parent.arch, v.inherit.patches as ViewPatch[], here); } catch (err) {
        throw new ValidationError(`${here}: ใช้ patch กับ view แม่ไม่ได้ / the patches do not apply: ${err instanceof Error ? err.message : String(err)}`);
      }
      await checkViewTree(checkGroups, arch, fieldNames, v.model, here, { nodes: 0 }, domainCheck);
    }
  }
  return { inheritFrom, arch };
}

async function findViewParent(db: SqlDriver, id: string): Promise<ViewParent | undefined> {
  return (await db.query<ViewParent>({ text: 'SELECT model, arch FROM nx_view WHERE xml_id = $1', params: [id] }))[0];
}

async function upsertView(env: Env, handle: TenantHandle, v: ViewSpec, module: string, where: string): Promise<UiOutcome> {
  const db = (env as EnvImpl).db;
  const { inheritFrom } = await validatePackView(handle.registry, v, module, where,
    (groups, at) => assertGroupsExist(env, groups, at), (id) => findViewParent(db, id));
  const xmlId = `${module}.view_${v.id}`;
  const row = {
    model: v.model, type: v.type, priority: v.priority ?? 16, groups: v.groups ?? [],
    arch: v.arch ?? null, inherit_from: inheritFrom, patches: v.inherit?.patches ?? null,
  };
  const [before] = await db.query<{ model: string; type: string; priority: number; groups: string[]; arch: unknown; inherit_from: string | null; patches: unknown }>({
    text: 'SELECT model, type, priority, groups, arch, inherit_from, patches FROM nx_view WHERE xml_id = $1', params: [xmlId],
  });
  if (before && before.model === row.model && before.type === row.type && Number(before.priority) === row.priority && sameJson(before.groups, row.groups)
    && sameJson(before.arch, row.arch) && before.inherit_from === row.inherit_from && sameJson(before.patches, row.patches)) return 'unchanged';
  await db.query({
    text: `INSERT INTO nx_view (module, xml_id, model, type, priority, arch, inherit_from, patches, groups) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::jsonb, $9)
           ON CONFLICT (xml_id) DO UPDATE SET model = EXCLUDED.model, type = EXCLUDED.type, priority = EXCLUDED.priority, arch = EXCLUDED.arch,
           inherit_from = EXCLUDED.inherit_from, patches = EXCLUDED.patches, groups = EXCLUDED.groups`,
    params: [module, xmlId, row.model, row.type, row.priority, row.arch ? JSON.stringify(row.arch) : null, row.inherit_from, row.patches ? JSON.stringify(row.patches) : null, row.groups],
  });
  return before ? 'updated' : 'created';
}

/** Parses and validates the text of a starter pack (the same checks as loading one from the packs folder). */
export function parseStarterPack(text: string, file: string): StarterPack {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new ValidationError(`Starter pack '${file}' is not valid JSON`); }
  const parsed = packSchema.safeParse(raw);
  if (!parsed.success) throw new ValidationError(`Starter pack '${file}' is invalid: ${parsed.error.issues[0]?.message ?? 'schema'}`);
  return parsed.data;
}

/**
 * Creates or updates the app menu of a Studio model: `studio.menu_app_<model>` opening `studio.action_app_<model>`. The caller
 * must already be a Settings administrator (the controller checks). Only models created in Studio, never module models.
 */
export async function createStudioMenu(env: Env, handle: TenantHandle, req: StudioMenuRequest): Promise<{ menu: string; action: string; outcome: UiOutcome }> {
  assertStudioTarget(handle, req.model);
  const meta = handle.registry.models.get(req.model)!;
  if (meta.def.origin !== 'custom') throw new ValidationError(`เมนูนี้ใช้กับโมเดลที่สร้างใน Studio เท่านั้น ('${req.model}' เป็นโมเดลของโมดูล) / only for models created in Studio`);
  const { model, name, slug, ...rest } = req;
  // default URL segment: the model name without the custom prefix (x_purchase_request → purchase-request)
  const spec: MenuSpec = { id: `app_${model}`, name: name ?? meta.def.description ?? model, model, slug: slug ?? menuSlug(`studio.${model.replace(/^x_/, '')}`), ...rest };
  const outcome = await upsertMenuEntry(env, handle, spec, 'studio', `studio/menu '${model}'`);
  return { menu: `studio.menu_app_${model}`, action: `studio.action_app_${model}`, outcome };
}
