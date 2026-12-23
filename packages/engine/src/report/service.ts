import { AccessError, ValidationError, type Domain, type Env } from '../contracts/index.js';
import type { EnvImpl } from '../orm/env.js';
import { escapeHtml, MailTemplateService, sanitizeHtml, TEMPLATE_LIMITS, validateTemplate } from '../mail/index.js';
import { ExternalIdService } from '../services/external-ids.js';
import { getAction } from '../ui-meta/views.js';
import { parsePdfLayout, type PdfLayout } from './layout.js';
import {
  compileCatalog, compileDesign, designCss, designMargins, designPageFooter, designPieces, designQr, parseReportDesign, parseReportDesignSource, usableDesign,
  DESIGN_CSS, DESIGN_CUT, DESIGN_REPEATABLE, type ReportDesign, type ReportDesignSource,
} from './design.js';

export type ReportFormat = 'html' | 'pdf';

export interface RenderedReport {
  res_id: number;
  format: ReportFormat;
  contentType: 'text/html' | 'application/pdf';
  content: string;
  /** style rules of a drag-and-drop design (html output only) */
  css?: string;
}

/** What the designer's canvas shows: ready-made html per piece and line, already escaped. */
export interface DesignSample {
  name: string;
  /** null: no document to show, the texts are examples */
  record: { id: number; name: string } | null;
  current: ReportDesign | null;
  default: ReportDesign;
  pageLabel: string;
  /** `html` holds [[text]] where the user's own text replaces `text` */
  pieces: { key: string; label: string; html: string; text: string; textLabel: string | null; empty: boolean; canHide: boolean; required: boolean; repeatable: boolean }[];
  columns: { key: string; label: string; num: boolean; required: boolean }[];
  /** the documents this report is for, to offer the right ones to look at */
  domain: Domain;
  rows: string[][];
  rowCount: number;
  qr: string | null;
  css: string;
}

export interface PdfRenderer {
  /** Render already-sanitized HTML without network access to untrusted URLs. */
  render(html: string, layout: PdfLayout): Promise<Uint8Array>;
}

const SAMPLE_ROWS = 4;
const MAX_PDF_BYTES = 20 * 1024 * 1024;

/** Renders stored report templates under the caller's report and document permissions. */
export class ReportService {
  constructor(private readonly env: Env, private readonly pdfRenderer?: PdfRenderer) {}

  async renderAction(xmlId: string, ids: number[], format: ReportFormat = 'html'): Promise<RenderedReport[]> {
    const action = await getAction(this.env, xmlId);
    const ref = action.context?.report_xml_id;
    if (action.type !== 'report' || !action.model || typeof ref !== 'string' || !/^[a-z][a-z0-9_]{0,99}\.[a-z0-9][a-z0-9_.-]{0,199}$/.test(ref)) {
      throw new ValidationError('Report action must reference a report definition');
    }
    const separator = ref.indexOf('.');
    const report = await new ExternalIdService(this.env.sudo()).lookup(ref.slice(0, separator), ref.slice(separator + 1));
    if (!report || report.model !== 'ir.actions.report') throw new AccessError('Report is unavailable');
    return this.render(report.resId, ids, format, action.model);
  }

  async render(reportId: number, ids: number[], format: ReportFormat = 'html', expectedModel?: string): Promise<RenderedReport[]> {
    if (!Number.isSafeInteger(reportId) || reportId <= 0) throw new ValidationError('Report id must be a positive integer');
    if (format !== 'html' && format !== 'pdf') throw new ValidationError('Report format must be html or pdf');
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > TEMPLATE_LIMITS.maxRecords ||
        !Array.from({ length: ids.length }, (_, index) => Object.hasOwn(ids, index) && Number.isSafeInteger(ids[index]) && ids[index]! > 0).every(Boolean)) {
      throw new ValidationError(`Render 1 to ${TEMPLATE_LIMITS.maxRecords} records`);
    }
    if (new Set(ids).size !== ids.length) throw new ValidationError('Report record ids must be unique');
    if (format === 'pdf' && !this.pdfRenderer) throw new ValidationError('PDF renderer is not configured');

