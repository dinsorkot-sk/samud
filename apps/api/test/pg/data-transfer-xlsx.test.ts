import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { ModuleManifest } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import { CFB } from 'xlsx';
import { AppModule } from '../../src/app.module';
import { AuthService } from '../../src/engine/auth.service';
import { EngineService, MODULES } from '../../src/engine/engine.service';

const model = 'xlsx_pg.document';
const lineModel = 'xlsx_pg.line';
const fixture: ModuleManifest = {
  name: 'xlsx_pg', version: '1.0.0', depends: ['base'],
  models: [
    { name: model, origin: 'module', fields: {
      name: { type: 'char', required: true }, day: { type: 'date' }, stamp: { type: 'datetime' }, amount: { type: 'float' },
      owner_id: { type: 'many2one', comodel: 'res.users' }, lines: { type: 'one2many', comodel: lineModel, inverseName: 'document_id' },
    } },
    { name: lineModel, origin: 'module', fields: {
      document_id: { type: 'many2one', comodel: model, required: true, ondelete: 'cascade' },
      name: { type: 'char', required: true }, qty: { type: 'integer' },
    } },
  ],
  access: [model, lineModel].map((name) => ({ model: name, group: 'base.group_user', perms: { read: true, write: true, create: true, unlink: true } })),
  rules: [{ name: 'xlsx_pg_own_documents', model, groups: ['base.group_user'], perms: { read: true, write: true, create: true, unlink: true }, domain: [['owner_id', '=', { $ctx: 'uid' }]] as never }],
};

const databaseUrl = inject('pgUrl' as never) as string | null;
const tenantA = `xlsxqa_${Date.now().toString(36)}`;
const tenantB = `${tenantA}_other`;
const adminPassword = 'xlsx-pg-admin-synthetic';
const memberPassword = 'xlsx-pg-member-synthetic';
let app: INestApplication;
let base: URL;
let adminA: string, memberA: string;
let memberIdA: number, memberIdB: number;

