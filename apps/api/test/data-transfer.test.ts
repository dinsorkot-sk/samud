import 'reflect-metadata';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { CFB, read, utils, write, type WorkSheet } from 'xlsx';
import { AppModule } from '../src/app.module';
import { configureBodyParsers } from '../src/engine/body-limits';
import { AuthService } from '../src/engine/auth.service';
import { EngineService } from '../src/engine/engine.service';
import { PacksService } from '../src/engine/packs.service';
import { sanitizeSpreadsheetCell, toXlsxBase64 } from '../src/engine/xlsx-export';
import { parseXlsx } from '../src/engine/xlsx-import';

const adminPassword = 'dt-admin-password-unique';
const memberPassword = 'dt-member-password-unique';
let app: INestApplication;
let base: URL;
let admin: string;
let member: string;

interface ApiBody {
  [key: string]: unknown;
  ids?: number[]; id?: number; ok?: boolean; csv?: string; xlsx?: string; filename?: string; rows?: unknown;
  headers?: string[]; sampleRows?: unknown[][]; totalRows?: number; suggestedMapping?: Record<string, string>;
  fields?: Array<{ name: string; string: string; type: string; required: boolean }>;
  templates?: unknown[]; filters?: { id: number }[];
}

async function post(path: string, body?: unknown, token?: string) {
  const response = await fetch(new URL(`/api/${path}`, base), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const content = await response.text();
  return { status: response.status, body: content ? JSON.parse(content) as ApiBody : {} };
}

async function session(login: string, password: string): Promise<string> {
  const result = await post('auth/login', { tenant: 'dtx', login, password });
  expect(result.status).toBe(200);
  return result.body.accessToken as string;
}

function workbook(sheet: WorkSheet, compression = true, date1904 = false): Buffer {
  const book = utils.book_new(sheet, 'Import');
  book.Workbook = { WBProps: { date1904 } };
  return write(book, { bookType: 'xlsx', type: 'buffer', compression, bookSST: true }) as Buffer;
}

function xlsx(rows: unknown[][]): string {
  return workbook(utils.aoa_to_sheet(rows)).toString('base64');
}

async function createCalendarModel(model: string): Promise<void> {
  expect((await post('studio/model', { name: model }, admin)).status).toBe(200);
  for (const [name, type] of [['x_only_day', 'date'], ['x_instant', 'datetime']]) {
    expect((await post('studio/field', { model, name, type }, admin)).status).toBe(200);
  }
}

beforeAll(async () => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('SAMUD_DB', 'pglite');
  vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
  vi.stubEnv('SAMUD_TENANTS', 'dtx');
  vi.stubEnv('SAMUD_MODULES', 'base');
  const nest = await NestFactory.create<NestExpressApplication>(AppModule, { logger: false, abortOnError: false, bodyParser: false });
  configureBodyParsers(nest);
  app = nest;
  await app.listen(0, '127.0.0.1');
  base = new URL(await app.getUrl());
  const engine = app.get(EngineService);
  const auth = app.get(AuthService);
  const su = (await engine.tenant('dtx')).env({ uid: 1 });
  const [companyId] = (await su.model('res.company').search([], { limit: 1 })).ids;
  const [groupId] = (await su.model('res.groups').search([['code', '=', 'base.group_user']])).ids;
  await su.model('res.users').create({ name: 'DT member', login: 'member', company_id: companyId, company_ids: [companyId], group_ids: [groupId] });
  await auth.provisionPassword('dtx', 'admin', adminPassword);
  await auth.provisionPassword('dtx', 'member', memberPassword);
  admin = await session('admin', adminPassword);
  member = await session('member', memberPassword);
}, 60_000);

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
});

