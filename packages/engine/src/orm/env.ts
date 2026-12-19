import { AsyncLocalStorage } from 'node:async_hooks';
import { ConcurrencyError, ValidationError, type Context, type Env, type LockOptions, type Recordset, type Registry, type SqlDriver } from '../contracts/index.js';
import { hasBoundedPeriodLockWait } from '../policy/datelock.js';
import { RecordsetImpl } from './recordset.js';

/** Odoo convention: uid 1 is the superuser (__system__) and always runs in superuser mode. */
export const SUPERUSER_ID = 1;

/** Per-user security facts, loaded lazily once per env family (see security/access.ts). */
export interface SecurityHolder {
  promise?: Promise<unknown>;
}

/**
 * Record caches sharing one SQL driver handle (a pool or a single connection; inside a transaction
 * the same handle is the transaction). Following Odoo's per-cursor invalidation, a scoped
 * invalidation (a model, or model rows) caused by an ORM write through any env is applied to every
 * live cache of the driver, and applied again when the outermost ORM transaction ends, so envs on
 * other connections that re-read the old committed row meanwhile drop it once the write is visible.
 * Full clears (re-reading under fresh locks) stay local; a failed transaction clears the whole group.
 * Raw SQL writes are not tracked. Caches are weakly held so short-lived request envs stay collectable.
 */
type CacheGroup = Set<WeakRef<RecordCache>>;
const cacheGroups = new WeakMap<object, CacheGroup>();
const groupCleanup = new FinalizationRegistry<{ group: CacheGroup; ref: WeakRef<RecordCache> }>(
  ({ group, ref }) => { group.delete(ref); },
);
/** Scoped invalidations made inside an outermost transaction: group -> model -> ids (undefined = whole model). */
type Touched = Map<CacheGroup, Map<string, Set<number> | undefined>>;

function forEachLive(group: CacheGroup, fn: (cache: RecordCache) => void): void {
  for (const ref of group) {
    const cache = ref.deref();
    if (cache) fn(cache);
  }
}

/** Record cache: model -> id -> column values. */
export class RecordCache {
  private readonly data = new Map<string, Map<number, Record<string, unknown>>>();
  /** Small derived lookups (e.g. decimal precisions); dropped on every invalidation. */
  readonly memo = new Map<string, unknown>();
  private group: CacheGroup | undefined;

  /** Joins the invalidation group of `db` (idempotent; a cache belongs to at most one driver). */
  attach(db: object): void {
    if (this.group) return;
    let group = cacheGroups.get(db);
    if (!group) cacheGroups.set(db, (group = new Set()));
    const ref = new WeakRef(this);
    group.add(ref);
    groupCleanup.register(this, { group, ref });
    this.group = group;
  }

  get(model: string, id: number): Record<string, unknown> | undefined {
    return this.data.get(model)?.get(id);
  }

  set(model: string, id: number, values: Record<string, unknown>): void {
    let m = this.data.get(model);
    if (!m) this.data.set(model, (m = new Map()));
    m.set(id, { ...m.get(id), ...values });
  }

  /**
   * Without a model: clears this cache only (e.g. to re-read under fresh locks). With a model (and
   * ids): drops those rows from every cache on the same driver, now and again at the end of the
   * outermost ORM transaction.
   */
  invalidate(model?: string, ids?: readonly number[]): void {
    if (!model || !this.group) return this.invalidateLocal(model, ids);
    forEachLive(this.group, (cache) => cache.invalidateLocal(model, ids));
    const touched = txStorage.getStore()?.root.touched;
    if (!touched) return;
    let models = touched.get(this.group);
    if (!models) touched.set(this.group, (models = new Map()));
    if (!ids || (models.has(model) && !models.get(model))) return void models.set(model, undefined);
    let set = models.get(model);
    if (!set) models.set(model, (set = new Set()));
    for (const id of ids) set.add(id);
  }

  /** Clears every cache on the same driver (after a rollback). */
  invalidateGroup(): void {
    if (!this.group) return this.invalidateLocal();
    forEachLive(this.group, (cache) => cache.invalidateLocal());
  }

  /** @internal */
  invalidateLocal(model?: string, ids?: readonly number[]): void {
    this.memo.clear();
    if (!model) return this.data.clear();
    if (!ids) return void this.data.delete(model);
    const m = this.data.get(model);
    for (const id of ids) m?.delete(id);
  }
}

function flushTouched(touched: Touched): void {
  for (const [group, models] of touched) {
    forEachLive(group, (cache) => {
      for (const [model, ids] of models) cache.invalidateLocal(model, ids && [...ids]);
    });
  }
}

export interface EnvInit {
  tenant: string;
  uid: number;
  companyIds?: number[];
  pinnedSequenceCompanyId?: number | null | undefined;
  context?: Context;
  su?: boolean;
  registry: Registry;
  db: SqlDriver;
  cache?: RecordCache;
  security?: SecurityHolder;
  automationStack?: readonly string[];
  /** Models a run_as 'system' automation may read and write past the user's ACL (never sudo). */
  elevatedModels?: ReadonlySet<string> | undefined;
  actionState?: object;
  forbidCompanyValues?: boolean;
}

