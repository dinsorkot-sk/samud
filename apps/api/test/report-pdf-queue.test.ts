import 'reflect-metadata';
import { EventEmitter } from 'node:events';
import type { PdfLayout } from '@samud/engine';
import { chromium } from 'playwright';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReportPdfService } from '../src/engine/report-pdf.service';

const layout: PdfLayout = { size: 'A4', landscape: false, marginsMm: { top: 10, right: 10, bottom: 10, left: 10 } };
const tick = () => vi.advanceTimersByTimeAsync(0);

/** A browser whose PDFs finish only when the test says so. */
let jobs: { name: string; finish: () => void; fail: () => void }[];
let open: number;
let mostOpen: number;
let close: () => Promise<void>;

beforeEach(() => {
  vi.useFakeTimers();
  jobs = [];
  open = 0;
  mostOpen = 0;
  close = async () => { open--; };
  vi.spyOn(chromium, 'launch').mockImplementation((async () => {
    mostOpen = Math.max(mostOpen, ++open);
    let name = '';
    return {
      newContext: async () => ({
        route: async () => undefined,
        newPage: async () => ({
          setDefaultTimeout: () => undefined,
          setContent: async (html: string) => { name = /<body>(.*)<\/body>/.exec(html)![1]!; },
          pdf: () => new Promise((resolve, reject) => jobs.push({
            name, finish: () => resolve(Buffer.from(`%PDF-${name}`)), fail: () => reject(new Error('crash')),
          })),
        }),
      }),
      close: () => close(),
    };
  }) as never);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('PDF print queue', () => {
  it('prints one at a time, in the order asked, each caller getting its own document', async () => {
    const service = new ReportPdfService();
    const results = ['a', 'b', 'c'].map((name) => service.render(name, layout));
    for (let i = 0; i < 3; i++) {
      await tick();
      expect(jobs).toHaveLength(i + 1);
      jobs[i]!.finish();
    }
    expect((await Promise.all(results)).map((pdf) => Buffer.from(pdf).toString())).toEqual(['%PDF-a', '%PDF-b', '%PDF-c']);
    expect(mostOpen).toBe(1);
  });

  it('goes on after a failed print and after a browser that never closes', async () => {
    const service = new ReportPdfService();
    const first = expect(service.render('a', layout)).rejects.toMatchObject({ status: 500, message: 'PDF renderer is unavailable' });
    const second = service.render('b', layout);
    await tick();
    close = () => new Promise(() => undefined);
    jobs[0]!.fail();
    await vi.advanceTimersByTimeAsync(15_000);
    await first;
    close = async () => undefined;
    jobs[1]!.finish();
    expect(Buffer.from(await second).toString()).toBe('%PDF-b');
  });

  it('gives up after 30 seconds, or 5 inside a transaction, and skips those who gave up', async () => {
    const service = new ReportPdfService();
    // the running print itself is cut off after 15 seconds, so keep the turn taken by a chain of slow ones
    const running = [1, 2, 3].map((n) => service.render(`slow${n}`, layout).catch(() => undefined));
    const late = expect(service.render('late', layout)).rejects.toThrow('PDF renderer is busy');
    const button = vi.fn();
    void service.forTransaction().render('button', layout).catch(button);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(button).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(button).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(25_000);
    await late;
    await vi.advanceTimersByTimeAsync(15_000);
    await Promise.all(running);
    expect(jobs.map((job) => job.name)).not.toContain('late');
    expect(jobs.map((job) => job.name)).not.toContain('button');
    const next = service.render('next', layout);
    await tick();
    jobs.at(-1)!.finish();
    expect(Buffer.from(await next).toString()).toBe('%PDF-next');
  });

  it('shares the 5 seconds between all PDFs of one transaction', async () => {
    const service = new ReportPdfService();
    const button = service.forTransaction();
    const other = service.render('other', layout);
    const one = button.render('one', layout);
    await vi.advanceTimersByTimeAsync(3_000);
    jobs[0]!.finish();
    await other;
    const another = service.render('another', layout);
    await tick();
    jobs[1]!.finish();
    await one;
    const two = vi.fn();
    void button.render('two', layout).catch(two);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(two).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(two).toHaveBeenCalledOnce();
    jobs[2]!.finish();
    await another;
  });

  it('refuses at once when 20 are already waiting', async () => {
    const service = new ReportPdfService();
    const all = Array.from({ length: 21 }, (_, i) => service.render(`${i}`, layout).catch(() => undefined));
    await expect(service.render('too many', layout)).rejects.toMatchObject({ status: 503 });
    await tick();
    await service.onModuleDestroy();
    jobs[0]!.finish();
    await Promise.all(all);
  });

  it('drops a waiting print when its caller goes away', async () => {
    const service = new ReportPdfService();
    const first = service.render('a', layout);
    const response = Object.assign(new EventEmitter(), { closed: false });
    const gone = expect(service.forResponse(response).render('gone', layout)).rejects.toThrow('cancelled');
    const last = service.render('c', layout);
    response.emit('close');
    await gone;
    await expect(service.forResponse({ closed: true, once: () => undefined }).render('x', layout)).rejects.toThrow('cancelled');
    await tick();
    jobs[0]!.finish();
    await first;
    await tick();
    jobs[1]!.finish();
    await last;
    expect(jobs.map((job) => job.name)).toEqual(['a', 'c']);
  });

  it('turns everyone away on shutdown', async () => {
    const service = new ReportPdfService();
    const first = service.render('a', layout);
    const waiting = expect(service.render('b', layout)).rejects.toThrow('shutting down');
    await tick();
    await service.onModuleDestroy();
    await waiting;
    await expect(service.render('c', layout)).rejects.toThrow('shutting down');
    jobs[0]!.finish();
    await first;
  });
});