describe('import / export API', () => {
  it('requires authentication and validates bodies', async () => {
    expect((await post('model/res.partner/export', { fields: ['name'] })).status).toBe(401);
    expect((await post('model/res.partner/export', { fields: [] }, member)).status).toBe(400);
    expect((await post('model/res.partner/export', { fields: ['name'], extra: 1 }, member)).status).toBe(400);
    expect((await post('model/res.partner/import', { header: ['name'] }, member)).status).toBe(400);
    expect((await post('model/res.partner/import', { header: ['name'], rows: [], csv: 'name\n' }, member)).status).toBe(400);
    expect((await post('model/res.partner/import', { header: ['nope'], rows: [['x']] }, member)).status).toBe(422);
  });

  it('dry-runs, imports and exports as the caller', async () => {
    const header = ['id', 'name', 'Type', 'email'];
    const rows = [['p_one', 'One', 'Company', 'one@example.test'], ['p_two', 'Two', 'person', null]];
    const dry = await post('model/res.partner/import', { header, rows, dryRun: true }, member);
    expect(dry.status).toBe(200);
    expect(dry.body).toMatchObject({ ok: true, dryRun: true, created: 2, ids: [] });

    const done = await post('model/res.partner/import', { csv: 'id,name,Type\r\np_one,One,Company\r\np_two,Two,person\r\n' }, member);
    expect(done.body).toMatchObject({ ok: true, created: 2 });
    const ids = done.body.ids!;

    const exported = await post('model/res.partner/export', { ids, fields: ['id', 'name', 'company_type'] }, member);
    expect(exported.status).toBe(200);
    expect(exported.body.rows).toEqual([['__import__.p_one', 'One', 'company'], ['__import__.p_two', 'Two', 'person']]);
    const csv = await post('model/res.partner/export', { domain: [['name', '=', 'One']], fields: ['name'], format: 'csv' }, member);
    expect(csv.body.csv).toBe('name\r\nOne\r\n');

    const bad = await post('model/res.partner/import', { header: ['name', 'company_type'], rows: [['Ok', 'person'], ['Bad', 'robot']] }, member);
    expect(bad.status).toBe(200);
    expect(bad.body).toMatchObject({ ok: false, ids: [], errors: [expect.objectContaining({ row: 2, field: 'company_type' })] });
    expect((await post('model/res.partner/search_count', { domain: [['name', '=', 'Ok']] }, member)).body).toEqual({ count: 0 });
  });

  it('accepts the active company context the web client sends with export and import', async () => {
    const company = ((await post('model/res.company/search_read', { fields: ['id'], limit: 1 }, member)).body.records as unknown as { id: number }[])[0]!.id;
    const context = { companyIds: [company] };
    const csv = await post('model/res.partner/export', { domain: [['name', '=', 'One']], fields: ['name'], format: 'csv', context }, member);
    expect(csv.status).toBe(200);
    expect(csv.body.csv).toBe('name\r\nOne\r\n');
    const dry = await post('model/res.partner/import', { csv: csv.body.csv, dryRun: true, context }, member);
    expect(dry.status).toBe(200);
    expect(dry.body).toMatchObject({ ok: true, dryRun: true });
    expect((await post('model/res.partner/export', { fields: ['name'], context: { other: 1 } }, member)).status).toBe(400);
  });

  it('accepts import bodies above the 100kb default while other routes keep it', async () => {
    const rows = Array.from({ length: 400 }, (_, i) => [`Bulk ${i} ${'x'.repeat(300)}`]);
    expect(JSON.stringify(rows).length).toBeGreaterThan(120_000);
    const big = await post('model/res.partner/import', { header: ['name'], rows, dryRun: true }, member);
    expect(big.status).toBe(200);
    expect(big.body).toMatchObject({ ok: true, dryRun: true, created: 400 });
    const other = await post('model/res.partner/search_count', { domain: [['name', '=', 'y'.repeat(9_000)]], pad: 'z'.repeat(200_000) }, member);
    expect(other.status).toBe(413);
  }, 60_000);

  it('applies ACLs to import', async () => {
    const res = await post('model/res.users/import', { header: ['name', 'login'], rows: [['X', 'x']] }, member);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(false);
  });

  it('accepts optional context (including companyIds) on export and import', async () => {
    const su = (await app.get(EngineService).tenant('dtx')).env({ uid: 1 });
    const [companyId] = (await su.model('res.company').search([], { limit: 1 })).ids;
    const context = { companyIds: [companyId], tz: 'UTC', activeTest: true };

    const exported = await post(
      'model/res.partner/export',
      { domain: [['name', '=', 'One']], fields: ['name'], format: 'csv', context },
      member,
    );
    expect(exported.status).toBe(200);
    expect(exported.body.csv).toBe('name\r\nOne\r\n');

    const dry = await post(
      'model/res.partner/import',
      { csv: 'name\r\nContext Partner\r\n', dryRun: true, context },
      member,
    );
    expect(dry.status).toBe(200);
    expect(dry.body).toMatchObject({ ok: true, dryRun: true, created: 1 });

    expect((await post('model/res.partner/export', { fields: ['name'], context: { badKey: true } }, member)).status).toBe(400);
  });
});

