import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { ButtonService, ModuleCatalog, baseModule } from '../../src/index.js';
import type { CompiledSql } from '../../src/contracts/index.js';
import { installAccountingProof } from '../accounting-nocode-fixture.js';
import { pgManager, pgUrl } from './helpers.js';

const run = process.env.SAMUD_RUN_ENGINE_LOAD === '1';

function positiveInteger(name: string, fallback: number, maximum: number, minimum = 1): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  if (!/^\d+$/.test(raw.trim())) throw new Error(`${name} must be an integer from ${minimum} to ${maximum}; received ${JSON.stringify(raw)}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer from ${minimum} to ${maximum}; received ${JSON.stringify(raw)}`);
  }
  return value;
}

function loadConfig() {
  const rawWorkers = process.env.SAMUD_ENGINE_LOAD_WORKERS;
  const workers = rawWorkers === undefined || rawWorkers.trim() === ''
    ? [1, 4]
    : rawWorkers.split(',').map((part) => {
      const value = part.trim();
      if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 6) {
        throw new Error(`SAMUD_ENGINE_LOAD_WORKERS must be comma-separated integers from 1 to 6; received ${JSON.stringify(rawWorkers)}`);
      }
      return Number(value);
    });
  if (workers.length === 0 || new Set(workers).size !== workers.length) {
    throw new Error('SAMUD_ENGINE_LOAD_WORKERS must contain at least one unique worker count');
  }
  const operationsPerPhase = positiveInteger('SAMUD_ENGINE_LOAD_OPERATIONS', 32, 500);
  if (Math.max(...workers) > operationsPerPhase) {
    throw new Error('SAMUD_ENGINE_LOAD_OPERATIONS must be at least the highest worker count');
  }
  return {
    workers,
    operationsPerPhase,
    historyDocuments: positiveInteger('SAMUD_ENGINE_LOAD_HISTORY', 32, 2_000, 0),
  };
}

