/**
 * Studio operations shared by the HTTP Studio endpoints and starter packs: request schemas, the
 * protected-model rules and the create operations. Callers must already have checked that the
 * actor is a Settings administrator.
 */
import { EnvImpl, isThread, MetadataStore, ModelRegistry, ValidationError, type Env, type FieldDef, type MetadataWriter, type ResolvedModel, type TenantHandle } from '@samud/engine';
import { z } from 'zod';

export const modelName = z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*$/).max(120);

export const studioModel = z.object({
  name: z.string().regex(/^x_[a-z0-9_]+$/).max(63),
  description: z.string().max(200).optional(),
  draft: z.boolean().optional(),
  revisionId: z.number().int().positive().optional(),
});
/** Choose (or clear, with null) the field that names the records of a Studio model: display name and `name_search`. */
export const studioRecName = z.strictObject({
  model: modelName,
  field: z.string().regex(/^x_[a-z0-9_]+$/).max(63).nullable(),
  draft: z.boolean().optional(),
  revisionId: z.number().int().positive().optional(),
});
export const studioExpression = z.string().trim().min(1).max(10_000);
export const studioFieldName = z.string().regex(/^[a-z][a-z0-9_]*$/).max(63);
export const studioExpressions = z.strictObject({
  model: modelName,
  onchange: z.record(studioFieldName, studioExpression).optional(),
  constraints: z.array(z.strictObject({
    name: studioFieldName,
    expression: studioExpression,
    fields: z.array(studioFieldName).max(100).optional(),
    message: z.string().max(200).optional(),
  })).max(100).optional(),
  draft: z.boolean().optional(),
  revisionId: z.number().int().positive().optional(),
});
export const studioField = z.object({
  model: modelName,
  name: z.string().regex(/^x_[a-z0-9_]+$/).max(63),
  type: z.enum(['char', 'text', 'integer', 'float', 'monetary', 'boolean', 'date', 'datetime', 'selection', 'json', 'many2one', 'one2many', 'many2many', 'reference']),
  label: z.string().max(120).optional(),
  required: z.boolean().optional(),
  translate: z.boolean().optional(),
  companyDependent: z.boolean().optional(),
  // [precision, scale] or the name of a decimal.precision record (checked to exist)
  digits: z.union([
    z.tuple([z.number().int().min(1).max(1000), z.number().int().min(0).max(1000)]),
    z.string().trim().min(1).max(80),
  ]).optional(),
  tracking: z.boolean().optional(),
  copy: z.boolean().optional(),
  aggregator: z.enum(['sum', 'avg', 'min', 'max', 'count', 'count_distinct']).optional(),
  currencyField: z.string().regex(/^[a-z][a-z0-9_]*$/).max(63).optional(),
  computeExpr: studioExpression.optional(),
  inverseExpr: z.record(z.string().regex(/^[a-z][a-z0-9_]*$/).max(63), studioExpression).optional(),
  searchExpr: z.partialRecord(z.enum(['=', '!=', '<', '<=', '>', '>=', 'in', 'not in']), studioExpression).optional(),
  defaultExpr: studioExpression.optional(),
  default: z.union([z.string().max(10_000), z.number().finite(), z.boolean()]).optional(),
  help: z.string().max(500).optional(),
  readonly: z.boolean().optional(),
  index: z.boolean().optional(),
  unique: z.boolean().optional(),
  ondelete: z.enum(['cascade', 'set null', 'restrict']).optional(),
  checkCompany: z.boolean().optional(),
  writeGroups: z.array(z.string().min(1).max(200)).max(50).optional(),
  lockAfterCreate: z.boolean().optional(),
  // refused rather than silently stripped: the option is spelled lockAfterCreate (N1)
  lock_after_create: z.undefined({ error: 'Use lockAfterCreate, not lock_after_create' }).optional(),
  ratchet: z.literal('up').optional(),
  // restricts a field to these groups
  groups: z.array(z.string().min(1).max(200)).min(1).max(20).optional(),
  store: z.boolean().optional(),
  depends: z.array(z.string().regex(/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/).max(200)).max(100).optional(),
  comodel: modelName.optional(),
  inverseName: z.string().regex(/^[a-z][a-z0-9_]*$/).max(63).optional(),
  selection: z.array(z.tuple([z.string().min(1).max(40), z.string().min(1).max(80)])).min(1).max(50).optional(),
  draft: z.boolean().optional(),
  revisionId: z.number().int().positive().optional(),
}).superRefine((field, ctx) => {
  if (['many2one', 'one2many', 'many2many'].includes(field.type) && !field.comodel) {
    ctx.addIssue({ code: 'custom', path: ['comodel'], message: 'Relation fields require a related model.' });
  }
  if (field.type === 'one2many' && !field.inverseName) {
    ctx.addIssue({ code: 'custom', path: ['inverseName'], message: 'One2many fields require the inverse many2one field name.' });
  }
  if (field.type === 'one2many' && (field.store !== undefined || field.computeExpr || field.defaultExpr || field.required || field.depends)) {
    ctx.addIssue({ code: 'custom', path: ['type'], message: 'One2many fields cannot be computed, defaulted, required or set storage.' });
  }
  if (field.type === 'selection' && !field.selection) {
    ctx.addIssue({ code: 'custom', path: ['selection'], message: 'Selection fields require at least one choice.' });
  }
  if (field.digits !== undefined && (field.type !== 'float' || (Array.isArray(field.digits) && field.digits[1] > field.digits[0]))) {
    ctx.addIssue({ code: 'custom', path: ['digits'], message: 'Digits require a float field and scale at most precision.' });
  }
  if (field.translate && field.type !== 'char' && field.type !== 'text') {
    ctx.addIssue({ code: 'custom', path: ['translate'], message: 'Translation requires a text field.' });
  }
  if (field.currencyField && field.type !== 'monetary') {
    ctx.addIssue({ code: 'custom', path: ['currencyField'], message: 'Currency field requires a monetary field.' });
  }
});
export const STUDIO_PROTECTED_MODELS = new Set([
  'res.users', 'res.groups', 'res.company', 'decimal.precision',
  'mail.message', 'mail.tracking.value', 'mail.followers', 'mail.message.subtype',
]);
/**
 * Protected models that still accept plain optional Studio fields (e.g. company lock dates). Mixins,
 * views and field options that change how core code creates or reads these records stay refused.
 */
