import { BadRequestException, Logger, RequestTimeoutException } from '@nestjs/common';
import { AccessError, ButtonService, EngineError, getAction, UserError, userSecurity, ValidationError, type Env, type EnvImpl, type PdfRenderer } from '@samud/engine';
import { buttonCompanyContextSchema } from '@samud/shared';
import { z } from 'zod';

/**
 * Every probe is a rolled-back run of the real button, so a call is bounded three ways: at most this many records,
 * at most this many buttons, and at most `MAX_PROBES` records x buttons in all (a button whose guard fails stops at
 * the guard and costs little, but the guard is only known by running it), within `PROBE_TIMEOUT_MS` of wall time.
 */
export const MAX_BUTTON_PROBE_IDS = 20;
export const MAX_PROBES = 100;
export const PROBE_TIMEOUT_MS = 15_000;
const MAX_BUTTONS = 50;

export const uiButtonsRequest = z.strictObject({
  ids: z.array(z.number().int().positive().max(2_147_483_647)).max(MAX_BUTTON_PROBE_IDS).optional(),
  /**
   * false: only the caller's rights and the button's guard are checked, the action itself is not run. For lists, where a
   * rolled-back run of every button on every record is too slow; a rule inside the action then shows on the press.
   */
  dryRun: z.boolean().optional(),
  context: buttonCompanyContextSchema,
});

export interface MeResponse {
  uid: number;
  name: string;
  groups: string[];
  companyId: number | null;
  companyIds: number[];
  /** Tenant (workspace) of the session. */
  tenant: string;
  /** Window action to open after signing in (from the user's groups), or null for the default home */
  homeAction: string | null;
  /** language of the active company (its partner), e.g. th_TH: the screen's default until the user picks one */
  companyLang: string | null;
}

/**
 * Who the caller is, for the screen to label itself and hide what it cannot offer. Display help only:
 * every right is enforced by the engine again on each call. Carries no password hash, key or token.
 */
export async function authMe(env: Env): Promise<MeResponse> {
  if (env.su) return { uid: env.uid, name: 'Superuser', groups: [], companyId: null, companyIds: [], tenant: env.tenant, homeAction: null, companyLang: null };
  const security = await userSecurity(env as EnvImpl);
  const [user] = await env.sudo().withContext({ activeTest: false }).model('res.users').browse([env.uid]).read(['name', 'group_ids']);
  return {
    uid: env.uid,
    name: typeof user?.name === 'string' ? user.name : '',
    groups: [...security.groups].sort(),
    companyId: security.companyId,
    // Companies this user may select in request context.
    companyIds: [...security.allowedCompanyIds].sort((a, b) => a - b),
    tenant: env.tenant,
    homeAction: await homeActionOf(env, user?.group_ids, security.groups),
    companyLang: await companyLangOf(env, security.companyId),
  };
}

/**
 * The home screen of a user: a group the user is directly in wins over one reached through `implied_ids` (a manager
 * implies the prep team, but lands on the manager's home); ties go to the oldest group. Only an action the user may open
 * is returned, so a stale setting falls back to the default home.
 */
async function companyLangOf(env: Env, companyId: number | null): Promise<string | null> {
  if (!companyId) return null;
  const [company] = await env.sudo().model('res.company').browse([companyId]).read(['partner_id']);
  const partnerId = Array.isArray(company?.partner_id) ? Number(company.partner_id[0]) : Number(company?.partner_id ?? 0);
  if (!partnerId) return null;
  const [partner] = await env.sudo().model('res.partner').browse([partnerId]).read(['lang']);
  return typeof partner?.lang === 'string' && partner.lang ? partner.lang : null;
}

async function homeActionOf(env: Env, direct: unknown, all: ReadonlySet<string>): Promise<string | null> {
  const directIds = new Set(Array.isArray(direct) ? direct.map((g) => (Array.isArray(g) ? Number(g[0]) : Number(g))) : []);
  const rows = await env.sudo().model('res.groups').search([['code', 'in', [...all]], ['home_action', '!=', false]], { order: 'id' })
    .then((g) => g.read(['id', 'home_action']));
  const ranked = [...rows].sort((a, b) => Number(directIds.has(Number(b.id))) - Number(directIds.has(Number(a.id))));
  for (const row of ranked) {
    const xmlId = String(row.home_action);
    try {
      await getAction(env, xmlId);
      return xmlId;
    } catch {
      // not readable / not found: try the next one
    }
  }
  return null;
}

export interface ButtonState {
  /** the button would run now: its guard holds and the caller may run it (checked by a run that is rolled back, or by rights and guard only when `dryRun` is false) */
  enabled: boolean;
  /** why it would not: the guard, a missing right, a business rule of the action itself, or an unexpected failure */
  reason?: 'guard' | 'access' | 'blocked' | 'error';
  message?: string;
}
export interface ButtonInfo {
  name: string | null;
  action: string | null;
  method: string | null;
  guard: string | null;
  /** presentation: primary / secondary / warning / danger */
  kind: string;
  /** question to ask before running; null when none */
  confirm: string | null;
  /** per requested record id; absent when no ids were given */
  records?: Record<number, ButtonState>;
}
export interface UiButtonsOptions {
  maxProbes?: number;
  timeoutMs?: number;
  /** run the action and roll it back (default); false checks rights and guard only */
  dryRun?: boolean;
}

