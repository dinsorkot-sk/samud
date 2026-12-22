import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/engine/auth.service';
import { configureBodyParsers } from '../src/engine/body-limits';
import { EngineService } from '../src/engine/engine.service';

const adminPassword = 'att-admin-password-unique';
const readerPassword = 'att-reader-password-unique';
const outsiderPassword = 'att-outsider-password-unique';

let app: INestApplication;
let base: URL;
let adminToken: string;
let readerToken: string;
let outsiderToken: string;
let partnerId: number;
let secretRecordId: number;
let readOnlyRecordId: number;

async function jsonReq(method: 'GET' | 'POST', path: string, body?: unknown, token?: string) {
  const response = await fetch(new URL(`/api/${path}`, base), {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) as Record<string, unknown> : {} };
}

async function rawGet(path: string, token?: string) {
  const response = await fetch(new URL(`/api/${path}`, base), {
    method: 'GET',
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  const buf = Buffer.from(await response.arrayBuffer());
  return { status: response.status, headers: response.headers, buffer: buf };
}

async function login(loginName: string, password: string): Promise<string> {
  const res = await jsonReq('POST', 'auth/login', { tenant: 'att', login: loginName, password });
  expect(res.status).toBe(200);
  return res.body.accessToken as string;
}

beforeAll(async () => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('SAMUD_DB', 'pglite');
  vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
  vi.stubEnv('SAMUD_TENANTS', 'att');
  vi.stubEnv('SAMUD_MODULES', 'base');

  const nest = await NestFactory.create<NestExpressApplication>(AppModule, { logger: false, abortOnError: false, bodyParser: false });
  configureBodyParsers(nest);
  app = nest;
  await app.listen(0, '127.0.0.1');
  base = new URL(await app.getUrl());

  const engine = app.get(EngineService);
  const auth = app.get(AuthService);
  const su = (await engine.tenant('att')).env({ uid: 1 });
  const [companyId] = (await su.model('res.company').search([], { limit: 1 })).ids;
  const [baseUserGroupId] = (await su.model('res.groups').search([['code', '=', 'base.group_user']])).ids;
  const readerGroupId = (await su.model('res.groups').create({ name: 'Attachment Readers', code: 'att.group_reader' })).ids[0];

  await su.model('res.users').create({
    name: 'Reader', login: 'reader', company_id: companyId, company_ids: [companyId], group_ids: [baseUserGroupId, readerGroupId],
  });
  await su.model('res.users').create({
    name: 'Outsider', login: 'outsider', company_id: companyId, company_ids: [companyId], group_ids: [baseUserGroupId],
  });

  await auth.provisionPassword('att', 'admin', adminPassword);
  await auth.provisionPassword('att', 'reader', readerPassword);
  await auth.provisionPassword('att', 'outsider', outsiderPassword);

  adminToken = await login('admin', adminPassword);
  readerToken = await login('reader', readerPassword);
  outsiderToken = await login('outsider', outsiderPassword);

  partnerId = (await su.model('res.partner').create({ name: 'Acme Corp' })).ids[0];

  // Custom model with no base.group_user access: only admin (system) can read/write
  expect((await jsonReq('POST', 'studio/model', { name: 'x_att_secret' }, adminToken)).status).toBe(200);
  expect((await jsonReq('POST', 'studio/field', { model: 'x_att_secret', name: 'x_title', type: 'char' }, adminToken)).status).toBe(200);
  secretRecordId = (await su.model('x_att_secret').create({ x_title: 'Top Secret' })).ids[0];

  // Custom model where att.group_reader has read-only access
  expect((await jsonReq('POST', 'studio/model', { name: 'x_att_readonly' }, adminToken)).status).toBe(200);
  expect((await jsonReq('POST', 'studio/field', { model: 'x_att_readonly', name: 'x_title', type: 'char' }, adminToken)).status).toBe(200);
  await su.model('ir.model.access').create({
    name: 'x_att_readonly reader',
    model_name: 'x_att_readonly',
    group_id: readerGroupId,
    perm_read: true,
    perm_write: false,
    perm_create: false,
    perm_unlink: false,
  });
  readOnlyRecordId = (await su.model('x_att_readonly').create({ x_title: 'Public Memo' })).ids[0];
}, 60_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await app?.close();
});

