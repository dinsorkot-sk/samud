import { AsyncLocalStorage } from 'node:async_hooks';
import { ConcurrencyError, ValidationError, type Env, type SqlDriver } from '../contracts/index.js';
import { afterOutermostTransaction, inPreview, type EnvImpl } from '../orm/env.js';

/** Days a run stays in the history. */
export const AUTOMATION_HISTORY_DAYS = 90;
const MAX_LOGGED_IDS = 50;
const MAX_ERROR = 1000;

const systemRuleChange = new AsyncLocalStorage<true>();

/**
 * Lets `fn` change or delete system rules (rules that belong to a starter pack). Only for code paths that own them:
 * applying a pack, or a change an administrator confirmed explicitly. It cannot be set from a request.
 */
export function allowSystemRuleChange<T>(fn: () => Promise<T>): Promise<T> { return systemRuleChange.run(true, fn); }

const REFUSED = 'กฎนี้เป็นกฎของระบบ ปิด แก้ หรือลบจากหน้านี้ไม่ได้ ถ้าจำเป็นต้องปิด ให้ปิดที่หน้าระบบอัตโนมัติ แท็บกฎของระบบ'
  + ' / This is a system rule. It cannot be switched off, changed or deleted here. Use the System rules tab on the Automation page';

async function hasSystemColumn(driver: SqlDriver): Promise<boolean> {
  const [row] = await driver.query<{ ok: boolean }>({
    text: `SELECT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('nx_automation') AND attname = 'system' AND NOT attisdropped) AS ok`, params: [],
  });
  return row?.ok === true;
}

/** Hook on `ir.automation`: system rules keep working unless the change is allowed (see `allowSystemRuleChange`). */
export async function guardSystemRules(env: EnvImpl, ids: readonly number[], vals?: Record<string, unknown>): Promise<void> {
  if (env.su || systemRuleChange.getStore() || !ids.length) return;
  if (vals && Object.entries(vals).every(([field, value]) => field === 'name' || (field === 'active' && value === true))) return;
  if (!(await hasSystemColumn(env.db))) return;
  const [row] = await env.db.query<{ n: number }>({
    text: `SELECT count(*)::int AS n FROM ir_automation r JOIN nx_automation a ON a.key = r.key WHERE r.id = ANY($1) AND a.system`, params: [[...ids]],
  });
  if (row && row.n > 0) throw new ValidationError(REFUSED);
}

// ---------- run history ----------

export interface AutomationRun { rule: string; model: string | null; ids: readonly number[]; system: boolean }

const pending = new Set<Promise<void>>();
/** Errors already recorded for the rule that raised them; the rules around it only pass them on. */
const recorded = new WeakSet<object>();
const RETRYABLE = new Set(['40001', '40P01', '55P03']);

/** A lost race, not a fault of the rule or the record: the same work succeeds later. */
export function isRetryable(error: unknown): boolean {
  return error instanceof ConcurrencyError || RETRYABLE.has(String((error as { code?: unknown } | null)?.code));
}

/** Waits for failures that are still being written (tests, and readers that must see their own failure). */
export async function flushAutomationHistory(): Promise<void> { await Promise.all([...pending]); }

export async function recordAutomationSuccess(env: EnvImpl, run: AutomationRun): Promise<void> {
  if (inPreview()) return;
  await env.db.query({
    text: `INSERT INTO nx_automation_run(rule, model, record_ids, record_count, ok, uid, system) VALUES ($1,$2,$3::jsonb,$4,true,$5,$6)`,
    params: [run.rule, run.model, JSON.stringify(run.ids.slice(0, MAX_LOGGED_IDS)), run.ids.length, env.uid, run.system],
  });
}

/**
 * A failing rule rolls its transaction back, so the failure is written after the outermost transaction ended.
 * Best effort: it never changes the error the user sees.
 */
export function recordAutomationFailure(env: EnvImpl, run: AutomationRun, error: unknown): void {
  if (inPreview()) return;
  if (typeof error === 'object' && error !== null) {
    if (recorded.has(error)) return;
    recorded.add(error);
  }
  if (isRetryable(error)) return;
  const message = (error instanceof Error && error.message ? error.message : 'Automation failed').slice(0, MAX_ERROR);
  const { db: driver, uid } = env;
  const write = (): void => {
    if ((driver as SqlDriver & { inTransaction?: boolean }).inTransaction) return;
    const job = writeFailure(driver, uid, run, message).catch(() => undefined).finally(() => { pending.delete(job); });
    pending.add(job);
  };
  if (!afterOutermostTransaction(write)) write();
}

async function writeFailure(driver: SqlDriver, uid: number, run: AutomationRun, message: string): Promise<void> {
  const ids = JSON.stringify(run.ids.slice(0, MAX_LOGGED_IDS));
  // someone pressing the same button again must not fill the history
  const repeated = await driver.query({
    text: `UPDATE nx_automation_run SET times = times + 1, created_at = now(), uid = $4 WHERE id = (
        SELECT id FROM nx_automation_run WHERE rule = $1 AND created_at > now() - interval '1 day' ORDER BY created_at DESC, id DESC LIMIT 1)
      AND NOT ok AND error = $2 AND record_ids = $3::jsonb RETURNING id`,
    params: [run.rule, message, ids, uid],
  });
  if (repeated.length) return;
  await driver.query({
    text: `INSERT INTO nx_automation_run(rule, model, record_ids, record_count, ok, error, uid, system) VALUES ($1,$2,$3::jsonb,$4,false,$5,$6,$7)`,
    params: [run.rule, run.model, ids, run.ids.length, message, uid, run.system],
  });
}

/** Deletes old history (scheduler, once a day). */
export async function purgeAutomationHistory(env: Env): Promise<void> {
  const { db } = env as EnvImpl;
  const [table] = await db.query<{ ok: boolean }>({ text: `SELECT to_regclass('nx_automation_run') IS NOT NULL AS ok`, params: [] });
  if (!table?.ok) return;
  await db.query({ text: `DELETE FROM nx_automation_run WHERE created_at < now() - ($1::int * interval '1 day')`, params: [AUTOMATION_HISTORY_DAYS] });
}
