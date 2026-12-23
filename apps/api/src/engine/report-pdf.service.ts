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

const LATIN_RANGE = 'U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+2000-206F,U+20AC,U+2122,U+2212,U+2215';
const FONT_FILES = [
  { file: 'Sarabun-Regular.woff2', weight: 400, range: '' },
  { file: 'Sarabun-Bold.woff2', weight: 700, range: '' },
  // the files above only hold Thai; without these, digits and English would fall back to whatever font the server has
  { file: 'Sarabun-Latin-Regular.woff2', weight: 400, range: LATIN_RANGE },
  { file: 'Sarabun-Latin-Bold.woff2', weight: 700, range: LATIN_RANGE },
] as const;

const cachedFontFaceCss = new Map<boolean, string>();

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

/** `latin`: also embed digits and English (arranged reports); other reports keep the look they always had. */
export function loadEmbeddedFontCss(latin = false): string {
  const cached = cachedFontFaceCss.get(latin);
  if (cached !== undefined) return cached;
  const dir = resolveFontsDir();
  if (!dir) {
    cachedFontFaceCss.set(latin, '');
    return '';
  }
  const rules: string[] = [];
  for (const { file, weight, range } of FONT_FILES) {
    if (range && !latin) continue;
    const filePath = join(dir, file);
    if (!existsSync(filePath)) continue;
    const base64 = readFileSync(filePath).toString('base64');
    rules.push(
      `@font-face{font-family:'Sarabun';font-style:normal;font-weight:${weight};src:url(data:font/woff2;base64,${base64}) format('woff2');${range ? `unicode-range:${range};` : ''}}`,
    );
  }
  const css = rules.join('');
  cachedFontFaceCss.set(latin, css);
  return css;
}

@Injectable()
export class ReportPdfService implements OnModuleDestroy {
  private busy = false;
  private activeBrowser?: Browser;

  buildDocumentHtml(html: string, css = ''): string {
    if (css.includes('<')) throw new ServiceUnavailableException('PDF styles are invalid');
    const fontCss = loadEmbeddedFontCss(css !== '');
    return (
      '<!doctype html><html><head><meta charset="utf-8">' +
      `<meta http-equiv="Content-Security-Policy" content="${REPORT_PDF_CSP}">` +
      '<style>' +
      fontCss +
      "html{font-family:'Sarabun',Arial,sans-serif;line-height:1.5}" +
      'body{overflow-wrap:anywhere;margin:0}' +
      'table{border-collapse:collapse;width:100%}' +
      'th,td{padding:4px 6px;vertical-align:top}' +
      css +
      '</style>' +
      '</head><body>' +
      html +
      '</body></html>'
    );
  }

  buildChromeTemplate(chromeHtml?: string, latin = false): string {
    if (!chromeHtml || !chromeHtml.trim()) return '<span></span>';
    const fontCss = loadEmbeddedFontCss(latin);
    return (
      `<style>${fontCss}.nx-pdf-chrome{width:100%;font-family:'Sarabun',Arial,sans-serif;font-size:9px;color:#475569;padding:0 12mm;box-sizing:border-box}</style>` +
      `<div class="nx-pdf-chrome">${chromeHtml}</div>`
    );
  }

  async render(html: string, { size, landscape, marginsMm, headerHtml, footerHtml, css }: PdfLayout): Promise<Uint8Array> {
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
        this.buildDocumentHtml(html, css),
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
              headerTemplate: this.buildChromeTemplate(headerHtml, Boolean(css)),
              footerTemplate: this.buildChromeTemplate(footerHtml, Boolean(css)),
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
