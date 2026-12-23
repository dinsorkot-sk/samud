import {
  AccessError, ConcurrencyError, EngineError, MissingRecordError, ValidationError,
  type AccessOperation, type LockOptions, type SearchLockedOptions, type WriteOptions, type Domain, type GroupAggregate, type Recordset, type ResolvedModel, type SearchOptions, type X2ManyCommand,
} from '../contracts/index.js';
import { compileDomain, compileOrder } from '../domain/compile.js';
import { evaluateComputedRule, expandComputedDomain, isComputedRuleValue } from '../domain/expand-computed.js';
import { affected, cascadeAffected, computeValues, isComputed, isStoredComputed, mergeTodo, recompute, type Todo } from './compute.js';
import { defaultsProvider, recordGuards, recordHooks, type EnvImpl } from './env.js';
import { roundMonetary } from './decimal.js';
import { columnType } from '../schema/sync.js';
import { isColumn, translationLanguage, type ResolvedField } from './registry.js';
import { assertRecordRuleCount, checkModelAccess, checkRecordRules, combine, hiddenFields, isElevatedModel, readRuleResolver, ruleDomain, userSecurity } from '../security/access.js';
import { assertAdminRemains, beginAdminStateChange } from '../security/last-admin.js';
import { assertGroupsUnreferenced } from '../security/group-refs.js';
import { extractDependencies, type ExprValue } from '../expr/index.js';
import { expressionRecord } from './compute.js';
import { SideEffectRefusedError, evaluateEnvExpression, fieldDigits, roundNamedPrecision } from './expr-helpers.js';
import { recNameField } from './rec-name.js';
import { activeFieldOf } from './active-field.js';
import { companyColumns, companyDomainColumns, companyForValues, writeCompanyValues } from './company-values.js';
import {
  capturePeriodCompanyWrite, checkCreatedPeriodRules, checkPeriodDeleteEffects, checkPeriodDependents, checkPeriodRelationWrite, checkRecordBeforeWrite,
  beginPeriodMutationWait, preparePeriodRowLock, preparePeriodWrite,
} from '../policy/guards.js';

const MAGIC = new Set(['id', 'create_date', 'write_date', 'create_uid', 'write_uid']);
const MAX_ONCHANGE_ROUNDS = 10;
const MAX_ONCHANGE_RELATION_PATHS = 64;
const MAX_ONCHANGE_RELATION_DEPTH = 16;
const MAX_ONCHANGE_RELATION_ROWS = 1000;

type Vals = Record<string, unknown>;
type OnchangePathTree = Map<string, OnchangePathTree>;
interface OnchangeDraftEntry {
  id: number | null;
  values: Vals;
}

export class RecordsetImpl implements Recordset {
  constructor(
    readonly env: EnvImpl,
    readonly model: string,
    readonly ids: readonly number[],
  ) {}

  private get meta(): ResolvedModel {
    return this.env.registry.get(this.model);
  }

  private get table(): string {
    const t = this.meta.table;
    if (!t) throw new EngineError(`Model '${this.model}' is abstract`);
    return t;
  }

  private field(name: string): ResolvedField {
    const f = this.meta.fields.get(name) ?? this.meta.companyDependentFields?.get(name);
    if (!f) throw new EngineError(`Unknown field '${this.model}.${name}'`);
    return f as ResolvedField;
  }

  private columns(): ResolvedField[] {
    return [...this.meta.fields.values()].filter(isColumn) as ResolvedField[];
  }

  browse(ids: number | number[]): Recordset {
    const list = Array.isArray(ids) ? ids : [ids];
    for (const id of list) if (!isRowId(id)) throw new EngineError(`Invalid id ${id}`);
    return new RecordsetImpl(this.env, this.model, [...new Set(list)]);
  }

  async search(domain: Domain, opts: SearchOptions = {}): Promise<Recordset> {
    await this.checkAccess('read');
    const params: unknown[] = [];
    const where = await this.whereClause(this.activeDomain(domain), params);
    let text = `SELECT t.id FROM "${this.table}" t WHERE ${where} ORDER BY ${compileOrder(this.meta, opts.order, 't', this.env.context.lang)}`;
    if (opts.limit !== undefined) text += ` LIMIT ${nonNegInt(opts.limit, 'limit')}`;
    if (opts.offset) text += ` OFFSET ${nonNegInt(opts.offset, 'offset')}`;
    const rows = await this.env.db.query<{ id: number }>({ text, params });
    return new RecordsetImpl(this.env, this.model, rows.map((r) => r.id));
  }

  async searchCount(domain: Domain): Promise<number> {
    await this.checkAccess('read');
    const params: unknown[] = [];
    const where = await this.whereClause(this.activeDomain(domain), params);
    const [row] = await this.env.db.query<{ n: number }>({
      text: `SELECT COUNT(*)::int AS n FROM "${this.table}" t WHERE ${where}`, params,
    });
    return row.n;
  }

  async searchRead(domain: Domain, fields?: string[], opts?: SearchOptions): Promise<Vals[]> {
    return (await this.search(domain, opts)).read(fields);
  }

  /** Compile a user domain in this recordset's registry and security/company context without reading target rows. */
  async validateSearchDomain(domain: Domain): Promise<void> {
    await this.compileUserDomain(domain, []);
  }

  async nameSearch(name: string, domain: Domain = [], opts: SearchOptions = {}): Promise<{ id: number; display_name: string }[]> {
    await this.checkAccess('read');
    await this.validateSearchDomain(domain);
    if (typeof name !== 'string') throw new ValidationError('Name search expects text');
    const recName = recNameField(this.meta) ?? 'id';
    const hidden = await hiddenFields(this.env, this.model);
    if (hidden.has(recName) && name) return [];
    if (recName === 'id' && name && (!/^[1-9][0-9]*$/.test(name) || Number(name) > 2_147_483_647)) return [];
    const field = recName;
    const extra = (this.meta.def.nameSearchFields ?? []).filter((f) => f !== field && this.meta.fields.has(f) && !hidden.has(f));
    const nameTerms: Domain = [...extra.map(() => '|' as const), [field, 'ilike', name] as const, ...extra.map((f) => [f, 'ilike', name] as const)];
    const searchDomain: Domain = name && field !== 'id'
      ? [...domain, ...nameTerms]
      : name ? [...domain, ['id', '=', Number(name)]] : [...domain];
    const rows = await this.searchRead(searchDomain, ['display_name'], opts);
    return rows.map((row) => ({ id: row.id as number, display_name: String(row.display_name ?? row.id) }));
  }

  async readGroup(domain: Domain, groupBy: string[], aggregates: GroupAggregate[], opts: SearchOptions = {}): Promise<Vals[]> {
    await this.checkAccess('read');
    if (groupBy.length > 8) throw new ValidationError('readGroup supports at most eight grouping fields');
    const hidden = await hiddenFields(this.env, this.model);
    const groups = groupBy.map((spec) => {
      const [name, granularity] = spec.split(':');
      const field = this.field(name);
      if (hidden.has(name)) throw new AccessError(`Field '${this.model}.${name}' is restricted`);
      if (field.delegated || (field.related && !field.store) || ((field.compute || field.computeExpr) && !field.store) || !isColumn(field)) {
        throw new ValidationError(`Field '${name}' cannot be grouped`);
      }
      if (granularity && (!['date', 'datetime'].includes(field.type) || !['day', 'week', 'month', 'quarter', 'year'].includes(granularity))) {
        throw new ValidationError(`Invalid date group '${spec}'`);
      }
      return { field, name, granularity };
    });
    for (const aggregate of aggregates) {
      if (!['sum', 'avg', 'min', 'max', 'count', 'count_distinct'].includes(aggregate.op)) throw new ValidationError('Unsupported group aggregate');
      const field = this.field(aggregate.field);
      if (hidden.has(aggregate.field)) throw new AccessError(`Field '${this.model}.${aggregate.field}' is restricted`);
      if (!isColumn(field) || field.delegated || field.type === 'one2many' || field.type === 'many2many') {
        throw new ValidationError(`Field '${aggregate.field}' cannot be aggregated`);
      }
      const countsLinks = aggregate.op === 'count_distinct' && field.type === 'many2one';
      if (aggregate.op !== 'count' && !countsLinks && !['integer', 'float', 'monetary'].includes(field.type)) throw new ValidationError(`Aggregate '${aggregate.op}' requires a numeric field`);
    }
    const params: unknown[] = [];
    const where = await this.whereClause(this.activeDomain(domain), params);
    const expressions = groups.map((group) => {
      let expression = `t."${group.name}"`;
      if (group.field.translate) {
        const language = params.push(this.env.context.lang ?? 'en_US');
        expression = `COALESCE(t."${group.name}"->>$${language}::text, t."${group.name}"->>'en_US')`;
      }
      if (group.granularity) {
        // Preserve Date-valued buckets and keep the driver from interpreting them in the host zone.
        const value = group.field.type === 'datetime' ? `timezone('UTC', ${expression})` : `${expression}::timestamp`;
        expression = `timezone('UTC', date_trunc('${group.granularity}', ${value}))`;
      }
      return expression;
    });
    const select = expressions.map((expression, index) => expression + ' AS "group_' + index + '"').join(', ');
    const values = aggregates.map((aggregate) => {
      const column = `t."${aggregate.field}"`;
      const fn = aggregate.op === 'count_distinct' ? 'COUNT(DISTINCT' : aggregate.op === 'count' ? 'COUNT' : aggregate.op.toUpperCase();
      const close = aggregate.op === 'count_distinct' ? ')' : '';
      return `${fn}(${column})${close} AS "__agg_${aggregates.indexOf(aggregate)}"`;
    });
    params.push(nonNegInt(opts.limit ?? 100, 'limit'));
    const limit = params.length;
    params.push(nonNegInt(opts.offset ?? 0, 'offset'));
    const projections = [select, 'COUNT(*)::int AS "__count"', ...values].filter(Boolean).join(', ');
    const rows = await this.env.db.query<Vals>({
      text: 'SELECT ' + projections +
        ' FROM "' + this.table + '" t WHERE ' + where + (expressions.length ? ' GROUP BY ' + expressions.join(', ') : '') +
        (select || values.length ? ' ORDER BY ' + (groups.length
          ? groups.map((_, index) => '"group_' + index + '"').join(', ')
          : values.map((_, index) => '"__agg_' + index + '"').join(', ')) : '') +
        ' LIMIT $' + limit + ' OFFSET $' + params.length,
      params,
    });
    return rows.map((row) => Object.fromEntries([
      ...groups.map((group, index) => {
        const key = group.granularity ? group.name + ':' + group.granularity : group.name;
        const value = row['group_' + index];
        // A plain date key is a day, like read(): 'YYYY-MM-DD', not the driver's Date (#22).
        // Date buckets (granularity) and datetime keys stay instants, see timestamps.test.ts.
        if (group.field.type === 'date' && !group.granularity && value instanceof Date && Number.isFinite(value.getTime())) {
          return [key, value.toISOString().slice(0, 10)];
        }
        return [key, value];
      }),
      ['__count', row.__count],
      ...aggregates.map((aggregate, index) => {
        const value = row['__agg_' + index];
        if (typeof value === 'string') {
          if (['count', 'count_distinct'].includes(aggregate.op)) {
            const numeric = Number(value);
            return [aggregate.field + '_' + aggregate.op, Number.isSafeInteger(numeric) ? numeric : value];
          }
          const field = this.field(aggregate.field);
          const numeric = Number(value);
          if (field.type === 'float' || field.type === 'monetary' || aggregate.op === 'avg') {
            return [aggregate.field + '_' + aggregate.op, Number.isFinite(numeric) ? numeric : value];
          }
          if (field.type === 'integer') {
            return [aggregate.field + '_' + aggregate.op, Number.isSafeInteger(numeric) ? numeric : value];
          }
        }
        return [aggregate.field + '_' + aggregate.op, value];
      }),
    ]));
  }

  async fieldsGet(fields?: string[]): Promise<Record<string, Record<string, unknown>>> {
    await this.checkAccess('read');
    const hidden = await hiddenFields(this.env, this.model);
    const selected = fields ?? [...this.meta.fields.keys(), ...(this.meta.companyDependentFields?.keys() ?? [])];
    const result: Record<string, Record<string, unknown>> = {};
    // only an opted-in archive flag is advertised; the legacy `active` column keeps its plain description
    const archive = this.meta.def.activeField ? activeFieldOf(this.meta) : null;
    for (const name of selected) {
      if (name === 'display_name' && !this.meta.fields.has(name)) continue;
      const field = this.field(name);
      if (hidden.has(name)) continue;
      result[name] = {
        type: field.type,
        string: field.string ?? name,
        required: !!field.required,
        readonly: !!field.readonly || !!field.compute || !!field.computeExpr || !!field.related,
        ...(field.comodel ? { relation: field.comodel } : {}),
        ...(field.selection ? { selection: field.selection } : {}),
        ...(field.translate ? { translate: true } : {}),
        ...(field.companyDependent ? { companyDependent: true } : {}),
        ...(name === archive ? { archive: true } : {}),
        ...(field.digits ? { digits: await fieldDigits(this.env, field) } : {}),
      };
    }
    if ((!fields || fields.includes('display_name')) && !this.meta.fields.has('display_name')) {
      result.display_name = { type: 'char', string: 'Display Name', readonly: true };
    }
    return result;
  }

