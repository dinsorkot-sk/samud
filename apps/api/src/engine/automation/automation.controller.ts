import { Body, Controller, Delete, Get, Header, HttpCode, Inject, Param, Post, Put, Query, UnauthorizedException } from '@nestjs/common';
import { AccessError, ActivityService, userSecurity, type Env } from '@samud/engine';
import { z } from 'zod';
import { AuthService } from '../auth.service';
import { EngineService } from '../engine.service';
import { CallerParam, type Caller } from '../request-env';
import { SmtpMailService } from '../smtp-mail.service';
import { draftSchema } from './automation-draft';
import { AutomationStudio, myTodos } from './automation.service';

const positiveId = z.number().int().positive().max(2_147_483_647);
const pathId = z.coerce.number().int().positive().max(2_147_483_647);
const company = { company: positiveId.optional() };
const companyQuery = pathId.optional();
const modelName = z.string().regex(/^[a-z][a-z0-9_.]{0,62}$/);

const requests = {
  save: z.strictObject({ ...company, draft: draftSchema, active: z.boolean() }),
  toggle: z.strictObject({ ...company, active: z.boolean(), confirm: z.boolean().default(false) }),
  tryOut: z.strictObject({ ...company, draft: draftSchema, record: positiveId.optional() }),
  company: z.strictObject(company),
};

/** Bearer sign-in, or the development headers; the env is limited to the chosen (or main) company. */
async function openEnv(engine: EngineService, auth: AuthService, caller: Caller, companyId?: number): Promise<{ env: Env; all: () => Promise<Env>; tenant: string; company: number }> {
  let who: { tenant: string; uid: number };
  if (caller.bearerToken) who = await auth.authenticate(caller.bearerToken);
  else if (engine.config.devAuth && caller.tenant !== undefined && caller.uid !== undefined) who = { tenant: caller.tenant, uid: caller.uid };
  else throw new UnauthorizedException('A valid bearer token is required');
  const env = await engine.env(who.tenant, who.uid, companyId ? [companyId] : undefined);
  const active = companyId ?? (await userSecurity(env as Parameters<typeof userSecurity>[0])).companyId;
  if (!active) throw new AccessError('ยังไม่ได้เลือกบริษัท / No company is selected');
  return { env: companyId ? env : await engine.env(who.tenant, who.uid, [active]), all: () => engine.env(who.tenant, who.uid), tenant: who.tenant, company: active };
}

@Controller('api/automation')
export class AutomationController {
  constructor(
    @Inject(EngineService) private readonly engine: EngineService,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(SmtpMailService) private readonly mail: SmtpMailService,
  ) {}

  private async open(caller: Caller, companyId?: number): Promise<AutomationStudio> {
    const { env, tenant, company: active } = await openEnv(this.engine, this.auth, caller, companyId);
    return AutomationStudio.open(env, active, this.mail.configuredTransportFor(tenant) !== undefined);
  }

  @Get('meta') @Header('Cache-Control', 'no-store')
  async meta(@CallerParam() c: Caller, @Query('company') raw?: string) { return (await this.open(c, companyQuery.parse(raw))).meta(); }

  @Get('fields/:model') @Header('Cache-Control', 'no-store')
  async fields(@CallerParam() c: Caller, @Param('model') model: string, @Query('company') raw?: string) {
    return (await this.open(c, companyQuery.parse(raw))).fields(modelName.parse(model));
  }

  @Get('records/:model') @Header('Cache-Control', 'no-store')
  async records(@CallerParam() c: Caller, @Param('model') model: string, @Query('q') q?: string, @Query('company') raw?: string) {
    return (await this.open(c, companyQuery.parse(raw))).records(modelName.parse(model), z.string().trim().max(100).default('').parse(q));
  }

  @Get('templates') @Header('Cache-Control', 'no-store')
  async templates(@CallerParam() c: Caller, @Query('lang') lang?: string, @Query('company') raw?: string) {
    return (await this.open(c, companyQuery.parse(raw))).templates(lang === 'en' ? 'en' : 'th');
  }

  @Get('history') @Header('Cache-Control', 'no-store')
  async history(@CallerParam() c: Caller, @Query() query: Record<string, unknown>) {
    const input = z.strictObject({
      company: companyQuery, rule: z.string().max(12).optional(), status: z.enum(['ok', 'failed']).optional(), before: z.string().regex(/^\d{1,17}-\d{1,15}$/).optional(),
    }).parse(query);
    const { company: id, rule, status, before } = input;
    return (await this.open(c, id)).history({ ...(rule ? { rule } : {}), ...(status ? { status } : {}), ...(before ? { before } : {}) });
  }

  @Post('try') @HttpCode(200) @Header('Cache-Control', 'no-store')
  async tryOut(@CallerParam() c: Caller, @Body() body: unknown) {
    const input = requests.tryOut.parse(body);
    return (await this.open(c, input.company)).tryOut(input.draft, input.record);
  }

  @Get('rules') @Header('Cache-Control', 'no-store')
  async list(@CallerParam() c: Caller, @Query('company') raw?: string) { return (await this.open(c, companyQuery.parse(raw))).list(); }

  @Get('rules/:id') @Header('Cache-Control', 'no-store')
  async load(@CallerParam() c: Caller, @Param('id') id: string, @Query('company') raw?: string) {
    return (await this.open(c, companyQuery.parse(raw))).load(id);
  }

  @Post('rules') @HttpCode(200)
  async create(@CallerParam() c: Caller, @Body() body: unknown) {
    const input = requests.save.parse(body);
    return (await this.open(c, input.company)).save(input.draft, input.active);
  }

  @Put('rules/:id')
  async save(@CallerParam() c: Caller, @Param('id') id: string, @Body() body: unknown) {
    const input = requests.save.parse(body);
    return (await this.open(c, input.company)).save(input.draft, input.active, id);
  }

  @Post('rules/:id/active') @HttpCode(200)
  async toggle(@CallerParam() c: Caller, @Param('id') id: string, @Body() body: unknown) {
    const input = requests.toggle.parse(body);
    return (await this.open(c, input.company)).toggle(id, input.active, input.confirm);
  }

  @Delete('rules/:id')
  async remove(@CallerParam() c: Caller, @Param('id') id: string, @Query('company') raw?: string) {
    return (await this.open(c, companyQuery.parse(raw))).remove(id);
  }
}

/** "My to-dos": what rules and colleagues asked the caller to do. */
@Controller('api/todos')
export class TodosController {
  constructor(
    @Inject(EngineService) private readonly engine: EngineService,
    @Inject(AuthService) private readonly auth: AuthService,
  ) {}

  @Get() @Header('Cache-Control', 'no-store')
  async list(@CallerParam() c: Caller, @Query('company') raw?: string) {
    const { env, all } = await openEnv(this.engine, this.auth, c, companyQuery.parse(raw));
    return myTodos(await all(), env);
  }

  @Post(':id/done') @HttpCode(200)
  async done(@CallerParam() c: Caller, @Param('id') id: string, @Body() body: unknown) {
    const todo = pathId.parse(id);
    // the list shows the to-dos of all the caller's companies, so each of them can be finished
    const { all } = await openEnv(this.engine, this.auth, c, requests.company.parse(body ?? {}).company);
    await new ActivityService(await all()).done([todo]);
    return { ok: true };
  }
}