/**
 * Record lifecycle hooks (installed by the automation service). They run inside the ORM
 * transaction with the caller's env; a rejection rolls the operation back.
 */
export interface RecordHooks {
  afterCreate(env: EnvImpl, model: string, ids: readonly number[]): Promise<void>;
  beforeWrite(env: EnvImpl, model: string, ids: readonly number[], vals: Record<string, unknown>): Promise<unknown>;
  afterWrite(env: EnvImpl, model: string, ids: readonly number[], vals: Record<string, unknown>, state: unknown): Promise<void>;
  beforeUnlink(env: EnvImpl, model: string, ids: readonly number[]): Promise<void>;
}

let installedHooks: RecordHooks | undefined;
export function setRecordHooks(hooks: RecordHooks | undefined): void { installedHooks = hooks; }
export function recordHooks(): RecordHooks | undefined { return installedHooks; }

/**
 * Record guards (ADR 0004): one installer, not chained. They run first inside the ORM create / write /
 * unlink transaction (before {@link RecordHooks}), also for the superuser, and a rejection rolls the
 * operation back. `vals` of beforeCreate is the caller's raw values, `effective` the same record after
 * defaults were applied.
 */
export interface RecordGuards {
  beforeCreate(env: EnvImpl, model: string, vals: readonly Record<string, unknown>[], effective?: readonly Record<string, unknown>[]): Promise<void>;
  beforeWrite(env: EnvImpl, model: string, ids: readonly number[], vals: Record<string, unknown>): Promise<void>;
  beforeUnlink(env: EnvImpl, model: string, ids: readonly number[]): Promise<void>;
  /** Fields copy() must not copy (the policy supplies them again through defaults). */
  copyExcluded?(env: EnvImpl, model: string): Promise<ReadonlySet<string> | undefined>;
}

let installedGuards: RecordGuards | undefined;
export function setRecordGuards(guards: RecordGuards | undefined): void { installedGuards = guards; }
export function recordGuards(): RecordGuards | undefined { return installedGuards; }

/**
 * ORM transaction frames (async-context scoped): process-level caches that mirror uncommitted
 * configuration (the policy index) register a callback on the OUTERMOST frame, which runs when that
 * transaction ends (commit or rollback), and only then. Other transactions' ends never trigger it.
 */
interface TxFrame { readonly root: TxFrame; readonly onEnd: Array<() => void>; readonly touched?: Touched }
const txStorage = new AsyncLocalStorage<TxFrame>();
function newRootFrame(): TxFrame {
  const frame = { onEnd: [] as Array<() => void>, touched: new Map() } as { root?: TxFrame; onEnd: Array<() => void>; touched: Touched };
  frame.root = frame as TxFrame;
  return frame as TxFrame;
}
const previewStorage = new AsyncLocalStorage<true>();
/**
 * Runs `fn` as a preview: the caller rolls its transaction back afterwards, so services with effects outside the
 * transaction (gap-allowing PostgreSQL sequences) must not draw for it — see `inPreview`.
 */
export function runPreview<T>(fn: () => Promise<T>): Promise<T> { return previewStorage.run(true, fn); }
/** True inside `runPreview` (its writes are always rolled back). */
export function inPreview(): boolean { return previewStorage.getStore() === true; }
/** Identity of the outermost ORM transaction of the current async context (undefined outside any). */
export function currentTransactionRoot(): object | undefined { return txStorage.getStore()?.root; }
/** Runs `cb` once when the outermost ORM transaction of this async context has ended; false when there is none. */
export function afterOutermostTransaction(cb: () => void): boolean {
  const frame = txStorage.getStore();
  if (!frame) return false;
  frame.root.onEnd.push(cb);
  return true;
}

/**
 * Stored default values (ir.default-like) for a model, already resolved by scope precedence.
 * Consulted after context `default_*` keys and before field defaults. Installed by the config service.
 */
export type DefaultsProvider = (env: EnvImpl, model: string) => Promise<ReadonlyMap<string, unknown> | undefined>;
let installedDefaults: DefaultsProvider | undefined;
export function setDefaultsProvider(provider: DefaultsProvider | undefined): void { installedDefaults = provider; }
export function defaultsProvider(): DefaultsProvider | undefined { return installedDefaults; }

/**
 * Execution environment. Envs are meant to be short-lived (one per request/job). ORM writes through
 * any env on the same driver handle invalidate the written rows (and, for deletes, the models their
 * cascades may touch) in every such env's cache; raw SQL writes are not visible to a populated cache.
 */
