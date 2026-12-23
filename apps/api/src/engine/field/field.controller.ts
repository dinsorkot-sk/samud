import { Body, Controller, Get, Header, Headers, HttpCode, Inject, Logger, NotFoundException, Param, Post, Query, UnauthorizedException } from '@nestjs/common';
import { AccessError, SUPERUSER_ID, userSecurity } from '@samud/engine';
import { z } from 'zod';
import { AuthService } from '../auth.service';
import { EngineService } from '../engine.service';
import { CallerParam, type Caller } from '../request-env';
import { validLatLng } from './field-geo';
import { ROUTE_OPTIONS, routeTurn } from './field-routing';
import { FieldService, purgeFieldLocations, readPublicJob } from './field.service';

const positiveId = z.number().int().positive().max(2_147_483_647);
const pathId = z.coerce.number().int().positive().max(2_147_483_647);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}, 'Invalid date');
const short = z.string().trim().max(120);
const lat = z.number().min(-90).max(90);
const lng = z.number().min(-180).max(180);
const position = z.strictObject({ lat, lng, accuracy: z.number().min(0).max(1_000_000).nullish() })
  .refine((at) => validLatLng(at.lat, at.lng), 'Invalid coordinates');
/** base64 of at most 2.5 MB */
const image = z.string().min(1).max(3_400_000);
const ids = z.array(positiveId).min(1).max(200);
const company = { company: positiveId.optional() };
const sources = z.array(z.strictObject({ model: z.string().regex(/^x_[a-z0-9_]{1,60}$/), id: positiveId })).min(1).max(200);
const routeOption = z.enum(ROUTE_OPTIONS);
const plan = {
  driverId: positiveId.nullable(), round: short.nullish(), date: day.optional(), vehicle: short.nullish(),
  vehicleTypeId: positiveId.nullish(), routeOption: routeOption.nullish(),
};

const requests = {
  company: z.strictObject(company),
  notice: z.strictObject({ ...company, accepted: z.boolean() }),
  depart: z.strictObject({ ...company, ids, position: position.optional() }),
  position: z.strictObject({ ...company, position }),
  done: z.strictObject({
    ...company, position: position.optional(), noLocationReason: z.string().trim().max(300).optional(), receiver: short.optional(),
    note: z.string().trim().max(1000).optional(), photo: image.optional(), signature: image.optional(),
  }),
  fail: z.strictObject({ ...company, reason: z.string().trim().min(1).max(300), position: position.optional(), photo: image.optional() }),
  fromSource: z.strictObject({ ...company, items: sources, ...plan }),
  blank: z.strictObject({
    ...company, title: z.string().trim().min(1).max(200), partnerId: positiveId.optional(), address: z.string().trim().max(500).optional(), phone: short.optional(),
    locationUrl: z.string().trim().max(2000).regex(/^https?:\/\//i).optional(), lat: lat.optional(), lng: lng.optional(), date: day.optional(),
    dueTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(), round: short.optional(), vehicle: short.optional(), driverId: positiveId.optional(),
    vehicleTypeId: positiveId.optional(), note: z.string().trim().max(1000).optional(), requestKey: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/).optional(),
  }),
  assign: z.strictObject({ ...company, ids, ...plan }),
  routes: z.union([z.strictObject({ ...company, items: sources, vehicleTypeId: positiveId }), z.strictObject({ ...company, ids, vehicleTypeId: positiveId })]),
  jobRoutes: z.strictObject({ ...company, position: position.optional() }),
  chooseRoute: z.strictObject({ ...company, routeOption: routeOption.nullable() }),
  retry: z.strictObject({ ...company, date: day.optional() }),
  place: z.strictObject({ ...company, accept: z.boolean(), lat: lat.optional(), lng: lng.optional() }),
};
const companyQuery = pathId.optional();

const credential = /^Bearer nxf1\.([a-z0-9][a-z0-9_-]{0,62})\.([A-Za-z0-9_-]{43})$/;
const PURGE_EVERY_MS = 24 * 60 * 60_000;

/** Field jobs: the driver's trips, the tracking board, and the customer's tracking link. */
@Controller('api/field')
export class FieldController {
  private readonly logger = new Logger('Field');
  private readonly purged = new Map<string, number>();

  constructor(
    @Inject(EngineService) private readonly engine: EngineService,
    @Inject(AuthService) private readonly auth: AuthService,
  ) {}

  @Get('config') @Header('Cache-Control', 'no-store')
  async config(@CallerParam() c: Caller, @Query('company') raw?: string) {
    return (await this.open(c, companyQuery.parse(raw))).service.settings();
  }

