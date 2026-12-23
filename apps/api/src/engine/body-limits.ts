import type { NestExpressApplication } from '@nestjs/platform-express';
import type { NextFunction, Request, Response } from 'express';

/** Default JSON body limit for every route. */
export const DEFAULT_JSON_LIMIT = '100kb';
/** Import bodies may carry up to 10 MiB of cells plus JSON overhead. */
export const IMPORT_JSON_LIMIT_BYTES = 12 * 1024 * 1024;
/** A finished job carries at most two pictures; the phone shrinks them before sending. */
export const FIELD_PROOF_JSON_LIMIT_BYTES = 6 * 1024 * 1024;

const IMPORT_ROUTE = /^\/api\/model\/[a-z][a-z0-9_.]{0,119}\/import$/;
const FIELD_PROOF_ROUTE = /^\/api\/field\/jobs\/[1-9][0-9]{0,9}\/(?:done|fail)$/;

function largeLimit(path: string): number | null {
  if (IMPORT_ROUTE.test(path)) return IMPORT_JSON_LIMIT_BYTES;
  return FIELD_PROOF_ROUTE.test(path) ? FIELD_PROOF_JSON_LIMIT_BYTES : null;
}

function fail(res: Response, status: number, message: string): void {
  res.status(status).json({ error: { type: 'bad_request', message } });
}

/**
 * Parses JSON for the few routes that need a larger cap (imports, proof pictures). It marks the request as parsed so the
 * global body parser (which keeps the small default limit) skips it.
 */
export function largeBodyParser(req: Request, res: Response, next: NextFunction): void {
  const limit = req.method === 'POST' ? largeLimit(req.path) : null;
  if (limit === null || !req.is('application/json')) return next();
  const declared = Number(req.headers['content-length'] ?? 0);
  if (declared > limit) return fail(res, 413, 'Request body is too large');
  const chunks: Buffer[] = [];
  let size = 0;
  let done = false;
  req.on('data', (chunk: Buffer) => {
    if (done) return;
    size += chunk.length;
    if (size > limit) {
      done = true;
      fail(res, 413, 'Request body is too large');
      req.resume();
      return;
    }
    chunks.push(chunk);
  });
  req.on('error', (error) => { if (!done) { done = true; next(error); } });
  req.on('end', () => {
    if (done) return;
    done = true;
    try {
      req.body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    } catch {
      return fail(res, 400, 'Invalid JSON body');
    }
    (req as Request & { _body?: boolean })._body = true;
    next();
  });
}

/** Body parsing setup; create the app with `{ bodyParser: false }` before calling this. */
export function configureBodyParsers(app: NestExpressApplication): void {
  app.use(largeBodyParser);
  app.useBodyParser('json', { limit: DEFAULT_JSON_LIMIT });
  app.useBodyParser('urlencoded', { limit: DEFAULT_JSON_LIMIT, extended: true });
}
