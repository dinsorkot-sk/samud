import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Injectable, ServiceUnavailableException, type OnModuleDestroy } from '@nestjs/common';
import type { PdfLayout } from '@samud/engine';
import { chromium, type Browser } from 'playwright';

const MAX_HTML_BYTES = 1_000_000;
const MAX_PDF_BYTES = 10_000_000;
const RENDER_TIMEOUT_MS = 15_000;

export const REPORT_PDF_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  'img-src data:',
  'font-src data:',
  "media-src 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

const FONT_FILES = [
  { file: 'Sarabun-Regular.woff2', weight: 400 },
  { file: 'Sarabun-Bold.woff2', weight: 700 },
] as const;

let cachedFontFaceCss: string | null = null;

function resolveFontsDir(): string | null {
  const candidates = [
    resolve(__dirname, '../../assets/fonts'),
    resolve(__dirname, '../../../assets/fonts'),
    resolve(process.cwd(), 'assets/fonts'),
    resolve(process.cwd(), 'apps/api/assets/fonts'),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, 'Sarabun-Regular.woff2'))) {
      return dir;
    }
  }
  return null;
}

export function loadEmbeddedFontCss(): string {
  if (cachedFontFaceCss !== null) return cachedFontFaceCss;
  const dir = resolveFontsDir();
  if (!dir) {
    cachedFontFaceCss = '';
    return cachedFontFaceCss;
  }
  const rules: string[] = [];
  for (const { file, weight } of FONT_FILES) {
    const filePath = join(dir, file);
    if (!existsSync(filePath)) continue;
    const base64 = readFileSync(filePath).toString('base64');
    rules.push(
      `@font-face{font-family:'Sarabun';font-style:normal;font-weight:${weight};src:url(data:font/woff2;base64,${base64}) format('woff2');}`,
    );
  }
  cachedFontFaceCss = rules.join('');
  return cachedFontFaceCss;
}

@Injectable()
export class ReportPdfService implements OnModuleDestroy {
  private busy = false;
  private activeBrowser?: Browser;

  buildDocumentHtml(html: string): string {
    const fontCss = loadEmbeddedFontCss();
    return (
      '<!doctype html><html><head><meta charset="utf-8">' +
      `<meta http-equiv="Content-Security-Policy" content="${REPORT_PDF_CSP}">` +
      '<style>' +
      fontCss +
      "html{font-family:'Sarabun',Arial,sans-serif;line-height:1.5}" +
      'body{overflow-wrap:anywhere;margin:0}' +
      'table{border-collapse:collapse;width:100%}' +
      'th,td{padding:4px 6px;vertical-align:top}' +
      '</style>' +
      '</head><body>' +
      html +
      '</body></html>'
    );
  }

  buildChromeTemplate(chromeHtml?: string): string {
    if (!chromeHtml || !chromeHtml.trim()) return '<span></span>';
    const fontCss = loadEmbeddedFontCss();
    return (
      `<style>${fontCss}.nx-pdf-chrome{width:100%;font-family:'Sarabun',Arial,sans-serif;font-size:9px;color:#475569;padding:0 12mm;box-sizing:border-box}</style>` +
      `<div class="nx-pdf-chrome">${chromeHtml}</div>`
    );
  }

  async render(html: string, { size, landscape, marginsMm, headerHtml, footerHtml }: PdfLayout): Promise<Uint8Array> {
    if (this.busy) throw new ServiceUnavailableException('PDF renderer is busy');
    if (typeof html !== 'string' || Buffer.byteLength(html, 'utf8') > MAX_HTML_BYTES) {
      throw new ServiceUnavailableException('PDF input is too large');
    }

    this.busy = true;
    let browser: Browser | undefined;
    try {
      browser = await chromium.launch({
        headless: true,
        chromiumSandbox: true,
        timeout: RENDER_TIMEOUT_MS,
      });
      this.activeBrowser = browser;
      const context = await this.withTimeout(browser.newContext({
        javaScriptEnabled: false,
        serviceWorkers: 'block',
        acceptDownloads: false,
      }), 'PDF renderer setup timed out');
      await this.withTimeout(context.route('**/*', (route) => route.abort('blockedbyclient')), 'PDF renderer setup timed out');
      const page = await this.withTimeout(context.newPage(), 'PDF renderer setup timed out');
      page.setDefaultTimeout(RENDER_TIMEOUT_MS);
      await this.withTimeout(page.setContent(
        this.buildDocumentHtml(html),
        { waitUntil: 'load', timeout: RENDER_TIMEOUT_MS },
      ), 'PDF content rendering timed out');

      const hasChrome = Boolean(headerHtml?.trim() || footerHtml?.trim());
      const pdf = await this.withTimeout(page.pdf({
        format: size,
        landscape,
        margin: { top: `${marginsMm.top}mm`, right: `${marginsMm.right}mm`, bottom: `${marginsMm.bottom}mm`, left: `${marginsMm.left}mm` },
        printBackground: true,
        tagged: true,
        ...(hasChrome
          ? {
              displayHeaderFooter: true,
              headerTemplate: this.buildChromeTemplate(headerHtml),
              footerTemplate: this.buildChromeTemplate(footerHtml),
            }
          : {}),
      }), 'PDF generation timed out');
      if (pdf.byteLength > MAX_PDF_BYTES) throw new ServiceUnavailableException('Generated PDF is too large');
      return new Uint8Array(pdf);
    } catch (error) {
      if (error instanceof ServiceUnavailableException) throw error;
      throw new ServiceUnavailableException('PDF renderer is unavailable');
    } finally {
      this.activeBrowser = undefined;
      if (browser) await browser.close().catch(() => undefined);
      this.busy = false;
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.activeBrowser?.close().catch(() => undefined);
  }

  private async withTimeout<T>(promise: Promise<T>, message: string): Promise<T> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new ServiceUnavailableException(message)), RENDER_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }
}