    const reports = this.env.model('ir.actions.report');
    await reports.checkAccess('read');
    const [report] = await reports.browse(reportId).read(['model_name', 'body_html', 'header_html', 'footer_html', 'active', 'paper_format', 'design_source', 'design']);
    if (!report || report.active !== true) throw new AccessError('Report is unavailable');
    if (expectedModel !== undefined && report.model_name !== expectedModel) {
      throw new ValidationError('Report action and template must use the same model');
    }
    if (typeof report.model_name !== 'string' || typeof report.body_html !== 'string') {
      throw new ValidationError('Report definition is invalid');
    }
    const registry = (this.env as EnvImpl).registry;
    const model = registry.models.get(report.model_name);
    if (!model?.table || model.def.transient) throw new ValidationError('Report model is unavailable');
    if (report.design_source) {
      const source = parseReportDesignSource(report.design_source);
      return this.renderDesign(report.model_name, ids, usableDesign(report.design, source) ?? source.default, source, format);
    }
    validateTemplate({ body_html: report.body_html });

    const headerTemplate = typeof report.header_html === 'string' && report.header_html.trim().length > 0 ? report.header_html : null;
    const footerTemplate = typeof report.footer_html === 'string' && report.footer_html.trim().length > 0 ? report.footer_html : null;
    if (headerTemplate) validateTemplate({ body_html: headerTemplate });
    if (footerTemplate) validateTemplate({ body_html: footerTemplate });

    const baseLayout = parsePdfLayout(report.paper_format);
    const mailTemplates = new MailTemplateService(this.env);
    const rendered = await mailTemplates.renderInline(report.model_name, ids, { body_html: report.body_html });
    const renderedHeaders = format === 'pdf' && headerTemplate
      ? await mailTemplates.renderInline(report.model_name, ids, { body_html: headerTemplate })
      : null;
    const renderedFooters = format === 'pdf' && footerTemplate
      ? await mailTemplates.renderInline(report.model_name, ids, { body_html: footerTemplate })
      : null;