describe('XLSX import API', () => {
  const partners = 'model/res.partner/import';

  it('dry-runs and commits Thai text, a native Excel date and a native number', async () => {
    const name = 'ลำดับเอกสารทดสอบ';
    const sheet = utils.aoa_to_sheet([
      ['name', 'code', 'number_next', 'date_range_ids/date_from', 'date_range_ids/date_to'],
      [name, 'dt.xlsx.sequence', 37, 46_023, 46_387],
    ]);
    // Excel stores a date as a serial number plus its display format.
    sheet.D2.z = '[$-th-TH]yyyy-mm-dd';
    sheet.E2.z = 'yyyy-mm-dd';
    const input = workbook(sheet).toString('base64');
    const dry = await post('model/ir.sequence/import', { xlsx: input, dryRun: true }, admin);
    expect(dry).toMatchObject({ status: 200, body: { ok: true, created: 2, dryRun: true, ids: [], errors: [] } });
    const domain = [['code', '=', 'dt.xlsx.sequence']];
    expect((await post('model/ir.sequence/search_count', { domain }, admin)).body).toEqual({ count: 0 });

    const done = await post('model/ir.sequence/import', { xlsx: input }, admin);
    expect(done).toMatchObject({ status: 200, body: { ok: true, created: 2, dryRun: false } });
    const fields = ['name', 'number_next', 'date_range_ids/date_from', 'date_range_ids/date_to'];
    expect((await post('model/ir.sequence/export', { ids: done.body.ids, fields }, admin)).body.rows)
      .toEqual([[name, 37, '2026-01-01', '2026-12-31']]);
  });

  it('requires authentication and applies the same model ACL as JSON', async () => {
    const body = { xlsx: xlsx([['name', 'login'], ['XLSX denied', 'xlsx-denied']]) };
    expect((await post('model/res.users/import', body)).status).toBe(401);
    expect(await post('model/res.users/import', body, member)).toMatchObject({
      status: 200, body: { ok: false, created: 0, ids: [] },
    });
    expect((await post('model/res.users/search_count', { domain: [['login', '=', 'xlsx-denied']] }, admin)).body)
      .toEqual({ count: 0 });
  });

  it('uses the shared row validation and rolls back the batch on errors', async () => {
    const input = xlsx([['name', 'company_type'], ['XLSX rollback', 'person'], [], ['Invalid XLSX row', 'robot']]);
    expect(await post(partners, { xlsx: input }, member)).toMatchObject({
      status: 200, body: { ok: false, ids: [], errors: [expect.objectContaining({ row: 4, field: 'company_type' })] },
    });
    expect((await post('model/res.partner/search_count', { domain: [['name', '=', 'XLSX rollback']] }, member)).body)
      .toEqual({ count: 0 });
  });

  it('maps calendar cells to the target date or datetime on both Excel date systems', async () => {
    const model = 'x_xlsx_calendar';
    await createCalendarModel(model);
    const handle = await app.get(EngineService).tenant('dtx');
    for (const epoch1904 of [false, true]) {
      const date = epoch1904 ? 0 : 46_023;
      const sheet = utils.aoa_to_sheet([
        ['x_only_day', 'x_instant'], [date + 0.5, date + (43_200_123_456 / 86_400_000_000)],
      ]);
      // Excel hides the time in the display of both cells. The destination decides what to save.
      sheet.A2.z = sheet.B2.z = 'yyyy-mm-dd';
      const result = await post(`model/${model}/import`, { xlsx: workbook(sheet, true, epoch1904).toString('base64') }, admin);
      expect(result).toMatchObject({ status: 200, body: { ok: true, created: 1 } });
      const day = epoch1904 ? '1904-01-01' : '2026-01-01';
      const rows = await handle.driver.query({
        text: `SELECT x_only_day::text AS day, to_char(x_instant AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') AS instant
               FROM x_xlsx_calendar WHERE id=$1`, params: [result.body.ids![0]],
      });
      expect(rows).toEqual([{ day, instant: day + ' 12:00:00.123456' }]);
    }
  });

  it('rejects time-only cells, elapsed durations and calendar cells aimed at text fields', async () => {
    for (const [serial, format] of [[0.5, 'hh:mm'], [2.5, '[hh]:mm']] as const) {
      const sheet = utils.aoa_to_sheet([['name'], [serial]]);
      sheet.A2.z = format;
      const response = await post(partners, { xlsx: workbook(sheet).toString('base64') }, member);
      expect(response).toMatchObject({ status: 422, body: { error: { message: expect.stringMatching(/need a calendar date/) } } });
    }
    const sheet = utils.aoa_to_sheet([['name'], [46_023]]);
    sheet.A2.z = 'yyyy-mm-dd';
    expect(await post(partners, { xlsx: workbook(sheet).toString('base64') }, member)).toMatchObject({
      status: 200, body: { ok: false, errors: [expect.objectContaining({ row: 2, field: 'name', message: expect.stringMatching(/date or datetime/) })] },
    });
  });

  it('follows a valid workbook relationship and preserves an explicit ISO calendar cell', async () => {
    const spreadsheet = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
    const relationships = 'http://schemas.openxmlformats.org/package/2006/relationships';
    const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    const contentType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.';
    const archive = CFB.utils.cfb_new();
    const parts: Record<string, string> = {
      '[Content_Types].xml': `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
        <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
        <Override PartName="/spreadsheets/book.xml" ContentType="${contentType}sheet.main+xml"/>
        <Override PartName="/spreadsheets/tabs/january.xml" ContentType="${contentType}worksheet+xml"/>
        </Types>`,
      '_rels/.rels': `<Relationships xmlns="${relationships}"><Relationship Id="rId1" Type="${office}/officeDocument" Target="spreadsheets/book.xml"/></Relationships>`,
      'spreadsheets/book.xml': `<workbook xmlns="${spreadsheet}" xmlns:r="${office}"><sheets><sheet name="January" sheetId="1" r:id="rId6"/></sheets></workbook>`,
      'spreadsheets/_rels/book.xml.rels': `<Relationships xmlns="${relationships}"><Relationship Id="rId6" Type="${office}/worksheet" Target="tabs/january.xml"/></Relationships>`,
      'spreadsheets/tabs/january.xml': `<worksheet xmlns="${spreadsheet}"><sheetData>
        <row r="1"><c r="A1" t="inlineStr"><is><t>x_only_day</t></is></c><c r="B1" t="inlineStr"><is><t>x_instant</t></is></c></row>
        <row r="2"><c r="A2" t="d"><v>2026-01-01T01:10:20.654321+07:00</v></c><c r="B2" t="d"><v>2026-01-01T01:10:20.654321+07:00</v></c></row>
        </sheetData></worksheet>`,
    };
    for (const [path, xml] of Object.entries(parts)) CFB.utils.cfb_add(archive, path, Buffer.from(xml));
    const bytes = CFB.write(archive, { fileType: 'zip', type: 'buffer' }) as Buffer;
    const model = 'x_xlsx_iso_calendar';
    await createCalendarModel(model);
    const result = await post(`model/${model}/import`, { xlsx: bytes.toString('base64') }, admin);
    expect(result).toMatchObject({ status: 200, body: { ok: true, created: 1 } });
    const handle = await app.get(EngineService).tenant('dtx');
    expect(await handle.driver.query({
      text: `SELECT x_only_day::text AS day, to_char(x_instant AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') AS instant
             FROM x_xlsx_iso_calendar WHERE id=$1`, params: [result.body.ids![0]],
    })).toEqual([{ day: '2026-01-01', instant: '2025-12-31 18:10:20.654321' }]);
  });

  it('keeps parsing workers bounded and frees slots after they finish', async () => {
    const payload = xlsx([['name'], ['Worker fixture']]);
    const first = parseXlsx(payload);
    const second = parseXlsx(payload);
    await expect(parseXlsx(payload)).rejects.toThrow(/Excel import is busy/);
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
    await expect(parseXlsx(payload)).resolves.toMatchObject({ header: ['name'], rows: [['Worker fixture']], sourceRows: [2] });
  });

  it('terminates and releases a slot when the parsing deadline passes', async () => {
    const payload = xlsx([['name'], ['Deadline fixture']]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const timedOut = expect(parseXlsx(payload)).rejects.toThrow(/exceeded the time limit/);
      vi.advanceTimersByTime(10_000);
      await timedOut;
    } finally {
      vi.useRealTimers();
    }
    await expect(parseXlsx(payload)).resolves.toMatchObject({ sourceRows: [2] });
  });

  it('rejects formulas even with a cached value, and accepts formula-looking text', async () => {
    const sheet = utils.aoa_to_sheet([['name'], ['Cached formula']]);
    sheet.A2.f = '"Cached formula"';
    const formula = await post(partners, { xlsx: workbook(sheet).toString('base64'), dryRun: true }, member);
    expect(formula).toMatchObject({ status: 422, body: { error: { message: expect.stringMatching(/formulas are not allowed/) } } });
    const literal = await post(partners, { xlsx: xlsx([['name'], ['=plain text']]), dryRun: true }, member);
    expect(literal).toMatchObject({ status: 200, body: { ok: true, created: 1 } });
  });

  it('rejects invalid input, conflicting formats and more than one worksheet', async () => {
    const emptyZip = Buffer.from('not an Excel workbook').toString('base64');
    const sheet = utils.aoa_to_sheet([['name'], ['value']]);
    const truncatedZip = workbook(sheet).subarray(0, -9).toString('base64');
    const otherFormat = (write(utils.book_new(sheet, 'Import'), { bookType: 'xlsm', type: 'buffer' }) as Buffer).toString('base64');
    for (const input of ['!!!', emptyZip, truncatedZip, otherFormat]) {
      expect((await post(partners, { xlsx: input }, member)).status).toBe(422);
    }
    const book = utils.book_new(sheet, 'Import');
    utils.book_append_sheet(book, sheet, 'Extra');
    const multiple = (write(book, { bookType: 'xlsx', type: 'buffer' }) as Buffer).toString('base64');
    expect((await post(partners, { xlsx: multiple }, member)).status).toBe(422);
    for (const mixed of [{ csv: 'name\nabc' }, { header: ['name'], rows: [['abc']] }]) {
      expect((await post(partners, { ...mixed, xlsx: xlsx([['name']]) }, member)).status).toBe(400);
    }
  });

  it('rejects oversized payloads, expanded workbooks and out-of-range cells', async () => {
    const oversized = Buffer.alloc(5 * 1024 * 1024 + 1).toString('base64');
    expect(await post(partners, { xlsx: oversized }, member)).toMatchObject({
      status: 422, body: { error: { message: 'XLSX exceeds 5 MiB' } },
    });

    const expanded = xlsx([['name'], ...Array.from({ length: 570 }, (_, row) => [row + 'a'.repeat(31_000)])]);
    expect(await post(partners, { xlsx: expanded }, member)).toMatchObject({
      status: 422, body: { error: { message: 'Expanded XLSX exceeds 16 MiB' } },
    });
    const sheet = utils.aoa_to_sheet([['name']]);
    utils.sheet_add_aoa(sheet, [['Out of bounds']], { origin: 'GS2' }); // column 201
    expect(await post(partners, { xlsx: workbook(sheet).toString('base64') }, member)).toMatchObject({
      status: 422, body: { error: { message: expect.stringMatching(/200 columns/) } },
    });
  }, 30_000);
});