  async defaultGet(fields: string[]): Promise<Vals> {
    await this.checkAccess('read');
    const hidden = await hiddenFields(this.env, this.model);
    const out: Vals = {};
    const stored = await this.permittedDefaults(await defaultsProvider()?.(this.env, this.model));
    for (const name of fields) {
      const field = this.field(name);
      if (hidden.has(name)) throw new AccessError(`Field '${this.model}.${name}' is restricted`);
      if (field.companyDependent) {
        await companyForValues(this.env);
        out[name] = field.default ?? null;
        continue;
      }
      if (field.compute || field.computeExpr || field.related || MAGIC.has(name) || name === 'parent_path') continue;
      const contextValue = this.env.context['default_' + name];
      if (contextValue !== undefined) out[name] = contextValue;
      else if (stored?.has(name)) out[name] = stored.get(name);
      else if (field.defaultExpr !== undefined) {
        // a form preview must not draw numbers: a default with side effects (sequence_next) is left
        // out here and applied by create
        try { out[name] = await evaluateEnvExpression(this.env, field.defaultExpr, {}, { readOnly: true }) as unknown; }
        catch (error) { if (!(error instanceof SideEffectRefusedError)) throw error; }
      }
      else if (field.default !== undefined) out[name] = typeof field.default === 'function'
        ? await (field.default as (env: unknown) => unknown)(this.env)
        : field.default;
    }
    return out;
  }

  async copy(defaults: Vals = {}): Promise<Recordset> {
    if (this.ids.length !== 1) throw new ValidationError('Copy requires exactly one source record');
    return this.env.transaction(async () => {
      const source = new RecordsetImpl(this.env.withContext({ activeTest: false }) as EnvImpl, this.model, this.ids);
      const values = await source.copyValues(defaults, new Set());
      return this.env.model(this.model).create(values);
    });
  }

  private async copyValues(defaults: Vals, ancestors: Set<string>, inverse?: string): Promise<Vals> {
    await this.checkAccess('read');
    await this.checkAccess('create');
    const key = `${this.model}:${this.ids[0]}`;
    if (ancestors.has(key)) throw new ValidationError('Cannot copy a cyclic one2many hierarchy');
    const delegates = new Set(Object.values(this.meta.def.delegates ?? {}));
    const linkedParents = new Set([...delegates].filter((link) => link === inverse || (defaults[link] != null && defaults[link] !== false)));
    for (const name of Object.keys(defaults)) {
      const route = this.meta.fields.get(name)?.delegated;
      if (route && linkedParents.has(route.via)) {
        throw new ValidationError(`Cannot override delegated field '${name}' when linking an existing parent`);
      }
    }
    const hidden = await hiddenFields(this.env, this.model);
    const excluded = await recordGuards()?.copyExcluded?.(this.env, this.model);
    const hasWriteGroups = !this.env.su && [...this.meta.fields.values()].some((f) => f.writeGroups?.length);
    const sec = hasWriteGroups ? await userSecurity(this.env) : undefined;
    const fields = [...this.meta.fields.values()]
      .filter((field) => !hidden.has(field.name) && !excluded?.has(field.name) && !MAGIC.has(field.name) && field.name !== 'parent_path' &&
        field.name !== inverse && !Object.hasOwn(defaults, field.name) && !delegates.has(field.name) &&
        !linkedParents.has(field.delegated?.via ?? '') &&
        !isComputed(field as ResolvedField) && field.copy !== false &&
        (!sec || !field.writeGroups?.length || field.writeGroups.some((g) => sec.groups.has(g))))
      .map((field) => field.name);
    const [source] = await this.read(fields);
    const values: Vals = { ...defaults };
    for (const link of delegates) {
      if (link !== inverse && !Object.hasOwn(defaults, link)) values[link] = null;
    }
    const path = new Set(ancestors).add(key);
    for (const name of fields) {
      const field = this.meta.fields.get(name)!;
      const value = source[name];
      if (value === undefined) continue;
      if (field.type === 'one2many' && field.inverseName) {
        const commands: X2ManyCommand[] = [];
        for (const id of value as number[]) {
          const child = new RecordsetImpl(this.env, field.comodel!, [id]);
          commands.push({ op: 'create', values: await child.copyValues({}, path, field.inverseName) });
        }
        values[name] = commands;
      } else {
        values[name] = value;
      }
    }
    return values;
  }

  private activeDomain(domain: Domain): Domain {
    const active = activeFieldOf(this.meta);
    if (this.env.context.activeTest === false || !active) return domain;
    if (domain.some((term) => Array.isArray(term) && term[0] === active)) return domain;
    return combine('&', [domain, [[active, '=', true]]]);
  }

  /** Default field set: stored columns + x2many; non-stored computed fields only on request. */
  async read(fields?: string[], options?: { withRowVersion?: boolean }): Promise<Vals[]> {
    return this.readSnapshot(fields, options?.withRowVersion === true, false);
  }

  private async readSnapshot(fields: string[] | undefined, versioned: boolean, lockSources: boolean, pending?: Vals): Promise<Vals[]> {
    await this.checkAccess('read');
    if (this.ids.length === 0) return [];
    const wanted = fields ?? [...this.meta.fields.values()]
      .filter((f) => f.delegated || isColumn(f) || ((f.type === 'one2many' || f.type === 'many2many') && !isComputed(f as ResolvedField)))
      .map((f) => f.name)
      .concat(this.env.forbidCompanyValues || (this.env.uid === 1 && this.env.companyIds.length === 0)
        ? [] : [...(this.meta.companyDependentFields?.keys() ?? [])]);
    const hidden = await hiddenFields(this.env, this.model);
    const visible = fields ? wanted : wanted.filter((n) => !hidden.has(n));
    const requestedDisplayName = visible.includes('display_name') && !this.meta.fields.has('display_name');
    for (const n of visible) if ((n !== 'display_name' || this.meta.fields.has(n)) && hidden.has(n)) throw new AccessError(`Field '${this.model}.${n}' is restricted`);
    // Keep authorization ahead of field validation for invalid requests and before locking.
    const checkOnLoad = !lockSources && visible.every((name) =>
      name === 'display_name' || this.meta.fields.has(name) || this.meta.companyDependentFields?.has(name));
    if (!checkOnLoad) await checkRecordRules(this.env, this.model, this.ids, 'read');
    const defs = visible.filter((name) => name !== 'display_name' || this.meta.fields.has(name)).map((n) => this.field(n));

    if (lockSources) {
      // Reuse the read domain (including company/transient rules); deletion of a line
      // only needs permission to read its delegated source, not to write that source.
      const params: unknown[] = [];
      const where = await this.whereClause([['id', 'in', [...this.ids]]], params);
      if (this.hasParentPath()) await this.lockHierarchy();
      const locked = await sqlCall(() => this.env.db.query({
        text: `SELECT t.id FROM "${this.table}" t WHERE ${where} ORDER BY t.id FOR UPDATE OF t`, params,
      }));
      if (locked.length !== this.ids.length) throw new AccessError('Record is unavailable');
      this.env.cache.invalidateLocal(this.model, this.ids); // re-read under the lock (this env only)
      await checkRecordRules(this.env, this.model, this.ids, 'read');
    }
    await this.loadColumns(checkOnLoad);
    const loaded = await this.cachedRows();
    const out = this.ids.map((id, index) => {
      const c = loaded[index]!;
      const r: Vals = { id };
      if (versioned) r._row_version = c._row_version;
      for (const f of defs) if (isColumn(f)) r[f.name] = normalize(f, c[f.name], this.env.context.lang);
      return r;
    });
    const companyFields = defs.filter((f) => f.companyDependent);
    if (companyFields.length) {
      const expression = await companyColumns(this.env, this.meta, companyFields);
      const params: unknown[] = [];
      const where = await this.whereClause([['id', 'in', [...this.ids]]], params);
      const select = companyFields.map((f, i) => `${expression(f, 't', params)} AS cv_value_${i}`);
      const rows = await this.env.db.query<Vals>({
        text: `SELECT t.id, ${select.join(', ')} FROM "${this.table}" t WHERE ${where}`, params,
      });
      const byId = new Map(rows.map((row) => [row.id, row]));
      for (const row of out) {
        const values = byId.get(row.id);
        if (!values) throw new AccessError(`Some ${this.model} records are unavailable`);
        companyFields.forEach((field, i) => { row[field.name] = normalize(field, values[`cv_value_${i}`]); });
      }
    }
    for (const f of defs) {
      if (isColumn(f) || f.companyDependent) continue;
      if (f.delegated) {
        const route = f.delegated;
        const links = await this.read([route.via]);
        // If the same command relinks and edits a delegated field, validate the source
        // it will actually write. Unchanged fields still refer to the displayed snapshot.
        const patch = pending && Object.hasOwn(pending, f.name) ? pending : undefined;
        const targets = links.map(link => patch && Object.hasOwn(patch, route.via) ? patch[route.via] : link[route.via]);
        const ids = [...new Set(targets.filter((id): id is number => typeof id === 'number'))];
        const sources = this.env.model(route.model).browse(ids) as RecordsetImpl;
        const parentPatch = patch && Object.fromEntries(Object.entries(patch).flatMap(([name, value]) => {
          const delegated = this.meta.fields.get(name)?.delegated;
          return delegated?.via === route.via ? [[delegated.field, value]] : [];
        }));
        const rows = await sources.readSnapshot([route.field], versioned, lockSources, parentPatch);
        const byId = new Map(rows.map(row => [row.id, row]));
        out.forEach((row, i) => {
          const source = byId.get(targets[i]);
          row[f.name] = source?.[route.field] ?? null;
          if (source && versioned) {
            const deeper = (source._source_versions as Record<string, string> | undefined)?.[route.field];
            const versions = (row._source_versions ??= Object.create(null)) as Record<string, string>;
            versions[f.name] = `${source.id}:${source._row_version}${deeper ? '/' + deeper : ''}`;
          }
        });
        continue;
      }
      const values = isComputed(f) ? await computeValues(this, f) : await this.readX2manyVisible(f);
      out.forEach((r) => (r[f.name] = values.get(r.id as number) ?? (f.type === 'one2many' || f.type === 'many2many' ? [] : null)));
    }
    if (requestedDisplayName) {
      const displayField = recNameField(this.meta);
      if (displayField) {
        const labels = await this.read([displayField]);
        labels.forEach((row, index) => { out[index].display_name = row[displayField] ?? String(row.id); });
      } else {
        out.forEach((row) => { row.display_name = String(row.id); });
      }
    }
    return out;
  }

  /**
   * After create/write: this env drops its whole cache (x2many commands and hierarchy repaths touch
   * other rows); other envs on the driver drop the written rows, the comodels of written x2many fields
   * and, for hierarchies, the whole model.
   */
  private invalidateWritten(ids: readonly number[], fields: Iterable<string>): void {
    const cache = this.env.cache;
    cache.invalidate();
    if (this.hasParentPath()) cache.invalidate(this.model);
    else cache.invalidate(this.model, ids);
    for (const name of fields) {
      const f = this.meta.fields.get(name);
      if (f?.comodel && (f.type === 'one2many' || f.type === 'many2many')) cache.invalidate(f.comodel);
    }
  }

  /** Deleted rows and every model holding a many2one to a deleted model (SET NULL / CASCADE targets). */
  private invalidateDeleted(deleted: ReadonlyMap<string, ReadonlySet<number>>): void {
    const cache = this.env.cache;
    const models = new Set([this.model, ...deleted.keys()]);
    cache.invalidate(this.model, this.ids);
    for (const [model, ids] of deleted) cache.invalidate(model, [...ids]);
    for (const m of this.env.registry.models.values()) {
      for (const f of m.fields.values()) {
        if (f.type === 'many2one' && f.comodel && models.has(f.comodel)) { cache.invalidate(m.name); break; }
      }
    }
  }

  /**
   * The cached rows of this recordset, taken in one synchronous step after a load. A write in another env on the
   * same driver drops rows from every cache of the group, also while this env awaits its load: rows that are gone
   * again are reloaded (rules were already checked by the first load).
   */
  private async cachedRows(): Promise<Vals[]> {
    let rows = this.ids.map((id) => this.env.cache.get(this.model, id));
    for (let attempt = 0; attempt < 5 && rows.some((r) => !r); attempt++) {
      await this.loadColumns(false);
      rows = rows.map((r, i) => r ?? this.env.cache.get(this.model, this.ids[i]!));
    }
    const gone = this.ids.filter((_, i) => !rows[i]);
    if (gone.length) throw new MissingRecordError(`Records not found: ${this.model}(${gone.join(',')})`);
    return rows as Vals[];
  }

  private async loadColumns(checkRules: boolean): Promise<void> {
    const names = this.columns().map((f) => f.name);
    const missing = this.ids.filter((id) => {
      const c = this.env.cache.get(this.model, id);
      return !c || names.some((f) => !(f in c));
    });
    // A cold read can check the entire batch in the same statement that loads it.
    // Cached rows still need a fresh check, and transients have a separate owner check.
    const rule = checkRules && missing.length === this.ids.length && !this.meta.def.transient
      ? await ruleDomain(this.env, this.model, 'read')
      : null;
    if (checkRules && !rule) await checkRecordRules(this.env, this.model, this.ids, 'read');
    if (!missing.length) return;
    const params: unknown[] = [missing];
    // Match the direct record-rule check: use the base language and no active filter or nested read rules.
    const filter = rule ? ` AND (${compileDomain(this.env.registry, this.meta, rule, params, 't', undefined, 'en_US')})` : '';
    const cols = names.map((n) => `t."${n}"`).join(', ');
    const rows = await this.env.db.query<Vals>({
      text: `SELECT ${cols}, t.xmin::text AS _row_version FROM "${this.table}" t WHERE t.id = ANY($1)${filter}`, params,
    });
    if (rule) assertRecordRuleCount(this.env, this.model, this.ids, 'read', rows.length);
    for (const r of rows) this.env.cache.set(this.model, r.id as number, r);
    if (rows.length !== missing.length) {
      const found = new Set(rows.map((r) => r.id));
      throw new MissingRecordError(`Records not found: ${this.model}(${missing.filter((id) => !found.has(id)).join(',')})`);
    }
  }