describe('AttachmentsController', () => {
  it('rejects unauthenticated requests', async () => {
    const listRes = await jsonReq('GET', `attachments/res.partner/${partnerId}`);
    expect(listRes.status).toBe(401);

    const uploadRes = await jsonReq('POST', `attachments/res.partner/${partnerId}`, {
      name: 'note.txt',
      contentBase64: Buffer.from('hi').toString('base64'),
    });
    expect(uploadRes.status).toBe(401);
  });

  it('uploads, lists, downloads with security headers, and deletes attachments', async () => {
    const payload = Buffer.from('Hello SAMUD attachment!', 'utf8');
    const uploadRes = await jsonReq('POST', `attachments/res.partner/${partnerId}`, {
      name: 'hello "world".txt',
      mimeType: 'text/plain',
      contentBase64: payload.toString('base64'),
    }, adminToken);
    expect(uploadRes.status).toBe(201);
    const attId = uploadRes.body.id as number;
    expect(typeof attId).toBe('number');

    // Second upload without mimeType defaults to application/octet-stream
    const secondPayload = Buffer.from([0xde, 0xad, 0xbe, 0xef]);
    const secondUpload = await jsonReq('POST', `attachments/res.partner/${partnerId}`, {
      name: 'blob.bin',
      contentBase64: secondPayload.toString('base64'),
    }, adminToken);
    expect(secondUpload.status).toBe(201);
    const secondId = secondUpload.body.id as number;

    const listRes = await jsonReq('GET', `attachments/res.partner/${partnerId}`, undefined, adminToken);
    expect(listRes.status).toBe(200);
    const attachments = listRes.body.attachments as Array<{ id: number; name: string; mimetype: string; model: string; record_id: number }>;
    expect(attachments.length).toBe(2);
    expect(attachments[0].id).toBe(secondId);
    expect(attachments[0].mimetype).toBe('application/octet-stream');
    expect(attachments[1].id).toBe(attId);
    expect(attachments[1].mimetype).toBe('text/plain');

    const dlRes = await rawGet(`attachments/${attId}/download`, adminToken);
    expect(dlRes.status).toBe(200);
    expect(dlRes.buffer.equals(payload)).toBe(true);
    expect(dlRes.headers.get('content-type')).toContain('text/plain');
    expect(dlRes.headers.get('content-disposition')).toBe('attachment; filename="hello _world_.txt"');
    expect(dlRes.headers.get('x-content-type-options')).toBe('nosniff');

    const delRes = await jsonReq('POST', `attachments/${attId}/delete`, undefined, adminToken);
    expect(delRes.status).toBe(200);
    expect(delRes.body.ok).toBe(true);

    const afterDeleteDl = await rawGet(`attachments/${attId}/download`, adminToken);
    expect(afterDeleteDl.status).toBe(404);

    const afterDeleteAgain = await jsonReq('POST', `attachments/${attId}/delete`, undefined, adminToken);
    expect(afterDeleteAgain.status).toBe(404);

    // Clean up second attachment
    expect((await jsonReq('POST', `attachments/${secondId}/delete`, undefined, adminToken)).status).toBe(200);
  });

  it('enforces read and write ACLs on list, upload, download, and delete', async () => {
    const secretUpload = await jsonReq('POST', `attachments/x_att_secret/${secretRecordId}`, {
      name: 'secret.txt',
      mimeType: 'text/plain',
      contentBase64: Buffer.from('top-secret').toString('base64'),
    }, adminToken);
    expect(secretUpload.status).toBe(201);
    const secretAttId = secretUpload.body.id as number;

    // Outsider has no read or write access to x_att_secret
    expect((await jsonReq('GET', `attachments/x_att_secret/${secretRecordId}`, undefined, outsiderToken)).status).toBe(403);
    expect((await rawGet(`attachments/${secretAttId}/download`, outsiderToken)).status).toBe(403);
    expect((await jsonReq('POST', `attachments/x_att_secret/${secretRecordId}`, {
      name: 'hack.txt',
      contentBase64: Buffer.from('x').toString('base64'),
    }, outsiderToken)).status).toBe(403);
    expect((await jsonReq('POST', `attachments/${secretAttId}/delete`, undefined, outsiderToken)).status).toBe(403);

    // Read-only model: admin uploads, reader can list and download, but cannot upload or delete
    const roUpload = await jsonReq('POST', `attachments/x_att_readonly/${readOnlyRecordId}`, {
      name: 'memo.txt',
      mimeType: 'text/plain',
      contentBase64: Buffer.from('memo-body').toString('base64'),
    }, adminToken);
    expect(roUpload.status).toBe(201);
    const roAttId = roUpload.body.id as number;

    const readerList = await jsonReq('GET', `attachments/x_att_readonly/${readOnlyRecordId}`, undefined, readerToken);
    expect(readerList.status).toBe(200);
    expect((readerList.body.attachments as unknown[]).length).toBe(1);

    const readerDl = await rawGet(`attachments/${roAttId}/download`, readerToken);
    expect(readerDl.status).toBe(200);
    expect(readerDl.buffer.toString('utf8')).toBe('memo-body');

    expect((await jsonReq('POST', `attachments/x_att_readonly/${readOnlyRecordId}`, {
      name: 'blocked.txt',
      contentBase64: Buffer.from('nope').toString('base64'),
    }, readerToken)).status).toBe(403);

    expect((await jsonReq('POST', `attachments/${roAttId}/delete`, undefined, readerToken)).status).toBe(403);
  });
});