export const STUDIO_FIELD_ONLY_MODELS = new Set(['res.company']);
export function assertStudioTarget(handle: TenantHandle, model: string, opts: { field?: boolean } = {}): void {
  assertStudioTargetIn(handle.registry.models, model, opts);
}
/** Same check against an explicit model map, such as the staged map of a metadata batch. */
export function assertStudioTargetIn(models: ReadonlyMap<string, ResolvedModel>, model: string, opts: { field?: boolean } = {}): void {
  const target = models.get(model);
  if (!target) throw new ValidationError(`Unknown model '${model}'`);
  const protectedModel = STUDIO_PROTECTED_MODELS.has(model) && !(opts.field && STUDIO_FIELD_ONLY_MODELS.has(model));
  if (target.def.abstract || !target.table || protectedModel || model.startsWith('ir.') || model.startsWith('nx.')) {
    throw new ValidationError(`Studio cannot modify the model '${model}'`);
  }
}

export type StudioModelRequest = z.infer<typeof studioModel>;
export type StudioRecNameRequest = z.infer<typeof studioRecName>;
export type StudioFieldRequest = z.infer<typeof studioField>;

async function resolveDraftId(store: MetadataStore, actorUid: number, req: { draft?: boolean; revisionId?: number }): Promise<number | null> {
  if (req.revisionId !== undefined) return req.revisionId;
  if (req.draft) return (await store.createDraft({ authorId: actorUid })).id;
  return null;
}

/**
 * Create a Studio model with its window action, Settings menu and Settings-only access. Pass the `writer` of a
 * metadata batch to stage the model (and those side rows, in the batch transaction) instead of committing at once.
 */