const logger = new Logger('UiButtons');
class RolledBack extends Error {}
/** A probe throws its result away: looking at a form must not start a browser or take a place in the print queue. */
const PROBE_PDF: PdfRenderer = { render: async () => new TextEncoder().encode('%PDF-1.7\n%%EOF\n') };
const GUARD_MESSAGE = /^This operation is not allowed for record/;

/**
 * Runs the button for one record inside a transaction that is always rolled back, and says what happened.
 * The same code path, rights, guard and rules as a real press, so the answer cannot drift from the truth;
 * nothing is kept. Known limit: a document number drawn from a `standard` (database) sequence is not given back
 * by the rollback, so buttons that number documents must use `no_gap` sequences (the pack's all do).
 */
async function probe(env: Env, model: string, id: number, call: { action?: string; method?: string }, dryRun: boolean): Promise<ButtonState> {
  try {
    if (!dryRun) {
      await new ButtonService(env).check(model, [id], call);
      return { enabled: true };
    }
    await env.transaction(async () => {
      await new ButtonService(env, { pdfRenderer: PROBE_PDF }).execute(model, [id], call.action !== undefined ? { action: call.action } : { method: call.method!, args: [] });
      throw new RolledBack();
    });
    return { enabled: true };
  } catch (err) {
    if (err instanceof RolledBack) return { enabled: true };
    if (err instanceof AccessError) return { enabled: false, reason: 'access', message: err.message };
    if (err instanceof UserError && GUARD_MESSAGE.test(err.message)) return { enabled: false, reason: 'guard', message: err.message };
    if (err instanceof EngineError || err instanceof ValidationError) return { enabled: false, reason: 'blocked', message: err.message };
    // an unexpected failure (a database error, say) rolled the probe back like any other; it must not turn the
    // whole answer into a 500, and its detail stays in the server log, not in the response
    logger.error(`probe of ${model}#${id} failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    return { enabled: false, reason: 'error', message: 'The button could not be checked' };
  }
}

/**
 * The buttons (ir.button) of a model with their guards and, for the given records, whether each can be pressed
 * now by this caller. Needs read access to the model; a record the caller cannot read refuses the whole call
 * (the same answer as a missing one), so nothing about it leaks.
 */
export async function uiButtons(
  env: Env, model: string, ids: readonly number[] | undefined, options: UiButtonsOptions = {},
): Promise<{ model: string; buttons: ButtonInfo[] }> {
  const maxProbes = options.maxProbes ?? MAX_PROBES;
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  const records = env.model(model);
  await records.checkAccess('read');
  const unique = ids ? [...new Set(ids)] : undefined;
  // button definitions are configuration, readable by every user who may read the model
  const rows = await env.sudo().model('ir.button').search([['model_name', '=', model]], { order: 'id', limit: MAX_BUTTONS })
    .then((r) => r.read(['name', 'action', 'method', 'guard', 'kind', 'confirm']));
  if (unique?.length && unique.length * rows.length > maxProbes) {
    throw new BadRequestException(
      `ขอตรวจ ${unique.length} เรคคอร์ด x ${rows.length} ปุ่ม = ${unique.length * rows.length} ครั้ง เกินที่อนุญาต ${maxProbes} ครั้งต่อคำขอ: เลือกเรคคอร์ดให้น้อยลง / ` +
      `${unique.length} records x ${rows.length} buttons = ${unique.length * rows.length} checks exceeds the limit of ${maxProbes} per request`,
    );
  }
  if (unique?.length) {
    const visible = await records.browse(unique).read(['id']);
    if (visible.length !== unique.length) throw new AccessError('Record is unavailable');
  }
  const deadline = Date.now() + timeoutMs;
  const buttons: ButtonInfo[] = [];
  for (const row of rows) {
    const info: ButtonInfo = {
      name: typeof row.name === 'string' && row.name ? row.name : null,
      action: typeof row.action === 'string' && row.action ? row.action : null,
      method: typeof row.method === 'string' && row.method ? row.method : null,
      guard: typeof row.guard === 'string' && row.guard ? row.guard : null,
      kind: typeof row.kind === 'string' && row.kind ? row.kind : 'secondary',
      confirm: typeof row.confirm === 'string' && row.confirm.trim() ? row.confirm.trim() : null,
    };
    if (unique?.length) {
      const states: Record<number, ButtonState> = {};
      for (const id of unique) {
        if (Date.now() >= deadline) {
          throw new RequestTimeoutException(`ตรวจปุ่มใช้เวลาเกิน ${Math.round(timeoutMs / 1000)} วินาที ลองเลือกเรคคอร์ดให้น้อยลง / Checking the buttons took longer than ${Math.round(timeoutMs / 1000)} s; ask for fewer records`);
        }
        states[id] = await probe(env, model, id, info.action !== null ? { action: info.action } : { method: info.method! }, options.dryRun !== false);
      }
      info.records = states;
    }
    buttons.push(info);
  }
  return { model, buttons };
}
