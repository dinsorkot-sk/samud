import { createHash } from 'node:crypto';
import { Body, Controller, Get, Header, Headers, HttpCode, Inject, Param, Post, StreamableFile, UnauthorizedException, Req, Res } from '@nestjs/common';
import { AccessError, ButtonService, EngineError, ensureServiceTables, EnvImpl, getAction, getMenus, getView, installedModuleDefs, MailAliasService, MailQueueService, MailTemplateService, MetadataStore, ModelRegistry, ModuleService, receiveWebhook, RecordsetImpl, ReportService, runPreview, userSecurity, validateViews, ValidationError, VIEW_TYPES, type Domain, type Env, type FieldDef, type ModelDef, type Registry, type ResolvedModel, type SqlDriver, type TenantHandle, type ViewNode } from '@samud/engine';
import {
  buttonRequestSchema, callRequestSchema, copyRequestSchema, createRequestSchema, defaultGetRequestSchema, domainSchema, fieldsGetRequestSchema,
  nameSearchRequestSchema, onchangeRequestSchema, previewRequestSchema, readGroupRequestSchema, readRequestSchema, searchCountRequestSchema,
  searchReadRequestSchema, unlinkRequestSchema, writeRequestSchema, type ModelRequestContext,
} from '@samud/shared';
import { z } from 'zod';
import { EngineService } from './engine.service';
import { assertStudioTarget, createStudioField, createStudioModel, modelName, setStudioRecName, studioExpressions, studioField, studioModel, studioRecName } from './studio-ops';
import { CallerParam, type Caller } from './request-env';
import { authMe, uiButtons, uiButtonsRequest } from './ui-buttons';
import { AuthService, type AuthenticatedToken } from './auth.service';
import { loadEmbeddedFontCss, ReportPdfService } from './report-pdf.service';
import { SmtpMailService } from './smtp-mail.service';
import { applyPackRequest, createStudioMenu, PacksService, parseStarterPack, studioMenuRequest } from './packs.service';
import type { Request, Response } from 'express';

const apiKeyRequest = z.object({
  name: z.string().trim().min(1).max(80),
  password: z.string().min(1).max(1024),
  expiresInDays: z.number().int().min(1).max(365).optional(),
});
const changePasswordRequest = z.strictObject({
  currentPassword: z.string().min(1).max(1024),
  newPassword: z.string().min(1).max(1024),
});
const setPasswordRequest = z.strictObject({
  currentPassword: z.string().min(1).max(1024),
  password: z.string().min(1).max(1024),
});
const revokeKeyRequest = z.object({ id: z.number().int().positive() });
const pathRecordId = z.string().regex(/^[1-9][0-9]{0,9}$/).transform(Number).pipe(z.number().max(2_147_483_647));
const reportPdfRequest = z.strictObject({ recordId: z.number().int().positive().max(2_147_483_647) });
const designSampleRequest = z.strictObject({ recordId: z.number().int().positive().max(2_147_483_647).optional() });
// the engine checks the layout itself
const designPreviewRequest = z.strictObject({ recordId: z.number().int().positive().max(2_147_483_647), design: z.unknown() });
const webhookRequest = z.strictObject({
  eventId: z.uuid(),
  ids: z.array(z.number().int().positive().max(2_147_483_647)).min(1).max(100),
});
const copilotPlanRequest = z.strictObject({
  prompt: z.string().trim().min(1).max(2000),
});

const STUDIO_FIELD_TYPES = new Set([
  'char', 'text', 'integer', 'float', 'monetary', 'boolean', 'date', 'datetime',
  'selection', 'json', 'many2one', 'one2many', 'many2many', 'reference',
]);

function packNameFromTenant(tenant: string): string {
  const normalized = tenant.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  let base = /^[a-z]/.test(normalized) ? normalized.slice(0, 34) : `pack_${normalized || 'studio'}`.slice(0, 34);
  if (/_c[0-9]+$/.test(base)) base = `${base}_export`.slice(0, 40);
  return base;
}

