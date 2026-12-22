import {
  Body, Controller, Get, Header, HttpCode, Inject, Param, Post, StreamableFile, UnauthorizedException,
} from '@nestjs/common';
import {
  AccessError, AttachmentService, checkRecordRules, ensureServiceTables, MissingRecordError,
  type Env, type SqlDriver,
} from '@samud/engine';
import { z } from 'zod';
import { AuthService } from './auth.service';
import { EngineService } from './engine.service';
import { CallerParam, type Caller } from './request-env';

const modelName = z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*$/).max(120);
const recordId = z.coerce.number().int().positive().max(2_147_483_647);

const uploadRequest = z.strictObject({
  name: z.string().trim().min(1).max(255),
  mimeType: z.string().trim().min(1).max(255).optional(),
  contentBase64: z.string(),
});

interface AttachmentMetaRow {
  id: number;
  model: string;
  record_id: number;
  name: string;
  mimetype: string;
}

function tenantDb(env: Env): SqlDriver {
  return (env as Env & { db: SqlDriver }).db;
}

function safeFilename(name: string): string {
  const cleaned = name.replace(/[\r\n"\\/]+/g, '_').trim();
  return cleaned || 'attachment';
}

async function assertRecordWritable(env: Env, model: string, id: number): Promise<void> {
  try {
    const rows = await env.model(model).browse(id).read(['id']);
    if (rows.length !== 1) throw new AccessError('Record is unavailable');
    await env.model(model).browse(id).checkAccess('write');
    await checkRecordRules(env as Parameters<typeof checkRecordRules>[0], model, [id], 'write');
  } catch (error) {
    if (error instanceof AccessError) throw error;
    throw new AccessError('Record is unavailable');
  }
}

/** Record attachment endpoints: list, upload, download, and delete with record-level ACL checks. */
@Controller('api/attachments')
export class AttachmentsController {
  constructor(
    @Inject(EngineService) private readonly engine: EngineService,
    @Inject(AuthService) private readonly auth: AuthService,
  ) {}

  private async env(caller: Caller): Promise<Env> {
    if (caller.bearerToken) {
      const authenticated = await this.auth.authenticate(caller.bearerToken);
      return this.engine.env(authenticated.tenant, authenticated.uid);
    }
    if (!this.engine.config.devAuth || caller.tenant === undefined || caller.uid === undefined) {
      throw new UnauthorizedException('A valid bearer token is required');
    }
    return this.engine.env(caller.tenant, caller.uid);
  }

  @Get(':attachmentId/download')
  @Header('Cache-Control', 'no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  async download(@CallerParam() c: Caller, @Param('attachmentId') rawId: string) {
    const attachmentId = recordId.parse(rawId);
    const env = await this.env(c);
    await ensureServiceTables(env);
    const [meta] = await tenantDb(env).query<AttachmentMetaRow>({
      text: `SELECT id, model, record_id, name, mimetype FROM nx_attachment WHERE id = $1`,
      params: [attachmentId],
    });
    if (!meta) throw new MissingRecordError('Attachment not found');
    const data = await new AttachmentService(env).content(attachmentId);
    if (!data) throw new MissingRecordError('Attachment not found');
    return new StreamableFile(Buffer.from(data), {
      type: meta.mimetype || 'application/octet-stream',
      disposition: `attachment; filename="${safeFilename(meta.name)}"`,
    });
  }

  @Get(':model/:id')
  async list(@CallerParam() c: Caller, @Param('model') model: string, @Param('id') rawId: string) {
    const name = modelName.parse(model);
    const id = recordId.parse(rawId);
    const attachments = await new AttachmentService(await this.env(c)).list(name, id);
    return { attachments };
  }

  @Post(':attachmentId/delete')
  @HttpCode(200)
  async remove(@CallerParam() c: Caller, @Param('attachmentId') rawId: string) {
    const attachmentId = recordId.parse(rawId);
    const env = await this.env(c);
    await ensureServiceTables(env);
    const [meta] = await tenantDb(env).query<{ id: number; model: string; record_id: number }>({
      text: `SELECT id, model, record_id FROM nx_attachment WHERE id = $1`,
      params: [attachmentId],
    });
    if (!meta) throw new MissingRecordError('Attachment not found');
    await assertRecordWritable(env, meta.model, meta.record_id);
    await tenantDb(env).query({
      text: `DELETE FROM nx_attachment WHERE id = $1`,
      params: [attachmentId],
    });
    return { ok: true };
  }

  @Post(':model/:id')
  @HttpCode(201)
  async upload(
    @CallerParam() c: Caller,
    @Param('model') model: string,
    @Param('id') rawId: string,
    @Body() body: unknown,
  ) {
    const name = modelName.parse(model);
    const id = recordId.parse(rawId);
    const req = uploadRequest.parse(body);
    const data = Buffer.from(req.contentBase64, 'base64');
    const attachmentId = await new AttachmentService(await this.env(c)).add({
      model: name,
      recordId: id,
      name: req.name,
      mimetype: req.mimeType ?? 'application/octet-stream',
      data,
    });
    return { id: attachmentId };
  }
}
