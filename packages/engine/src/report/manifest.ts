import { ValidationError, type AccessRule, type ModelDef, type ModuleManifest, type Recordset } from '../contracts/index.js';
import type { EnvImpl } from '../orm/env.js';
import { TEMPLATE_LIMITS, validateTemplate } from '../mail/template.js';
import { ReportService } from './service.js';
import { parsePdfLayout } from './layout.js';
import { parseReportDesign, parseReportDesignSource } from './design.js';

const SYSTEM = 'base.group_system';
const USER = 'base.group_user';
const all = { read: true, write: true, create: true, unlink: true };
const readOnly = { read: true, write: false, create: false, unlink: false };

async function validateReports(records: Recordset): Promise<void> {
  const rows = await records.env.sudo().model('ir.actions.report').browse([...records.ids]).read([
    'name', 'model_name', 'body_html', 'header_html', 'footer_html', 'paper_format', 'design_source', 'design',
  ]);
  const registry = (records.env as EnvImpl).registry;
  for (const row of rows) {
    if (typeof row.name !== 'string' || !row.name.trim() || row.name.length > 200) throw new ValidationError('Report name is required');
    if (typeof row.model_name !== 'string' || !registry.models.get(row.model_name)?.table || registry.models.get(row.model_name)?.def.transient) {
      throw new ValidationError(`Report model '${String(row.model_name)}' is unavailable`);
    }
    if (typeof row.body_html !== 'string') throw new ValidationError('Report template must be text');
    validateTemplate({ body_html: row.body_html });
    if (row.header_html !== null && row.header_html !== undefined && row.header_html !== false) {
      if (typeof row.header_html !== 'string') throw new ValidationError('Report header must be text');
      if (row.header_html.length > 0) validateTemplate({ body_html: row.header_html });
    }
    if (row.footer_html !== null && row.footer_html !== undefined && row.footer_html !== false) {
      if (typeof row.footer_html !== 'string') throw new ValidationError('Report footer must be text');
      if (row.footer_html.length > 0) validateTemplate({ body_html: row.footer_html });
    }
    parsePdfLayout(row.paper_format);
    if (row.design_source) parseReportDesignSource(row.design_source);
    // not checked against the pieces: an upgrade that adds a required one must not fail on a stored layout
    if (row.design) parseReportDesign(row.design);
  }
}

async function renderHtml(records: Recordset, ...args: unknown[]): Promise<unknown> {
  const ids = args[0];
  if (records.ids.length !== 1 || args.length !== 1 || !Array.isArray(ids) ||
      ids.length < 1 || ids.length > TEMPLATE_LIMITS.maxRecords ||
      !Array.from({ length: ids.length }, (_, index) => Object.hasOwn(ids, index) && Number.isSafeInteger(ids[index]) && ids[index] > 0).every(Boolean)) {
    throw new ValidationError(`render_html requires one report and a list of 1 to ${TEMPLATE_LIMITS.maxRecords} document ids`);
  }
  const reportId = records.ids[0]!;
  return new ReportService(records.env).render(reportId, ids as number[], 'html');
}

export const reportModels: ModelDef[] = [{
  name: 'ir.actions.report',
  origin: 'module' as const,
  module: 'report',
  order: 'name asc, id asc',
  description: 'Report',
  fields: {
    name: { type: 'char' as const, required: true, string: 'Report Name' },
    model_name: { type: 'char' as const, required: true, string: 'Model' },
    body_html: { type: 'html' as const, required: true, string: 'HTML Template' },
    header_html: { type: 'html' as const, string: 'Header HTML' },
    footer_html: { type: 'html' as const, string: 'Footer HTML' },
    paper_format: { type: 'json' as const, string: 'Paper Format' },
    design_source: { type: 'json' as const, string: 'Design Pieces' },
    design: { type: 'json' as const, string: 'Design' },
    active: { type: 'boolean' as const, default: true },
  },
  constraints: [{ name: 'report_template_valid', check: validateReports, fields: ['name', 'model_name', 'body_html', 'header_html', 'footer_html', 'paper_format', 'design_source', 'design'] }],
  methods: { render_html: renderHtml },
}];

export const reportAccess: AccessRule[] = [
  { model: 'ir.actions.report', group: USER, perms: readOnly },
  { model: 'ir.actions.report', group: SYSTEM, perms: all },
];

export const reportRules = [];

/**
 * Compatibility alias: report models, access and rules are bundled in `base`
 * so core-only (`SAMUD_MODULES=base`) supports `ir.actions.report`.
 */
export const reportModule: ModuleManifest = {
  name: 'report',
  version: '1.0.0',
  summary: 'HTML report definitions and pluggable PDF rendering',
  depends: ['base'],
};