export class EnvImpl implements Env {
  readonly tenant: string;
  readonly uid: number;
  readonly companyIds: number[];
  /** Default company for numbering during a keyed action, independent of the permission cache. */
  readonly pinnedSequenceCompanyId: number | null | undefined;
  readonly context: Context;
  readonly su: boolean;
  readonly registry: Registry;
  readonly db: SqlDriver;
  readonly cache: RecordCache;
  readonly security: SecurityHolder;
  /** Automation rules currently executing in this call chain (not caller-controllable context). */
  readonly automationStack: readonly string[];
  /** Models readable and writable past the ACL for this run only (set by an elevated automation). */
  readonly elevatedModels: ReadonlySet<string> | undefined;
  /** Shared server-action run state (row budget) for a whole action/automation cascade. */
  readonly actionState: object | undefined;
  readonly forbidCompanyValues: boolean;

  constructor(init: EnvInit) {
    this.tenant = init.tenant;
    this.uid = init.uid;
    const companyIds = [...(init.companyIds ?? [])];
    if (companyIds.some(id => !Number.isSafeInteger(id) || id < 1 || id > 2_147_483_647)) {
      throw new ValidationError('Company selections must contain positive integer ids');
    }
    this.companyIds = companyIds;
    this.pinnedSequenceCompanyId = init.pinnedSequenceCompanyId;
    Object.freeze(this.companyIds);
    this.context = Object.freeze({ ...init.context });
    this.su = init.su ?? init.uid === SUPERUSER_ID;
    this.registry = init.registry;
    this.db = init.db;
    this.cache = init.cache ?? new RecordCache();
    this.cache.attach(init.db);
    this.security = init.security ?? {};
    this.automationStack = Object.freeze([...(init.automationStack ?? [])]);
    this.elevatedModels = init.elevatedModels?.size ? new Set(init.elevatedModels) : undefined;
    this.actionState = init.actionState;
    this.forbidCompanyValues = init.forbidCompanyValues ?? false;
  }

  private derive(patch: Partial<EnvInit>): EnvImpl {
    return new EnvImpl({
      tenant: this.tenant, uid: this.uid, companyIds: this.companyIds, context: this.context,
      pinnedSequenceCompanyId: this.pinnedSequenceCompanyId,
      su: this.su, registry: this.registry, db: this.db, cache: this.cache, security: this.security,
      automationStack: this.automationStack, elevatedModels: this.elevatedModels, actionState: this.actionState,
      forbidCompanyValues: this.forbidCompanyValues, ...patch,
    });
  }

  model(name: string): Recordset {
    this.registry.get(name); // throws on unknown model
    return new RecordsetImpl(this, name, []);
  }

  sudo(): Env {
    return this.derive({ su: true });
  }

  /** Freeze the default numbering company without narrowing the companies this caller may act for. */
  withPinnedSequenceCompany(companyId: number | null): EnvImpl {
    return this.derive({ pinnedSequenceCompanyId: companyId });
  }

  /** Env marked as running automation rule `key` (used to stop self-triggering). */
  withAutomation(key: string): EnvImpl {
    // automations never inherit sudo from the triggering operation; only uid 1 stays superuser
    return this.derive({ automationStack: [...this.automationStack, key], su: this.uid === SUPERUSER_ID });
  }

  /**
   * Env whose ACL is lifted for exactly these models (undefined or empty clears it). Record rules and
   * company checks still apply because `su` stays false. Used by automation.ts only.
   */
  withElevatedModels(models: ReadonlySet<string> | undefined): EnvImpl {
    return this.derive({ elevatedModels: models });
  }

  /** Env carrying a server-action run state shared by nested actions and the automations they trigger. */
  withActionState(state: object): EnvImpl {
    return this.derive({ actionState: state });
  }

  /** Tenant-wide stored computations and constraints may only see company-independent data. */
  withoutCompanyValues(): EnvImpl {
    return this.derive({ forbidCompanyValues: true });
  }

  lock(model: string, ids: number | number[], opts?: LockOptions): Promise<number[]> {
    return this.model(model).browse(ids).lock(opts);
  }

  /** Env with exactly this context (no merge), e.g. to drop a one-shot key. */
  withExactContext(context: Context): EnvImpl {
    return this.derive({ context });
  }

  withContext(patch: Partial<Context>): Env {
    return this.derive({ context: { ...this.context, ...patch } });
  }

  /**
   * Shares this env's cache. On failure the whole cache is dropped, since values loaded or
   * written inside the rolled-back (sub)transaction may no longer match the database.
   */
  async transaction<T>(fn: (env: Env) => Promise<T>): Promise<T> {
    const parent = txStorage.getStore();
    const frame: TxFrame = parent ? { root: parent.root, onEnd: [] } : newRootFrame();
    try {
      return await txStorage.run(frame, async () => {
        try {
          return await this.db.transaction(() => fn(this));
        } catch (err) {
          if (hasBoundedPeriodLockWait() && (err as { code?: string } | null)?.code === '55P03') {
            throw new ConcurrencyError('Concurrent period lock conflict; try again', { cause: err });
          }
          throw err;
        }
      });
    } catch (err) {
      this.cache.invalidateGroup();
      throw err;
    } finally {
      if (frame.root === frame) {
        if (frame.touched) flushTouched(frame.touched);
        for (const cb of frame.onEnd) cb();
      }
    }
  }
}