  /** x2many ids as the user may see them: comodel ACL + read rules applied (Odoo filters these too). */
  private async readX2manyVisible(f: ResolvedField): Promise<Map<number, number[]>> {
    const all = await this.readX2many(f);
    if (this.env.su) return all;
    const ids = [...new Set([...all.values()].flat())];
    if (!ids.length) return all;
    const visible = new Set((await this.env.model(f.comodel!).search([['id', 'in', ids]])).ids);
    return new Map([...all].map(([k, v]) => [k, v.filter((id) => visible.has(id))]));
  }

  /** Raw x2many ids (internal: dependency tracking must see every linked record). */
  private async readX2many(f: ResolvedField): Promise<Map<number, number[]>> {
    const out = new Map<number, number[]>(this.ids.map((id) => [id, []]));
    const co = this.env.registry.get(f.comodel!);
    let rows: { owner: number; id: number }[];
    if (f.type === 'one2many') {
      rows = await this.env.db.query({
        text: `SELECT t."${f.inverseName}" AS owner, t.id FROM "${co.table}" t WHERE t."${f.inverseName}" = ANY($1) ORDER BY ${compileOrder(co, undefined, 't', this.env.context.lang)}`,
        params: [[...this.ids]],
      });
    } else {
      rows = await this.env.db.query({
        text: `SELECT r."${f.column1}" AS owner, r."${f.column2}" AS id FROM "${f.relationTable}" r WHERE r."${f.column1}" = ANY($1) ORDER BY r."${f.column2}"`,
        params: [[...this.ids]],
      });
    }
    for (const r of rows) out.get(r.owner)?.push(r.id);
    return out;
  }

  async create(vals: Vals | Vals[]): Promise<Recordset> {
    await this.checkAccess('create');
    const list = Array.isArray(vals) ? vals : [vals];
    return this.env.transaction(async () => {
      if (this.hasParentPath() && list.some((v) => v.parent_id)) {
        await beginPeriodMutationWait(this.env, this.model, list.flatMap(row => Object.keys(row)));
        await this.lockHierarchy();
      }
      const ids: number[] = [];
      // every field a new record receives (explicit values and defaults) selects field-scoped create rules
      const written = new Set<string>();
      const archivedLinks = await this.prefetchArchivedLinks(list);
      for (const v of list) {
        if ([...(this.meta.companyDependentFields?.keys() ?? [])].some((name) => Object.hasOwn(this.env.context, 'default_' + name))) {
          throw new ValidationError('Request context cannot set defaults for company-dependent fields; supply explicit values');
        }
        await this.checkFieldWrite(Object.keys(v));
        // request-context defaults are user input: an elevated run must not let them set a writeGroups field (H1)
        await this.checkFieldWrite([...this.meta.fields.keys()].filter((name) =>
          !(name in v) && Object.hasOwn(this.env.context, 'default_' + name)), true);
        const defaulted = await this.withDefaults(v);
        for (const k of [...Object.keys(v), ...Object.keys(defaulted)]) written.add(k);
        await recordGuards()?.beforeCreate(this.env, this.model, [v], [defaulted]);
        const values = await roundNamedPrecision(this.env, this.meta.fields, await this.roundMonetaryValues(await this.delegateValues(defaulted, true)));
        await this.validateReferences(values, true, archivedLinks);
        await this.validateCompanyLinks(values);
        await this.validateParentLink(values);
        const { columns, x2many, companyValues } = this.split(values, true);
        columns.create_uid = columns.write_uid = this.env.uid;
        const keys = Object.keys(columns);
        const params = keys.map((k) => {
          const value = columns[k];
          if (!this.field(k).translate || value === null) return value;
          const lang = translationLanguage(this.env.context.lang);
          return JSON.stringify({ en_US: value, [lang]: value });
        });
        const text = `INSERT INTO "${this.table}" (${keys.map((k) => `"${k}"`).join(', ')}${keys.length ? ', ' : ''}create_date, write_date) `
          + `VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}${keys.length ? ', ' : ''}now(), now()) RETURNING id`;
        const [r] = await sqlCall(() => this.env.db.query<{ id: number }>({ text, params }));
        ids.push(r.id);
        if (companyValues.size) await sqlCall(() => writeCompanyValues(this.env, this.meta, [r.id], companyValues, 'create'));
        for (const [fname, cmds] of x2many) await this.applyCommands(r.id, this.field(fname), cmds, 'create');
      }
      this.invalidateWritten(ids, written);
      if (this.hasParentPath()) for (const id of ids) await this.repathSubtree(id);
      await checkRecordRules(this.env, this.model, ids, 'create', [...written]);
      const created = new RecordsetImpl(this.env, this.model, ids);
      // initial values of stored computed fields on the new records + anything depending on them
      const own: Todo = new Map([[this.model, new Map(
        [...this.meta.fields.values()].filter((f) => isStoredComputed(f as ResolvedField)).map((f) => [f.name, new Set(ids)]),
      )]]);
      const done = await recompute(this.env, mergeTodo(own, await affected(this.env, this.model, 'all', ids)));
      await created.checkConstraints('all');
      await validateRecomputed(this.env, done);
      await checkCreatedPeriodRules(this.env, this.model, ids);
      await recordHooks()?.afterCreate(this.env, this.model, ids);
      return created;
    });
  }

  async write(vals: Vals, opts: WriteOptions = {}): Promise<void> {
    return this.writeValues(vals, opts);
  }

  private async writeValues(vals: Vals, opts: WriteOptions, inverseWrite = false): Promise<void> {
    if (Object.hasOwn(this.env.context, 'check_write_date')) {
      // the context form applies to this (top-level) write only: hooks, automations and recomputes
      // run on an env without it, so their own writes to the same records never trip the check
      const map = this.env.context.check_write_date as Record<string, unknown> | null | undefined;
      const own = map && typeof map === 'object' && Object.hasOwn(map, this.model) ? map[this.model] as WriteOptions['checkWriteDate'] : undefined;
      const { check_write_date: _drop, ...rest } = this.env.context;
      void _drop;
      const stripped = new RecordsetImpl(this.env.withExactContext(rest), this.model, this.ids);
      return stripped.write(vals, opts.checkWriteDate !== undefined || own === undefined ? opts : { ...opts, checkWriteDate: own });
    }
    await this.checkAccess('write');
    if (this.ids.length === 0) return;
    await this.checkFieldWrite(Object.keys(vals));
    await checkRecordRules(this.env, this.model, this.ids, 'write', Object.keys(vals));
    // after the record rules, so a record the user cannot see never reveals a locked value (L1)
    const kept = await this.checkLockedFields(vals);
    if (!kept) return;
    vals = kept;
    const inverse = Object.keys(vals).map((name) => this.meta.fields.get(name) as ResolvedField | undefined)
      .filter((field): field is ResolvedField => !!field?.inverseExpr);
    if (inverse.length) {
      await this.writeInverse(vals, inverse, opts);
      return;
    }
    const changesCompanyValues = Object.keys(vals).some((name) => this.meta.companyDependentFields?.has(name));
    const monetary = [...this.meta.fields.values()].some(f => !f.delegated && f.currencyField && (f.name in vals || f.currencyField in vals));
    const delegation = Object.keys(vals).some(n => this.meta.fields.get(n)?.delegated || Object.values(this.meta.def.delegates ?? {}).includes(n));
    if ((monetary || delegation) && this.ids.length > 1) {
      await this.env.transaction(async () => { for (const id of this.ids) await new RecordsetImpl(this.env, this.model, [id]).writeValues(vals, opts, inverseWrite); });
      return;
    }
    await this.env.transaction(async () => {
      const index = await beginPeriodMutationWait(this.env, this.model, Object.keys(vals));
      // lock order: hierarchy advisory lock first, then row locks (same as create/unlink/lock)
      if (this.hasParentPath() && 'parent_id' in vals) await this.lockHierarchy();
      const periodIndex = await preparePeriodWrite(this.env, this.model, this.ids, vals, index);
      if (changesCompanyValues) {
        if (this.hasParentPath() && !('parent_id' in vals)) await this.lockHierarchy();
        const params: unknown[] = [[...this.ids]];
        const rule = await this.writeRuleSql(params, Object.keys(vals));
        const rows = await sqlCall(() => this.env.db.query({
          text: `SELECT t.id FROM "${this.table}" t WHERE t.id = ANY($1)${rule ? ` AND (${rule})` : ''} ORDER BY t.id FOR UPDATE OF t`, params,
        }));
        if (rows.length !== this.ids.length) throw new AccessError('Some records are unavailable for company-dependent write');
        this.env.cache.invalidate(this.model, this.ids);
        await checkRecordRules(this.env, this.model, this.ids, 'write', Object.keys(vals));
      }
      await this.checkWriteDates(opts);
      const periodDependents = await checkRecordBeforeWrite(this.env, this.model, this.ids, vals, periodIndex);
      const periodSnapshot = await capturePeriodCompanyWrite(this.env, this.model, this.ids, vals);
      const hooks = recordHooks();
      const hookState = await hooks?.beforeWrite(this.env, this.model, this.ids, vals);
      const adminCount = await beginAdminStateChange(this.env.db, this.env.registry, this.model, Object.keys(vals));
      for (const id of this.ids) await this.validateCompanyLinks(vals, id);
      if ('parent_id' in vals) await this.validateParentLink(vals);
      const delegated = delegation ? await this.delegateValues(vals, false) : vals;
      const values = await roundNamedPrecision(this.env, this.meta.fields, monetary ? await this.roundMonetaryValues(delegated, this.ids[0]) : delegated);
      await this.checkFieldWrite(Object.keys(values));
      const { columns, x2many, companyValues } = this.split(values, false);
      const changed = new Set([...Object.keys(values), ...Object.keys(vals)]);
      await this.validateReferences(values);
      const todo = await this.affectedWithInverse(changed, x2many);
      if (Object.keys(columns).length || changed.size) {
        columns.write_uid = this.env.uid;
        const keys = Object.keys(columns);
        const params: unknown[] = keys.map((k) => columns[k]);
        const sets = keys.map((k, i) => {
          if (!this.field(k).translate) return `"${k}" = $${i + 1}`;
          params.push(translationLanguage(this.env.context.lang));
          return `"${k}" = CASE WHEN $${i + 1}::text IS NULL THEN NULLIF(COALESCE("${k}", '{}'::jsonb) - $${params.length}::text, '{}'::jsonb) ELSE jsonb_set(COALESCE("${k}", '{}'::jsonb), ARRAY[$${params.length}::text], to_jsonb($${i + 1}::text), true) END`;
        }).join(', ');
        params.push([...this.ids]);
        const rows = await sqlCall(() => this.env.db.query<{ id: number }>({
          text: `UPDATE "${this.table}" SET ${sets}, write_date = ${companyValues.size || inverseWrite ? "GREATEST(clock_timestamp(), write_date + interval '1 millisecond')" : 'now()'} WHERE id = ANY($${params.length}) RETURNING id`,
          params,
        }));
        if (rows.length !== this.ids.length) throw new MissingRecordError(`Some ${this.model} records no longer exist`);
      }
      if (companyValues.size || periodSnapshot) {
        await sqlCall(() => writeCompanyValues(this.env, this.meta, this.ids, companyValues, 'write', periodSnapshot));
      }
      for (const id of this.ids) for (const [fname, cmds] of x2many) await this.applyCommands(id, this.field(fname), cmds);
      if (this.hasParentPath() && 'parent_id' in vals) for (const id of this.ids) await this.repathSubtree(id);
      // the new values must keep the records inside the user's rules (e.g. no moving to another company)
      await checkRecordRules(this.env, this.model, this.ids, 'write', [...changed]);
      this.invalidateWritten(this.ids, changed);
      mergeTodo(todo, await this.affectedWithInverse(changed, x2many));
      const done = await recompute(this.env, todo);
      await this.checkConstraints(changed);
      await validateRecomputed(this.env, done);
      await checkPeriodDependents(this.env, periodDependents, true);
      await assertAdminRemains(this.env.db, adminCount);
      await hooks?.afterWrite(this.env, this.model, this.ids, vals, hookState);
    });
  }

  private async writeInverse(vals: Vals, fields: ResolvedField[], opts: WriteOptions): Promise<void> {
    const plain = { ...vals };
    const targets = new Set<string>();
    const dependencies = new Set<string>();
    for (const field of fields) {
      if (!isComputedRuleValue(field, vals[field.name])) throw new ValidationError(`Invalid inverse value for '${field.name}'`);
      delete plain[field.name];
      for (const name of field.depends ?? []) dependencies.add(name);
      for (const name of Object.keys(field.inverseExpr!)) {
        if (Object.hasOwn(vals, name) || targets.has(name)) throw new ValidationError(`Conflicting inverse write to '${name}'`);
        targets.add(name);
      }
    }
    await this.checkAccess('read');
    await this.checkFieldWrite([...targets]);
    const hidden = await hiddenFields(this.env, this.model);
    if ([...dependencies].some((name) => hidden.has(name))) throw new AccessError('An inverse dependency is restricted');
    await checkRecordRules(this.env, this.model, this.ids, 'read');
    await this.env.transaction(async () => {
      const index = await beginPeriodMutationWait(this.env, this.model, [...Object.keys(plain), ...targets]);
      await preparePeriodWrite(this.env, this.model, this.ids, plain, index);
      const ids = await this.lock();
      this.env.cache.invalidate(this.model, ids);
      await checkRecordRules(this.env, this.model, ids, 'read');
      await this.checkWriteDates(opts);
      const snapshots = await this.read([...dependencies]);
      const writes = snapshots.map((record) => {
        const values = { ...plain };
        for (const field of fields) {
          for (const [name, expression] of Object.entries(field.inverseExpr!)) {
            const value = evaluateComputedRule(expression, vals[field.name] as ExprValue, record as ExprValue);
            if (!isComputedRuleValue(this.field(name), value)) throw new ValidationError(`Invalid inverse result for '${name}'`);
            values[name] = value;
          }
        }
        return { id: Number(record.id), values };
      });
      for (const { id, values } of writes) {
        await new RecordsetImpl(this.env, this.model, [id]).writeValues(values, {}, true);
      }
    });
  }

