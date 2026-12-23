import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { HttpException, Injectable, InternalServerErrorException, PayloadTooLargeException, ServiceUnavailableException, type OnModuleDestroy } from '@nestjs/common';
import type { PdfLayout, PdfRenderer } from '@samud/engine';
import { chromium, type Browser } from 'playwright';

const MAX_HTML_BYTES = 1_000_000;
const MAX_PDF_BYTES = 10_000_000;
const RENDER_TIMEOUT_MS = 15_000;
/** One browser runs at a time to protect the server's memory; other prints wait their turn, first come first served. */
const MAX_WAITING = 20;
const MAX_WAIT_MS = 30_000;
/** A button prints inside its database transaction, so all its PDFs together must not hold that open for long. */
const MAX_WAIT_IN_TRANSACTION_MS = 5_000;
// 503 means "try again" and is only for the queue; what trying again does not solve answers 413 or 500
const BUSY = 'มีคนพิมพ์อยู่หลายคน รอสักครู่แล้วกดใหม่ / PDF renderer is busy, try again in a moment';

export interface PdfWait {
  /** waiting time left, shared by every print that is given the same object */
  budget?: { leftMs: number };
  /** aborted when nobody wants the PDF any more: a waiting print then leaves the queue */
  signal?: AbortSignal;
}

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
  private closed = false;
  private readonly waiting: { start: () => void; stop: (reason: string) => void }[] = [];
  /** For the prints of one database transaction. */
  forTransaction(): PdfRenderer {
    const budget = { leftMs: MAX_WAIT_IN_TRANSACTION_MS };
    return { render: (html, layout) => this.render(html, layout, { budget }) };
  }

  /** For a print asked for over HTTP: it leaves the queue when the caller goes away. */
  forResponse(response: { closed: boolean; once(event: 'close', listener: () => void): unknown }): PdfRenderer {
    const gone = new AbortController();
    if (response.closed) gone.abort();
    else response.once('close', () => gone.abort());
    return { render: (html, layout) => this.render(html, layout, { signal: gone.signal }) };
  }
  private activeBrowser?: Browser;

  buildDocumentHtml(html: string, css = ''): string {
    if (css.includes('<')) throw new InternalServerErrorException('PDF styles are invalid');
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

  async render(html: string, { size, landscape, marginsMm, headerHtml, footerHtml, css }: PdfLayout, wait: PdfWait = {}): Promise<Uint8Array> {
    if (typeof html !== 'string' || Buffer.byteLength(html, 'utf8') > MAX_HTML_BYTES) {
      throw new PayloadTooLargeException('เอกสารยาวเกินไป / PDF input is too large');
    }

    await this.takeTurn(wait);
    let browser: Browser | undefined;
    try {
      browser = await chromium.launch({
        headless: true,
        chromiumSandbox: true,
        timeout: RENDER_TIMEOUT_MS,
      });
      this.activeBrowser = browser;
      if (this.closed) throw new ServiceUnavailableException('PDF renderer is shutting down');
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
      if (pdf.byteLength > MAX_PDF_BYTES) throw new PayloadTooLargeException('เอกสารยาวเกินไป / Generated PDF is too large');
      return new Uint8Array(pdf);
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new InternalServerErrorException('PDF renderer is unavailable');
    } finally {
      this.activeBrowser = undefined;
      // a browser that does not close must not stop the queue
      if (browser) await this.withTimeout(browser.close(), 'PDF renderer did not close').catch(() => undefined);
      this.endTurn();
    }
  }

  private takeTurn({ budget = { leftMs: MAX_WAIT_MS }, signal }: PdfWait): Promise<void> {
    if (this.closed) return Promise.reject(new ServiceUnavailableException('PDF renderer is shutting down'));
    if (signal?.aborted) return Promise.reject(new ServiceUnavailableException('PDF request was cancelled'));
    if (!this.busy) {
      this.busy = true;
      return Promise.resolve();
    }
    if (this.waiting.length >= MAX_WAITING) return Promise.reject(new ServiceUnavailableException(BUSY));
    const since = Date.now();
    return new Promise<void>((resolveTurn, reject) => {
      const leave = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        const at = this.waiting.indexOf(entry);
        if (at >= 0) this.waiting.splice(at, 1);
      };
      const entry = {
        start: (): void => {
          leave();
          budget.leftMs = Math.max(0, budget.leftMs - (Date.now() - since));
          resolveTurn();
        },
        stop: (reason: string): void => { leave(); reject(new ServiceUnavailableException(reason)); },
      };
      const cancel = (): void => entry.stop('PDF request was cancelled');
      const timer = setTimeout(() => entry.stop(BUSY), budget.leftMs);
      signal?.addEventListener('abort', cancel, { once: true });
      this.waiting.push(entry);
    });
  }

  /** Hands the turn straight to the next in line, so a new print cannot slip in front. */
  private endTurn(): void {
    const next = this.waiting[0];
    if (next) next.start();
    else this.busy = false;
  }

  async onModuleDestroy(): Promise<void> {
    this.closed = true;
    for (const entry of [...this.waiting]) entry.stop('PDF renderer is shutting down');
    await this.activeBrowser?.close().catch(() => undefined);
  }

  private async withTimeout<T>(promise: Promise<T>, message: string): Promise<T> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new InternalServerErrorException(message)), RENDER_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }
}
