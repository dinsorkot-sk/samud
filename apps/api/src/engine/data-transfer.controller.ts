import { Body, Controller, HttpCode, Inject, Param, Post, UnauthorizedException } from '@nestjs/common';
import {
  DATA_TRANSFER_LIMITS, DataExportService, DataImportService, ExportTemplateService, SavedFilterService, ValidationError, parseCsv, toCsv,
  type Domain, type Env,
} from '@samud/engine';
import { domainSchema } from '@samud/shared';
import { z } from 'zod';
import { AuthService } from './auth.service';
import { EngineService } from './engine.service';
import { CallerParam, type Caller } from './request-env';
import { toXlsxBase64 } from './xlsx-export';
import { MAX_XLSX_BASE64_CHARS, parseXlsx } from './xlsx-import';

const modelName = z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*$/).max(120);
const fieldPath = z.string().min(1).max(300);
const cell = z.union([z.string().max(DATA_TRANSFER_LIMITS.maxCellChars), z.number(), z.boolean(), z.null()]);
// the web client sends the active company with every call (context.companyIds)
const companyIds = z.array(z.number().int().positive().max(2_147_483_647)).max(100).optional();
const transferContext = z.strictObject({
  lang: z.string().regex(/^[A-Za-z0-9_-]{1,32}$/).optional(),
  tz: z.string().regex(/^[A-Za-z0-9_+/-]{1,64}$/).optional(),
  activeTest: z.boolean().optional(),
  companyIds,
}).optional();

const exportRequest = z.strictObject({
  fields: z.array(fieldPath).min(1).max(DATA_TRANSFER_LIMITS.maxColumns),
  ids: z.array(z.number().int().positive()).min(1).max(DATA_TRANSFER_LIMITS.maxExportRecords).optional(),
  domain: domainSchema.optional(),
  order: z.string().max(200).optional(),
  limit: z.number().int().min(1).max(DATA_TRANSFER_LIMITS.maxExportRecords).optional(),
  format: z.enum(['json', 'csv', 'xlsx']).default('json'),
  context: transferContext,
}).refine((b) => !(b.ids && b.domain), { message: 'Use either ids or domain' });

const columnMapSchema = z.record(z.string().min(1).max(300), z.string().max(300))
  .refine((m) => Object.keys(m).length <= DATA_TRANSFER_LIMITS.maxColumns, { message: 'Too many column mappings' });

const importOptions = {
  dryRun: z.boolean().default(false),
  columnMap: columnMapSchema.optional(),
  context: transferContext,
};
const importRequest = z.union([
  z.strictObject({ ...importOptions, csv: z.string().max(DATA_TRANSFER_LIMITS.maxImportChars) }),
  z.strictObject({ ...importOptions, xlsx: z.string().min(1).max(MAX_XLSX_BASE64_CHARS) }),
  z.strictObject({
    ...importOptions,
    header: z.array(fieldPath).min(1).max(DATA_TRANSFER_LIMITS.maxColumns),
    rows: z.array(z.array(cell).max(DATA_TRANSFER_LIMITS.maxColumns)).max(DATA_TRANSFER_LIMITS.maxRows),
  }),
]);

const previewOptions = {
  context: transferContext,
};
const importPreviewRequest = z.union([
  z.strictObject({ ...previewOptions, csv: z.string().max(DATA_TRANSFER_LIMITS.maxImportChars) }),
  z.strictObject({ ...previewOptions, xlsx: z.string().min(1).max(MAX_XLSX_BASE64_CHARS) }),
  z.strictObject({
    ...previewOptions,
    header: z.array(fieldPath).min(1).max(DATA_TRANSFER_LIMITS.maxColumns),
    rows: z.array(z.array(cell).max(DATA_TRANSFER_LIMITS.maxColumns)).max(DATA_TRANSFER_LIMITS.maxRows),
  }),
]);

const PREVIEW_SAMPLE_LIMIT = 5;

function applyColumnMap<T>(
  header: readonly string[],
  rows: readonly (readonly T[])[],
  columnMap?: Record<string, string>,
): { header: string[]; rows: (T | null)[][] } {
  if (!columnMap) {
    return { header: [...header], rows: rows.map((r) => [...r]) };
  }
  const keepIndices: number[] = [];
  const nextHeader: string[] = [];
  for (let i = 0; i < header.length; i++) {
    const raw = header[i]!;
    if (Object.prototype.hasOwnProperty.call(columnMap, raw)) {
      const target = columnMap[raw]!.trim();
      if (!target || target === '__skip__') continue;
      keepIndices.push(i);
      nextHeader.push(target);
    } else {
      keepIndices.push(i);
      nextHeader.push(raw);
    }
  }
  if (nextHeader.length === 0) {
    throw new ValidationError('At least one column must be mapped to a field');
  }
  const nextRows = rows.map((row) => keepIndices.map((idx) => (idx < row.length ? row[idx]! : null)));
  return { header: nextHeader, rows: nextRows };
}