  async unlink(): Promise<void> {
    await this.checkAccess('unlink');
    if (this.ids.length === 0) return;
    await this.env.transaction(async () => {
      await beginPeriodMutationWait(this.env, this.model);
      const adminCount = await beginAdminStateChange(this.env.db, this.env.registry, this.model, [], true);
      await checkRecordRules(this.env, this.model, this.ids, 'unlink');
      if (this.hasParentPath()) await this.lockHierarchy();
      // ADR 0007: on_unlink automations run before the record guards so pack rules can refuse with their own
      // message; a guard refusal afterwards still rolls back anything they did.
      await recordHooks()?.beforeUnlink(this.env, this.model, this.ids);
      await recordGuards()?.beforeUnlink(this.env, this.model, this.ids);
      await assertGroupsUnreferenced(this.env.db, this.env.registry, this.model, this.ids);
      const periodDependents = await checkPeriodDeleteEffects(this.env, this.model, this.ids);
      const { todo, deleted } = await cascadeAffected(this.env, this.model, this.ids);
      const oldPaths = this.hasParentPath() ? (await this.env.db.query<{ parent_path: string | null }>({
        text: `SELECT parent_path FROM "${this.table}" WHERE id = ANY($1)`, params: [[...this.ids]],
      })).map((row) => row.parent_path) : [];
      await sqlCall(() => this.env.db.query({ text: `DELETE FROM "${this.table}" WHERE id = ANY($1)`, params: [[...this.ids]] }));
      // ON DELETE CASCADE / SET NULL may change rows of other models: drop this whole cache and, in every
      // env on the driver, the deleted rows plus all models that reference a deleted model.
      this.env.cache.invalidate();
      this.invalidateDeleted(deleted);
      await checkPeriodDependents(this.env, periodDependents, true);
      if (this.hasParentPath()) await this.repathOrphans(oldPaths);
      await validateRecomputed(this.env, await recompute(this.env, todo));
      await assertAdminRemains(this.env.db, adminCount);
    });
  }

  async lock(opts: LockOptions = {}): Promise<number[]> {
    await this.checkAccess('write');
    const clause = lockClause(opts);
    if (this.ids.length === 0) return [];
    if (this.ids.length > MAX_LOCK_ROWS) throw new ValidationError(`At most ${MAX_LOCK_ROWS} records can be locked at once`);
    this.requireTransaction();
    // keep the global lock order (hierarchy advisory lock before row locks): a later parent move in this
    // transaction would otherwise wait on the advisory lock while holding rows another mover needs
    if (this.hasParentPath()) await this.lockHierarchy();
    // check first without locking, so rows the caller may not write are never locked. A lock writes no field, so
    // rules limited to written fields do not apply (the later write checks them with its own values).
    await checkRecordRules(this.env, this.model, this.ids, 'write', []);
    const params: unknown[] = [[...this.ids]];
    const rule = await this.writeRuleSql(params, []);
    const rows = await sqlCall(() => this.env.db.query<{ id: number }>({
      text: `SELECT t.id FROM "${this.table}" t WHERE t.id = ANY($1)${rule ? ` AND (${rule})` : ''} ORDER BY t.id ${clause}`,
      params,
    }));
    if (!opts.skipLocked && rows.length !== this.ids.length) throw new MissingRecordError(`Some ${this.model} records no longer exist`);
    return rows.map((r) => Number(r.id));
  }

  async searchLocked(domain: Domain, opts: SearchLockedOptions): Promise<Recordset> {
    await this.checkAccess('read');
    await this.checkAccess('write');
    const limit = nonNegInt(opts?.limit, 'limit');
    if (limit < 1 || limit > MAX_LOCK_ROWS) throw new ValidationError(`searchLocked limit must be between 1 and ${MAX_LOCK_ROWS}`);
    const clause = lockClause({ skipLocked: opts.skipLocked ?? !opts.nowait, nowait: opts.nowait });
    this.requireTransaction();
    if (this.hasParentPath()) await this.lockHierarchy();
    const params: unknown[] = [];
    const where = await this.whereClause(this.activeDomain(domain), params);
    const rule = await this.writeRuleSql(params, []);
    const rows = await sqlCall(() => this.env.db.query<{ id: number }>({
      text: `SELECT t.id FROM "${this.table}" t WHERE (${where})${rule ? ` AND (${rule})` : ''} `
        + `ORDER BY ${compileOrder(this.meta, opts.order, 't', this.env.context.lang)} LIMIT ${limit} ${clause}`,
      params,
    }));
    return new RecordsetImpl(this.env, this.model, rows.map((r) => Number(r.id)));
  }

  /** Compiled write record rule (null for superuser / no rule), appended to params. */
  private async writeRuleSql(params: unknown[], written?: readonly string[]): Promise<string | null> {
    const rule = await ruleDomain(this.env, this.model, 'write', written);
    if (!rule) return null;
    await this.checkDelegatedDomainAccess(this.meta, rule);
    return compileDomain(this.env.registry, this.meta, rule, params, 't', undefined, 'en_US');
  }

  private requireTransaction(): void {
    // a lock taken in autocommit mode is released immediately: refuse instead of silently not locking
    if ((this.env.db as { inTransaction?: boolean }).inTransaction === false) {
      throw new EngineError('Row locks require an enclosing env.transaction()');
    }
  }

  /**
   * Optimistic concurrency: compare each listed record's write_date with the caller's copy, under
   * a row lock so a concurrent writer cannot slip in between the check and the UPDATE.
   */
  private async checkWriteDates(opts: WriteOptions): Promise<void> {
    const expected = opts.checkWriteDate;
    if (expected === undefined || expected === null) return;
    if (typeof expected !== 'object' || Array.isArray(expected)) throw new ValidationError('check_write_date must map record ids to timestamps');
    const ids: number[] = []; const stamps: string[] = []; const micro: boolean[] = [];
    for (const id of this.ids) {
      if (!Object.hasOwn(expected, id)) continue;
      const raw = expected[id];
      let text: string;
      if (raw instanceof Date && Number.isFinite(raw.getTime())) text = raw.toISOString();
      else if (typeof raw === 'string' && WRITE_DATE_RE.test(raw) && Number.isFinite(new Date(raw.replace(/(\.\d{3})\d+/, '$1')).getTime())) text = raw;
      else throw new ValidationError(`Invalid write_date for ${this.model}(${id}): an ISO timestamp with Z or an explicit offset is required`);
      ids.push(id); stamps.push(text);
      micro.push((/\.(\d+)/.exec(text)?.[1]?.length ?? 0) > 3);
    }
    if (!ids.length) return;
    // compare in SQL: at full precision when the client sent microseconds, else at the millisecond
    // precision that read() returns. write_date is timestamptz, so this compares instants.
    const local = `e.ts::timestamptz`;
    const rows = await sqlCall(() => this.env.db.query<{ id: number; ok: boolean }>({
      text: `SELECT t.id, CASE WHEN e.micro THEN t.write_date IS NOT DISTINCT FROM ${local}
          ELSE date_trunc('milliseconds', t.write_date) IS NOT DISTINCT FROM date_trunc('milliseconds', ${local}) END AS ok
        FROM "${this.table}" t JOIN unnest($1::int[], $2::text[], $3::bool[]) AS e(id, ts, micro) ON e.id = t.id
        ORDER BY t.id FOR UPDATE OF t`,
      params: [ids, stamps, micro],
    }));
    if (rows.length !== ids.length) throw new MissingRecordError(`Some ${this.model} records no longer exist`);
    for (const row of rows) {
      if (!row.ok) throw new ConcurrencyError(`Record ${this.model}(${row.id}) was modified by another user; reload and try again`);
    }
  }

  async vacuum(before: Date): Promise<number> {
    if (!this.env.su) throw new AccessError('Only the superuser can vacuum transient records');
    if (!this.meta.def.transient) throw new EngineError(`Model '${this.model}' is not transient`);
    if (!(before instanceof Date) || !Number.isFinite(before.getTime())) throw new ValidationError('Vacuum requires a valid cutoff');
    return this.env.transaction(async () => {
      const expired = await this.search([['write_date', '<', before.toISOString()]]);
      await expired.unlink();
      return expired.ids.length;
    });
  }

  async call(method: string, ...args: unknown[]): Promise<unknown> {
    const methods = this.meta.def.methods;
    const fn = methods && Object.hasOwn(methods, method) ? methods[method] : undefined;
    if (!fn) throw new EngineError(`Model '${this.model}' has no method '${method}'`);
    return fn(this, ...args);
  }

  /** Model-level ACL (nx_access). Record rules are enforced per operation; superuser bypasses both. */
  async checkAccess(op: AccessOperation): Promise<void> {
    await checkModelAccess(this.env, this.model, op);
  }

  /**
   * WHERE for a user search: the read rules and the user's domain are compiled separately and
   * joined in SQL, so no token of the user's domain can bind to the rule. Comodel subqueries
   * (paths, any) get the comodel's read rules too.
   */
  private async whereClause(domain: Domain, params: unknown[]): Promise<string> {
    const reg = this.env.registry;
    const user = await this.compileUserDomain(domain, params);
    const rule = await ruleDomain(this.env, this.model, 'read');
    if (rule) await this.checkDelegatedDomainAccess(this.meta, rule);
    const secured = rule ? `(${compileDomain(reg, this.meta, rule, params, 't', undefined, 'en_US')}) AND (${user})` : user;
    if (!this.meta.def.transient || this.env.su) return secured;
    params.push(this.env.uid);
    return `(${secured}) AND t.create_uid = $${params.length}`;
  }

  private async compileUserDomain(domain: Domain, params: unknown[]): Promise<string> {
    const expanded = await expandComputedDomain(this.meta, domain, () => hiddenFields(this.env, this.model));
    await this.checkDelegatedDomainAccess(this.meta, expanded);
    return compileDomain(this.env.registry, this.meta, expanded, params, 't', await readRuleResolver(this.env), this.env.context.lang,
      await companyDomainColumns(this.env, this.meta, expanded));
  }

  /** Delegated domain paths must not reveal a model the caller cannot read. */
  private async checkDelegatedDomainAccess(model: ResolvedModel, domain: Domain): Promise<void> {
    for (const term of domain) {
      if (!Array.isArray(term)) continue;
      const [path, op, value] = term;
      if (typeof path !== 'string') continue;
      let current = model;
      for (const part of path.split('.')) {
        let field = current.fields.get(part);
        while (field?.delegated) {
          await checkModelAccess(this.env, field.delegated.model, 'read');
          current = this.env.registry.get(field.delegated.model);
          field = current.fields.get(field.delegated.field);
        }
        if (!field) break;
        if (field.comodel) current = this.env.registry.get(field.comodel);
      }
      if ((op === 'any' || op === 'not any') && Array.isArray(value)) await this.checkDelegatedDomainAccess(current, value as Domain);
    }
  }

  /** Stored (ir.default) values limited to fields this user may write; others are silently ignored. */
  private async permittedDefaults(stored: ReadonlyMap<string, unknown> | undefined): Promise<ReadonlyMap<string, unknown> | undefined> {
    if (!stored?.size) return stored;
    const hidden = await hiddenFields(this.env, this.model);
    const sec = this.env.su ? undefined : await userSecurity(this.env);
    const out = new Map<string, unknown>();
    for (const [name, value] of stored) {
      const f = this.meta.fields.get(name);
      if (!f || hidden.has(name)) continue;
      if (sec && f.writeGroups?.length && !f.writeGroups.some((g) => sec.groups.has(g))) continue;
      out.set(name, value);
    }
    return out;
  }

  /** fromContext: the names come from request-context defaults, which elevation never bypasses. */
  private async checkFieldWrite(names: string[], fromContext = false): Promise<void> {
    const engineSetInverse = this.env.context.__samud_engine_set_inverse;
    const engineSet = engineSetInverse instanceof Set ? engineSetInverse as Set<string> : new Set<string>();
    const hidden = await hiddenFields(this.env, this.model);
    for (const n of names) if (!engineSet.has(n) && hidden.has(n)) throw new AccessError(`Field '${this.model}.${n}' is restricted`);
    // an elevated automation (run_as 'system') on this model may write writeGroups fields (e.g. system-set links)
    if (this.env.su || (!fromContext && isElevatedModel(this.env, this.model))) return;
    const fields = names.map((n) => this.meta.fields.get(n) ?? this.meta.companyDependentFields?.get(n)).filter((f) => f?.writeGroups?.length);
    if (!fields.length) return;
    const sec = await userSecurity(this.env);
    for (const f of fields) {
      if (engineSet.has(f!.name)) continue;
      if (!f!.writeGroups!.some((g) => sec.groups.has(g))) throw new AccessError(`Field '${this.model}.${f!.name}' is read-only for you`);
    }
  }

  /**
   * lockAfterCreate fields (stored scalar and many2one links): a write may not change the stored value, unless the
   * caller is su or an elevated automation on this model. Create is never blocked here. Returns the values still to
   * write: a locked key that repeats the stored value is dropped (L2). Returns null when nothing is left to write.
   */
  private async checkLockedFields(vals: Vals): Promise<Vals | null> {
    if (this.env.su || isElevatedModel(this.env, this.model)) return vals;
    const locked = Object.keys(vals).filter((n) => this.meta.fields.get(n)?.lockAfterCreate);
    if (!locked.length) return vals;
    const rows = await this.env.sudo().model(this.model).browse([...this.ids]).read(locked) as Record<string, unknown>[];
    const out: Vals = { ...vals };
    for (const n of locked) {
      const f = this.meta.fields.get(n) as ResolvedField;
      for (const row of rows) {
        if (lockKey(f, row[n]) !== lockKey(f, vals[n])) throw new AccessError(`Field '${this.model}.${n}' is locked after creation`);
      }
      delete out[n];
    }
    return Object.keys(out).length || !Object.keys(vals).length ? out : null;
  }

