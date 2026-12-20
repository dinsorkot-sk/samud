import { AccessError, ValidationError, type Env } from '../contracts/index.js';
import type { EnvImpl } from '../orm/env.js';
import { MailTemplateService, sanitizeHtml, TEMPLATE_LIMITS, validateTemplate } from '../mail/index.js';
import { ExternalIdService } from '../services/external-ids.js';
import { getAction } from '../ui-meta/views.js';
import { parsePdfLayout, type PdfLayout } from './layout.js';

export type ReportFormat = 'html' | 'pdf';

export interface RenderedReport {
  res_id: number;
  format: ReportFormat;
  contentType: 'text/html' | 'application/pdf';
  content: string;
}

export interface PdfRenderer {
  /** Render already-sanitized HTML without network access to untrusted URLs. */
  render(html: string, layout: PdfLayout): Promise<Uint8Array>;
}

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
    const [report] = await reports.browse(reportId).read(['model_name', 'body_html', 'header_html', 'footer_html', 'active', 'paper_format']);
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
    validateTemplate({ body_html: report.body_html });

    const headerTemplate = typeof report.header_html === 'string' && report.header_html.trim().length > 0 ? report.header_html : null;
    const footerTemplate = typeof report.footer_html === 'string' && report.footer_html.trim().length > 0 ? report.footer_html : null;
    if (headerTemplate) validateTemplate({ body_html: headerTemplate });
    if (footerTemplate) validateTemplate({ body_html: footerTemplate });

    const baseLayout = parsePdfLayout(report.paper_format);
    const mailTemplates = new MailTemplateService(this.env);
    const rendered = await mailTemplates.renderInline(report.model_name, ids, { body_html: report.body_html }, { allowSafeStyle: true, allowDataImagesOnly: true });
    const renderedHeaders = format === 'pdf' && headerTemplate
      ? await mailTemplates.renderInline(report.model_name, ids, { body_html: headerTemplate }, { allowSafeStyle: true, allowDataImagesOnly: true })
      : null;
    const renderedFooters = format === 'pdf' && footerTemplate
      ? await mailTemplates.renderInline(report.model_name, ids, { body_html: footerTemplate }, { allowSafeStyle: true, allowDataImagesOnly: true })
      : null;

    const output: RenderedReport[] = [];
    for (let index = 0; index < rendered.length; index++) {
      const item = rendered[index]!;
      const html = sanitizeHtml(item.body_html, { allowImages: false, allowDataImagesOnly: true, allowSafeStyle: true });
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
        const sanitizedHeader = sanitizeHtml(rawHeader, { allowImages: false, allowDataImagesOnly: true, allowSafeStyle: true }).trim();
        if (sanitizedHeader) layout.headerHtml = sanitizedHeader;
      }
      if (rawFooter) {
        const sanitizedFooter = sanitizeHtml(rawFooter, { allowImages: false, allowDataImagesOnly: true, allowSafeStyle: true }).trim();
        if (sanitizedFooter) layout.footerHtml = sanitizedFooter;
      }
      const bytes = await this.pdfRenderer!.render(html, layout);
      if (!(bytes instanceof Uint8Array) || bytes.length < 5 || bytes.length > MAX_PDF_BYTES ||
          Buffer.from(bytes.subarray(0, 5)).toString('ascii') !== '%PDF-') {
        throw new ValidationError('PDF renderer returned an invalid document');
      }
      output.push({ res_id: item.res_id, format, contentType: 'application/pdf', content: Buffer.from(bytes).toString('base64') });
    }
    return output;
  }
}