export async function createStudioModel(
  handle: TenantHandle,
  req: StudioModelRequest,
  actorUid = 1,
  writer?: MetadataWriter,
): Promise<{ model: string; revisionId?: number; draft?: boolean }> {
  const key = req.name;
  const store = MetadataStore.for(handle);
  const revisionId = await resolveDraftId(store, actorUid, req);
  if (revisionId !== null) {
    await store.draftCreateModel(
      revisionId,
      { name: req.name, ...(req.description ? { description: req.description } : {}) },
      {
        action: {
          module: 'studio', xml_id: `studio.action_${key}`, type: 'window',
          name: req.description || req.name, model: req.name, view_types: ['list', 'form'],
          domain: null, context: null, code: null,
        },
        menu: {
          module: 'studio', xml_id: `studio.menu_${key}`, name: req.description || req.name,
          parent: 'base.menu_settings', action: `studio.action_${key}`, sequence: 50, groups: ['base.group_system'],
        },
        access: {
          module: 'studio', model: req.name, group_code: 'base.group_system',
          perm_read: true, perm_write: true, perm_create: true, perm_unlink: true,
        },
      },
    );
    return { model: req.name, revisionId, draft: true };
  }
  try {
    await (writer ?? store).createModel(
      { name: req.name, ...(req.description ? { description: req.description } : {}) },
      async (tx) => {
    await tx.query({
      text: `INSERT INTO nx_action (module, xml_id, type, name, model, view_types) VALUES ('studio', $1, 'window', $2, $3, ARRAY['list','form'])`,
      params: [`studio.action_${key}`, req.description || req.name, req.name],
    });
    await tx.query({
      text: `INSERT INTO nx_menu (module, xml_id, name, parent, action, sequence, groups) VALUES ('studio', $1, $2, 'base.menu_settings', $3, 50, ARRAY['base.group_system'])`,
      params: [`studio.menu_${key}`, req.description || req.name, `studio.action_${key}`],
    });
    await tx.query({
      text: `INSERT INTO nx_access (module, model, group_code, perm_read, perm_write, perm_create, perm_unlink) VALUES ('studio', $1, 'base.group_system', true, true, true, true)`,
      params: [req.name],
    });
      },
    );
  } catch (err) {
    if (typeof err === 'object' && err !== null && 'code' in err && err.code === '23505') {
      throw new ValidationError(`Model '${req.name}' or its Studio identifiers already exist`);
    }
    throw err;
  }
  return { model: req.name };
}

/** Set the record name of a Studio model; the engine checks that the field exists and is a stored text field. */
export async function setStudioRecName(
  handle: TenantHandle,
  req: StudioRecNameRequest,
  actorUid = 1,
): Promise<{ model: string; field: string | null; revisionId?: number; draft?: boolean }> {
  const store = MetadataStore.for(handle);
  const revisionId = await resolveDraftId(store, actorUid, req);
  if (revisionId !== null) {
    await store.draftSetRecName(revisionId, req.model, req.field);
    return { model: req.model, field: req.field, revisionId, draft: true };
  }
  assertStudioTarget(handle, req.model);
  await store.setModelRecName(req.model, req.field);
  return { model: req.model, field: req.field };
}

/** An Env that sees `models` (a staged map), for checks that read `env.registry`; it shares the connection of `env`. */
function envForModels(env: Env, models: ReadonlyMap<string, ResolvedModel>): Env {
  const registry = new ModelRegistry(async () => []);
  registry.swap(new Map(models));
  const base = env as EnvImpl;
  return new EnvImpl({ tenant: env.tenant, uid: env.uid, companyIds: env.companyIds, context: env.context, registry, db: base.db });
}

/**
 * Add a Studio field after the Studio target, option and relation checks. Pass the `writer` of a metadata batch
 * to check against the staged models and stage the field; otherwise the live registry is used and it commits at once.
 */