  async onchange(values: Vals, field: string): Promise<Vals> {
    if ([field, ...Object.keys(values)].some((name) => this.meta.companyDependentFields?.has(name))) {
      throw new ValidationError('Onchange of company-dependent fields is unsupported');
    }
    this.field(field);
    // onchange previews a create (no ids) or an edit of these records: the caller needs that right
    await this.checkAccess('read');
    if (this.ids.length) {
      await this.checkAccess('write');
      const visible = await this.read(['id']);
      if (visible.length !== new Set(this.ids).size) throw new AccessError('Record is unavailable');
    } else await this.checkAccess('create');
    const handlers = this.meta.def.onchange ?? {};
    const draft: Vals = { ...values };
    const patch: Vals = {};
    const queue = [field];
    for (let round = 0; queue.length; round++) {
      if (round >= MAX_ONCHANGE_ROUNDS * Math.max(1, Object.keys(handlers).length)) {
        throw new EngineError(`onchange on '${this.model}' does not settle (cycle?)`);
      }
      const key = queue.shift()!;
      const h = Object.hasOwn(handlers, key) ? handlers[key] : undefined;
      if (!h) continue;
      const expressionHandler = typeof h === 'string';
      const scope = expressionHandler
        ? await this.buildOnchangeScope(this.model, h, this.ids[0] ?? null, draft, new WeakMap(), { count: 0 })
        : undefined;
      const res = expressionHandler
        ? expressionPatch(await evaluateEnvExpression(this.env, h, { ...scope, record: scope }, { readOnly: true }))
        : (await h(draft, this.env)) ?? {};
      for (const [k, v] of Object.entries(res)) {
        const output = this.field(k);
        if (expressionHandler) {
          if (isComputed(output)) {
            // Computed fields are read-only on save, but onchange may return preview values for readable fields.
            const hidden = await hiddenFields(this.env, this.model);
            if (hidden.has(k)) throw new AccessError(`Field '${this.model}.${k}' is restricted`);
          } else {
            if (output.readonly) throw new ValidationError(`Onchange cannot update read-only field '${this.model}.${k}'`);
            await this.checkFieldWrite([k]);
          }
        }
        if (Object.is(draft[k], v)) continue;
        draft[k] = patch[k] = v;
        queue.push(k);
      }
    }
    return patch;
  }

  /** Build an expression evaluation scope for `onchange`, hydrating relational and nested x2many draft/command payloads. */
  private async buildOnchangeScope(
    model: string,
    source: string,
    recordId: number | null,
    draftVals: Vals,
    visiting: WeakMap<OnchangeDraftEntry, Set<string>>,
    rows: { count: number },
  ): Promise<Record<string, ExprValue>> {
    const meta = this.env.registry.get(model);
    let paths: string[];
    try {
      paths = extractDependencies(source);
    } catch {
      return toExprObject(draftVals);
    }
    const { tree, bare } = collectOnchangePaths(meta, paths);
    const entry: OnchangeDraftEntry = { id: recordId, values: draftVals };
    const [hydrated] = await this.hydrateOnchangeEntries(model, [entry], tree, bare, visiting, rows);
    const base = toExprObject(draftVals);
    return { ...base, ...hydrated };
  }