  @Get('my-jobs') @Header('Cache-Control', 'no-store')
  async myJobs(@CallerParam() c: Caller, @Query('company') raw?: string) {
    return (await this.open(c, companyQuery.parse(raw))).service.myJobs();
  }

  @Get('monitor') @Header('Cache-Control', 'no-store')
  async monitor(@CallerParam() c: Caller, @Query('company') raw?: string, @Query('date') date?: string) {
    const wanted = date ? day.parse(date) : undefined;
    return (await this.open(c, companyQuery.parse(raw))).service.monitor(wanted);
  }

  @Get('planning') @Header('Cache-Control', 'no-store')
  async planning(@CallerParam() c: Caller, @Query('company') raw?: string) {
    return (await this.open(c, companyQuery.parse(raw))).service.planning();
  }

  @Get('places') @Header('Cache-Control', 'no-store')
  async places(@CallerParam() c: Caller, @Query('company') raw?: string) {
    return (await this.open(c, companyQuery.parse(raw))).service.listPlaces();
  }

  @Get('jobs/:id') @Header('Cache-Control', 'no-store')
  async detail(@CallerParam() c: Caller, @Param('id') id: string, @Query('company') raw?: string) {
    const job = pathId.parse(id);
    return (await this.open(c, companyQuery.parse(raw))).service.detail(job);
  }

  @Post('notice') @HttpCode(200)
  async notice(@CallerParam() c: Caller, @Body() body: unknown) {
    const input = requests.notice.parse(body);
    return (await this.open(c, input.company)).service.answerNotice(input.accepted);
  }

  @Post('depart') @HttpCode(200)
  async depart(@CallerParam() c: Caller, @Body() body: unknown) {
    const input = requests.depart.parse(body);
    return (await this.open(c, input.company)).service.depart(input.ids, input.position);
  }

  @Post('position') @HttpCode(200)
  async position(@CallerParam() c: Caller, @Body() body: unknown) {
    const input = requests.position.parse(body);
    const { service, tenant } = await this.open(c, input.company);
    const result = await service.live(input.position);
    if (result.stored) this.purgeSometimes(tenant);
    return result;
  }

  @Post('jobs/from-source') @HttpCode(200)
  async fromSource(@CallerParam() c: Caller, @Body() body: unknown) {
    const { company: wanted, items, ...rest } = requests.fromSource.parse(body);
    return (await this.open(c, wanted)).service.createFromSources(items, rest);
  }

  @Post('jobs') @HttpCode(200)
  async blank(@CallerParam() c: Caller, @Body() body: unknown) {
    const { company: wanted, ...input } = requests.blank.parse(body);
    return (await this.open(c, wanted)).service.createBlank(input);
  }

  @Post('assign') @HttpCode(200)
  async assign(@CallerParam() c: Caller, @Body() body: unknown) {
    const { company: wanted, ...input } = requests.assign.parse(body);
    return (await this.open(c, wanted)).service.assign(input);
  }

  @Post('routes') @HttpCode(200)
  async routes(@CallerParam() c: Caller, @Body() body: unknown) {
    const { company: wanted, ...input } = requests.routes.parse(body);
    const { service, tenant, uid } = await this.open(c, wanted);
    return routeTurn(tenant, uid, () => service.planRoutes(input));
  }

  @Post('jobs/:id/routes') @HttpCode(200)
  async jobRoutes(@CallerParam() c: Caller, @Param('id') id: string, @Body() body: unknown) {
    const input = requests.jobRoutes.parse(body ?? {});
    const { service, tenant, uid } = await this.open(c, input.company);
    return routeTurn(tenant, uid, () => service.jobRoutes(pathId.parse(id), input.position));
  }

  @Post('jobs/:id/route') @HttpCode(200)
  async chooseRoute(@CallerParam() c: Caller, @Param('id') id: string, @Body() body: unknown) {
    const input = requests.chooseRoute.parse(body);
    return (await this.open(c, input.company)).service.chooseRoute(pathId.parse(id), input.routeOption);
  }

  @Post('jobs/:id/done') @HttpCode(200)
  async done(@CallerParam() c: Caller, @Param('id') id: string, @Body() body: unknown) {
    const { company: wanted, ...input } = requests.done.parse(body);
    const job = pathId.parse(id);
    const { service, tenant } = await this.open(c, wanted);
    const result = await service.finish(job, input);
    this.purgeSometimes(tenant);
    return result;
  }