async function measure(operation: string, concurrency: number, operations: number, task: (index: number) => Promise<void>) {
  const timings: number[] = [];
  const failures: string[] = [];
  const start = performance.now();
  await Promise.all(Array.from({ length: concurrency }, async (_, worker) => {
    for (let index = worker; index < operations; index += concurrency) {
      const requestStart = performance.now();
      try {
        await task(index);
      } catch (error) {
        failures.push(`operation ${index}: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
      } finally {
        timings.push(performance.now() - requestStart);
      }
    }
  }));
  const elapsed = performance.now() - start;
  timings.sort((a, b) => a - b);
  const p95Index = Math.ceil(0.95 * timings.length) - 1;
  return {
    operation,
    concurrency,
    attempts: timings.length,
    errors: failures.length,
    errorDetails: failures.slice(0, 10),
    p95Ms: Number((timings[p95Index] ?? 0).toFixed(1)),
    requestsPerSecond: Number((timings.length * 1000 / elapsed).toFixed(1)),
  };
}

describe.skipIf(!run)('PostgreSQL engine load baseline', () => {
  it('measures invoice searches and posting with distinct drafts', async () => {
    // Parse and validate all knobs before constructing a manager or opening a database.
    const config = loadConfig();
    if (process.env.SAMUD_TEST_PG_URL) throw new Error('The load probe requires the isolated test server, not SAMUD_TEST_PG_URL');
    if (!pgUrl) throw new Error('SAMUD_RUN_ENGINE_LOAD=1 requires the isolated PostgreSQL test server (pgUrl injection is empty)');
    const manager = pgManager({ catalog: new ModuleCatalog([baseModule]), poolMax: 6 });
    try {
      const tenant = await manager.create('engine-load', ['base']);
      const [durability] = await tenant.driver.query<{ fsync: string; synchronous_commit: string; full_page_writes: string }>({
        text: "SELECT current_setting('fsync') AS fsync, current_setting('synchronous_commit') AS synchronous_commit, current_setting('full_page_writes') AS full_page_writes",
        params: [],
      });
      if (process.env.SAMUD_ENGINE_LOAD_DURABLE === '1') {
        expect(durability).toEqual({ fsync: 'on', synchronous_commit: 'on', full_page_writes: 'on' });
      }
      const root = tenant.env({ uid: 1 });
      const reference = async (name: string) => {
        const [entry] = await tenant.driver.query<{ res_id: number }>({
          text: "SELECT res_id FROM nx_model_data WHERE module = 'base' AND name = $1",
          params: [name],
        });
        if (!entry) throw new Error(`Required base fixture reference ${name} was not installed`);
        return entry.res_id;
      };
      const companyId = await reference('main_company');
      const currencyId = await reference('USD');
      const admin = tenant.env({ uid: await reference('user_admin') });
      const [clerkId] = (await root.model('res.users').create({
        name: 'Load test clerk',
        login: 'load-test-clerk',
        company_id: companyId,
        company_ids: [companyId],
        group_ids: [await reference('group_user')],
      })).ids;
      if (clerkId === undefined) throw new Error('Could not create load test clerk');
      await installAccountingProof(tenant, admin);
      const clerk = tenant.env({ uid: clerkId });
      const invoiceModel = clerk.model('x_invoice');
      const [partnerId] = (await root.model('res.partner').create({ name: 'Synthetic customer', company_id: companyId })).ids;
      if (partnerId === undefined) throw new Error('Could not create synthetic customer');
      const accountModel = clerk.model('x_ledger_account');
      const [receivableId, revenueId] = (await accountModel.create([
        { x_code: '1100', x_company_id: companyId, x_reconcile: true, x_partner_required: true },
        { x_code: '4000', x_company_id: companyId },
      ])).ids;
      if (receivableId === undefined || revenueId === undefined) throw new Error('Could not create ledger accounts');
      const draft = () => ({
        x_company_id: companyId,
        x_currency_id: currencyId,
        x_company_currency_id: currencyId,
        x_partner_id: partnerId,
        x_date: '2026-03-10',
        x_item_ids: [
          { op: 'create' as const, values: { x_account_id: receivableId, x_amount: 100 } },
          { op: 'create' as const, values: { x_account_id: revenueId, x_amount: -100 } },
        ],
      });
      const createDrafts = async (count: number): Promise<number[]> => {
        const ids: number[] = [];
        for (let created = 0; created < count; created += 100) {
          const batchSize = Math.min(100, count - created);
          const batch = await invoiceModel.create(Array.from({ length: batchSize }, draft));
          ids.push(...batch.ids);
        }
        expect(ids).toHaveLength(count);
        return ids;
      };
      await createDrafts(config.historyDocuments);
      const totalMeasured = config.workers.length * config.operationsPerPhase;
      const measuredDrafts = await createDrafts(totalMeasured);
      const documentCount = config.historyDocuments + totalMeasured;
      const search = async () => {
        const request = tenant.env({ uid: clerk.uid });
        const records = await request.model('x_invoice').searchRead(
          [['x_company_id', '=', companyId]], ['id', 'x_date', 'x_company_id'], { limit: 20, order: 'id' },
        );
        expect(records).toHaveLength(Math.min(20, documentCount));
      };
      const post = async (id: number) => {
        const request = tenant.env({ uid: clerk.uid });
        const result = await new ButtonService(request).execute('x_invoice', [id], { action: 'proof.invoice' });
        expect(result).toEqual([expect.any(Number)]);
      };
      await search();
      const originalQuery = tenant.driver.query.bind(tenant.driver);
      let engineSqlCalls = 0;
      const sqlTimings = new Map<string, { calls: number; totalMs: number }>();
      tenant.driver.query = async <T = Record<string, unknown>>(sql: CompiledSql): Promise<T[]> => {
        engineSqlCalls += 1;
        const start = performance.now();
        try {
          return await originalQuery<T>(sql);
        } finally {
          const elapsed = performance.now() - start;
          const shape = sql.text.replace(/\s+/g, ' ').trim();
          const stat = sqlTimings.get(shape) ?? { calls: 0, totalMs: 0 };
          stat.calls += 1;
          stat.totalMs += elapsed;
          sqlTimings.set(shape, stat);
        }
      };
      const slowestQueries = () => [...sqlTimings].sort((a, b) => b[1].totalMs - a[1].totalMs).slice(0, 5)
        .map(([sql, { calls, totalMs }]) => ({ sql: sql.slice(0, 220), calls, totalMs: Number(totalMs.toFixed(1)) }));
      const rows = [];
      for (const [phase, concurrency] of config.workers.entries()) {
        engineSqlCalls = 0;
        sqlTimings.clear();
        const searched = await measure('search', concurrency, config.operationsPerPhase, search);
        rows.push({ ...searched, engineSqlCalls });
        console.log(`Top SQL by client elapsed time for search at ${concurrency} worker(s)`);
        console.table(slowestQueries());
        engineSqlCalls = 0;
        sqlTimings.clear();
        const posted = await measure('post', concurrency, config.operationsPerPhase,
          (index) => post(measuredDrafts[phase * config.operationsPerPhase + index]!));
        rows.push({ ...posted, engineSqlCalls });
        console.log(`Top SQL by client elapsed time for posting at ${concurrency} worker(s)`);
        console.table(slowestQueries());
      }
      console.info({ documentCount, seededDrafts: config.historyDocuments, measuredDrafts: totalMeasured, durability });
      console.table(rows);
      for (const row of rows) {
        if (row.errors) console.error(`${row.operation} at ${row.concurrency} workers had errors:`, row.errorDetails);
      }
      expect(rows.map((row) => row.attempts)).toEqual(config.workers.flatMap(() => [config.operationsPerPhase, config.operationsPerPhase]));
      expect(rows.map((row) => row.errors)).toEqual(config.workers.flatMap(() => [0, 0]));
      const entries = await clerk.model('x_ledger_move').searchRead([['x_state', '=', 'posted']], ['x_name']);
      expect(entries.map((entry) => entry.x_name).sort()).toEqual(Array.from({ length: totalMeasured }, (_, index) =>
        'J/' + String(index + 1).padStart(4, '0')));
    } finally {
      await manager.closeAll();
    }
  }, 180_000);
});