  private async hydrateOnchangeEntries(
    model: string,
    entries: OnchangeDraftEntry[],
    children: OnchangePathTree,
    bare: Set<string>,
    visiting: WeakMap<OnchangeDraftEntry, Set<string>>,
    rows: { count: number },
  ): Promise<Record<string, ExprValue>[]> {
    if (!entries.length) return [];
    const meta = this.env.registry.get(model);
    for (const root of children.keys()) {
      if (bare.has(root) && meta.fields.get(root)?.type === 'many2one') {
        throw new ValidationError(`Expression uses '${root}' both as an id and as a record; write '${root}.id' for the id`);
      }
    }
    for (const name of children.keys()) {
      if (name !== 'id' && !meta.fields.has(name)) throw new ValidationError(`Unknown field '${model}.${name}'`);
    }
    const needed = [...new Set([...children.keys(), ...bare].filter((n) => n !== 'id' && meta.fields.has(n)))];
    const dbIds = [...new Set(entries.map((e) => e.id).filter((id): id is number => id !== null))];
    let dbById = new Map<number, Vals>();
    if (dbIds.length) {
      const readFields = needed.length ? needed : ['id'];
      const dbRows = await this.env.model(model).browse(dbIds).read(readFields);
      if (dbRows.length !== dbIds.length) throw new AccessError(`A related '${model}' record is not readable`);
      dbById = new Map(dbRows.map((r) => [r.id as number, r]));
    }
    if (entries.some((e) => e.id === null)) {
      await this.env.model(model).checkAccess('read');
      if (needed.length) {
        const hidden = await hiddenFields(this.env, model);
        for (const n of needed) {
          if (hidden.has(n)) throw new AccessError(`Field '${model}.${n}' is restricted`);
        }
      }
    }
    const out: Record<string, ExprValue>[] = entries.map((e) => ({ id: e.id }));
    for (const name of needed) {
      const f = meta.fields.get(name)!;
      const sub = children.get(name) ?? new Map();
      const isTraversed = children.has(name) && sub.size > 0;
      if (f.type === 'many2one') {
        if (!isTraversed) {
          for (let i = 0; i < entries.length; i++) {
            const e = entries[i]!;
            const raw = name in e.values ? e.values[name] : dbById.get(e.id!)?.[name];
            out[i]![name] = isPlainObject(raw) && 'id' in raw ? toExprScalar('many2one', raw.id) : toExprScalar('many2one', raw);
          }
          continue;
        }
        const childEntries: OnchangeDraftEntry[] = [];
        const entryIndexByParent = new Map<number, number>();
        for (let i = 0; i < entries.length; i++) {
          const e = entries[i]!;
          const raw = name in e.values ? e.values[name] : dbById.get(e.id!)?.[name];
          if (raw === null || raw === false || raw === undefined) {
            out[i]![name] = null;
          } else if (okRecordId(raw)) {
            entryIndexByParent.set(i, childEntries.length);
            childEntries.push({ id: raw, values: {} });
          } else if (isPlainObject(raw)) {
            const subId = 'id' in raw && okRecordId(raw.id) ? raw.id : null;
            entryIndexByParent.set(i, childEntries.length);
            childEntries.push({ id: subId, values: raw });
          } else {
            throw new ValidationError(`Invalid value for '${model}.${name}'`);
          }
        }
        rows.count += childEntries.length;
        if (rows.count > MAX_ONCHANGE_RELATION_ROWS) throw new ValidationError('Expression relation row quota exceeded');
        const hydrated = await this.hydrateOnchangeEntries(f.comodel!, childEntries, sub, new Set(), visiting, rows);
        for (const [parentIdx, childIdx] of entryIndexByParent) {
          out[parentIdx]![name] = hydrated[childIdx] ?? null;
        }
        continue;
      }
      if (f.type === 'one2many' || f.type === 'many2many') {
        for (let i = 0; i < entries.length; i++) {
          const e = entries[i]!;
          const raw = name in e.values ? e.values[name] : dbById.get(e.id!)?.[name];
          const lineEntries = parseOnchangeX2Many(f, raw, () => {
            const existing = dbById.get(e.id!)?.[name];
            return Array.isArray(existing) ? existing.filter(okRecordId) : [];
          });
          rows.count += lineEntries.length;
          if (rows.count > MAX_ONCHANGE_RELATION_ROWS) throw new ValidationError('Expression relation row quota exceeded');
          if (!isTraversed) {
            const lineDbIds = [...new Set(lineEntries.map((le) => le.id).filter((id): id is number => id !== null))];
            if (lineDbIds.length) {
              const readable = await this.env.model(f.comodel!).browse(lineDbIds).read(['id']);
              if (readable.length !== lineDbIds.length) throw new AccessError(`A related '${f.comodel!}' record is not readable`);
            }
            if (lineEntries.some((le) => le.id === null)) {
              await this.env.model(f.comodel!).checkAccess('read');
            }
            out[i]![name] = lineEntries.map((le) => (le.id !== null ? le.id : toExprObject(le.values)));
          } else {
            out[i]![name] = await this.hydrateOnchangeEntries(f.comodel!, lineEntries, sub, new Set(), visiting, rows);
          }
        }
        continue;
      }
      if (sub.size > 0) throw new ValidationError(`Field '${model}.${name}' is not relational`);
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i]!;
        if (name in e.values) {
          out[i]![name] = toExprScalar(f.type, e.values[name]);
        } else if (f.computeExpr && (e.id === null || Object.keys(e.values).length > 0)) {
          let seen = visiting.get(e);
          if (!seen) {
            seen = new Set();
            visiting.set(e, seen);
          }
          if (!seen.has(name)) {
            seen.add(name);
            try {
              const scope = await this.buildOnchangeScope(model, f.computeExpr, e.id, e.values, visiting, rows);
              const computed = await evaluateEnvExpression(this.env, f.computeExpr, { ...scope, record: scope }, { readOnly: true });
              out[i]![name] = toExprScalar(f.type, computed);
            } finally {
              seen.delete(name);
            }
          } else {
            out[i]![name] = toExprScalar(f.type, dbById.get(e.id!)?.[name]);
          }
        } else {
          out[i]![name] = toExprScalar(f.type, dbById.get(e.id!)?.[name]);
        }
      }
    }
    return out;
  }

  // ----- internal API used by the compute engine -----

  /** Store computed values without triggering write logic (no access check, no write_date). */
  async storeRaw(fname: string, values: Map<number, unknown>): Promise<void> {
    const f = this.field(fname);
    if (values.size > 1 && !f.translate && f.type !== 'binary') {
      // one statement per batch: values travel as text and are cast to the column type
      const ids: number[] = [];
      const texts: (string | null)[] = [];
      for (const [id, v] of values) {
        const c = coerce(f, v);
        ids.push(id);
        texts.push(c === null || c === undefined ? null : c instanceof Date ? c.toISOString() : typeof c === 'string' ? c : String(c));
      }
      await sqlCall(() => this.env.db.query({
        text: `UPDATE "${this.table}" AS t SET "${fname}" = v.val::${columnType(f)} FROM unnest($1::int[], $2::text[]) AS v(id, val) WHERE t.id = v.id`,
        params: [ids, texts],
      }));
      this.env.cache.invalidate(this.model, ids);
      return;
    }
    for (const [id, v] of values) {
      await sqlCall(() => this.env.db.query({
        text: `UPDATE "${this.table}" SET "${fname}" = $1 WHERE id = $2`, params: [coerce(f, v), id],
      }));
    }
    this.env.cache.invalidate(this.model, [...values.keys()]);
  }

  // ----- helpers -----

  /** Changes to x2many fields of these records also change the inverse side (comodel rows). */
  private async affectedWithInverse(changed: Set<string>, x2many: Map<string, X2ManyCommand[]>): Promise<Todo> {
    const todo = await affected(this.env, this.model, changed, this.ids);
    for (const fname of x2many.keys()) {
      const f = this.field(fname);
      const linked = [...new Set([...(await this.readX2many(f)).values()].flat())];
      if (!linked.length) continue;
      if (f.type === 'one2many') {
        mergeTodo(todo, await affected(this.env, f.comodel!, new Set([f.inverseName!]), linked));
      } else {
        // many2many: the reverse field(s) on the comodel sharing this relation table change too
        const co = this.env.registry.get(f.comodel!);
        const reverse = [...co.fields.values()]
          .filter((rf) => rf.type === 'many2many' && rf.relationTable === f.relationTable && rf !== f)
          .map((rf) => rf.name);
        if (reverse.length) mergeTodo(todo, await affected(this.env, f.comodel!, new Set(reverse), linked));
      }
    }
    return todo;
  }

  async checkConstraints(changed: ReadonlySet<string> | 'all'): Promise<void> {
    const source = new RecordsetImpl(this.env.withoutCompanyValues(), this.model, this.ids);
    for (const c of this.meta.def.constraints ?? []) {
      if (!c.check && !c.expression) continue;
      const expressionFields = c.expression ? extractDependencies(c.expression).map((path) => path.split('.')[0]!) : [];
      const changedFields = [...new Set([...(c.fields ?? []), ...expressionFields])];
      if (changed !== 'all' && !c.expression && c.fields?.length && !c.fields.some((f) => changed.has(f))) continue;
      if (changed !== 'all' && c.expression && changedFields.length && !changedFields.some((f) => changed.has(f))) continue;
      try {
        if (c.check) await c.check(source);
        if (c.expression) {
          const dependencies = extractDependencies(c.expression);
          for (const id of this.ids) {
            const record = await expressionRecord(source, id, dependencies);
            if (await evaluateEnvExpression(source.env, c.expression, { ...(record as Record<string, ExprValue>), record: record as ExprValue }, { readOnly: true }) !== true) {
              throw new ValidationError(c.message ?? `Constraint '${c.name}' failed`);
            }
          }
        }
      } catch (err) {
        if (err instanceof ValidationError) throw err;
        throw new ValidationError(c.message ?? (err instanceof Error ? err.message : String(err)));
      }
    }
  }

  private async applyCommands(id: number, f: ResolvedField, cmds: X2ManyCommand[], op: 'create' | 'write' = 'write'): Promise<void> {
    const co = this.env.model(f.comodel!) as RecordsetImpl;
    if (f.type === 'one2many') {
      const inv = f.inverseName!;
      const invRequired = !!co.meta.fields.get(inv)!.required;
      const current = async () => (await co.search([[inv, '=', id]])).ids;
      await this.checkLineVersions(co, inv, id, cmds);
      for (const c of cmds) {
        switch (c.op) {
          case 'create': {
            const engineEnv = co.env.withContext({
              ...co.env.context,
              __samud_engine_set_inverse: new Set([inv]),
            }) as EnvImpl;
            await (engineEnv.model(f.comodel!) as RecordsetImpl).create({ ...c.values, [inv]: id });
            break;
          }
          case 'update': await this.ownedLine(co, inv, id, c.id).write(c.values); break;
          case 'delete': await this.ownedLine(co, inv, id, c.id).unlink(); break;
          case 'unlink': {
            const line = this.ownedLine(co, inv, id, c.id);
            await (invRequired ? line.unlink() : line.write({ [inv]: false }));
            break;
          }
          case 'link': await co.browse(c.id).write({ [inv]: id }); break;
          case 'clear': {
            const lines = co.browse(await current() as number[]);
            await (invRequired ? lines.unlink() : lines.write({ [inv]: false }));
            break;
          }
          case 'set': {
            const keep = new Set(c.ids);
            const drop = (await current()).filter((x) => !keep.has(x));
            const lines = co.browse(drop as number[]);
            await (invRequired ? lines.unlink() : lines.write({ [inv]: false }));
            if (c.ids.length) await co.browse(c.ids).write({ [inv]: id });
            break;
          }
        }
      }
      return;
    }
    // many2many
    const rel = `"${f.relationTable}"`;
    const c1 = `"${f.column1}"`;
    const c2 = `"${f.column2}"`;
    // Only records the user may read can be linked; clear/set leave links to invisible records alone.
    const visible = async (ids: number[]) => new Set((await co.search([['id', 'in', ids]])).ids);
    const link = async (ids: number[]) => {
      ids = [...new Set(ids)];
      if (!ids.length) return;
      const ok = await visible(ids);
      const bad = ids.filter((x) => !ok.has(x));
      if (bad.length) throw new AccessError(`Cannot link ${co.model}(${bad.join(',')}): missing or not readable`);
      await checkPeriodRelationWrite(this.env, f, id, op, true, ids);
      await sqlCall(() => this.env.db.query({
        text: `INSERT INTO ${rel} (${c1}, ${c2}) SELECT $1, x FROM unnest($2::int[]) x ON CONFLICT DO NOTHING`, params: [id, ids],
      }));
    };
    const unlinkRel = async (ids: number[] | null) => {
      if (ids === null && !this.env.su) {
        const current = (await this.env.db.query<{ x: number }>({
          text: `SELECT ${c2} AS x FROM ${rel} WHERE ${c1} = $1`, params: [id],
        })).map((r) => r.x);
        ids = current.length ? [...(await visible(current))] : [];
      }
      await checkPeriodRelationWrite(this.env, f, id, op, false, ids);
      await this.env.db.query(ids === null
        ? { text: `DELETE FROM ${rel} WHERE ${c1} = $1`, params: [id] }
        : { text: `DELETE FROM ${rel} WHERE ${c1} = $1 AND ${c2} = ANY($2)`, params: [id, ids] });
    };
    for (const c of cmds) {
      switch (c.op) {
        case 'create': await link([...(await co.create(c.values)).ids]); break;
        case 'update': await co.browse(c.id).write(c.values); break;
        case 'delete': await co.browse(c.id).unlink(); break;
        case 'unlink': await unlinkRel([c.id]); break;
        case 'link': await link([c.id]); break;
        case 'clear': await unlinkRel(null); break;
        case 'set': await unlinkRel(null); await link(c.ids); break;
      }
    }
  }

  /** Lock only the edited/deleted lines of this parent, in id order, inside the enclosing write.
   * Check the visible rows and operation-specific permissions before inspecting any version. */
  private async checkLineVersions(co: RecordsetImpl, inverse: string, parent: number, cmds: X2ManyCommand[]): Promise<void> {
    const guarded = cmds.filter((cmd): cmd is Extract<X2ManyCommand, { op: 'update' | 'delete' }> =>
      (cmd.op === 'update' || cmd.op === 'delete') && cmd.check_version !== undefined);
    if (!guarded.length) return;
    const ids = [...new Set(guarded.map(cmd => cmd.id))];
    const owned = await co.searchCount([['id', 'in', ids], [inverse, '=', parent]]);
    if (owned !== ids.length) throw new AccessError('Record is unavailable');
    for (const op of ['update', 'delete'] as const) {
      const targets = guarded.filter(cmd => cmd.op === op).map(cmd => cmd.id);
      if (!targets.length) continue;
      const perm = op === 'update' ? 'write' : 'unlink';
      await co.checkAccess(perm);
      await checkRecordRules(this.env, co.model, targets, perm);
    }
    if (co.hasParentPath()) {
      await beginPeriodMutationWait(this.env, co.model);
      await co.lockHierarchy();
    }
    const updates = new Map(guarded.flatMap(cmd => cmd.op === 'update' ? [[cmd.id, cmd.values] as const] : []));
    await preparePeriodRowLock(this.env, co.model, ids, id => updates.get(id), undefined, true);
    const rows = await sqlCall(() => this.env.db.query<{ id: number; version: string }>({
      text: `SELECT id, xmin::text AS version FROM "${co.table}" WHERE id = ANY($1) AND "${inverse}" = $2 ORDER BY id FOR UPDATE`,
      params: [ids, parent],
    }));
    if (rows.length !== ids.length) throw new AccessError('Record is unavailable');
    const versions = new Map(rows.map(row => [row.id, row.version]));
    for (const cmd of guarded) {
      let stale = versions.get(cmd.id) !== cmd.check_version;
      if (!stale && cmd.check_sources) {
        const fields = Object.keys(cmd.check_sources).sort();
        if (fields.some(name => !co.meta.fields.get(name)?.delegated)) throw new ValidationError('Invalid delegated field');
        const line = co.browse(cmd.id) as RecordsetImpl;
        const [snapshot] = await line.readSnapshot(fields, true, true, cmd.op === 'update' ? cmd.values : undefined);
        const sources = snapshot._source_versions as Record<string, string> | undefined;
        stale = fields.some(name => sources?.[name] !== cmd.check_sources![name]);
      }
      if (stale) {
        // A concurrent writer may have changed company/rule fields while we waited.
        await checkRecordRules(this.env, co.model, [cmd.id], 'read');
        await checkRecordRules(this.env, co.model, [cmd.id], cmd.op === 'update' ? 'write' : 'unlink');
        throw new ConcurrencyError(`Record ${co.model}(${cmd.id}) was modified by another user; reload and try again`);
      }
    }
  }

  /** A one2many line must belong to the parent record being edited. */
  private ownedLine(co: RecordsetImpl, inv: string, owner: number, lineId: number): Recordset {
    return {
      write: async (v: Vals) => this.assertOwned(co, inv, owner, lineId).then(() => co.browse(lineId).write(v)),
      unlink: async () => this.assertOwned(co, inv, owner, lineId).then(() => co.browse(lineId).unlink()),
    } as Recordset;
  }

  private async assertOwned(co: RecordsetImpl, inv: string, owner: number, lineId: number): Promise<void> {
    const n = await co.searchCount([['id', '=', lineId], [inv, '=', owner]]);
    if (!n) throw new ValidationError(`${co.model}(${lineId}) is not a line of ${this.model}(${owner})`);
  }

  private async withDefaults(vals: Vals): Promise<Vals> {
    const out = { ...vals };
    const stored = await this.permittedDefaults(await defaultsProvider()?.(this.env, this.model));
    for (const f of this.meta.fields.values()) {
      if (f.name in out || MAGIC.has(f.name) || f.name === 'parent_path' || isComputed(f as ResolvedField)) continue;
      const contextKey = 'default_' + f.name;
      if (Object.hasOwn(this.env.context, contextKey)) {
        out[f.name] = this.env.context[contextKey];
      } else if (stored?.has(f.name)) {
        out[f.name] = stored.get(f.name);
      } else if (f.defaultExpr !== undefined) {
        out[f.name] = await evaluateEnvExpression(this.env, f.defaultExpr) as unknown;
      } else if (f.default !== undefined) {
        out[f.name] = typeof f.default === 'function' ? await (f.default as (e: unknown) => unknown)(this.env) : f.default;
      }
    }
    return out;
  }

  private async validateCompanyLinks(vals: Vals, id?: number): Promise<void> {
    const companyField = this.meta.fields.get('company_id');
    if (companyField && companyField.type !== 'many2one') return;
    const names = [...this.meta.fields.entries()]
      .filter(([, field]) => field.checkCompany && field.type === 'many2one')
      .filter(([name]) => name in vals || 'company_id' in vals || id === undefined)
      .map(([name]) => name);
    if (!names.length) return;
    let companyId = vals.company_id;
    let current: Vals | undefined;
    if (id && (!('company_id' in vals) || names.some((name) => !(name in vals)))) {
      const requested = ['company_id', ...names].filter((name) => this.meta.fields.has(name));
      current = (await this.browse(id).read(requested))[0];
      if (!('company_id' in vals)) companyId = current?.company_id;
    }
    if (companyId === false) companyId = null;
    const security = this.env.su ? undefined : await userSecurity(this.env);
    const activeCompanies = security?.companyIds ?? this.env.companyIds;
    const allowed = companyId == null ? activeCompanies : [companyId as number];
    if (!this.env.su && companyId != null && !security?.allowedCompanyIds.includes(companyId as number)) {
      throw new ValidationError('Record belongs to a company the caller cannot access');
    }
    for (const name of names) {
      const targetId = Object.hasOwn(vals, name) ? vals[name] : current?.[name];
      if (targetId === null || targetId === undefined || targetId === false) continue;
      const field = this.field(name);
      const targetModel = this.env.registry.get(field.comodel!);
      if (!targetModel.fields.has('company_id')) continue;
      const target = await this.env.model(field.comodel!).browse(targetId as number).read(['company_id']);
      const targetCompany = target[0]?.company_id;
      if (targetCompany !== null && targetCompany !== undefined &&
          (!this.env.su && !allowed.length || allowed.length > 0 && !allowed.includes(targetCompany as number))) {
        throw new ValidationError(`Field '${name}' belongs to another company`);
      }
    }
  }

  private async validateParentLink(vals: Vals): Promise<void> {
    if (!this.hasParentPath() || vals.parent_id === null || vals.parent_id === undefined || vals.parent_id === false) return;
    if (!Number.isSafeInteger(vals.parent_id) || (vals.parent_id as number) <= 0) throw new ValidationError('Invalid parent_id');
    await this.env.model(this.model).browse(vals.parent_id as number).read(['id']);
  }

  private hasParentPath(): boolean {
    return this.meta.fields.get('parent_id')?.type === 'many2one' &&
      this.meta.fields.get('parent_id')?.comodel === this.model &&
      ['char', 'text'].includes(this.meta.fields.get('parent_path')?.type ?? '');
  }

  /**
   * Recompute parent_path of one record from its parent's stored path and rewrite its descendants'
   * prefixes in one statement (only the affected subtree). Falls back to a full rebuild when paths
   * are missing (legacy rows).
   */
  private async repathSubtree(id: number): Promise<void> {
    await this.lockHierarchy();
    const [row] = await this.env.db.query<{ parent_id: number | null; parent_path: string | null; parent_parent_path: string | null }>({
      text: `SELECT t.parent_id, t.parent_path, p.parent_path AS parent_parent_path FROM "${this.table}" t LEFT JOIN "${this.table}" p ON p.id = t.parent_id WHERE t.id = $1 FOR UPDATE OF t`,
      params: [id],
    });
    if (!row) return;
    if (row.parent_id !== null && row.parent_parent_path === null) return this.updateParentPaths();
    const parentPath = row.parent_id === null ? '' : row.parent_parent_path!;
    if (row.parent_id === id || parentPath.split('/').includes(String(id))) throw new ValidationError('Parent hierarchy cannot contain a cycle');
    const path = `${parentPath}${id}/`;
    if (row.parent_path === path) return;
    if (row.parent_path === null) {
      await this.env.db.query({ text: `UPDATE "${this.table}" SET parent_path = $1 WHERE id = $2`, params: [path, id] });
      const [child] = await this.env.db.query({ text: `SELECT 1 FROM "${this.table}" WHERE parent_id = $1 LIMIT 1`, params: [id] });
      if (child) await this.updateParentPaths();
    } else {
      // paths contain only digits and '/', so LIKE needs no escaping
      await this.env.db.query({
        text: `UPDATE "${this.table}" SET parent_path = $1 || substr(parent_path, length($2::text) + 1) WHERE parent_path LIKE $2::text || '%'`,
        params: [path, row.parent_path],
      });
    }
    this.env.cache.invalidate(this.model);
  }

  /**
   * Serialize hierarchy changes per table (transaction-scoped advisory lock, re-entrant): two
   * concurrent moves could otherwise each pass the cycle check on stale paths (A under B and
   * B under A) or rewrite a subtree from a parent path that is being rewritten.
   */
  private async lockHierarchy(): Promise<void> {
    await sqlCall(() => this.env.db.query({ text: `SELECT pg_advisory_xact_lock(hashtext('nx.parent_path'), hashtext($1::text))`, params: [this.table] }));
  }

  /** After deletion: re-root surviving descendants of the deleted records (e.g. ondelete set null). */
  private async repathOrphans(oldPaths: (string | null)[]): Promise<void> {
    if (oldPaths.some((p) => p === null)) return this.updateParentPaths();
    if (!oldPaths.length) return;
    const survivors = await this.env.db.query<{ id: number; parent_id: number | null; parent_path: string }>({
      text: `SELECT id, parent_id, parent_path FROM "${this.table}" WHERE parent_path LIKE ANY($1::text[])`,
      params: [oldPaths.map((p) => `${p}%`)],
    });
    const ids = new Set(survivors.map((r) => r.id));
    for (const r of survivors) if (r.parent_id === null || !ids.has(r.parent_id)) await this.repathSubtree(r.id);
  }

  private async updateParentPaths(): Promise<void> {
    const rows = await this.env.db.query<{ id: number; parent_id: number | null; parent_path: string | null }>({
      text: `SELECT id, parent_id, parent_path FROM "${this.table}"`, params: [],
    });
    const byId = new Map(rows.map((row) => [row.id, row]));
    const resolved = new Map<number, string>();
    const pathFor = (id: number): string => {
      const chain: number[] = [];
      const active = new Set<number>();
      let cursor: number | null = id;
      while (cursor !== null && !resolved.has(cursor)) {
        if (active.has(cursor)) throw new ValidationError('Parent hierarchy cannot contain a cycle');
        const row = byId.get(cursor);
        if (!row) throw new ValidationError('Parent record does not exist');
        active.add(cursor);
        chain.push(cursor);
        cursor = row.parent_id;
      }
      let path = cursor === null ? '' : resolved.get(cursor)!;
      while (chain.length) {
        const current = chain.pop()!;
        path += String(current) + '/';
        resolved.set(current, path);
      }
      return resolved.get(id)!;
    };
    for (const row of rows) {
      const path = pathFor(row.id);
      if (row.parent_path !== path) await this.env.db.query({
        text: `UPDATE "${this.table}" SET parent_path = $1 WHERE id = $2`,
        params: [path, row.id],
      });
    }
    this.env.cache.invalidate(this.model);
  }

  /** Create or update delegated parents under the caller's access checks. */
  private async delegateValues(vals: Vals, creating: boolean): Promise<Vals> {
    const own = { ...vals };
    for (const [model, via] of Object.entries(this.meta.def.delegates ?? {})) {
      const parentValues: Vals = {};
      for (const [name, value] of Object.entries(vals)) {
        const route = this.meta.fields.get(name)?.delegated;
        if (route?.via === via) { parentValues[route.field] = value; delete own[name]; }
      }
      let parentId = own[via];
      if (!creating && !(via in own) && Object.keys(parentValues).length) parentId = (await this.read([via]))[0][via];
      if (!creating && !(via in own) && !Object.keys(parentValues).length) continue;
      const parent = this.env.model(model);
      if (creating && (!(via in own) || own[via] === null || own[via] === false)) {
        parentId = (await parent.create(parentValues)).ids[0];
        own[via] = parentId;
      } else {
        if (!Number.isSafeInteger(parentId) || (parentId as number) <= 0) throw new ValidationError(`Delegation link '${via}' is required`);
        const target = parent.browse(parentId as number);
        await target.read(['id']);
        if (Object.keys(parentValues).length) await target.write(parentValues);
      }
    }
    return own;
  }

  /** Round configured monetary fields using the caller-visible currency's increment. */
  private async roundMonetaryValues(vals: Vals, id?: number): Promise<Vals> {
    const out = { ...vals };
    for (const f of this.meta.fields.values()) {
      if (f.delegated || isComputed(f) || !f.currencyField || (!(f.name in vals) && !(f.currencyField in vals))) continue;
      let amount = vals[f.name];
      let currency = vals[f.currencyField];
      if (id && (!(f.name in vals) || !(f.currencyField in vals))) {
        const fields = [f.name, f.currencyField].filter(n => !(n in vals));
        const current = (await this.browse(id).read(fields))[0];
        if (!(f.name in vals)) amount = current[f.name];
        if (!(f.currencyField in vals)) currency = current[f.currencyField];
      }
      if (amount === null || amount === undefined || amount === false) continue;
      if (typeof amount !== 'number' || !Number.isFinite(amount) || !Number.isSafeInteger(currency) || (currency as number) <= 0) {
        throw new ValidationError(`Field '${f.name}' requires a valid value and currency`);
      }
      const currencyField = this.field(f.currencyField);
      const rows = await this.env.model(currencyField.comodel!).browse(currency as number).read(['rounding']);
      const increment = rows[0]?.rounding;
      if (typeof increment !== 'number') throw new ValidationError(`Invalid currency rounding for '${f.name}'`);
      out[f.name] = roundMonetary(amount, increment);
    }
    return out;
  }

  /**
   * A new or changed many2one must not point at an archived record (opted-in models only: `activeField` set). A value
   * that is already stored passes, because the web form sends every field on save. A superuser and a server script
   * (`allowArchivedLinks`, never settable from a request) copy links between existing records, so they are not checked.
   * Only stored columns are checked: a non-stored related/computed many2one has no column of its own to point anywhere.
   * Not checked either: company-dependent many2one fields, and nothing locks the target row, so an archive that lands
   * between this check and the write can still be linked (accepted, see the design note of #52).
   * Only a value that can be a row id is looked up (a positive 32-bit integer): anything else (1.5, 1e20, NaN, -1, 0) is
   * left to coerce() and the foreign key, which report it exactly as for a many2one that is not opted in.
   */
  private archivedLinkEntries(vals: Vals): Map<string, { flag: string; table: string; links: [string, number][] }> {
    const byModel = new Map<string, { flag: string; table: string; links: [string, number][] }>();
    for (const [name, value] of Object.entries(vals)) {
      const field = this.meta.fields.get(name);
      if (field?.type !== 'many2one' || !isColumn(field) || !field.comodel || !isRowId(value)) continue;
      const target = this.env.registry.get(field.comodel);
      const flag = target.def.activeField === undefined ? null : activeFieldOf(target);
      if (!flag || !target.table) continue;
      const entry = byModel.get(field.comodel) ?? { flag, table: target.table, links: [] };
      entry.links.push([name, value]);
      byModel.set(field.comodel, entry);
    }
    return byModel;
  }

  /** Which of `ids` are archived in `comodel`: ids not seen yet by this call are looked up together in one query. */
  private async archivedAmong(
    comodel: string, flag: string, table: string, ids: Iterable<number>, cache: ArchivedLinkCache,
  ): Promise<ReadonlySet<number>> {
    const seen = cache.get(comodel) ?? { checked: new Set<number>(), archived: new Set<number>() };
    cache.set(comodel, seen);
    const missing = [...new Set(ids)].filter((id) => !seen.checked.has(id));
    if (missing.length) {
      const rows = await sqlCall(() => this.env.db.query<{ id: number }>({
        text: `SELECT id FROM "${table}" WHERE id = ANY($1) AND "${flag}" IS NOT TRUE`,
        params: [missing],
      }));
      for (const row of rows) seen.archived.add(Number(row.id));
      for (const id of missing) seen.checked.add(id);
    }
    return seen.archived;
  }

  /** Looks up the archived state of every explicit link of a batch create at once: one query per comodel, not one per row. */
  private async prefetchArchivedLinks(rows: Vals[]): Promise<ArchivedLinkCache> {
    const cache: ArchivedLinkCache = new Map();
    if (this.env.su || this.env.context.allowArchivedLinks === true) return cache;
    const byModel = new Map<string, { flag: string; table: string; ids: Set<number> }>();
    for (const row of rows) {
      for (const [comodel, { flag, table, links }] of this.archivedLinkEntries(row)) {
        const entry = byModel.get(comodel) ?? { flag, table, ids: new Set<number>() };
        for (const [, id] of links) entry.ids.add(id);
        byModel.set(comodel, entry);
      }
    }
    for (const [comodel, { flag, table, ids }] of byModel) await this.archivedAmong(comodel, flag, table, ids, cache);
    return cache;
  }

  private async validateArchivedLinks(vals: Vals, creating: boolean, cache: ArchivedLinkCache): Promise<void> {
    if (this.env.su || this.env.context.allowArchivedLinks === true) return;
    for (const [comodel, { flag, table, links }] of this.archivedLinkEntries(vals)) {
      const archived = await this.archivedAmong(comodel, flag, table, links.map(([, id]) => id), cache);
      for (const [name, id] of links) {
        if (!archived.has(id)) continue;
        // on write only a value that differs from the stored one is a new link
        if (!creating) {
          const changed = await sqlCall(() => this.env.db.query({
            text: `SELECT 1 FROM "${this.table}" WHERE id = ANY($1) AND "${name}" IS DISTINCT FROM $2 LIMIT 1`,
            params: [[...this.ids], id],
          }));
          if (!changed.length) continue;
        }
        // the name is read as the caller: a user who cannot read the record (access rights, record rules) learns no name
        let label = `${comodel} #${id}`;
        try {
          const [row] = await this.env.withContext({ activeTest: false }).model(comodel).browse([id]).read(['display_name']);
          if (typeof row?.display_name === 'string' && row.display_name) label = row.display_name;
        } catch (err) {
          if (!(err instanceof EngineError)) throw err;
        }
        throw new ValidationError(`'${label}' is archived; choose an active record or unarchive it.`);
      }
    }
  }

  /** Reference targets must exist and be readable to the caller. */
  private async validateReferences(vals: Vals, creating = false, archivedLinks: ArchivedLinkCache = new Map()): Promise<void> {
    await this.validateArchivedLinks(vals, creating, archivedLinks);
    for (const [name, value] of Object.entries(vals)) {
      const field = this.meta.fields.get(name);
      if (field?.type !== 'reference' || value === null || value === undefined || value === false) continue;
      const match = typeof value === 'string' ? /^([a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*),([1-9][0-9]*)$/.exec(value) : null;
      if (!match || !Number.isSafeInteger(Number(match[2])) || !this.env.registry.models.get(match[1])?.table ||
          (field.selection && !field.selection.some(([model]) => model === match[1]))) {
        throw new ValidationError(`Invalid reference for '${name}'`);
      }
      try {
        if (!(await this.env.withContext({ activeTest: false }).model(match[1]).search([['id', '=', Number(match[2])]])).ids.length) throw new ValidationError(`Invalid reference for '${name}'`);
      } catch (err) {
        if (err instanceof AccessError || err instanceof MissingRecordError) throw new ValidationError(`Invalid reference for '${name}'`);
        throw err;
      }
    }
  }

  /** Validate user values; split into column values and normalized x2many commands. */
  private split(vals: Vals, creating: boolean): { columns: Vals; x2many: Map<string, X2ManyCommand[]>; companyValues: Map<ResolvedField, unknown> } {
    const columns: Vals = {};
    const x2many = new Map<string, X2ManyCommand[]>();
    const companyValues = new Map<ResolvedField, unknown>();
    for (const [k, v] of Object.entries(vals)) {
      const f = this.meta.fields.get(k) ?? this.meta.companyDependentFields?.get(k);
      if (!f) throw new ValidationError(`Unknown field '${this.model}.${k}'`);
      if (MAGIC.has(k)) throw new ValidationError(`Field '${this.model}.${k}' is managed by the engine`);
      if (k === 'parent_path' && this.hasParentPath()) throw new ValidationError(`Field '${this.model}.parent_path' is managed by the engine`);
      if (isComputed(f)) throw new ValidationError(`Field '${this.model}.${k}' is computed and cannot be written`);
      if (f.companyDependent) {
        if (f.readonly) throw new ValidationError(`Company-dependent field '${f.name}' is read-only`);
        if (f.type === 'boolean' && v != null && typeof v !== 'boolean') throw new ValidationError(`Field '${f.name}' expects a boolean`);
        if (['char', 'text', 'html'].includes(f.type) && v != null && v !== false && typeof v !== 'string') {
          throw new ValidationError(`Field '${f.name}' expects text`);
        }
        companyValues.set(f, coerce(f, v));
      } else if (f.type === 'one2many' || f.type === 'many2many') x2many.set(k, toCommands(f, v));
      else columns[k] = coerce(f, v);
    }
    for (const f of this.meta.fields.values()) {
      if (f.delegated || !f.required || MAGIC.has(f.name) || isComputed(f as ResolvedField)) continue;
      if (f.type === 'one2many' || f.type === 'many2many') continue;
      const v = columns[f.name];
      if ((creating || f.name in columns) && (v === null || v === undefined || v === '')) {
        throw new ValidationError(`Field '${f.string ?? f.name}' is required`);
      }
    }
    return { columns, x2many, companyValues };
  }
}