describe('export templates and filters API', () => {
  it('manages per-user templates', async () => {
    const created = await post('model/res.partner/export_templates/create', { name: 'Basic', fields: ['name', 'email'] }, member);
    expect(created.status).toBe(200);
    expect((await post('model/res.partner/export_templates/list', {}, member)).body.templates).toHaveLength(1);
    expect((await post('model/res.partner/export_templates/list', {}, admin)).body.templates).toHaveLength(0);
    expect((await post(`export_templates/${created.body.id}/delete`, {}, admin)).status).toBe(403);
    expect((await post(`export_templates/${created.body.id}/delete`, {}, member)).status).toBe(200);
  });

  it('manages own filters; shared filters are admin-only', async () => {
    const mine = await post('model/res.partner/filters/create', { name: 'Companies', domain: [['company_type', '=', 'company']], isDefault: true }, member);
    expect(mine.status).toBe(200);
    expect((await post('model/res.partner/filters/create', { name: 'Shared', shared: true }, member)).status).toBe(403);
    expect((await post('model/res.partner/filters/create', { name: 'Bad', domain: [['nope', '=', 1]] }, member)).status).toBe(422);
    const shared = await post('model/res.partner/filters/create', { name: 'Shared', shared: true }, admin);
    expect(shared.status).toBe(200);
    const list = await post('model/res.partner/filters/list', {}, member);
    expect(list.body.filters!.map((f) => f.id)).toEqual([mine.body.id, shared.body.id]);
    expect((await post(`filters/${shared.body.id}/update`, { name: 'x' }, member)).status).toBe(403);
    expect((await post(`filters/${mine.body.id}/update`, { name: 'Firms', sort: 'name desc' }, member)).status).toBe(200);
    expect((await post(`filters/${mine.body.id}/delete`, {}, admin)).status).toBe(403);
    expect((await post(`filters/${mine.body.id}/delete`, {}, member)).status).toBe(200);
    expect((await post(`filters/${shared.body.id}/delete`, {}, admin)).status).toBe(200);
  });
});