function suggestColumnMapping(
  headers: readonly string[],
  fields: Record<string, { string?: string; type?: string; required?: boolean; readonly?: boolean }>,
): Record<string, string> {
  const byName = new Map<string, string>([['id', 'id']]);
  const byLabel = new Map<string, string>([['external id', 'id']]);
  for (const [fieldName, meta] of Object.entries(fields)) {
    byName.set(fieldName.toLowerCase(), fieldName);
    if (meta.string) {
      const labelKey = meta.string.trim().toLowerCase();
      if (labelKey && !byLabel.has(labelKey)) byLabel.set(labelKey, fieldName);
    }
  }
  const suggested: Record<string, string> = {};
  for (const raw of headers) {
    const trimmed = raw.trim();
    const lower = trimmed.toLowerCase();
    if (byName.has(lower)) {
      suggested[raw] = byName.get(lower)!;
    } else if (byLabel.has(lower)) {
      suggested[raw] = byLabel.get(lower)!;
    } else if (trimmed.includes('/')) {
      const root = trimmed.split('/')[0]!.toLowerCase();
      suggested[raw] = byName.has(root) ? trimmed : '';
    } else {
      suggested[raw] = '';
    }
  }
  return suggested;
}

const templateCreate = z.strictObject({
  name: z.string().trim().min(1).max(120),
  fields: z.array(fieldPath).min(1).max(DATA_TRANSFER_LIMITS.maxColumns),
  context: transferContext,
});
const filterContext = z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/), z.unknown())
  .refine((c) => Object.keys(c).length <= 50 && JSON.stringify(c).length <= 20_000, { message: 'Context is too large' });
const filterCreate = z.strictObject({
  name: z.string().trim().min(1).max(120),
  domain: domainSchema.default([]),
  context: filterContext.optional(),
  sort: z.string().max(200).nullable().optional(),
  shared: z.boolean().default(false),
  isDefault: z.boolean().default(false),
});
const filterUpdate = z.strictObject({
  name: z.string().trim().min(1).max(120).optional(),
  domain: domainSchema.optional(),
  context: filterContext.optional(),
  sort: z.string().max(200).nullable().optional(),
  isDefault: z.boolean().optional(),
});
const recordId = z.coerce.number().int().positive().max(2_147_483_647);

/** Import/export, export templates and saved filters. Every call runs as the authenticated user. */
@Controller('api')
export class DataTransferController {
  constructor(
    @Inject(EngineService) private readonly engine: EngineService,
    @Inject(AuthService) private readonly auth: AuthService,
  ) {}

  private async env(caller: Caller, companyIds?: number[]): Promise<Env> {
    if (caller.bearerToken) {
      const authenticated = await this.auth.authenticate(caller.bearerToken);
      return this.engine.env(authenticated.tenant, authenticated.uid, companyIds);
    }
    if (!this.engine.config.devAuth || caller.tenant === undefined || caller.uid === undefined) {
      throw new UnauthorizedException('A valid bearer token is required');
    }
    return this.engine.env(caller.tenant, caller.uid, companyIds);
  }

  @Post('model/:model/export')
  @HttpCode(200)
  async export(@CallerParam() c: Caller, @Param('model') model: string, @Body() body: unknown) {
    const name = modelName.parse(model);
    const req = exportRequest.parse(body);
    let env = await this.engine.withRequestContext(
      await this.env(c, req.context?.companyIds),
      { lang: req.context?.lang, tz: req.context?.tz },
    );
    if (req.context?.activeTest !== undefined) {
      env = env.withContext({ activeTest: req.context.activeTest });
    }
    const result = await new DataExportService(env).exportData(name, req.fields, {
      ...(req.ids ? { ids: req.ids } : {}),
      ...(req.domain ? { domain: req.domain as Domain } : {}),
      ...(req.order ? { order: req.order } : {}),
      ...(req.limit ? { limit: req.limit } : {}),
    });
    if (req.format === 'csv') return { csv: toCsv(result.header, result.rows) };
    if (req.format === 'xlsx') {
      return {
        xlsx: toXlsxBase64(result.header, result.rows, name),
        filename: `${name.replace(/\./g, '_')}_export.xlsx`,
      };
    }
    return result;
  }