function toTitleCase(raw: string): string {
  return raw
    .replace(/^x_/, '')
    .replace(/[_-]+/g, ' ')
    .trim()
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function toSnakeSlug(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

interface PlannedField {
  name: string;
  type: 'char' | 'text' | 'integer' | 'monetary' | 'boolean' | 'date' | 'selection' | 'many2one';
  label: string;
  required?: boolean;
  comodel?: string;
  selection?: [string, string][];
}

function inferCopilotField(rawToken: string): PlannedField | null {
  const cleaned = rawToken
    .replace(/^[-*•]\s*/, '')
    .replace(/^(?:a|an|the)\s+/i, '')
    .trim();
  if (!cleaned) return null;
  const rawSlug = toSnakeSlug(cleaned);
  if (!rawSlug) return null;
  const slug = rawSlug.replace(/^x_/, '');
  if (!slug) return null;
  const name = `x_${slug}`.slice(0, 63);
  const label = toTitleCase(slug) || slug;
  const lower = cleaned.toLowerCase();

  if (/\b(amount|total|price|cost|fee|revenue|budget)\b/.test(lower) || /(?:amount|total|price|cost|fee|revenue|budget)/.test(slug)) {
    return { name, type: 'monetary', label };
  }
  if (/\b(date|deadline|due)\b/.test(lower) || /(?:date|deadline|due)/.test(slug)) {
    return { name, type: 'date', label };
  }
  if (/\b(qty|quantity|count|number|hours|days)\b/.test(lower) || /(?:qty|quantity|count|number|hours|days)/.test(slug)) {
    return { name, type: 'integer', label };
  }
  if (/\b(active|done|enabled|approved|paid|closed)\b/.test(lower) || /(?:active|done|enabled|approved|paid|closed)/.test(slug)) {
    return { name, type: 'boolean', label };
  }
  if (/\b(status|state|stage|priority)\b/.test(lower) || /(?:status|state|stage|priority)/.test(slug)) {
    const selection: [string, string][] = /priority/.test(slug)
      ? [['low', 'Low'], ['medium', 'Medium'], ['high', 'High']]
      : [['draft', 'Draft'], ['in_progress', 'In Progress'], ['done', 'Done']];
    return { name, type: 'selection', label, selection };
  }
  if (/\b(notes?|description|comments?|remarks|details)\b/.test(lower) || /(?:notes?|description|comments?|remarks|details)/.test(slug)) {
    return { name, type: 'text', label };
  }
  if (/\b(customer|partner|client|vendor|supplier|contact)\b/.test(lower) || /(?:customer|partner|client|vendor|supplier|contact)/.test(slug)) {
    return { name, type: 'many2one', label, comodel: 'res.partner' };
  }
  return { name, type: 'char', label };
}

function planStudioCopilot(prompt: string) {
  const explicitModel = /\b(x_[a-z][a-z0-9_]{0,50})\b/i.exec(prompt)?.[1]?.toLowerCase();
  const splitMatch = /\b(?:with|having|containing)\b|[:\n]/i.exec(prompt);
  const head = (splitMatch ? prompt.slice(0, splitMatch.index) : prompt).trim();
  const tail = splitMatch ? prompt.slice(splitMatch.index + splitMatch[0].length).trim() : '';

  const cleanedHead = head
    .replace(/^(?:please\s+)?(?:create|build|make|add|generate|design|new)\s+/i, '')
    .replace(/^(?:a|an|the)\s+/i, '')
    .replace(/\s+(?:model|table|tracker|app|records?)$/i, '')
    .trim();

  const baseSlug = explicitModel
    ? explicitModel.replace(/^x_/, '')
    : (toSnakeSlug(cleanedHead) || 'custom_model').slice(0, 50);
  const modelNameStr = `x_${baseSlug}`.slice(0, 63);
  const description = (explicitModel && !cleanedHead ? toTitleCase(baseSlug) : (toTitleCase(cleanedHead) || 'Custom Model')).slice(0, 200);

  const rawTokens = tail
    ? tail.split(/[,;\n]+|\s+\band\b\s+/i)
    : [];
  const fields: PlannedField[] = [];
  const seen = new Set<string>();
  for (const token of rawTokens) {
    const parsed = inferCopilotField(token);
    if (parsed && !seen.has(parsed.name)) {
      seen.add(parsed.name);
      fields.push(parsed);
    }
  }
  if (fields.length === 0) {
    fields.push({ name: 'x_name', type: 'char', label: 'Name', required: true });
  }

  const recName = (fields.find((f) => f.type === 'char') ?? fields[0])?.name ?? null;
  const viewFields = fields.map((f) => ({ tag: 'field', attrs: { name: f.name } }));
  const steps: Record<string, unknown>[] = [
    { model: { name: modelNameStr, description } },
    ...fields.map((f) => ({
      field: {
        model: modelNameStr,
        name: f.name,
        type: f.type,
        label: f.label,
        ...(f.required ? { required: true } : {}),
        ...(f.comodel ? { comodel: f.comodel } : {}),
        ...(f.selection ? { selection: f.selection } : {}),
      },
    })),
    ...(recName ? [{ recName: { model: modelNameStr, field: recName } }] : []),
    {
      view: {
        id: `view_${baseSlug}_list`,
        model: modelNameStr,
        type: 'list',
        arch: { tag: 'list', children: viewFields },
      },
    },
    {
      view: {
        id: `view_${baseSlug}_form`,
        model: modelNameStr,
        type: 'form',
        arch: {
          tag: 'form',
          children: [{ tag: 'sheet', children: [{ tag: 'group', children: viewFields }] }],
        },
      },
    },
    {
      menu: {
        id: `menu_${baseSlug}`,
        name: description,
        model: modelNameStr,
        viewTypes: ['list', 'form'],
      },
    },
  ];

  return {
    summary: `Planned model ${modelNameStr} (${description}) with ${fields.length} field(s), list/form views, and a menu.`,
    model: {
      name: modelNameStr,
      description,
      recName,
      fields,
    },
    steps,
  };
}

const mailRecordBody = z.strictObject({ recordId: z.number().int().positive().max(2_147_483_647) });
const mailTemplateQueueBody = mailRecordBody.extend({ requestId: z.uuid() });
const mailQueueBody = z.strictObject({ limit: z.number().int().min(1).max(5).default(1) });
const aliasAddress = z.string().trim().min(3).max(254);
const mailAliasBody = mailRecordBody.extend({ alias: aliasAddress, model: modelName });
const inboundMailBody = z.strictObject({
  alias: aliasAddress,
  messageId: z.string().min(1).max(254),
  from: z.string().trim().min(3).max(254),
  subject: z.string().max(500).optional(),
  text: z.string().max(45_000),
});
const methodName = z.string().regex(/^[a-z][a-zA-Z0-9_]*$/).max(80);
const viewType = z.enum(VIEW_TYPES);
const xmlId = z.string().regex(/^[a-z][a-z0-9_]*\.[a-z0-9_]+$/).max(200);
const mixinName = z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/).max(120);
const studioMixin = z.strictObject({ model: modelName, mixin: mixinName });
const studioMixinDetach = z.strictObject({ model: modelName, mixin: mixinName, confirmDestructive: z.boolean().optional() });
/** Models Studio must not reshape (security, configuration, mail internals); abstract models are refused too. */
const viewNodeSchema: z.ZodType<ViewNode> = z.lazy(() => z.object({
  tag: z.string().regex(/^[a-z][a-z0-9_-]*$/).max(40),
  attrs: z.record(z.string(), z.unknown()).optional(),
  children: z.array(viewNodeSchema).max(100).optional(),
}));
const studioView = z.object({
  model: modelName,
  name: z.string().regex(/^x_[a-z0-9_]+$/).max(80),
  type: viewType,
  arch: viewNodeSchema,
  draft: z.boolean().optional(),
  revisionId: z.number().int().positive().optional(),
});
type StudioViewRequest = z.infer<typeof studioView>;
type DraftSnapshot = NonNullable<Awaited<ReturnType<MetadataStore['getRevision']>>>['snapshot'];

/** Resolve draft fields and relations without swapping the tenant's live registry. Exported for its test. */
export async function studioDraftRegistry(handle: TenantHandle, snapshot: DraftSnapshot): Promise<Registry> {
  const fields = new Map<string, Record<string, FieldDef>>();
  for (const field of snapshot.fields) {
    const modelFields = fields.get(field.model) ?? {};
    modelFields[field.name] = {
      ...field.field_options,
      type: field.ttype,
      ...(field.default_value != null ? { default: field.default_value } : {}),
      ...(field.comodel !== null ? { comodel: field.comodel } : {}),
      ...(field.inverse_name !== null ? { inverseName: field.inverse_name } : {}),
      ...(field.relation_table !== null ? { relationTable: field.relation_table } : {}),
      ...(field.selection !== null ? { selection: field.selection } : {}),
    };
    fields.set(field.model, modelFields);
  }
  const mixins = new Map<string, string[]>();
  for (const { model, mixin } of snapshot.mixins) mixins.set(model, [...(mixins.get(model) ?? []), mixin]);
  const customNames = new Set(snapshot.models.map(({ name }) => name));
  const custom: ModelDef[] = snapshot.models.map(({ name, rec_name, active_field, order }) => ({
    name, origin: 'custom', fields: fields.get(name) ?? {}, extends: mixins.get(name),
    recName: rec_name ?? undefined, activeField: active_field ?? undefined, order: order ?? undefined,
  }));
  for (const name of new Set([...fields.keys(), ...mixins.keys()])) {
    if (!customNames.has(name)) custom.push({
      name, origin: 'custom', fields: fields.get(name) ?? {}, extends: [name, ...(mixins.get(name) ?? [])],
    });
  }
  const moduleDefs = await installedModuleDefs(handle.driver, ModuleService.for(handle).catalog)();
  const registry = new ModelRegistry(async () => [...moduleDefs, ...custom]);
  try { await registry.reload(); }
  catch (err) { throw new ValidationError(`Invalid draft view metadata: ${err instanceof Error ? err.message : String(err)}`); }
  return registry;
}

function studioViewModel(registry: Registry, model: string): ResolvedModel {
  const meta = registry.models.get(model);
  if (meta?.def.origin !== 'custom') throw new ValidationError('Studio views can only be added to custom models');
  return meta;
}

async function validateStudioView(req: StudioViewRequest, meta: ResolvedModel, env: EnvImpl): Promise<void> {
  const tags = new Set([
    'field', 'group', 'notebook', 'page', 'separator', 'label', 'filter', 'button', req.type,
    ...(req.type === 'form' ? ['header', 'sheet'] : []),
  ]);
  const records = new RecordsetImpl(env, req.model, []);
  const visit = async (node: ViewNode): Promise<void> => {
    if (!tags.has(node.tag)) throw new ValidationError(`Unsupported Studio view element '${node.tag}'`);
    const { name, domain, groups } = node.attrs ?? {};
    if (groups !== undefined && (!Array.isArray(groups) || !groups.every((g) => typeof g === 'string' && g.trim()))) {
      throw new ValidationError('Studio view groups must be a list of group codes');
    }
    if (node.tag === 'field' && (typeof name !== 'string' || !meta.fields.has(name))) {
      throw new ValidationError(`Unknown field '${String(name)}' on '${req.model}'`);
    }
    if (node.tag === 'filter') {
      const parsed = domainSchema.safeParse(domain);
      if (!parsed.success) throw new ValidationError('Studio filter domain must be a valid domain array');
      try { await records.validateSearchDomain(parsed.data as Domain); }
      catch (err) {
        if (!(err instanceof EngineError)) throw err;
        throw new ValidationError(`Invalid Studio filter domain: ${err.message}`);
      }
    }
    for (const child of node.children ?? []) await visit(child);
  };
  await visit(req.arch);
}

const revisionDraftBody = z.strictObject({ summary: z.string().max(200).optional() });
const revisionPublishBody = z.strictObject({ confirmDestructive: z.boolean().optional() });
const revisionRollbackBody = z.strictObject({
  confirmDestructive: z.boolean().optional(),
  summary: z.string().max(200).optional(),
});

/**
 * Fields a mixin contributes to a model that neither the model's own (custom metadata) definition
 * nor its other parents provide: the columns a detach drops.
 */
async function mixinOwnFields(handle: TenantHandle, model: string, mixin: string): Promise<string[]> {
  const registry = handle.registry;
  const target = registry.models.get(model);
  const parent = registry.models.get(mixin);
  if (!target || !parent) return [];
  const custom = (await MetadataStore.for(handle).list()).find((d) => d.name === model);
  const others = new Set<string>(Object.keys(custom?.fields ?? {}));
  for (const other of target.def.extends ?? []) {
    if (other === mixin || other === model) continue;
    for (const name of registry.models.get(other)?.fields.keys() ?? []) others.add(name);
  }
  return [...parent.fields.keys()].filter((name) => target.fields.has(name) && !others.has(name)).sort();
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

function hashRequestPayload(payload: unknown): string {
  return createHash('sha256').update(canonicalJson(payload)).digest('hex');
}

function resolveIdempotencyKey(headerValue: string | string[] | undefined, bodyKey: string | undefined): string | undefined {
  if (Array.isArray(headerValue)) throw new ValidationError('Duplicate Idempotency-Key header');
  if (headerValue !== undefined && (headerValue.length < 1 || headerValue.length > 128)) {
    throw new ValidationError('Idempotency-Key must be between 1 and 128 characters');
  }
  if (headerValue !== undefined && bodyKey !== undefined && headerValue !== bodyKey) {
    throw new ValidationError('Conflicting idempotency keys in header and body');
  }
  return bodyKey ?? headerValue;
}

function isRetryableTxError(err: unknown): boolean {
  let cur: unknown = err;
  for (let i = 0; i < 4 && cur && typeof cur === 'object'; i++) {
    const code = (cur as { code?: unknown }).code;
    if (code === '40001' || code === '40P01') return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

async function withTxRetry<T>(fn: () => Promise<T>, maxRetries = 2): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= maxRetries || !isRetryableTxError(err)) throw err;
    }
  }
}