    const output: RenderedReport[] = [];
    for (let index = 0; index < rendered.length; index++) {
      const item = rendered[index]!;
      const html = sanitizeHtml(item.body_html, { allowImages: false });
      if (format === 'html') {
        output.push({ res_id: item.res_id, format, contentType: 'text/html', content: html });
        continue;
      }
      const layout: PdfLayout = {
        size: baseLayout.size,
        landscape: baseLayout.landscape,
        marginsMm: { ...baseLayout.marginsMm },
      };
      const rawHeader = renderedHeaders?.[index]?.body_html ?? baseLayout.headerHtml;
      const rawFooter = renderedFooters?.[index]?.body_html ?? baseLayout.footerHtml;
      if (rawHeader) {
        const sanitizedHeader = sanitizeHtml(rawHeader, { allowImages: false }).trim();
        if (sanitizedHeader) layout.headerHtml = sanitizedHeader;
      }
      if (rawFooter) {
        const sanitizedFooter = sanitizeHtml(rawFooter, { allowImages: false }).trim();
        if (sanitizedFooter) layout.footerHtml = sanitizedFooter;
      }
      output.push(await this.pdf(item.res_id, html, layout));
    }
    return output;
  }

  /** Render a layout that is not saved, to look at it first. The caller must check who may design. */
  async previewDesign(reportId: number, recordId: number, design: unknown): Promise<RenderedReport> {
    if (!this.pdfRenderer) throw new ValidationError('PDF renderer is not configured');
    const { model, source } = await this.designable(reportId);
    const [file] = await this.renderDesign(model, [recordId], parseReportDesign(design, source), source, 'pdf');
    if (!file) throw new ValidationError('Report output is unavailable');
    return file;
  }

  /** Pieces and lines of one document (the newest suitable one by default) for the designer's canvas. */
  async designSample(reportId: number, recordId?: number): Promise<DesignSample> {
    const { model, source, name, design } = await this.designable(reportId);
    const env = this.designEnv(source);
    let id = recordId;
    if (id === undefined) {
      // without a suitable document the examples show, never another kind of document
      [id] = (await env.model(model).search((source.sampleDomain ?? []) as Domain, { limit: 1, order: 'id desc' })).ids;
    }
    const pieces = designPieces(source);
    const columns = Object.entries(source.columns);
    const base = {
      name, current: design, default: source.default, pageLabel: source.pageLabel ?? 'Page', css: DESIGN_CSS,
      columns: columns.map(([key, column]) => ({ key, label: column.label, num: column.num === true, required: column.required === true })),
      domain: source.sampleDomain ?? [],
    };
    const describe = (parts: (key: string) => { html: string; text: string; empty: boolean }) => Object.entries(pieces).map(([key, piece]) => ({
      key, label: piece.label, ...parts(key), textLabel: piece.textLabel ?? null,
      canHide: Boolean(piece.when) && key !== 'qr', required: piece.required === true, repeatable: DESIGN_REPEATABLE.includes(key),
    }));
    if (id === undefined) {
      const example = (value?: string) => escapeHtml(value ?? '').replace(/\n/g, '<br>');
      return {
        ...base, record: null, qr: designQr(source.qr?.example ?? ''),
        pieces: describe((key) => (Object.hasOwn(source.pieces, key)
          ? { html: example(source.pieces[key]!.example), text: '', empty: false }
          : { html: pieces[key]!.template, text: '', empty: false })),
        rows: columns.length ? [columns.map(([, column]) => example(column.example))] : [], rowCount: columns.length ? 1 : 0,
      };
    }
    const [rendered] = await new MailTemplateService(env).renderInline(model, [id], {
      body_html: compileCatalog(source), ...this.designParts(source),
    });
    const [record] = await env.model(model).browse(id).read(['display_name']);
    const parts = sanitizeHtml(rendered!.body_html, { allowImages: false }).split(DESIGN_CUT);
    const keys = Object.keys(pieces);
    const cells = parts.slice(keys.length * 3, -1);
    const rowCount = columns.length ? Math.floor(cells.length / columns.length) : 0;
    return {
      ...base, record: { id, name: String(record?.display_name ?? id) }, qr: designQr(rendered!.subject),
      pieces: describe((key) => {
        const at = keys.indexOf(key) * 3;
        return { html: parts[at] ?? '', text: parts[at + 1] ?? '', empty: !parts[at + 2] };
      }),
      rows: Array.from({ length: Math.min(rowCount, SAMPLE_ROWS) }, (_, row) => cells.slice(row * columns.length, (row + 1) * columns.length)),
      rowCount,
    };
  }

  private async designable(reportId: number): Promise<{ model: string; name: string; source: ReportDesignSource; design: ReportDesign | null }> {
    if (!Number.isSafeInteger(reportId) || reportId <= 0) throw new ValidationError('Report id must be a positive integer');
    const [report] = await this.env.model('ir.actions.report').browse(reportId).read(['name', 'model_name', 'design_source', 'design']);
    if (!report) throw new AccessError('Report is unavailable');
    if (!report.design_source) throw new ValidationError('This report has no pieces to arrange');
    const source = parseReportDesignSource(report.design_source);
    return {
      model: String(report.model_name), name: String(report.name), source,
      design: usableDesign(report.design, source),
    };
  }

  private designEnv(source: ReportDesignSource): Env {
    return source.tz ? this.env.withContext({ tz: source.tz }) : this.env;
  }

  private designParts(source: ReportDesignSource): { lang?: string; subject?: string } {
    return { ...(source.lang ? { lang: `'${source.lang}'` } : {}), ...(source.qr ? { subject: `{{ ${source.qr.payload} }}` } : {}) };
  }

  private async renderDesign(model: string, ids: number[], design: ReportDesign, source: ReportDesignSource, format: ReportFormat): Promise<RenderedReport[]> {
    const rendered = await new MailTemplateService(this.designEnv(source)).renderInline(model, ids, {
      body_html: compileDesign(design, source), ...this.designParts(source),
    });
    const footerHtml = designPageFooter(design, source);
    const output: RenderedReport[] = [];
    for (const item of rendered) {
      const html = sanitizeHtml(item.body_html, { allowImages: false });
      const css = designCss(design, designQr(item.subject), source);
      output.push(format === 'html'
        ? { res_id: item.res_id, format, contentType: 'text/html', content: html, css }
        : await this.pdf(item.res_id, html, {
          size: design.size, landscape: false, marginsMm: designMargins(design), ...(footerHtml ? { footerHtml } : {}), css,
        }));
    }
    return output;
  }

  private async pdf(resId: number, html: string, layout: PdfLayout): Promise<RenderedReport> {
    const bytes = await this.pdfRenderer!.render(html, layout);
    if (!(bytes instanceof Uint8Array) || bytes.length < 5 || bytes.length > MAX_PDF_BYTES ||
        Buffer.from(bytes.subarray(0, 5)).toString('ascii') !== '%PDF-') {
      throw new ValidationError('PDF renderer returned an invalid document');
    }
    return { res_id: resId, format: 'pdf', contentType: 'application/pdf', content: Buffer.from(bytes).toString('base64') };
  }
}
