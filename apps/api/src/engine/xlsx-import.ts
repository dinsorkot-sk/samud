import { extname, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { ServiceUnavailableException } from '@nestjs/common';
import { ValidationError } from '@samud/engine';
import type { XlsxMatrix, XlsxReply } from './xlsx-import-worker';

const MAX_XLSX_BYTES = 5 * 1024 * 1024;
export const MAX_XLSX_BASE64_CHARS = Math.ceil(MAX_XLSX_BYTES / 3) * 4;
const MAX_ACTIVE_WORKERS = 2;
const TIMEOUT_MS = 8_000;
let activeWorkers = 0;

/** A bounded worker handles both archive validation and SheetJS parsing. No uploads are queued. */
export async function parseXlsx(base64: string): Promise<XlsxMatrix> {
  if (base64.length > MAX_XLSX_BASE64_CHARS) throw new ValidationError('XLSX exceeds 5 MiB');
  if (activeWorkers >= MAX_ACTIVE_WORKERS) throw new ServiceUnavailableException('Excel import is busy. Try again shortly.');
  activeWorkers++;
  let worker: Worker | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    // Nest's compiler emits the worker beside this module. Source-mode tests use Node's native TS support.
    const entry = join(__dirname, 'xlsx-import-worker' + extname(__filename));
    worker = new Worker(entry, {
      workerData: base64, execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
    });
    return await new Promise<XlsxMatrix>((resolve, reject) => {
      deadline = setTimeout(() => reject(new ValidationError('XLSX parsing exceeded the time limit')), TIMEOUT_MS);
      worker!.once('message', (reply: XlsxReply) => {
        if ('error' in reply) reject(new ValidationError(reply.error));
        else resolve(reply.result);
      });
      worker!.once('error', (error: NodeJS.ErrnoException) => reject(error.code === 'ERR_WORKER_OUT_OF_MEMORY'
        ? new ValidationError('XLSX parsing exceeded the memory limit')
        : new ServiceUnavailableException('Excel import worker could not start')));
      worker!.once('exit', () => reject(new ServiceUnavailableException('Excel import worker stopped')));
    });
  } finally {
    clearTimeout(deadline);
    try { await worker?.terminate(); }
    finally { activeWorkers--; }
  }
}