export async function createStudioField(
  env: Env,
  handle: TenantHandle,
  req: StudioFieldRequest,
  writer?: MetadataWriter,
): Promise<{ model: string; field: string; revisionId?: number; draft?: boolean }> {
  const store = MetadataStore.for(handle);
  const models = writer?.models ?? handle.registry.models;
  const revisionId = await resolveDraftId(store, env.uid, req);
  if (revisionId === null || models.has(req.model)) {
    assertStudioTargetIn(models, req.model, { field: true });
  } else if (!req.model.startsWith('x_')) {
    throw new ValidationError(`Studio cannot modify the model '${req.model}'`);
  }
  if (STUDIO_FIELD_ONLY_MODELS.has(req.model)
    && (req.companyDependent || req.required || req.unique || req.computeExpr || req.defaultExpr || req.checkCompany || req.ondelete === 'restrict'
      || req.type === 'one2many' || req.type === 'many2many')) {
    // core code creates companies without knowing these fields; computed or relational lists would run on every
    // company read; checkCompany has no owning company_id here; restrict would block deleting the referenced records.
    // Every internal user can read res.company, so these fields must not hold secrets.
    throw new ValidationError(`Studio fields on '${req.model}' must be optional, non-unique, non-computed, without checkCompany or ondelete 'restrict', and not one2many/many2many`);
  }
  if (req.tracking && !isThread(writer ? envForModels(env, models) : env, req.model)) {
    throw new ValidationError(`Tracking requires '${req.model}' to inherit mail.thread`);
  }
  if (typeof req.digits === 'string') {
    const count = await env.model('decimal.precision').searchCount([['name', '=', req.digits]]);
    if (!count) throw new ValidationError(`Unknown decimal precision '${req.digits}'`);
  }
  if (req.type === 'one2many') {
    // The comodel and inverse may both be staged in the same draft.
    const draft = revisionId === null ? null : await store.getRevision(revisionId);
    if (revisionId !== null && (!draft || draft.status !== 'draft')) {
      throw new ValidationError(`Metadata revision ${revisionId} is not a draft`);
    }
    const draftComodel = draft?.snapshot.models.some((model) => model.name === req.comodel);
    const comodel = models.get(req.comodel!);
    if (!draftComodel && (!comodel || comodel.def.abstract)) {
      throw new ValidationError(`Unknown related model '${req.comodel}'`);
    }
    const draftInverse = draft?.snapshot.fields.find((field) => field.model === req.comodel && field.name === req.inverseName);
    const liveInverse = comodel?.fields.get(req.inverseName!);
    const inverseType = draftInverse?.ttype ?? liveInverse?.type;
    const inverseComodel = draftInverse?.comodel ?? liveInverse?.comodel;
    const inverseStored = draftInverse
      ? draftInverse.field_options?.store !== false && !draftInverse.field_options?.computeExpr
      : liveInverse?.store !== false && !liveInverse?.compute && !liveInverse?.computeExpr && !liveInverse?.related;
    if (inverseType !== 'many2one' || inverseComodel !== req.model || !inverseStored) {
      throw new ValidationError(`'${req.comodel}.${req.inverseName}' must be a stored many2one field to '${req.model}'`);
    }
  }
  const field: FieldDef = {
    type: req.type,
    ...(req.label ? { string: req.label } : {}),
    ...(req.required ? { required: true } : {}),
    ...(req.translate !== undefined ? { translate: req.translate } : {}),
    ...(req.companyDependent !== undefined ? { companyDependent: req.companyDependent } : {}),
    ...(req.digits !== undefined ? { digits: req.digits } : {}),
    ...(req.tracking !== undefined ? { tracking: req.tracking } : {}),
    // a unique value is never duplicated by copy() unless asked (the engine refuses copy: true with unique)
    ...(req.copy !== undefined ? { copy: req.copy } : req.unique ? { copy: false } : {}),
    ...(req.aggregator ? { aggregator: req.aggregator } : {}),
    ...(req.currencyField ? { currencyField: req.currencyField } : {}),
    ...(req.computeExpr ? { computeExpr: req.computeExpr } : {}),
    ...(req.inverseExpr ? { inverseExpr: req.inverseExpr } : {}),
    ...(req.searchExpr ? { searchExpr: req.searchExpr } : {}),
    ...(req.defaultExpr ? { defaultExpr: req.defaultExpr } : {}),
    ...(req.default !== undefined ? { default: req.default } : {}),
    ...(req.help ? { help: req.help } : {}),
    ...(req.readonly !== undefined ? { readonly: req.readonly } : {}),
    ...(req.index !== undefined ? { index: req.index } : {}),
    ...(req.unique ? { unique: true } : {}),
    ...(req.ondelete ? { ondelete: req.ondelete } : {}),
    ...(req.checkCompany !== undefined ? { checkCompany: req.checkCompany } : {}),
    ...(req.writeGroups ? { writeGroups: req.writeGroups } : {}),
    ...(req.lockAfterCreate !== undefined ? { lockAfterCreate: req.lockAfterCreate } : {}),
    ...(req.ratchet ? { ratchet: req.ratchet } : {}),
    ...(req.groups ? { groups: req.groups } : {}),
    ...(req.store !== undefined ? { store: req.store } : {}),
    ...(req.depends ? { depends: req.depends } : {}),
    ...(req.comodel ? { comodel: req.comodel } : {}),
    ...(req.inverseName ? { inverseName: req.inverseName } : {}),
    ...(req.selection ? { selection: req.selection } : {}),
  };
  if (revisionId !== null) {
    await store.draftAddField(revisionId, req.model, req.name, field);
    return { model: req.model, field: req.name, revisionId, draft: true };
  }
  try {
    await (writer ?? store).addField(req.model, req.name, field);
  } catch (err) {
    // defensive: a raw unique violation while building the index is a validation error, not a 500.
    // A stored-compute backfill collision is already a ValidationError ("Duplicate value…") from the ORM.
    if (req.unique && typeof err === 'object' && err !== null && 'code' in err && err.code === '23505') {
      throw new ValidationError(`Field '${req.model}.${req.name}' cannot be unique: existing records share a value`);
    }
    throw err;
  }
  return { model: req.model, field: req.name };
}