/** Archived-record lookups of one create call: the ids already checked per comodel, and which of them are archived. */
type ArchivedLinkCache = Map<string, { checked: Set<number>; archived: Set<number> }>;

/** Code constraints on fields changed by recomputation (possibly on other records/models). */
async function validateRecomputed(env: EnvImpl, done: Todo): Promise<void> {
  for (const [model, fields] of done) {
    const ids = [...new Set([...fields.values()].flatMap((s) => [...s]))];
    const alive = (await env.sudo().withContext({ activeTest: false }).model(model).search([['id', 'in', ids]])).ids;
    if (alive.length) await (env.model(model).browse([...alive]) as RecordsetImpl).checkConstraints(new Set(fields.keys()));
  }
}

function toCommands(f: ResolvedField, v: unknown): X2ManyCommand[] {
  if (v === false || v === null || v === undefined) return [{ op: 'clear' }];
  if (!Array.isArray(v)) throw new ValidationError(`Field '${f.name}' expects a list of ids or commands`);
  if (v.every((x) => Number.isInteger(x))) {
    // an id outside the int4 row id range never reaches the database (#90)
    if (!v.every(isRowId)) throw new ValidationError(`Field '${f.name}' expects a list of valid record ids`);
    return [{ op: 'set', ids: v as number[] }];
  }
  return v.map((c) => {
    const cmd = c as X2ManyCommand;
    const okId = isRowId;
    if (cmd && typeof cmd === 'object' && 'check_version' in cmd &&
        (f.type !== 'one2many' || (cmd.op !== 'update' && cmd.op !== 'delete') ||
         typeof cmd.check_version !== 'string' || !/^\d{1,10}$/.test(cmd.check_version))) {
      throw new ValidationError(`Invalid row version for '${f.name}'`);
    }
    if (cmd && typeof cmd === 'object' && 'check_sources' in cmd) {
      const checks = cmd.check_sources;
      if (!('check_version' in cmd) || !checks || typeof checks !== 'object' || Array.isArray(checks) ||
          Object.entries(checks).some(([name, token]) => !/^[a-z][a-z0-9_]*$/.test(name) || typeof token !== 'string' ||
            !/^[1-9]\d*:\d{1,10}(?:\/[1-9]\d*:\d{1,10})*$/.test(token))) {
        throw new ValidationError(`Invalid source versions for '${f.name}'`);
      }
    }
    switch (cmd?.op) {
      case 'create': if (cmd.values && typeof cmd.values === 'object') return cmd; break;
      case 'update': if (okId(cmd.id) && cmd.values && typeof cmd.values === 'object') return cmd; break;
      case 'delete': case 'unlink': case 'link': if (okId(cmd.id)) return cmd; break;
      case 'clear': return cmd;
      case 'set': if (Array.isArray(cmd.ids) && cmd.ids.every(okId)) return cmd; break;
    }
    throw new ValidationError(`Invalid command for '${f.name}': ${JSON.stringify(c)}`);
  });
}