describe('XLSX export, formula-injection escaping, import preview & column mapping', () => {
  it('sanitizes formula-injection prefixes in cells and XLSX workbooks', () => {
    expect(sanitizeSpreadsheetCell('=CMD("calc")')).toBe('\'=CMD("calc")');
    expect(sanitizeSpreadsheetCell('+1+2')).toBe('\'+1+2');
    expect(sanitizeSpreadsheetCell('-1+2')).toBe('\'-1+2');
    expect(sanitizeSpreadsheetCell('@SUM(A1:A2)')).toBe('\'@SUM(A1:A2)');
    expect(sanitizeSpreadsheetCell('\t=1+1')).toBe('\'\t=1+1');
    expect(sanitizeSpreadsheetCell('\r=1+1')).toBe('\'\r=1+1');
    expect(sanitizeSpreadsheetCell('Normal text')).toBe('Normal text');
    expect(sanitizeSpreadsheetCell(42)).toBe(42);
    expect(sanitizeSpreadsheetCell(null)).toBeNull();

    const b64 = toXlsxBase64(['name', '=evil_header'], [['=SUM(A1:A2)', '+cmd'], ['-10', '@SUM(B1)']], 'res.partner');
    const wb = read(Buffer.from(b64, 'base64'), { type: 'buffer' });
    const sheet = wb.Sheets[wb.SheetNames[0]!]!;
    expect(sheet.B1?.v).toBe('\'=evil_header');
    expect(sheet.A2?.v).toBe('\'=SUM(A1:A2)');
    expect(sheet.B2?.v).toBe('\'+cmd');
    expect(sheet.A3?.v).toBe('\'-10');
    expect(sheet.B3?.v).toBe('\'@SUM(B1)');
    for (const ref of ['A1', 'B1', 'A2', 'B2', 'A3', 'B3']) {
      expect(sheet[ref]?.f).toBeUndefined();
      expect(sheet[ref]?.t).toBe('s');
    }
  });

  it('exports records as XLSX with Thai text and formula-injection escaping', async () => {
    const created = await post('model/res.partner/import', {
      header: ['name', 'email'],
      rows: [
        ['บริษัท สมุด จำกัด', 'samud@example.test'],
        ['=HYPERLINK("http://evil.test","Click")', '+trigger@example.test'],
      ],
    }, member);
    expect(created.status).toBe(200);
    expect(created.body.ok).toBe(true);

    const exported = await post('model/res.partner/export', {
      ids: created.body.ids,
      fields: ['name', 'email'],
      format: 'xlsx',
    }, member);
    expect(exported.status).toBe(200);
    expect(exported.body.filename).toBe('res_partner_export.xlsx');
    expect(typeof exported.body.xlsx).toBe('string');

    const parsed = await parseXlsx(exported.body.xlsx!);
    expect(parsed.header).toEqual(['name', 'email']);
    expect(parsed.rows).toEqual([
      ['บริษัท สมุด จำกัด', 'samud@example.test'],
      ['\'=HYPERLINK("http://evil.test","Click")', '\'+trigger@example.test'],
    ]);
  });

  it('previews CSV and XLSX imports with up to 5 sample rows and suggested field mapping', async () => {
    expect((await post('model/res.partner/import/preview', { csv: 'name\nA\n' })).status).toBe(401);

    const csvLines = ['Full Name,Tax ID,email,Unmapped Col'];
    for (let i = 1; i <= 7; i++) csvLines.push(`Partner ${i},0105556000011,p${i}@example.test,skip-${i}`);
    const csvPreview = await post('model/res.partner/import/preview', { csv: csvLines.join('\n') }, member);
    expect(csvPreview.status).toBe(200);
    expect(csvPreview.body.headers).toEqual(['Full Name', 'Tax ID', 'email', 'Unmapped Col']);
    expect(csvPreview.body.totalRows).toBe(7);
    expect(csvPreview.body.sampleRows).toHaveLength(5);
    expect(csvPreview.body.suggestedMapping).toEqual({
      'Full Name': '',
      'Tax ID': 'vat',
      email: 'email',
      'Unmapped Col': '',
    });
    expect(csvPreview.body.fields?.some((f) => f.name === 'name')).toBe(true);

    const xlsxPayload = xlsx([
      ['Partner Label', 'Tax ID', 'Ignored'],
      ['Acme TH', '0105556000011', 'x'],
    ]);
    const xlsxPreview = await post('model/res.partner/import/preview', { xlsx: xlsxPayload }, member);
    expect(xlsxPreview.status).toBe(200);
    expect(xlsxPreview.body.headers).toEqual(['Partner Label', 'Tax ID', 'Ignored']);
    expect(xlsxPreview.body.totalRows).toBe(1);
    expect(xlsxPreview.body.suggestedMapping).toEqual({
      'Partner Label': '',
      'Tax ID': 'vat',
      Ignored: '',
    });
  });

  it('remaps and skips columns via columnMap on import (dry-run and commit)', async () => {
    const csv = 'Customer Title,Contact Email,Extra Notes\r\nMapped Corp,mapped@example.test,ignored\r\n';
    const columnMap = {
      'Customer Title': 'name',
      'Contact Email': 'email',
      'Extra Notes': '',
    };

    const dry = await post('model/res.partner/import', { csv, dryRun: true, columnMap }, member);
    expect(dry.status).toBe(200);
    expect(dry.body).toMatchObject({ ok: true, dryRun: true, created: 1, ids: [] });

    const committed = await post('model/res.partner/import', { csv, dryRun: false, columnMap }, member);
    expect(committed.status).toBe(200);
    expect(committed.body).toMatchObject({ ok: true, dryRun: false, created: 1 });

    const check = await post('model/res.partner/export', {
      ids: committed.body.ids,
      fields: ['name', 'email'],
    }, member);
    expect(check.body.rows).toEqual([['Mapped Corp', 'mapped@example.test']]);

    // Skipping all columns is rejected with 422
    const allSkipped = await post('model/res.partner/import', {
      csv,
      columnMap: { 'Customer Title': '', 'Contact Email': '__skip__', 'Extra Notes': '' },
    }, member);
    expect(allSkipped.status).toBe(422);
  });

  it('reports duplicates, leaves them out and undoes an import for the person who made it', async () => {
    const other = async (path: string) => post(path, {}, admin);
    const header = ['name', 'phone'];
    await post('model/res.partner/import', { header, rows: [['Undo Shop', '1']] }, member);
    const rows = [['undo shop', '2'], ['Undo Two', '3'], ['Undo Two', '4']];
    const choice = { duplicateField: 'name', onDuplicate: 'skip' };
    expect((await post('model/res.partner/import/preview', { header, rows }, member)).body.matchFields).toEqual(expect.arrayContaining(['name', 'phone']));
    const check = await post('model/res.partner/import', { header, rows, dryRun: true, ...choice }, member);
    expect(check.body).toMatchObject({ ok: true, created: 1, skipped: 2, duplicateCount: 2, batchId: null });
    const done = await post('model/res.partner/import', { header, rows, fileName: 'ลูกค้า.xlsx', ...choice }, member);
    expect(done.body).toMatchObject({ ok: true, created: 1, skipped: 2 });
    const id = done.body.batchId as number;

    const list = await post('model/res.partner/imports/list', {}, member);
    expect(list.status).toBe(200);
    expect((list.body.imports as { id: number }[])[0]).toMatchObject({ id, fileName: 'ลูกค้า.xlsx', created: 1, undone: false, own: true });
    expect(((await other('model/res.partner/imports/list')).body.imports as { id: number }[]).find((b) => b.id === id)).toMatchObject({ own: false });

    const undo = `model/res.partner/imports/${id}/undo`;
    expect((await post(undo, {})).status).toBe(401);
    expect((await post('model/res.partner/imports/list', {})).status).toBe(401);
    expect((await post(undo, { extra: 1 }, member)).status).toBe(400);
    expect((await post('model/res.partner/imports/0/undo', {}, member)).status).toBe(400);
    expect((await post(`model/res.company/imports/${id}/undo`, {}, admin)).status).toBe(403);
    // members may not delete contacts by hand in this set-up, so they may not do it through undo either
    const mine = await post(undo, {}, member);
    const answer = mine.status === 403 ? await other(undo) : mine;
    expect(answer.body).toEqual({ ok: true, removed: 1, blockers: [] });
    expect((await other(undo)).status).toBe(422);
    const left = await post('model/res.partner/export', { fields: ['name'], domain: [['name', 'ilike', 'undo']] }, member);
    expect(left.body.rows).toEqual([['Undo Shop']]);
  });

  it('matches the column titles people use from the installed packs only, each field once', async () => {
    const preview = async () => (await post('model/res.partner/import/preview', { csv: 'ชื่อร้าน,เบอร์ โทร,มือถือ,สาย\nA,1,2,3\n' }, member)).body.suggestedMapping;
    expect(await preview()).toEqual({ 'ชื่อร้าน': '', 'เบอร์ โทร': '', 'มือถือ': '', 'สาย': '' });
    const packs = vi.spyOn(PacksService.prototype, 'installedVersions').mockResolvedValue({ th_accounting: '1.0.0' });
    try {
      expect(await preview()).toEqual({ 'ชื่อร้าน': 'name', 'เบอร์ โทร': 'phone', 'มือถือ': '', 'สาย': '' });
    } finally {
      packs.mockRestore();
    }
  });

  it('ships import names only for fields that exist, and one field per title', async () => {
    const dir = join(__dirname, '..', 'packs');
    const packs = (await readdir(dir)).filter((file) => file.endsWith('.json'))
      .map(async (file) => JSON.parse(await readFile(join(dir, file), 'utf8')) as {
        name: string; importNames?: Record<string, Record<string, string[]>>; steps: { field?: { model: string; name: string } }[];
      });
    const all = await Promise.all(packs);
    const known = new Set(all.flatMap((pack) => pack.steps.flatMap((step) => step.field ? [`${step.field.model}.${step.field.name}`] : [])));
    const base = (await app.get(EngineService).tenant('dtx')).env({ uid: 1 });
    for (const field of Object.keys(await base.model('res.partner').fieldsGet())) known.add(`res.partner.${field}`);
    let titles = 0;
    for (const pack of all) {
      for (const [model, fields] of Object.entries(pack.importNames ?? {})) {
        const seen = new Set<string>();
        for (const [field, words] of Object.entries(fields)) {
          expect(known.has(`${model}.${field}`), `${pack.name}: ${model}.${field}`).toBe(true);
          for (const word of words) {
            const key = word.toLowerCase().replace(/\s+/g, '');
            expect(seen.has(key), `${pack.name}: ${model} "${word}"`).toBe(false);
            seen.add(key);
            titles++;
          }
        }
      }
    }
    expect(titles).toBeGreaterThan(50);
  });
});
