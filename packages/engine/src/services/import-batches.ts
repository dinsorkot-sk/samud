import { AccessError, ValidationError, type Env, type ResolvedModel, type SqlDriver } from '../contracts/index.js';
import type { EnvImpl } from '../orm/env.js';
import { companyValueTableName } from '../schema/sync.js';
import { assertSystem, positiveInt, tenantDriver } from './common.js';
import { ensureDataTransferTables, modelMeta, visibleIds } from './data-transfer.js';

/**
 * Undo of a data import. Every import remembers the records it created (nx_import_batch / nx_import_record);
 * undo deletes exactly those, all or nothing, with the caller's own rights. Records an import updated keep
 * their new values: their old values are not stored.
 */

/** Batches older than this can no longer be undone and are dropped by the next import. */
export const IMPORT_UNDO_DAYS = 90;
const MAX_BLOCKERS = 20;
const LIST_LIMIT = 10;

export interface ImportBatch {
  id: number;
  model: string;
  fileName: string | null;
  createdAt: string;
  created: number;
  updated: number;
  undone: boolean;
  /** Imported by the caller (administrators also see the imports of others). */
  own: boolean;
}

export interface UndoBlocker {
  /** edited: changed since the import; used: another record points at it; restricted: outside the caller's rights */
  reason: 'edited' | 'used' | 'restricted';
  model: string;
  /** Name of the imported record, when the caller may read it. */
  name: string | null;
  /** Model of the record that uses it, or 'attachment' for a file somebody added; absent when the caller may not read that model. */
  usedBy?: string;
  /** Description of that model. */
  usedByLabel?: string;
}
export interface UndoResult { ok: boolean; removed: number; blockers: UndoBlocker[] }

type Members = Map<string, Set<number>>;
/** `field` is set for links kept in a relation table: they do not touch the write date of either record. */
interface Reference { model: string; id: number; target: number; field?: string }

/** Records that point at `ids` of `model`, whatever the caller may see. `sameTransaction`: only rows created by this transaction. */
async function references(env: Env, db: SqlDriver, model: string, ids: number[], sameTransaction = false): Promise<Reference[]> {
  const registry = (env as EnvImpl).registry;
  const recent = sameTransaction ? ' AND create_date = now()' : '';
  const out: Reference[] = [];
  for (const meta of registry.models.values()) {
    if (!meta.table) continue;
    for (const f of meta.fields.values()) {
      if (f.delegated || f.compute || f.computeExpr || f.related) continue;
      let rows: { id: number; target: number | string }[] = [];
      if (f.type === 'many2one' && f.comodel === model) {
        rows = await db.query({ text: `SELECT id, "${f.name}" AS target FROM "${meta.table}" WHERE "${f.name}" = ANY($1)${recent}`, params: [ids] });
      } else if (f.type === 'reference') {
        rows = await db.query({
          text: `SELECT id, split_part("${f.name}", ',', 2) AS target FROM "${meta.table}" WHERE "${f.name}" = ANY($1)${recent}`,
          params: [ids.map((id) => `${model},${id}`)],
        });
      } else if (f.type === 'many2many' && f.comodel === model) {
        const made = sameTransaction ? ` AND "${f.column1}" IN (SELECT id FROM "${meta.table}" WHERE create_date = now())` : '';
        rows = await db.query({ text: `SELECT "${f.column1}" AS id, "${f.column2}" AS target FROM "${f.relationTable}" WHERE "${f.column2}" = ANY($1)${made}`, params: [ids] });
      }
      for (const r of rows) out.push({ model: meta.name, id: Number(r.id), target: Number(r.target), ...(f.type === 'many2many' ? { field: f.name } : {}) });
    }
    // values kept per company live in a table of their own
    for (const f of sameTransaction ? [] : meta.companyDependentFields?.values() ?? []) {
      if (f.type !== 'many2one' || f.comodel !== model) continue;
      const rows = await db.query<{ id: number; target: number }>({
        text: `SELECT record_id AS id, value AS target FROM "${companyValueTableName(meta.table, f.name)}" WHERE value = ANY($1)`, params: [ids],
      });
      for (const r of rows) out.push({ model: meta.name, id: Number(r.id), target: Number(r.target) });
    }
  }
  return out;
}

