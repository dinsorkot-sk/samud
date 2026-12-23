import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ReportService, type Env } from '@samud/engine';
import { ReportPdfService } from '../src/engine/report-pdf.service';

/** Prints one record as HTML. With SAMUD_TEST_PDF_DIR set it also writes the real PDF there, to look at. */
export async function printHtml(env: Env, domain: unknown[], id: number, file?: string): Promise<string> {
  const [report] = await env.sudo().model('ir.actions.report').searchRead(domain as never, ['design_source', 'design'], { limit: 1 });
  if (!report?.design_source || report.design) throw new Error(`no standard layout: ${JSON.stringify(domain)}`);
  const [html] = await new ReportService(env).render(report.id as number, [id], 'html');
  // the designer opens it on the same document
  const sample = await new ReportService(env.sudo()).designSample(report.id as number, id);
  if (sample.record?.id !== id || sample.pieces.some((piece) => piece.html.includes('{{'))) throw new Error('the designer cannot show this document');
  if (file && process.env.SAMUD_TEST_PDF_DIR) {
    const [pdf] = await new ReportService(env, new ReportPdfService()).render(report.id as number, [id], 'pdf');
    writeFileSync(join(process.env.SAMUD_TEST_PDF_DIR, `${file}.pdf`), Buffer.from(pdf!.content, 'base64'));
  }
  return html!.content;
}