  @Post('jobs/:id/fail') @HttpCode(200)
  async fail(@CallerParam() c: Caller, @Param('id') id: string, @Body() body: unknown) {
    const { company: wanted, ...input } = requests.fail.parse(body);
    return (await this.open(c, wanted)).service.fail(pathId.parse(id), input);
  }

  @Post('jobs/:id/cancel') @HttpCode(200)
  async cancel(@CallerParam() c: Caller, @Param('id') id: string, @Body() body: unknown) {
    return (await this.open(c, requests.company.parse(body ?? {}).company)).service.cancel(pathId.parse(id));
  }

  @Post('jobs/:id/retry') @HttpCode(200)
  async retry(@CallerParam() c: Caller, @Param('id') id: string, @Body() body: unknown) {
    const input = requests.retry.parse(body ?? {});
    return (await this.open(c, input.company)).service.retry(pathId.parse(id), input.date);
  }

  @Post('places/:id') @HttpCode(200)
  async place(@CallerParam() c: Caller, @Param('id') id: string, @Body() body: unknown) {
    const { company: wanted, ...input } = requests.place.parse(body);
    return (await this.open(c, wanted)).service.decidePlace(pathId.parse(id), input);
  }

  @Post('jobs/:id/link') @HttpCode(200) @Header('Cache-Control', 'no-store')
  async link(@CallerParam() c: Caller, @Param('id') id: string, @Body() body: unknown) {
    const { service, tenant } = await this.open(c, requests.company.parse(body ?? {}).company);
    const { secret, expiresAt } = await service.issueLink(pathId.parse(id));
    return { token: `nxf1.${tenant}.${secret}`, expiresAt };
  }

  @Post('jobs/:id/link/revoke') @HttpCode(200)
  async revokeLink(@CallerParam() c: Caller, @Param('id') id: string, @Body() body: unknown) {
    return (await this.open(c, requests.company.parse(body ?? {}).company)).service.revokeLink(pathId.parse(id));
  }

  /** The customer's page. Anything wrong with the link gives the same answer. */
  @Post('public/read') @HttpCode(200) @Header('Cache-Control', 'no-store') @Header('Referrer-Policy', 'no-referrer')
  async publicRead(@Headers('authorization') authorization?: string) {
    const match = credential.exec(authorization ?? '');
    const unavailable = () => new NotFoundException('ลิงก์นี้ใช้ไม่ได้แล้ว / This link is no longer available');
    if (!match || !this.engine.hasTenant(match[1]!)) throw unavailable();
    try {
      const handle = await this.engine.tenant(match[1]!);
      const result = await readPublicJob(handle, handle.env({ uid: SUPERUSER_ID }), match[2]!);
      if (!result) throw unavailable();
      return result;
    } catch (error) {
      if (error instanceof AccessError) throw unavailable();
      throw error;
    }
  }

  private async open(caller: Caller, companyId?: number): Promise<{ service: FieldService; tenant: string; uid: number }> {
    let tenant: string;
    let uid: number;
    if (caller.bearerToken) {
      ({ tenant, uid } = await this.auth.authenticate(caller.bearerToken));
    } else if (this.engine.config.devAuth && caller.tenant !== undefined && caller.uid !== undefined) {
      ({ tenant, uid } = { tenant: caller.tenant, uid: caller.uid });
    } else {
      throw new UnauthorizedException('A valid bearer token is required');
    }
    let env = await this.engine.env(tenant, uid, companyId ? [companyId] : undefined);
    const active = companyId ?? (await userSecurity(env as Parameters<typeof userSecurity>[0])).companyId;
    if (!active) throw new AccessError('ยังไม่ได้เลือกบริษัท / No company is selected');
    if (!companyId) env = await this.engine.env(tenant, uid, [active]);
    return { service: await FieldService.open(await this.engine.tenant(tenant), env, active), tenant, uid };
  }

  /** Works also where the scheduler is off: old locations go at most once a day per tenant, after the answer. */
  private purgeSometimes(tenant: string): void {
    const now = Date.now();
    if (now - (this.purged.get(tenant) ?? 0) < PURGE_EVERY_MS) return;
    this.purged.set(tenant, now);
    void this.engine.tenant(tenant)
      .then((handle) => purgeFieldLocations(handle.driver, handle.env({ uid: SUPERUSER_ID })))
      .catch((error: unknown) => {
        this.purged.delete(tenant);
        this.logger.error(`Tenant '${tenant}': deleting old locations failed: ${error instanceof Error ? error.message : String(error)}`);
      });
  }
}