/** Records this transaction created that `ids` of `model` point at. */
async function createdTargets(env: Env, db: SqlDriver, model: string, ids: number[]): Promise<Members> {
  const meta = modelMeta(env, model);
  const out: Members = new Map();
  for (const f of meta.fields.values()) {
    if ((f.type !== 'many2one' && f.type !== 'many2many') || f.delegated || f.compute || f.computeExpr || f.related) continue;
    const table = (env as EnvImpl).registry.models.get(f.comodel!)?.table;
    if (!table) continue;
    const linked = f.type === 'many2one'
      ? `SELECT "${f.name}" FROM "${meta.table}" WHERE id = ANY($1)`
      : `SELECT "${f.column2}" FROM "${f.relationTable}" WHERE "${f.column1}" = ANY($1)`;
    const rows = await db.query<{ id: number }>({ text: `SELECT id FROM "${table}" WHERE create_date = now() AND id IN (${linked})`, params: [ids] });
    for (const r of rows) out.set(f.comodel!, (out.get(f.comodel!) ?? new Set()).add(Number(r.id)));
  }
  return out;
}

/** The models in the order undo must delete them: whatever points at another goes first, links that forbid deletion above all. */
async function deletionOrder(env: Env, db: SqlDriver, members: Members): Promise<string[]> {
  const links: { from: string; to: string; hard: boolean }[] = [];
  for (const [from, ids] of members) {
    const meta = modelMeta(env, from);
    for (const f of meta.fields.values()) {
      const targets = f.type === 'many2one' && f.comodel !== from ? members.get(f.comodel!) : undefined;
      if (!targets || f.delegated || f.compute || f.computeExpr || f.related) continue;
      const found = await db.query({ text: `SELECT 1 FROM "${meta.table}" WHERE id = ANY($1) AND "${f.name}" = ANY($2) LIMIT 1`, params: [[...ids], [...targets]] });
      if (found.length) links.push({ from, to: f.comodel!, hard: f.ondelete === 'restrict' });
    }
  }
  const left = [...members.keys()];
  const out: string[] = [];
  while (left.length) {
    const free = (hardOnly: boolean) => left.find((name) => !links.some((l) => l.to === name && left.includes(l.from) && (l.hard || !hardOnly)));
    const next = free(false) ?? free(true) ?? left[0]!;
    out.push(next);
    left.splice(left.indexOf(next), 1);
  }
  return out;
}

/** Comments and activities added to the records after the import. They link by model name and are deleted with the record. */
async function laterDiscussion(env: Env, db: SqlDriver, batch: number, model: string, ids: number[]): Promise<Reference[]> {
  const out: Reference[] = [];
  for (const [name, column] of [['mail.message', 'model'], ['mail.activity', 'res_model']] as const) {
    const table = (env as EnvImpl).registry.models.get(name)?.table;
    if (!table) continue;
    const rows = await db.query<{ id: number; target: number }>({
      text: `SELECT m.id, m.res_id AS target FROM "${table}" m JOIN nx_import_batch b ON b.id = $1
        WHERE m."${column}" = $2 AND m.res_id = ANY($3) AND m.create_date > b.create_date`,
      params: [batch, model, ids],
    });
    for (const r of rows) out.push({ model: name, id: Number(r.id), target: Number(r.target) });
  }
  return out;
}

async function withAttachments(db: SqlDriver, model: string, ids: number[]): Promise<number[]> {
  const [table] = await db.query<{ ok: boolean }>({ text: `SELECT to_regclass('nx_attachment') IS NOT NULL AS ok`, params: [] });
  if (!table?.ok) return [];
  const rows = await db.query<{ id: number | string }>({
    text: `SELECT DISTINCT record_id AS id FROM nx_attachment WHERE model = $1 AND record_id = ANY($2)`, params: [model, ids],
  });
  return rows.map((r) => Number(r.id));
}