  @Post('model/:model/import/preview')
  @HttpCode(200)
  async importPreview(@CallerParam() c: Caller, @Param('model') model: string, @Body() body: unknown) {
    const name = modelName.parse(model);
    const req = importPreviewRequest.parse(body);
    const env = await this.engine.withRequestContext(
      await this.env(c, req.context?.companyIds),
      { lang: req.context?.lang, tz: req.context?.tz },
    );
    const fieldsMeta = await env.model(name).fieldsGet();
    const matrix = 'xlsx' in req ? await parseXlsx(req.xlsx) : 'csv' in req ? parseCsv(req.csv) : req;
    const headers = matrix.header;
    const sampleRows = matrix.rows.slice(0, PREVIEW_SAMPLE_LIMIT);
    const suggestedMapping = suggestColumnMapping(headers, fieldsMeta);
    const fields = Object.entries(fieldsMeta)
      .filter(([, meta]) => !meta.readonly)
      .map(([fieldName, meta]) => ({
        name: fieldName,
        string: meta.string || fieldName,
        type: meta.type,
        required: Boolean(meta.required),
      }));
    return {
      headers,
      sampleRows,
      totalRows: matrix.rows.length,
      suggestedMapping,
      fields,
    };
  }

  @Post('model/:model/import')
  @HttpCode(200)
  async import(@CallerParam() c: Caller, @Param('model') model: string, @Body() body: unknown) {
    const name = modelName.parse(model);
    const req = importRequest.parse(body);
    // explicit lang / tz are validated (active language, known zone) and override the user's preferences
    const env = await this.engine.withRequestContext(
      await this.env(c, req.context?.companyIds),
      { lang: req.context?.lang, tz: req.context?.tz },
    );
    const matrix = 'xlsx' in req ? await parseXlsx(req.xlsx) : 'csv' in req ? parseCsv(req.csv) : req;
    const { header, rows } = applyColumnMap(matrix.header, matrix.rows, req.columnMap);
    const activeTest = req.context?.activeTest;
    return new DataImportService(env).load(name, header, rows, {
      dryRun: req.dryRun, ...(activeTest !== undefined ? { context: { activeTest } } : {}),
      ...('sourceRows' in matrix ? { sourceRows: matrix.sourceRows } : {}),
    });
  }

  @Post('model/:model/export_templates/list')
  @HttpCode(200)
  async listTemplates(@CallerParam() c: Caller, @Param('model') model: string) {
    const name = modelName.parse(model);
    return { templates: await new ExportTemplateService(await this.env(c)).list(name) };
  }

  @Post('model/:model/export_templates/create')
  @HttpCode(200)
  async createTemplate(@CallerParam() c: Caller, @Param('model') model: string, @Body() body: unknown) {
    const name = modelName.parse(model);
    const req = templateCreate.parse(body);
    return { id: await new ExportTemplateService(await this.env(c, req.context?.companyIds)).save(name, req.name, req.fields) };
  }

  @Post('export_templates/:id/delete')
  @HttpCode(200)
  async deleteTemplate(@CallerParam() c: Caller, @Param('id') rawId: string) {
    const id = recordId.parse(rawId);
    await new ExportTemplateService(await this.env(c)).remove(id);
    return { ok: true };
  }

  @Post('model/:model/filters/list')
  @HttpCode(200)
  async listFilters(@CallerParam() c: Caller, @Param('model') model: string) {
    const name = modelName.parse(model);
    return { filters: await new SavedFilterService(await this.env(c)).list(name) };
  }

  @Post('model/:model/filters/create')
  @HttpCode(200)
  async createFilter(@CallerParam() c: Caller, @Param('model') model: string, @Body() body: unknown) {
    const name = modelName.parse(model);
    const req = filterCreate.parse(body);
    const id = await new SavedFilterService(await this.env(c)).create({
      name: req.name, model: name, domain: req.domain as Domain, shared: req.shared, isDefault: req.isDefault,
      ...(req.context ? { context: req.context } : {}), ...(req.sort !== undefined ? { sort: req.sort } : {}),
    });
    return { id };
  }

  @Post('filters/:id/update')
  @HttpCode(200)
  async updateFilter(@CallerParam() c: Caller, @Param('id') rawId: string, @Body() body: unknown) {
    const id = recordId.parse(rawId);
    const req = filterUpdate.parse(body);
    await new SavedFilterService(await this.env(c)).update(id, {
      ...(req.name !== undefined ? { name: req.name } : {}),
      ...(req.domain !== undefined ? { domain: req.domain as Domain } : {}),
      ...(req.context !== undefined ? { context: req.context } : {}),
      ...(req.sort !== undefined ? { sort: req.sort } : {}),
      ...(req.isDefault !== undefined ? { isDefault: req.isDefault } : {}),
    });
    return { ok: true };
  }

  @Post('filters/:id/delete')
  @HttpCode(200)
  async deleteFilter(@CallerParam() c: Caller, @Param('id') rawId: string) {
    const id = recordId.parse(rawId);
    await new SavedFilterService(await this.env(c)).remove(id);
    return { ok: true };
  }
}