async function runIdempotent<T extends Record<string, unknown>>(
  env: Env,
  endpoint: 'create' | 'write' | 'button',
  model: string,
  key: string | undefined,
  payload: unknown,
  fn: (txEnv: Env) => Promise<T>,
  authorizeReplay?: (txEnv: Env) => Promise<void>,
): Promise<T> {
  if (!key) return withTxRetry(() => env.transaction(fn));
  await ensureServiceTables(env);
  const requestHash = hashRequestPayload(payload);
  const legacyScopeKey = `${env.uid}:${endpoint}:${model}:${key}`;
  const buttonEnv = endpoint === 'button' ? env as EnvImpl : undefined;
  // Keep implicit rights intact while pinning the numbering company beyond security cache refreshes.
  const implicitCompany = buttonEnv && !buttonEnv.companyIds.length ? (await userSecurity(buttonEnv)).valueCompanyId : undefined;
  const scopeEnv = buttonEnv && implicitCompany !== undefined ? buttonEnv.withPinnedSequenceCompany(implicitCompany) : env;
  const companyScope = buttonEnv && (implicitCompany === undefined
    ? `explicit:${JSON.stringify(buttonEnv.companyIds)}`
    : `implicit:${implicitCompany ?? 'none'}`);
  const scopeKey = companyScope
    ? `${env.uid}:button-company:${companyScope}:${model}:${key}`
    : legacyScopeKey;
  return withTxRetry(() =>
    scopeEnv.transaction(async (txEnv) => {
      const db = (txEnv as Env & { db: SqlDriver }).db;
      await db.query({ text: 'SELECT pg_advisory_xact_lock(hashtext($1))', params: [scopeKey] });
      const existing = await db.query<{ request_hash: string; response_json: T }>({
        text: 'SELECT request_hash, response_json FROM nx_api_idempotency WHERE scope_key = $1 FOR UPDATE',
        params: [scopeKey],
      });
      if (existing.length > 0) {
        if (existing[0]!.request_hash !== requestHash) {
          throw new ValidationError('Idempotency key reused with a different request payload');
        }
        await authorizeReplay?.(txEnv);
        return existing[0]!.response_json;
      }
      if (buttonEnv) {
        // Old rows have no company metadata. Replaying them could leak another company's result;
        // executing them again could duplicate a previously committed action.
        const legacy = await db.query({
          text: 'SELECT 1 FROM nx_api_idempotency WHERE scope_key = $1', params: [legacyScopeKey],
        });
        if (legacy.length) throw new ValidationError('This button idempotency key predates company scoping; verify the previous operation before using a new key');
      }
      const response = await fn(txEnv);
      await db.query({
        text: `INSERT INTO nx_api_idempotency (scope_key, tenant_uid, endpoint, model, request_hash, status_code, response_json)
               VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
        params: [scopeKey, txEnv.uid, endpoint, model, requestHash, 200, JSON.stringify(response)],
      });
      return response;
    }),
  );
}

/**
 * Generic engine API (ADR 0001): every operation runs as the authenticated user through the engine,
 * which enforces ACL, record rules and field groups. All endpoints are POST + JSON except UI reads.
 */
@Controller('api')
export class EngineController {
  // explicit token: test runners (esbuild) do not emit decorator metadata
  constructor(
    @Inject(EngineService) private readonly engine: EngineService,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(ReportPdfService) private readonly reportsPdf: ReportPdfService,
    @Inject(SmtpMailService) private readonly smtpMail: SmtpMailService,
    @Inject(PacksService) private readonly packs: PacksService,
  ) {}

  private async resolveCaller(caller: Caller): Promise<{ tenant: string; uid: number }> {
    if (caller.bearerToken) {
      const authenticated = await this.auth.authenticate(caller.bearerToken);
      return { tenant: authenticated.tenant, uid: authenticated.uid };
    }
    if (!this.engine.config.devAuth || caller.tenant === undefined || caller.uid === undefined) {
      throw new UnauthorizedException('A valid bearer token is required');
    }
    return { tenant: caller.tenant, uid: caller.uid };
  }

  private async env(caller: Caller, companyIds?: number[]): Promise<Env> {
    const identity = await this.resolveCaller(caller);
    return this.engine.env(identity.tenant, identity.uid, companyIds);
  }

  private async tokenCaller(caller: Caller): Promise<AuthenticatedToken> {
    if (!caller.bearerToken) throw new UnauthorizedException('A bearer token is required');
    return this.auth.authenticate(caller.bearerToken);
  }

  @Post('auth/logout')
  @HttpCode(200)
  async logout(@CallerParam() caller: Caller) {
    await this.auth.logout(await this.tokenCaller(caller));
    return { ok: true };
  }

  @Post('auth/api-keys')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async createApiKey(@CallerParam() caller: Caller, @Body() body: unknown, @Req() request: Request) {
    const req = apiKeyRequest.parse(body);
    const token = await this.tokenCaller(caller);
    if (token.kind !== 'session') throw new UnauthorizedException('A login session is required');
    this.auth.validateApiKeyRequest(req.name, req.expiresInDays);
    const result = await this.auth.createApiKey(
      token, req.password, req.name, request.socket.remoteAddress ?? 'unknown', req.expiresInDays,
    );
    return { id: result.id, name: result.name, token: result.token, expiresAt: result.expiresAt };
  }

  @Post('auth/password')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async changePassword(@CallerParam() caller: Caller, @Body() body: unknown, @Req() request: Request) {
    const req = changePasswordRequest.parse(body);
    const token = await this.tokenCaller(caller);
    await this.auth.changePassword(token, req.currentPassword, req.newPassword, request.socket.remoteAddress ?? 'unknown');
    return { ok: true };
  }

  @Post('auth/users/:id/password')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async setUserPassword(@CallerParam() caller: Caller, @Param('id') rawId: string, @Body() body: unknown, @Req() request: Request) {
    const id = pathRecordId.parse(rawId);
    const req = setPasswordRequest.parse(body);
    const token = await this.tokenCaller(caller);
    await this.auth.setUserPassword(token, req.currentPassword, id, req.password, request.socket.remoteAddress ?? 'unknown');
    return { ok: true };
  }

  @Post('auth/api-keys/:id/revoke')
  @HttpCode(200)
  async revokeApiKey(@CallerParam() caller: Caller, @Param('id') rawId: string) {
    const id = revokeKeyRequest.parse({ id: Number(rawId) }).id;
    const token = await this.tokenCaller(caller);
    await this.auth.revokeApiKey(token, id);
    return { ok: true };
  }

  private async modelOnEnv(env: Env, name: string, context?: ModelRequestContext) {
    if (!context) return env.model(name);
    const { lang, activeTest, defaults } = context;
    const fieldDefaults = Object.fromEntries(Object.entries(defaults ?? {}).map(([field, value]) => [`default_${field}`, value]));
    // an explicit request language (validated: active) overrides the user's preference
    return (await this.engine.withRequestContext(env, { lang })).withContext({
      ...(activeTest !== undefined ? { activeTest } : {}),
      ...fieldDefaults,
    }).model(name);
  }

  private async model(caller: Caller, model: string, context?: ModelRequestContext) {
    return this.modelOnEnv(await this.env(caller, context?.companyIds), modelName.parse(model), context);
  }

  private async studio(caller: Caller) {
    const env = await this.env(caller);
    if (!env.su && !(await userSecurity(env as Parameters<typeof userSecurity>[0])).groups.has('base.group_system')) {
      throw new AccessError('Only Settings administrators can use the Studio');
    }
    const identity = await this.resolveCaller(caller);
    return { env, handle: await this.engine.tenant(identity.tenant) };
  }

  /** Gives a Studio model an app menu and window action (Settings administrators only, like all of Studio). */
  @Post('studio/menu')
  @HttpCode(200)
  async createStudioMenu(@CallerParam() c: Caller, @Body() body: unknown) {
    const req = studioMenuRequest.parse(body);
    const { env, handle } = await this.studio(c);
    return createStudioMenu(env, handle, req);
  }

  @Post('studio/model')
  @HttpCode(200)
  async createStudioModel(@CallerParam() c: Caller, @Body() body: unknown) {
    const req = studioModel.parse(body);
    const { env, handle } = await this.studio(c);
    return createStudioModel(handle, req, env.uid);
  }

  @Get('studio/models')
  async studioModels(@CallerParam() c: Caller) {
    const { handle } = await this.studio(c);
    return { models: (await MetadataStore.for(handle).list()).map(({ name, description, recName, activeField, fields, onchange, constraints }) => ({
      name, description, recName, activeField, onchange, constraints, fields: [
        ...Object.entries(fields), ...(handle.registry.models.get(name)?.companyDependentFields?.entries() ?? []),
      ].map(([field, def]) => ({
        name: field, type: def.type, string: def.string ?? field, comodel: def.comodel,
        required: !!def.required, translate: def.translate, companyDependent: def.companyDependent, digits: def.digits, copy: def.copy, aggregator: def.aggregator, currencyField: def.currencyField,
        computeExpr: def.computeExpr, inverseExpr: def.inverseExpr, searchExpr: def.searchExpr,
        defaultExpr: def.defaultExpr, store: def.store, depends: def.depends,
        default: def.default, help: def.help, readonly: def.readonly, index: def.index, unique: def.unique, ondelete: def.ondelete,
        checkCompany: def.checkCompany, writeGroups: def.writeGroups, ratchet: def.ratchet,
      })),
    })) };
  }

  /** Choose the field that names the records of a Studio model (display name, name_search); `field: null` restores the default. */
  @Post('studio/rec-name')
  @HttpCode(200)
  async setStudioRecName(@CallerParam() c: Caller, @Body() body: unknown) {
    const req = studioRecName.parse(body);
    const { env, handle } = await this.studio(c);
    return setStudioRecName(handle, req, env.uid);
  }

  @Post('studio/field')
  @HttpCode(200)
  async createStudioField(@CallerParam() c: Caller, @Body() body: unknown) {
    const { env, handle } = await this.studio(c);
    return createStudioField(env, handle, studioField.parse(body));
  }

  /** Built-in starter packs (Settings administrators). */
  @Get('packs')
  async listPacks(@CallerParam() c: Caller) {
    const { env } = await this.studio(c);
    const packs = await this.packs.list();
    const installed = await this.packs.installedVersions(env, packs.map((p) => p.name));
    return { packs: packs.map((p) => ({ ...p, installedVersion: installed[p.name] ?? null })) };
  }

  /** Export the tenant's custom Studio models, fields, recName, activeField, and custom views as a Starter Pack JSON. */
  @Get('packs/export')
  async exportPack(@CallerParam() c: Caller) {
    const { env, handle } = await this.studio(c);
    const customModels = (await MetadataStore.for(handle).list())
      .filter((m) => m.name.startsWith('x_'));

    const steps: Record<string, unknown>[] = [];
    for (const m of customModels) {
      steps.push({
        model: {
          name: m.name,
          ...(m.description ? { description: m.description } : {}),
        },
      });
    }

    const fieldEntries: Array<{ model: string; name: string; def: FieldDef }> = [];
    for (const m of customModels) {
      for (const [fieldName, def] of Object.entries(m.fields)) {
        if (!fieldName.startsWith('x_') || !STUDIO_FIELD_TYPES.has(def.type)) continue;
        fieldEntries.push({ model: m.name, name: fieldName, def });
      }
    }
    fieldEntries.sort((a, b) => {
      const aScore = (a.def.type === 'one2many' ? 2 : 0) + (a.def.computeExpr ? 1 : 0);
      const bScore = (b.def.type === 'one2many' ? 2 : 0) + (b.def.computeExpr ? 1 : 0);
      return aScore - bScore;
    });

    for (const { model, name, def } of fieldEntries) {
      const isO2m = def.type === 'one2many';
      const fieldSpec: Record<string, unknown> = {
        model,
        name,
        type: def.type,
        ...(def.string !== undefined ? { label: def.string } : {}),
        ...(def.required && !isO2m ? { required: true } : {}),
        ...(def.translate && (def.type === 'char' || def.type === 'text') ? { translate: true } : {}),
        ...(def.companyDependent !== undefined ? { companyDependent: def.companyDependent } : {}),
        ...(def.digits !== undefined && def.type === 'float' ? { digits: def.digits } : {}),
        ...(def.copy !== undefined ? { copy: def.copy } : {}),
        ...(def.aggregator !== undefined ? { aggregator: def.aggregator } : {}),
        ...(def.currencyField !== undefined && def.type === 'monetary' ? { currencyField: def.currencyField } : {}),
        ...(def.computeExpr !== undefined && !isO2m ? { computeExpr: def.computeExpr } : {}),
        ...(def.inverseExpr !== undefined ? { inverseExpr: def.inverseExpr } : {}),
        ...(def.searchExpr !== undefined ? { searchExpr: def.searchExpr } : {}),
        ...(def.defaultExpr !== undefined && !isO2m ? { defaultExpr: def.defaultExpr } : {}),
        ...(def.default !== undefined ? { default: def.default } : {}),
        ...(def.help !== undefined ? { help: def.help } : {}),
        ...(def.readonly !== undefined ? { readonly: def.readonly } : {}),
        ...(def.index !== undefined ? { index: def.index } : {}),
        ...(def.unique !== undefined ? { unique: def.unique } : {}),
        ...(def.ondelete !== undefined ? { ondelete: def.ondelete } : {}),
        ...(def.checkCompany !== undefined ? { checkCompany: def.checkCompany } : {}),
        ...(def.writeGroups !== undefined ? { writeGroups: def.writeGroups } : {}),
        ...(def.ratchet !== undefined ? { ratchet: def.ratchet } : {}),
        ...(def.store !== undefined && !isO2m ? { store: def.store } : {}),
        ...(def.depends !== undefined && !isO2m ? { depends: def.depends } : {}),
        ...(def.comodel !== undefined ? { comodel: def.comodel } : {}),
        ...(def.inverseName !== undefined ? { inverseName: def.inverseName } : {}),
        ...(def.selection !== undefined ? { selection: def.selection } : {}),
      };
      steps.push({ field: fieldSpec });
    }

    for (const m of customModels) {
      if (m.recName && m.recName.startsWith('x_')) {
        steps.push({ recName: { model: m.name, field: m.recName } });
      }
    }

    for (const m of customModels) {
      if (!m.activeField || !m.activeField.startsWith('x_')) continue;
      // Studio lets a flag exist that the pack step refuses (no default true, readonly, or restricted writeGroups). Such a flag is
      // left out (its model and field steps stay), so the exported pack still applies; the importing tenant has no archive there.
      const flag = m.fields[m.activeField];
      const applicable = flag !== undefined && flag.type === 'boolean' && flag.store !== false && !flag.computeExpr && !flag.companyDependent &&
        flag.default === true && !flag.readonly && !flag.writeGroups?.length;
      if (applicable) steps.push({ activeField: { model: m.name, field: m.activeField } });
    }

    const hasViewTable = await handle.driver.query<{ exists: boolean }>({
      text: `SELECT to_regclass('nx_view') IS NOT NULL AS exists`,
      params: [],
    });
    if (hasViewTable[0]?.exists) {
      const views = await handle.driver.query<{
        xml_id: string;
        model: string;
        type: string;
        priority: number;
        arch: ViewNode | null;
        inherit_from: string | null;
        patches: unknown[] | null;
        groups: string[] | null;
      }>({
        text: `SELECT xml_id, model, type, priority, arch, inherit_from, patches, groups FROM nx_view WHERE module = 'studio' ORDER BY id`,
        params: [],
      });
      for (const row of views) {
        const rawId = row.xml_id.replace(/^studio\./, '').toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
        const id = /^[a-z0-9]/.test(rawId) ? rawId.slice(0, 150) : `v_${rawId || 'view'}`.slice(0, 150);
        if (row.inherit_from && row.patches) {
          steps.push({
            view: {
              id,
              model: row.model,
              type: row.type,
              ...(row.priority !== 16 ? { priority: row.priority } : {}),
              ...(row.groups?.length ? { groups: row.groups } : {}),
              inherit: { from: row.inherit_from, patches: row.patches },
            },
          });
        } else if (row.arch) {
          steps.push({
            view: {
              id,
              model: row.model,
              type: row.type,
              ...(row.priority !== 16 ? { priority: row.priority } : {}),
              ...(row.groups?.length ? { groups: row.groups } : {}),
              arch: row.arch,
            },
          });
        }
      }
    }

    const exported = {
      name: packNameFromTenant(env.tenant),
      version: '1.0.0',
      freshFrom: '1.0.0',
      title: `${env.tenant} Studio Export`.slice(0, 200),
      description: `Exported Studio models, fields, and views for tenant ${env.tenant}.`.slice(0, 2000),
      modules: ['base'],
      params: {},
      steps,
    };
    return parseStarterPack(JSON.stringify(exported), 'export.json');
  }

  /** Deterministically plan a Studio model, fields, views, and menu from a natural-language prompt. */
  @Post('studio/copilot/plan')
  @HttpCode(200)
  async studioCopilotPlan(@CallerParam() c: Caller, @Body() body: unknown) {
    const req = copilotPlanRequest.parse(body);
    await this.studio(c);
    return planStudioCopilot(req.prompt);
  }

  /** Apply a starter pack with the caller's rights; idempotent (see PacksService). */
  @Post('packs/:name/apply')
  @HttpCode(200)
  async applyPack(@CallerParam() c: Caller, @Param('name') name: string, @Body() body: unknown) {
    const req = applyPackRequest.parse(body ?? {});
    const { env, handle } = await this.studio(c);
    const pack = await this.packs.load(name);
    // records are created in the target company (which must be one of the caller's allowed companies)
    const companies = req.params.company !== undefined ? [req.params.company] : undefined;
    return this.packs.apply(handle, () => this.engine.env(env.tenant, env.uid, companies), pack, req.params);
  }

  /** Abstract module mixins that can be attached, and the mixins attached through metadata per model. */
  @Get('studio/mixins')
  async studioMixins(@CallerParam() c: Caller) {
    const { handle } = await this.studio(c);
    const available = [...handle.registry.models.values()]
      .filter((m) => m.def.abstract && m.def.origin === 'module')
      .map((m) => ({ name: m.name, description: m.def.description ?? m.name }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return { available, attached: await MetadataStore.for(handle).listMixins() };
  }

  /** Attach an abstract mixin as the caller (actor); the store re-checks the caller is an administrator. */
  @Post('studio/mixin/attach')
  @HttpCode(200)
  async attachStudioMixin(@CallerParam() c: Caller, @Body() body: unknown) {
    const { env, handle } = await this.studio(c);
    const req = studioMixin.parse(body);
    assertStudioTarget(handle, req.model);
    await MetadataStore.for(handle).addMixin(req.model, req.mixin, { actor: env });
    // a fresh env sees the rebuilt registry
    const fresh = await this.engine.env(env.tenant, env.uid);
    return { model: req.model, mixin: req.mixin, fields: await fresh.model(req.model).fieldsGet() };
  }

  /** Detach a mixin: drops the columns it added, so an explicit confirmation is required. */
  @Post('studio/mixin/detach')
  @HttpCode(200)
  async detachStudioMixin(@CallerParam() c: Caller, @Body() body: unknown) {
    const { env, handle } = await this.studio(c);
    const req = studioMixinDetach.parse(body);
    if (req.confirmDestructive !== true) {
      const dropped = await mixinOwnFields(handle, req.model, req.mixin);
      throw new ValidationError(
        `Detaching '${req.mixin}' from '${req.model}' drops the fields: ${dropped.join(', ') || '(none)'}; set confirmDestructive: true`,
      );
    }
    await MetadataStore.for(handle).removeMixin(req.model, req.mixin, { allowDestructive: true, actor: env });
    const fresh = await this.engine.env(env.tenant, env.uid);
    return { model: req.model, mixin: req.mixin, fields: await fresh.model(req.model).fieldsGet() };
  }

  @Post('studio/expressions')
  @HttpCode(200)
  async setStudioExpressions(@CallerParam() c: Caller, @Body() body: unknown) {
    const { model, onchange, constraints, draft, revisionId } = studioExpressions.parse(body);
    const { env, handle } = await this.studio(c);
    const store = MetadataStore.for(handle);
    const targetRevId = revisionId ?? (draft ? (await store.createDraft({ authorId: env.uid })).id : null);
    if (targetRevId !== null) {
      await store.draftSetExpressions(targetRevId, model, { onchange, constraints });
      return { model, revisionId: targetRevId, draft: true };
    }
    await store.setModelExpressions(model, { onchange, constraints });
    return { model };
  }

  @Post('studio/view')
  @HttpCode(200)
  async createStudioView(@CallerParam() c: Caller, @Body() body: unknown) {
    const req = studioView.parse(body);
    const { env, handle } = await this.studio(c);
    if (req.arch.tag !== req.type) throw new ValidationError(`View root must be '${req.type}'`);
    const xmlId = `studio.${req.name}`;
    const store = MetadataStore.for(handle);
    if (req.revisionId !== undefined || req.draft) {
      const revision = req.revisionId !== undefined
        ? await store.getRevision(req.revisionId)
        : await store.createDraft({ authorId: env.uid });
      if (!revision || revision.status !== 'draft') throw new ValidationError(`Metadata revision ${req.revisionId} is not a draft`);
      await store.draftUpsertView(revision.id, {
        module: 'studio',
        xml_id: xmlId,
        model: req.model,
        type: req.type,
        priority: 16,
        arch: req.arch,
        inherit_from: null,
        patches: null,
        groups: [],
      }, async (snapshot) => {
        const registry = await studioDraftRegistry(handle, snapshot);
        const draftEnv = new EnvImpl({ tenant: env.tenant, uid: env.uid, companyIds: env.companyIds, context: env.context, registry, db: handle.driver });
        await validateStudioView(req, studioViewModel(registry, req.model), draftEnv);
        const views = snapshot.views.flatMap((view) =>
          view.module === 'studio' && view.model === req.model && view.arch ? [{ arch: view.arch as ViewNode, groups: view.groups }] : []);
        await new ButtonService(draftEnv).validateViewButtons(req.model, views);
      });
      return { xmlId, revisionId: revision.id, draft: true };
    }
    try {
      await store.changeLive(async (tx) => {
        const meta = studioViewModel(handle.registry, req.model);
        const txEnv = new EnvImpl({ tenant: env.tenant, uid: env.uid, companyIds: env.companyIds, context: env.context, registry: handle.registry, db: tx });
        await txEnv.model(req.model).checkAccess('read');
        await validateStudioView(req, meta, txEnv);
        await new ButtonService(txEnv).validateViewButtons(req.model, [{ arch: req.arch }], true);
        const existing = await tx.query({
          text: `SELECT 1 FROM nx_view WHERE model = $1 AND type = $2 AND inherit_from IS NULL`,
          params: [req.model, req.type],
        });
        if (existing.length) throw new ValidationError(`A primary ${req.type} view already exists for '${req.model}'`);
        const duplicate = await tx.query({ text: `SELECT 1 FROM nx_view WHERE xml_id = $1`, params: [xmlId] });
        if (duplicate.length) throw new ValidationError(`View '${xmlId}' already exists`);
        await tx.query({
          text: `INSERT INTO nx_view (module, xml_id, model, type, priority, arch) VALUES ('studio', $1, $2, $3, 16, $4::jsonb)`,
          params: [xmlId, req.model, req.type, JSON.stringify(req.arch)],
        });
        if (req.type === 'gantt' || req.type === 'map') {
          await validateViews(txEnv, { model: req.model, type: req.type });
        }
      });
    } catch (err) {
      if (typeof err === 'object' && err !== null && 'code' in err && err.code === '23505') {
        throw new ValidationError(`View '${xmlId}' already exists`);
      }
      throw err;
    }
    return { xmlId };
  }

  /** List metadata revisions and the currently active revision id (Settings administrators). */
  @Get('studio/revisions')
  async listStudioRevisions(@CallerParam() c: Caller) {
    const { handle } = await this.studio(c);
    return MetadataStore.for(handle).listRevisions();
  }

  /** Create (or return the open) draft metadata revision (Settings administrators). */
  @Post('studio/revisions/draft')
  @HttpCode(200)
  async createStudioDraft(@CallerParam() c: Caller, @Body() body: unknown) {
    const req = revisionDraftBody.parse(body ?? {});
    const { env, handle } = await this.studio(c);
    const revision = await MetadataStore.for(handle).createDraft({ authorId: env.uid, summary: req.summary });
    return { revision };
  }

  /** Validate and publish a draft metadata revision atomically into live tables and registry. */
  @Post('studio/revisions/:id/publish')
  @HttpCode(200)
  async publishStudioRevision(@CallerParam() c: Caller, @Param('id') rawId: string, @Body() body: unknown) {
    const id = pathRecordId.parse(rawId);
    const req = revisionPublishBody.parse(body ?? {});
    const { handle } = await this.studio(c);
    return MetadataStore.for(handle).publishRevision(id, { allowDestructive: req.confirmDestructive });
  }

  /** Roll back active metadata to a previously published revision (creates a new published revision). */
  @Post('studio/revisions/:id/rollback')
  @HttpCode(200)
  async rollbackStudioRevision(@CallerParam() c: Caller, @Param('id') rawId: string, @Body() body: unknown) {
    const id = pathRecordId.parse(rawId);
    const req = revisionRollbackBody.parse(body ?? {});
    const { env, handle } = await this.studio(c);
    return MetadataStore.for(handle).rollbackToRevision(id, {
      authorId: env.uid,
      summary: req.summary,
      allowDestructive: req.confirmDestructive,
    });
  }

  /** Discard an unpublished draft metadata revision. */
  @Post('studio/revisions/:id/discard')
  @HttpCode(200)
  async discardStudioRevision(@CallerParam() c: Caller, @Param('id') rawId: string) {
    const id = pathRecordId.parse(rawId);
    const { handle } = await this.studio(c);
    await MetadataStore.for(handle).discardDraft(id);
    return { ok: true };
  }

  @Post('model/:model/search_read')
  @HttpCode(200)
  async searchRead(@CallerParam() c: Caller, @Param('model') model: string, @Body() body: unknown) {
    const req = searchReadRequestSchema.parse(body ?? {});
    const m = await this.model(c, model, req.context);
    const opts = { offset: req.offset, limit: req.limit, ...(req.order ? { order: req.order } : {}) };
    const [records, length] = await Promise.all([
      m.searchRead(req.domain as Domain, req.fields, opts),
      m.searchCount(req.domain as Domain),
    ]);
    return { records, length };
  }

  @Post('model/:model/search_count')
  @HttpCode(200)
  async searchCount(@CallerParam() c: Caller, @Param('model') model: string, @Body() body: unknown) {
    const req = searchCountRequestSchema.parse(body ?? {});
    return { count: await (await this.model(c, model, req.context)).searchCount(req.domain as Domain) };
  }

  @Post('model/:model/read')
  @HttpCode(200)
  async read(@CallerParam() c: Caller, @Param('model') model: string, @Body() body: unknown) {
    const req = readRequestSchema.parse(body);
    return { records: await (await this.model(c, model, req.context)).browse(req.ids).read(req.fields, { withRowVersion: req.with_row_version }) };
  }

  @Post('model/:model/create')
  @HttpCode(200)
  async create(
    @CallerParam() c: Caller,
    @Param('model') model: string,
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyHeader?: string | string[],
  ) {
    const req = createRequestSchema.parse(body);
    const key = resolveIdempotencyKey(idempotencyHeader, req.idempotency_key);
    const parsedModel = modelName.parse(model);
    const env = await this.env(c, req.context?.companyIds);
    return runIdempotent(env, 'create', parsedModel, key, { values: req.values, context: req.context ?? null }, async (txEnv) => {
      const m = await this.modelOnEnv(txEnv, parsedModel, req.context);
      return { ids: (await m.create(req.values)).ids };
    });
  }

  @Post('model/:model/name_search')
  @HttpCode(200)
  async nameSearch(@CallerParam() c: Caller, @Param('model') model: string, @Body() body: unknown) {
    const req = nameSearchRequestSchema.parse(body ?? {});
    const records = await (await this.model(c, model, req.context)).nameSearch(req.name, req.domain as Domain, { limit: req.limit });
    return { records };
  }

  @Post('model/:model/read_group')
  @HttpCode(200)
  async readGroup(@CallerParam() c: Caller, @Param('model') model: string, @Body() body: unknown) {
    const req = readGroupRequestSchema.parse(body ?? {});
    const groups = await (await this.model(c, model, req.context)).readGroup(req.domain as Domain, req.groupBy, req.aggregates, {
      limit: req.limit, offset: req.offset,
    });
    return { groups };
  }

  @Post('model/:model/fields_get')
  @HttpCode(200)
  async fieldsGet(@CallerParam() c: Caller, @Param('model') model: string, @Body() body: unknown) {
    const req = fieldsGetRequestSchema.parse(body ?? {});
    return { fields: await (await this.model(c, model, req.context)).fieldsGet(req.fields) };
  }

  @Post('model/:model/default_get')
  @HttpCode(200)
  async defaultGet(@CallerParam() c: Caller, @Param('model') model: string, @Body() body: unknown) {
    const req = defaultGetRequestSchema.parse(body);
    return { values: await (await this.model(c, model, req.context)).defaultGet(req.fields) };
  }

  @Post('model/:model/copy')
  @HttpCode(200)
  async copy(@CallerParam() c: Caller, @Param('model') model: string, @Body() body: unknown) {
    const req = copyRequestSchema.parse(body);
    return { ids: (await (await this.model(c, model, req.context)).browse(req.id).copy(req.defaults)).ids };
  }

  @Post('model/:model/write')
  @HttpCode(200)
  async write(
    @CallerParam() c: Caller,
    @Param('model') model: string,
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyHeader?: string | string[],
  ) {
    const req = writeRequestSchema.parse(body);
    const key = resolveIdempotencyKey(idempotencyHeader, req.idempotency_key);
    const parsedModel = modelName.parse(model);
    const env = await this.env(c, req.context?.companyIds);
    return runIdempotent(
      env,
      'write',
      parsedModel,
      key,
      { ids: req.ids, values: req.values, context: req.context ?? null, check_write_date: req.check_write_date ?? null },
      async (txEnv) => {
        const m = await this.modelOnEnv(txEnv, parsedModel, req.context);
        await m.browse(req.ids).write(req.values, req.check_write_date ? { checkWriteDate: req.check_write_date } : undefined);
        return { ok: true };
      },
    );
  }

  @Post('model/:model/unlink')
  @HttpCode(200)
  async unlink(@CallerParam() c: Caller, @Param('model') model: string, @Body() body: unknown) {
    const req = unlinkRequestSchema.parse(body);
    await (await this.model(c, model)).browse(req.ids).unlink();
    return { ok: true };
  }

  @Post('model/:model/onchange')
  @HttpCode(200)
  async onchange(@CallerParam() c: Caller, @Param('model') model: string, @Body() body: unknown) {
    const req = onchangeRequestSchema.parse(body);
    return { value: await (await this.model(c, model, req.context)).onchange(req.values, req.field) };
  }

  /**
   * Values the server would compute (e.g. order totals with VAT) for the unsaved form: the create/write runs with the
   * caller's rights inside a transaction that is always rolled back. Same code path as saving, so totals match exactly.
   */
  @Post('model/:model/preview')
  @HttpCode(200)
  async preview(@CallerParam() c: Caller, @Param('model') model: string, @Body() body: unknown) {
    const req = previewRequestSchema.parse(body);
    const parsedModel = modelName.parse(model);
    const env = await this.env(c, req.context?.companyIds);
    let result: Record<string, unknown> = {};
    const rollback = new Error('preview rollback');
    try {
      await runPreview(() => env.transaction(async (tx) => {
        const m = await this.modelOnEnv(tx, parsedModel, req.context);
        const rec = req.id ? m.browse([req.id]) : await m.create(req.values);
        if (req.id && Object.keys(req.values).length) await rec.write(req.values);
        const [row] = await rec.read(req.fields);
        result = Object.fromEntries(req.fields.map((f) => [f, row?.[f] ?? null]));
        throw rollback;
      }));
    } catch (err) {
      if (err !== rollback) throw err;
    }
    return { values: result };
  }

  /**
   * Calls a method declared in the model definition (own ModelDef.methods entries only).
   * Methods run as the caller: they must use env operations (never sudo on user input) to stay safe.
   */
  @Post('model/:model/call/:method')
  @HttpCode(200)
  async call(@CallerParam() c: Caller, @Param('model') model: string, @Param('method') method: string, @Body() body: unknown) {
    const req = callRequestSchema.parse(body ?? {});
    const m = await this.model(c, model);
    const name = methodName.parse(method);
    await m.checkAccess('read');
    // the target records must exist and pass the user's read rules before any method runs on them
    if (req.ids.length) await m.browse(req.ids).read(['id']);
    await new ButtonService(m.env).checkViewAccess(model, { method: name });
    return { result: await m.browse(req.ids).call(name, ...req.args) };
  }

  @Post('reports/:id/pdf')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  async reportPdf(@CallerParam() caller: Caller, @Param('id') id: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const report = pathRecordId.parse(id);
    const { recordId } = reportPdfRequest.parse(body);
    const service = new ReportService(await this.env(caller), this.reportsPdf.forResponse(res));
    const [file] = await service.render(report, [recordId], 'pdf');
    if (!file) throw new ValidationError('Report output is unavailable');
    return new StreamableFile(Buffer.from(file.content, 'base64'), {
      type: 'application/pdf',
      disposition: `attachment; filename="report-${report}-${recordId}.pdf"`,
    });
  }

  /** What the drag-and-drop designer shows on its canvas: pieces and lines of one document, ready to place. */
  @Post('reports/:id/design-sample')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async reportDesignSample(@CallerParam() caller: Caller, @Param('id') id: string, @Body() body: unknown) {
    const report = pathRecordId.parse(id);
    const { recordId } = designSampleRequest.parse(body ?? {});
    const env = await this.designerEnv(caller);
    return { ...await new ReportService(env).designSample(report, recordId), fontCss: loadEmbeddedFontCss(true) };
  }

  /** The real PDF of a layout that is not saved. */
  @Post('reports/:id/design-preview')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  async reportDesignPreview(@CallerParam() caller: Caller, @Param('id') id: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const report = pathRecordId.parse(id);
    const { recordId, design } = designPreviewRequest.parse(body);
    const file = await new ReportService(await this.designerEnv(caller), this.reportsPdf.forResponse(res)).previewDesign(report, recordId, design);
    return new StreamableFile(Buffer.from(file.content, 'base64'), {
      type: 'application/pdf',
      disposition: `inline; filename="preview-${report}-${recordId}.pdf"`,
    });
  }

  private async designerEnv(caller: Caller): Promise<Env> {
    const env = await this.env(caller);
    if (!(await userSecurity(env as Parameters<typeof userSecurity>[0])).groups.has('base.group_system')) {
      throw new AccessError('Only settings administrators can design reports');
    }
    return env;
  }

  @Post('mail/templates/:id/queue')
  @HttpCode(201)
  async queueMail(@CallerParam() caller: Caller, @Param('id') id: string, @Body() body: unknown) {
    const { recordId, requestId } = mailTemplateQueueBody.parse(body);
    const result = await new MailTemplateService(await this.env(caller)).queue(pathRecordId.parse(id), recordId, requestId);
    return { messageId: result };
  }

  @Post('mail/queue/process')
  @HttpCode(200)
  async processMail(@CallerParam() caller: Caller, @Body() body: unknown) {
    const { limit } = mailQueueBody.parse(body ?? {});
    const env = await this.env(caller);
    if (!(await userSecurity(env as Parameters<typeof userSecurity>[0])).groups.has('base.group_system')) {
      throw new AccessError('Only settings administrators can process outgoing mail');
    }
    return new MailQueueService(env, this.smtpMail.transportFor(env.tenant)).process(limit);
  }

  @Post('mail/aliases')
  @HttpCode(201)
  async defineMailAlias(@CallerParam() caller: Caller, @Body() body: unknown) {
    await new MailAliasService(await this.env(caller)).define(mailAliasBody.parse(body));
    return { ok: true };
  }

  @Post('mail/aliases/remove')
  @HttpCode(200)
  async removeMailAlias(@CallerParam() caller: Caller, @Body() body: unknown) {
    const { alias } = z.strictObject({ alias: aliasAddress }).parse(body);
    await new MailAliasService(await this.env(caller)).remove(alias);
    return { ok: true };
  }

  @Post('mail/inbound')
  @HttpCode(200)
  async routeInboundMail(@CallerParam() caller: Caller, @Body() body: unknown) {
    return new MailAliasService(await this.env(caller)).route(inboundMailBody.parse(body));
  }

  /**
   * Runs a button on records as the caller: a registered server action (`action`) or a model method
   * (`method`). Button guards (NX-Expr) must hold for every record; failures roll back the whole call.
   */
  @Post('model/:model/button')
  @HttpCode(200)
  async button(
    @CallerParam() c: Caller,
    @Param('model') model: string,
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyHeader?: string | string[],
  ) {
    const req = buttonRequestSchema.parse(body ?? {});
    const key = resolveIdempotencyKey(idempotencyHeader, req.idempotency_key);
    const parsedModel = modelName.parse(model);
    const env = await this.env(c, req.context?.companyIds);
    const call = {
      ...(req.action !== undefined ? { action: req.action } : {}),
      ...(req.method !== undefined ? { method: req.method, args: req.args ?? [] } : {}),
      ...(req.expected_link_id !== undefined ? { expectedLinkId: req.expected_link_id } : {}),
    };
    return runIdempotent(
      env,
      'button',
      parsedModel,
      key,
      {
        ids: req.ids,
        action: req.action ?? null,
        method: req.method ?? null,
        args: req.args ?? null,
        expected_link_id: req.expected_link_id ?? null,
      },
      async (txEnv) => {
        const result = await new ButtonService(txEnv, { pdfRenderer: this.reportsPdf.forTransaction() }).execute(parsedModel, req.ids, call);
        return { result };
      },
      (txEnv) => new ButtonService(txEnv).checkReplayAccess(parsedModel, req.ids, call),
    );
  }

  /** Who the caller is (uid, name, group codes, companies). Display help only: rights stay enforced per call. */
  @Get('auth/me')
  @Header('Cache-Control', 'no-store')
  async me(@CallerParam() c: Caller) {
    return authMe(await this.env(c));
  }

  /**
   * The buttons of a model with their guards; with `ids`, whether each button can be pressed now by this caller
   * on each record (a rolled-back run of the same code path as a real press; `dryRun: false` checks rights and guard only).
   */
  @Post('ui/buttons/:model')
  @HttpCode(200)
  async buttons(@CallerParam() c: Caller, @Param('model') model: string, @Body() body: unknown) {
    const req = uiButtonsRequest.parse(body ?? {});
    return uiButtons(await this.env(c, req.context?.companyIds), modelName.parse(model), req.ids, req.dryRun === undefined ? {} : { dryRun: req.dryRun });
  }

  @Get('ui/view/:model/:type')
  async view(@CallerParam() c: Caller, @Param('model') model: string, @Param('type') type: string) {
    return getView(await this.env(c), modelName.parse(model), viewType.parse(type));
  }

  @Get('ui/action/:xmlId')
  async action(@CallerParam() c: Caller, @Param('xmlId') id: string) {
    return getAction(await this.env(c), xmlId.parse(id));
  }

  @Post('ui/action/:xmlId/pdf')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  async reportAction(@CallerParam() c: Caller, @Param('xmlId') id: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const action = xmlId.parse(id);
    const { recordId } = reportPdfRequest.parse(body);
    const [file] = await new ReportService(await this.env(c), this.reportsPdf.forResponse(res)).renderAction(action, [recordId], 'pdf');
    if (!file) throw new ValidationError('Report output is unavailable');
    return new StreamableFile(Buffer.from(file.content, 'base64'), {
      type: 'application/pdf',
      disposition: `attachment; filename="report-${action}-${recordId}.pdf"`,
    });
  }

  @Get('ui/menus')
  async menus(@CallerParam() c: Caller) {
    return { menus: await getMenus(await this.env(c)) };
  }

  @Post('webhooks/:code')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async webhook(@CallerParam() caller: Caller, @Param('code') code: string, @Body() body: unknown) {
    if (!caller.bearerToken) throw new UnauthorizedException('Webhook requires a bearer credential');
    const request = webhookRequest.parse(body);
    return receiveWebhook(await this.env(caller), code, request.eventId, request.ids);
  }
}