/** Remembers what an import created; call at the end of its transaction. Returns the batch id. */
export async function recordImportBatch(
  env: Env, model: string, made: readonly { model: string; id: number }[], info: { fileName?: string; updated: number },
): Promise<number> {
  const db = tenantDriver(env);
  await db.query({ text: `DELETE FROM nx_import_batch WHERE create_date < now() - make_interval(days => $1)`, params: [IMPORT_UNDO_DAYS] });
  const [batch] = await db.query<{ id: number | string }>({
    text: `INSERT INTO nx_import_batch(model, user_id, file_name, created, updated) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    params: [model, env.uid, info.fileName?.slice(0, 255) ?? null, made.length, info.updated],
  });
  const members: Members = new Map();
  let fresh: Members = new Map();
  for (const m of made) fresh.set(m.model, (fresh.get(m.model) ?? new Set()).add(m.id));
  // records that automations created for the imported ones, on either side of a link, belong to the import as well
  while (fresh.size) {
    for (const [name, ids] of fresh) {
      const known = members.get(name) ?? new Set<number>();
      ids.forEach((id) => known.add(id));
      members.set(name, known);
    }
    const next: Members = new Map();
    for (const [name, ids] of fresh) {
      for (const ref of await references(env, db, name, [...ids], true)) {
        if (!members.get(ref.model)?.has(ref.id)) next.set(ref.model, (next.get(ref.model) ?? new Set()).add(ref.id));
      }
      for (const [targetModel, targets] of await createdTargets(env, db, name, [...ids])) {
        for (const id of targets) if (!members.get(targetModel)?.has(id)) next.set(targetModel, (next.get(targetModel) ?? new Set()).add(id));
      }
    }
    fresh = next;
  }
  for (const [seq, name] of (await deletionOrder(env, db, members)).entries()) {
    const ids = members.get(name)!;
    await db.query({
      text: `INSERT INTO nx_import_record(batch_id, seq, model, res_id, write_date)
        SELECT $1, $2, $3, t.id, t.write_date FROM "${modelMeta(env, name).table}" t WHERE t.id = ANY($4)`,
      params: [batch!.id, seq, name, [...ids]],
    });
    // links that came with the import, such as the tags in the file, are not a later use
    const links = (await references(env, db, name, [...ids])).filter((ref) => ref.field && !members.get(ref.model)?.has(ref.id));
    if (links.length) {
      await db.query({
        text: `INSERT INTO nx_import_link(batch_id, model, field, res_id, target)
          SELECT $1, u.model, u.field, u.res_id, u.target FROM unnest($2::text[], $3::text[], $4::int[], $5::int[]) AS u(model, field, res_id, target) ON CONFLICT DO NOTHING`,
        params: [batch!.id, links.map((l) => l.model), links.map((l) => l.field), links.map((l) => l.id), links.map((l) => l.target)],
      });
    }
  }
  return Number(batch!.id);
}

export class ImportBatchService {
  constructor(private readonly env: Env) {}

  private async isAdmin(): Promise<boolean> {
    try { await assertSystem(this.env); return true; } catch (error) { if (error instanceof AccessError) return false; throw error; }
  }

  /** Latest imports into a model that can still be shown: the caller's own, or everybody's for administrators. */
  async list(model: string): Promise<ImportBatch[]> {
    modelMeta(this.env, model);
    await this.env.model(model).checkAccess('read');
    await ensureDataTransferTables(this.env);
    const rows = await tenantDriver(this.env).query<{
      id: number | string; model: string; user_id: number | string; file_name: string | null; created: number; updated: number; create_date: Date | string; undone: boolean;
    }>({
      text: `SELECT id, model, user_id, file_name, created, updated, create_date, undone_date IS NOT NULL AS undone FROM nx_import_batch
        WHERE model = $1 AND ($2 OR user_id = $3) AND create_date >= now() - make_interval(days => $4) ORDER BY id DESC LIMIT ${LIST_LIMIT}`,
      params: [model, await this.isAdmin(), this.env.uid, IMPORT_UNDO_DAYS],
    });
    return rows.map((r) => ({
      id: Number(r.id), model: r.model, fileName: r.file_name, createdAt: new Date(r.create_date).toISOString(),
      created: Number(r.created), updated: Number(r.updated), undone: r.undone, own: Number(r.user_id) === this.env.uid,
    }));
  }

  /** Deletes the records one import created, or nothing when any of them was edited, is in use or is out of reach. */
  async undo(model: string, id: number): Promise<UndoResult> {
    positiveInt(id, 'import id');
    modelMeta(this.env, model);
    await this.env.model(model).checkAccess('unlink');
    await ensureDataTransferTables(this.env);
    const admin = await this.isAdmin();
    return this.env.transaction(async (env) => {
      const db = tenantDriver(env);
      const [batch] = await db.query<{ undone: boolean }>({
        text: `SELECT undone_date IS NOT NULL AS undone FROM nx_import_batch WHERE id = $1 AND model = $2 AND ($3 OR user_id = $4)
          AND create_date >= now() - make_interval(days => $5) FOR UPDATE`,
        params: [id, model, admin, env.uid, IMPORT_UNDO_DAYS],
      });
      if (!batch) throw new AccessError('This import is unavailable');
      if (batch.undone) throw new ValidationError('This import was already undone');

      const names = await db.query<{ model: string }>({
        text: `SELECT model FROM nx_import_record WHERE batch_id = $1 GROUP BY model ORDER BY min(seq)`, params: [id],
      });
      const live: Members = new Map();
      const blockers: UndoBlocker[] = [];
      const block = async (reason: UndoBlocker['reason'], name: string, res: number, usedBy?: string) => {
        if (blockers.length >= MAX_BLOCKERS) return;
        const shown = usedBy && await this.readable(env, usedBy);
        blockers.push({ reason, model: name, name: await this.label(env, name, res), ...(shown ? { usedBy, usedByLabel: (env as EnvImpl).registry.models.get(usedBy!)?.def.description ?? usedBy } : {}) });
      };
      // deleting takes the hierarchy lock before row locks; keep that order here
      const trees = names.map((n) => (env as EnvImpl).registry.models.get(n.model)).filter((m) => m?.table && m.fields.has('parent_path')).map((m) => m!.table!).sort();
      for (const table of trees) await db.query({ text: `SELECT pg_advisory_xact_lock(hashtext('nx.parent_path'), hashtext($1::text))`, params: [table] });
      for (const { model: name } of names) {
        const meta: ResolvedModel | undefined = (env as EnvImpl).registry.models.get(name);
        if (!meta?.table) continue; // the model was removed since, and its records with it
        // FOR UPDATE also holds back new references: a foreign key check needs a share lock on the row
        const rows = await db.query<{ id: number; edited: boolean }>({
          text: `SELECT t.id, t.write_date IS DISTINCT FROM r.write_date AS edited FROM "${meta.table}" t
            JOIN nx_import_record r ON r.batch_id = $1 AND r.model = $2 AND r.res_id = t.id ORDER BY t.id FOR UPDATE OF t`,
          params: [id, name],
        });
        if (!rows.length) continue;
        const ids = rows.map((r) => Number(r.id));
        live.set(name, new Set(ids));
        const visible = await visibleIds(env, name, ids);
        for (const r of rows) {
          if (!visible.has(Number(r.id))) await block('restricted', name, Number(r.id));
          else if (r.edited) await block('edited', name, Number(r.id));
        }
      }
      const linkKey = (ref: { model: string; field?: string; id: number; target: number }) => [ref.model, ref.field, ref.id, ref.target].join('\u0000');
      const imported = new Set((await db.query<{ model: string; field: string; id: number; target: number }>({
        text: `SELECT model, field, res_id AS id, target FROM nx_import_link WHERE batch_id = $1`, params: [id],
      })).map(linkKey));
      for (const [name, ids] of live) {
        const reported = new Set<string>();
        for (const ref of [...await references(env, db, name, [...ids]), ...await laterDiscussion(env, db, id, name, [...ids])]) {
          if (ref.field && imported.has(linkKey(ref))) continue;
          const key = `${ref.model}\u0000${ref.target}`;
          if (live.get(ref.model)?.has(ref.id) || reported.has(key)) continue;
          reported.add(key);
          await block('used', name, ref.target, ref.model);
        }
        for (const target of await withAttachments(db, name, [...ids])) await block('used', name, target, 'attachment');
      }
      if (blockers.length) return { ok: false, removed: 0, blockers };

      let removed = 0;
      for (const [name, ids] of live) {
        // an earlier deletion may already have cascaded to some of these
        const rows = await db.query<{ id: number }>({ text: `SELECT id FROM "${modelMeta(env, name).table}" WHERE id = ANY($1)`, params: [[...ids]] });
        if (rows.length) await env.model(name).browse(rows.map((r) => Number(r.id))).unlink();
        await db.query({ text: `DELETE FROM nx_model_data WHERE model = $1 AND res_id = ANY($2)`, params: [name, [...ids]] });
        removed += ids.size;
      }
      await db.query({ text: `UPDATE nx_import_batch SET undone_date = now() WHERE id = $1`, params: [id] });
      return { ok: true, removed, blockers: [] };
    });
  }

  private async readable(env: Env, model: string): Promise<boolean> {
    // on a record the caller sees these are visible to them, though the models themselves are not
    if (['attachment', 'mail.message', 'mail.activity'].includes(model)) return true;
    try { await env.model(model).checkAccess('read'); return true; } catch (error) { if (error instanceof AccessError) return false; throw error; }
  }

  private async label(env: Env, model: string, id: number): Promise<string | null> {
    if (!(await visibleIds(env, model, [id])).has(id)) return null;
    const [row] = await env.withContext({ activeTest: false }).model(model).browse(id).read(['display_name']);
    return String(row?.display_name ?? id);
  }
}