function columnName(index: number): string {
  let result = '';
  for (let n = index + 1; n; n = Math.floor((n - 1) / 26)) result = String.fromCharCode(65 + (n - 1) % 26) + result;
  return result;
}
function xml(value: string): string { return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;'); }
function workbook(rows: (string | number | null)[][], dateCells: Record<string, string> = {}): string {
  const sheetRows = rows.map((row, ri) => {
    const cells = row.map((value, ci) => {
      const ref = `${columnName(ci)}${ri + 1}`;
      if (value === null || value === '') return '';
      if (dateCells[ref]) return `<c r="${ref}" t="d"><v>${xml(dateCells[ref]!)}</v></c>`;
      if (typeof value === 'number') return `<c r="${ref}"><v>${value}</v></c>`;
      return `<c r="${ref}" t="inlineStr"><is><t>${xml(value)}</t></is></c>`;
    }).join('');
    return cells ? `<row r="${ri + 1}">${cells}</row>` : '';
  }).join('');
  const zip = CFB.utils.cfb_new();
  const parts: Record<string, string> = {
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
    '_rels/.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    'xl/workbook.xml': '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Import" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetRows}</sheetData></worksheet>`,
  };
  for (const [path, contents] of Object.entries(parts)) CFB.utils.cfb_add(zip, path, Buffer.from(contents));
  return (CFB.write(zip, { fileType: 'zip', type: 'buffer' }) as Buffer).toString('base64');
}

async function post(path: string, body: unknown, token?: string) {
  const response = await fetch(new URL(`/api/${path}`, base), {
    method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) as Record<string, unknown> : {} };
}
async function login(tenant: string, username: string, password: string): Promise<string> {
  const result = await post('auth/login', { tenant, login: username, password });
  expect(result.status).toBe(200);
  return result.body.accessToken as string;
}

beforeAll(async () => {
  if (!databaseUrl) throw new Error('PostgreSQL test harness did not provide an isolated server');
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('SAMUD_DB', 'postgres');
  vi.stubEnv('SAMUD_PG_URL', databaseUrl);
  vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
  vi.stubEnv('SAMUD_TENANTS', `${tenantA},${tenantB}`);
  vi.stubEnv('SAMUD_DEV_AUTH', '0');
  vi.stubEnv('SAMUD_MODULES', 'base,xlsx_pg');
  MODULES.push(fixture);
  try { app = await NestFactory.create(AppModule, { logger: false, abortOnError: false }); }
  finally { MODULES.splice(MODULES.indexOf(fixture), 1); }
  await app.listen(0, '127.0.0.1');
  base = new URL(await app.getUrl());
  const auth = app.get(AuthService);
  for (const tenant of [tenantA, tenantB]) {
    const env = (await app.get(EngineService).tenant(tenant)).env({ uid: 1 });
    const [company] = (await env.model('res.company').search([], { limit: 1 })).ids;
    const [group] = (await env.model('res.groups').search([['code', '=', 'base.group_user']])).ids;
    const [memberId] = (await env.model('res.users').create({ name: 'Synthetic XLSX member', login: 'xlsx-member', company_id: company, company_ids: [company], group_ids: [group] })).ids;
    if (tenant === tenantA) memberIdA = memberId!;
    else memberIdB = memberId!;
    await auth.provisionPassword(tenant, 'admin', adminPassword);
    await auth.provisionPassword(tenant, 'xlsx-member', memberPassword);
  }
  adminA = await login(tenantA, 'admin', adminPassword);
  memberA = await login(tenantA, 'xlsx-member', memberPassword);
}, 180_000);

afterAll(async () => { await app?.close(); vi.unstubAllEnvs(); });

describe('XLSX import over isolated PostgreSQL HTTP', () => {
  it('dry-runs then commits Thai text, numeric values, dates and microsecond datetimes', async () => {
    const rows = [
      ['id', 'name', 'day', 'stamp', 'amount', 'owner_id/.id', 'lines/id', 'lines/name', 'lines/qty'],
      ['__import__.qa_invoice_a', 'ใบกำกับทดสอบ', '2026-01-01', '2026-01-01T01:10:20.654321+07:00', 1250.75, memberIdA, '__import__.qa_line_a', 'รายการหนึ่ง', 3],
      ['', '', '', '', '', '', '__import__.qa_line_b', 'รายการสอง', 4],
    ] as (string | number | null)[][];
    const input = workbook(rows, { D2: '2026-01-01T01:10:20.654321+07:00' });
    const dry = await post(`model/${model}/import`, { xlsx: input, dryRun: true }, memberA);
    expect(dry).toMatchObject({ status: 200, body: { ok: true, dryRun: true, created: 3, ids: [], errors: [] } });
    const env = (await app.get(EngineService).tenant(tenantA));
    expect(await env.driver.query({ text: `SELECT count(*)::int AS n FROM xlsx_pg_document`, params: [] })).toEqual([{ n: 0 }]);
    const committed = await post(`model/${model}/import`, { xlsx: input }, memberA);
    expect(committed).toMatchObject({ status: 200, body: { ok: true, dryRun: false, created: 3, updated: 0, errors: [] } });
    const [docId] = committed.body.ids as number[];
    expect(await env.driver.query({ text: `SELECT name, day::text AS day, to_char(stamp AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') AS stamp, amount::float8 AS amount FROM xlsx_pg_document WHERE id=$1`, params: [docId] }))
      .toEqual([{ name: 'ใบกำกับทดสอบ', day: '2026-01-01', stamp: '2025-12-31 18:10:20.654321', amount: 1250.75 }]);
    expect(await env.driver.query({ text: `SELECT count(*)::int AS n FROM xlsx_pg_line WHERE document_id=$1`, params: [docId] })).toEqual([{ n: 2 }]);
    expect(await env.driver.query({ text: `SELECT count(*)::int AS n FROM nx_model_data WHERE module='__import__' AND name IN ('qa_invoice_a','qa_line_a','qa_line_b')`, params: [] })).toEqual([{ n: 3 }]);
  });

  it('reports the original worksheet row and rolls back parent, child and external IDs together', async () => {
    const input = workbook([
      ['id', 'name', 'owner_id/.id', 'lines/id', 'lines/name', 'lines/qty'],
      ['__import__.qa_rollback_a', 'Rollback parent', memberIdA, '__import__.qa_rollback_line', 'Rollback child', 1],
      [],
      ['__import__.qa_rollback_b', 'Invalid parent', memberIdA, '__import__.qa_rollback_line_b', 'Invalid child', 'not-a-number'],
    ]);
    const result = await post(`model/${model}/import`, { xlsx: input }, memberA);
    expect(result).toMatchObject({ status: 200, body: { ok: false, ids: [], errors: [expect.objectContaining({ row: 4, field: 'lines/qty' })] } });
    const env = (await app.get(EngineService).tenant(tenantA));
    expect(await env.driver.query({ text: `SELECT count(*)::int AS n FROM xlsx_pg_document WHERE name LIKE 'Rollback%' OR name='Invalid parent'`, params: [] })).toEqual([{ n: 0 }]);
    expect(await env.driver.query({ text: `SELECT count(*)::int AS n FROM xlsx_pg_line WHERE name LIKE 'Rollback%' OR name='Invalid child'`, params: [] })).toEqual([{ n: 0 }]);
    expect(await env.driver.query({ text: `SELECT count(*)::int AS n FROM nx_model_data WHERE module='__import__' AND name LIKE 'qa_rollback%'`, params: [] })).toEqual([{ n: 0 }]);
  });

  it('enforces record rules and keeps the same external id separate across tenants', async () => {
    const denied = await post(`model/${model}/import`, { xlsx: workbook([
      ['id', 'name', 'owner_id/.id'], ['__import__.qa_rule_denied', 'Hidden document', 1],
    ]) }, memberA);
    expect(denied).toMatchObject({ status: 200, body: { ok: false, ids: [] } });
    expect(await (await app.get(EngineService).tenant(tenantA)).driver.query({ text: `SELECT count(*)::int AS n FROM xlsx_pg_document WHERE name='Hidden document'`, params: [] })).toEqual([{ n: 0 }]);
    expect((await post(`model/${model}/import`, { xlsx: workbook([
      ['id', 'name', 'owner_id/.id'], ['__import__.qa_tenant_probe', 'Tenant A', memberIdA],
    ]) }, memberA)).body.ok).toBe(true);
    expect((await post(`model/${model}/import`, { xlsx: workbook([
      ['id', 'name', 'owner_id/.id'], ['__import__.qa_tenant_probe', 'Tenant B', memberIdB],
    ]) }, await login(tenantB, 'xlsx-member', memberPassword))).body.ok).toBe(true);
    const a = await post(`model/${model}/search_read`, { domain: [['name', 'in', ['Tenant A', 'Tenant B']]], fields: ['name'] }, memberA);
    expect((a.body.records as { name: string }[]).map((record) => record.name)).toEqual(['Tenant A']);
    expect(await (await app.get(EngineService).tenant(tenantB)).driver.query({ text: `SELECT count(*)::int AS n FROM nx_model_data WHERE module='__import__' AND name='qa_tenant_probe'`, params: [] })).toEqual([{ n: 1 }]);
  });

  it('keeps CSV and JSON imports available through the shared import path', async () => {
    const csv = await post(`model/${model}/import`, { csv: 'name,owner_id/.id\nCSV fixture,2\n' }, adminA);
    expect(csv).toMatchObject({ status: 200, body: { ok: true, created: 1 } });
    const json = await post(`model/${model}/import`, { header: ['name', 'owner_id/.id'], rows: [['JSON fixture', 2]] }, adminA);
    expect(json).toMatchObject({ status: 200, body: { ok: true, created: 1 } });
  });
});