/** NX-Expr has no object literal; onchange expressions return [[field, value], ...]. */
function expressionPatch(value: ExprValue): Vals {
  if (!Array.isArray(value)) throw new ValidationError('Onchange expression must return a list of [field, value] pairs');
  const patch: Vals = {};
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || !/^[a-z][a-z0-9_]*$/.test(entry[0])) {
      throw new ValidationError('Onchange expression must return a list of [field, value] pairs');
    }
    patch[entry[0]] = entry[1];
  }
  return patch;
}

function isPlainObject(v: unknown): v is Vals {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date);
}

function okRecordId(x: unknown): x is number {
  return typeof x === 'number' && Number.isSafeInteger(x) && x > 0;
}

function toExprScalar(type: string | undefined, value: unknown): ExprValue {
  if (value === undefined || value === null) return null;
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) return null;
    return type === 'date' ? value.toISOString().slice(0, 10) : value.toISOString();
  }
  if (typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') return value;
  return JSON.parse(JSON.stringify(value)) as ExprValue;
}

function toExprObject(vals: Vals): Record<string, ExprValue> {
  const out: Record<string, ExprValue> = {};
  for (const [k, v] of Object.entries(vals)) out[k] = toExprScalar(undefined, v);
  return out;
}

function collectOnchangePaths(meta: ResolvedModel, paths: readonly string[]): { tree: OnchangePathTree; bare: Set<string> } {
  const tree: OnchangePathTree = new Map();
  const bare = new Set<string>();
  let count = 0;
  for (const path of paths) {
    const parts = path.split('.');
    const f = meta.fields.get(parts[0]!);
    if (!f) continue;
    if (parts.length === 1) {
      bare.add(parts[0]!);
      continue;
    }
    if (f.type !== 'many2one' && f.type !== 'one2many' && f.type !== 'many2many') {
      bare.add(parts[0]!);
      continue;
    }
    if (++count > MAX_ONCHANGE_RELATION_PATHS || parts.length > MAX_ONCHANGE_RELATION_DEPTH) {
      throw new ValidationError('Expression relation quota exceeded');
    }
    let node = tree;
    for (const part of parts) {
      if (!node.has(part)) node.set(part, new Map());
      node = node.get(part)!;
    }
  }
  return { tree, bare };
}

function parseOnchangeX2Many(
  f: ResolvedField,
  rawValue: unknown,
  existingIds: () => number[],
): OnchangeDraftEntry[] {
  if (rawValue === undefined) return existingIds().map((id) => ({ id, values: {} }));
  if (rawValue === false || rawValue === null) return [];
  if (!Array.isArray(rawValue)) throw new ValidationError(`Field '${f.name}' expects a list of ids, commands, or draft records`);
  if (!rawValue.length) return [];
  if (rawValue.every((x) => typeof x === 'number')) {
    if (!rawValue.every(okRecordId)) throw new ValidationError(`Invalid id in '${f.name}'`);
    return rawValue.map((id) => ({ id, values: {} }));
  }
  const hasCommands = rawValue.some((item) => isPlainObject(item) && 'op' in item);
  const firstOp = hasCommands && isPlainObject(rawValue[0]) ? rawValue[0].op : undefined;
  let entries: OnchangeDraftEntry[] = hasCommands && firstOp !== 'clear' && firstOp !== 'set'
    ? existingIds().map((id) => ({ id, values: {} }))
    : [];
  for (const item of rawValue) {
    if (!isPlainObject(item)) throw new ValidationError(`Invalid command for '${f.name}': ${JSON.stringify(item)}`);
    if ('op' in item) {
      const cmd = item as X2ManyCommand;
      switch (cmd.op) {
        case 'create':
          if (!isPlainObject(cmd.values)) throw new ValidationError(`Invalid command for '${f.name}': ${JSON.stringify(item)}`);
          entries.push({ id: null, values: cmd.values });
          break;
        case 'update': {
          if (!okRecordId(cmd.id) || !isPlainObject(cmd.values)) {
            throw new ValidationError(`Invalid command for '${f.name}': ${JSON.stringify(item)}`);
          }
          const existing = entries.find((e) => e.id === cmd.id);
          if (existing) existing.values = { ...existing.values, ...cmd.values };
          else entries.push({ id: cmd.id, values: cmd.values });
          break;
        }
        case 'delete':
        case 'unlink':
          if (!okRecordId(cmd.id)) throw new ValidationError(`Invalid command for '${f.name}': ${JSON.stringify(item)}`);
          entries = entries.filter((e) => e.id !== cmd.id);
          break;
        case 'link':
          if (!okRecordId(cmd.id)) throw new ValidationError(`Invalid command for '${f.name}': ${JSON.stringify(item)}`);
          if (!entries.some((e) => e.id === cmd.id)) entries.push({ id: cmd.id, values: {} });
          break;
        case 'clear':
          entries = [];
          break;
        case 'set':
          if (!Array.isArray(cmd.ids) || !cmd.ids.every(okRecordId)) {
            throw new ValidationError(`Invalid command for '${f.name}': ${JSON.stringify(item)}`);
          }
          entries = cmd.ids.map((id) => ({ id, values: {} }));
          break;
        default:
          throw new ValidationError(`Invalid command for '${f.name}': ${JSON.stringify(item)}`);
      }
      continue;
    }
    if ('id' in item && item.id !== null && item.id !== undefined && item.id !== false) {
      if (!okRecordId(item.id)) throw new ValidationError(`Invalid id in '${f.name}': ${JSON.stringify(item.id)}`);
      const existing = entries.find((e) => e.id === item.id);
      if (existing) existing.values = { ...existing.values, ...item };
      else entries.push({ id: item.id, values: item });
    } else {
      entries.push({ id: null, values: item });
    }
  }
  return entries;
}

/** Map database constraint violations to ValidationError. */
export async function sqlCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const code = (err as { code?: string }).code;
    // never echo raw database messages (constraint names, SQL, values); name the column at most
    const e = err as { column?: string; detail?: string };
    const name = e.column ?? /Key \(([a-z0-9_, ]+)\)/.exec(e.detail ?? '')?.[1];
    const col = name ? ` (${name})` : '';
    if (code === '23505') throw new ValidationError(`Duplicate value for a unique field${col}`);
    if (code === '23514') throw new ValidationError(`A value violates a check constraint${col}`);
    if (code === '23503') throw new ValidationError('A referenced record is missing or still in use');
    if (code === '23502') throw new ValidationError(`Missing required value${col}`);
    // lock conflicts are retryable concurrency failures, not server errors
    if (code === '55P03') throw new ConcurrencyError('The record is locked by another operation; try again', { cause: err });
    if (code === '40P01') throw new ConcurrencyError('Concurrent update conflict (deadlock); try again', { cause: err });
    throw err;
  }
}

function nonNegInt(n: number, what: string): number {
  if (!Number.isInteger(n) || n < 0) throw new EngineError(`Invalid ${what} ${n}`);
  return n;
}

/**
 * Comparable form of a stored or incoming value of a lockAfterCreate field (L3): a many2one is compared by id
 * (read as [id, name], or as {id}), numeric fields by number ('10.00' equals 10), dates by day and datetimes by
 * instant (N-L2: '2026-03-01T10:00:00+07:00' equals '2026-03-01T03:00:00.000Z'), and empty values as null.
 */
function lockKey(f: ResolvedField, v: unknown): string {
  let x: unknown = v;
  if (Array.isArray(x)) x = x[0];
  else if (x && typeof x === 'object' && 'id' in x) x = (x as { id: unknown }).id;
  if (x === '' || (x === false && f.type !== 'boolean')) x = null;
  if (f.type === 'boolean') return JSON.stringify(Boolean(x));
  if (f.type === 'date' || f.type === 'datetime') x = lockMoment(f.type, x);
  if (typeof x === 'string' && ['integer', 'float', 'monetary', 'many2one'].includes(f.type) && x.trim() !== '' && Number.isFinite(Number(x))) {
    x = Number(x);
  }
  return JSON.stringify(x ?? null);
}

const LOCK_MOMENT_RE = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(?::(\d{2})(?:\.(\d+))?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?)?$/i;

/**
 * A date as 'YYYY-MM-DD' and a datetime as a UTC ISO instant at millisecond precision (what read() returns), for the
 * lockAfterCreate comparison. A datetime without a zone is UTC, like the pinned session zone. A value that does not
 * parse is returned unchanged, so it still differs from the stored one and the write is refused.
 */
function lockMoment(type: 'date' | 'datetime', v: unknown): unknown {
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? (type === 'date' ? v.toISOString().slice(0, 10) : v.toISOString()) : null;
  if (typeof v !== 'string') return v;
  const m = LOCK_MOMENT_RE.exec(v.trim());
  if (!m) return v;
  if (type === 'date') return m[1];
  const zone = (m[5] ?? 'Z').toUpperCase();
  const offset = zone.length === 3 && zone !== 'Z' ? `${zone}:00` : zone.length === 5 ? `${zone.slice(0, 3)}:${zone.slice(3)}` : zone;
  const ms = Date.parse(`${m[1]}T${m[2] ?? '00:00'}:${m[3] ?? '00'}.${`${m[4] ?? ''}000`.slice(0, 3)}${offset}`);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : v;
}

/** A value that can be the id of a row: the id column is a 32-bit integer, so a larger or fractional number never reaches the lookup. */
function isRowId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= INT4_MAX;
}

const INT4_MIN = -2147483648;
const INT4_MAX = 2147483647;

function coerce(f: ResolvedField, v: unknown): unknown {
  if (v === null || v === undefined || (v === false && f.type !== 'boolean')) return null;
  if (f.translate && typeof v !== 'string') throw new ValidationError(`Field '${f.name}' expects text`);
  switch (f.type) {
    case 'boolean':
      return Boolean(v);
    case 'integer':
      // INTEGER column (int4): a value outside its range would reach Postgres as a raw "out of range" error (#90)
      if (!Number.isInteger(v) || (v as number) < INT4_MIN || (v as number) > INT4_MAX) throw new ValidationError(`Field '${f.name}' expects an integer`);
      return v;
    case 'many2one':
      // the id column is SERIAL and a many2one is INTEGER (int4): a row id is 1..INT4_MAX
      if (!isRowId(v)) throw new ValidationError(`Field '${f.name}' expects an integer`);
      return v;
    case 'float':
    case 'monetary':
      if (typeof v !== 'number' || !Number.isFinite(v)) throw new ValidationError(`Field '${f.name}' expects a number`);
      return v;
    case 'reference':
      if (typeof v !== 'string' || !/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*,[1-9][0-9]*$/.test(v)) throw new ValidationError(`Invalid reference for '${f.name}'`);
      return v;
    case 'selection':
      if (f.selection && !f.selection.some(([key]) => key === v)) {
        throw new ValidationError(`Invalid value '${String(v)}' for selection '${f.name}'`);
      }
      return v;
    case 'json':
      return JSON.stringify(v);
    default:
      return v;
  }
}

const MAX_LOCK_ROWS = 1_000;
const WRITE_DATE_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:?\d{2})$/;

function lockClause(opts: LockOptions): string {
  if (opts.skipLocked && opts.nowait) throw new ValidationError('skipLocked and nowait cannot be combined');
  // NO KEY UPDATE (what a plain UPDATE takes): serializes lockers, writers and deletes, but does not conflict with the
  // KEY SHARE lock an insert takes on a row it references. With FOR UPDATE, two transactions that each inserted a child
  // of one parent (e.g. two credit notes of one invoice) and then locked the parent deadlocked (#105).
  return `FOR NO KEY UPDATE OF t${opts.skipLocked ? ' SKIP LOCKED' : opts.nowait ? ' NOWAIT' : ''}`;
}

function normalize(f: ResolvedField, v: unknown, lang?: string): unknown {
  if (v === undefined || v === null) return null;
  if (f.translate) {
    const translations = v as Record<string, unknown>;
    return translations[translationLanguage(lang)] ?? translations.en_US ?? null;
  }
  if (f.type === 'date' && v instanceof Date && Number.isFinite(v.getTime())) return v.toISOString().slice(0, 10);
  if ((f.type === 'monetary' || f.type === 'float') && typeof v === 'string') return Number(v);
  return v;
}
