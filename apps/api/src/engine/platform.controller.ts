import { timingSafeEqual } from 'node:crypto';
import {
  Body, ConflictException, Controller, Get, Header, HttpCode, Inject, NotFoundException, Param, Post, Req, UnauthorizedException,
} from '@nestjs/common';
import { AccessError, SUPERUSER_ID, userSecurity } from '@samud/engine';
import type { Request } from 'express';
import { z } from 'zod';
import { MAX_LOGIN_LENGTH } from './auth-requests';
import { AuthService } from './auth.service';
import { EngineService, validTimeZone } from './engine.service';
import { LicenseService } from './license.service';
import { callerFrom, CallerParam, type Caller } from './request-env';

const signupRequest = z.object({
  tenant: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/),
  name: z.string().trim().min(1).max(120),
  email: z.string().trim().max(MAX_LOGIN_LENGTH).pipe(z.email()).transform((v) => v.toLowerCase()),
  password: z.string().min(12).max(1024),
  plan: z.enum(['starter', 'pro', 'enterprise']).default('starter'),
  /**
   * IANA time zone of the company: decides the date of its documents (changeable in company settings). The browser
   * sends it, not the person, so a zone this server does not know must not stop the sign-up.
   */
  tz: z.string().max(64).transform((tz) => (validTimeZone(tz) ? tz : undefined)).optional(),
});

const tenantStatusRequest = z.strictObject({
  status: z.enum(['active', 'suspended']),
});

const tenantPlanRequest = z.strictObject({
  plan: z.enum(['starter', 'pro', 'enterprise']),
});

const licenseActivateRequest = z.strictObject({
  key: z.string().trim().min(10).max(4096),
});

function matchesAdminKey(provided: string | undefined, expected: string | undefined): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

@Controller('api/platform')
export class PlatformController {
  constructor(
    @Inject(EngineService) private readonly engine: EngineService,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(LicenseService) private readonly license: LicenseService,
  ) {}

  @Post('signup')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  async signup(@Body() body: unknown) {
    const input = signupRequest.parse(body);
    if (this.engine.hasTenant(input.tenant)) {
      throw new ConflictException('Workspace slug is already taken');
    }

    this.engine.platformTenants.reserve({
      slug: input.tenant,
      name: input.name,
      plan: input.plan,
      status: 'active',
    });

    try {
      const handle = await this.engine.tenant(input.tenant);
      const suEnv = handle.env({ uid: SUPERUSER_ID });

      const companies = await suEnv.model('res.company').search([]);
      let companyId = companies.ids[0];
      if (companyId !== undefined) {
        await suEnv.model('res.company').browse([companyId]).write({ name: input.name });
      } else {
        [companyId] = (await suEnv.model('res.company').create({ name: input.name })).ids;
      }
      if (input.tz && companyId !== undefined) {
        const [company] = await suEnv.model('res.company').browse(companyId).read(['partner_id']);
        if (typeof company?.partner_id === 'number') await suEnv.model('res.partner').browse(company.partner_id).write({ tz: input.tz });
      }

      const [groupId] = (await suEnv.model('res.groups').search([['code', '=', 'base.group_system']])).ids;
      const existingAdmins = await suEnv.model('res.users').search([['login', '=', 'admin']]);

      let adminUid: number;
      if (existingAdmins.ids.length > 0) {
        adminUid = existingAdmins.ids[0]!;
        await suEnv.model('res.users').browse([adminUid]).write({
          name: input.name,
          login: input.email,
          ...(groupId !== undefined ? { group_ids: [groupId] } : {}),
        });
      } else {
        const created = await suEnv.model('res.users').create({
          name: input.name,
          login: input.email,
          company_id: companyId,
          company_ids: companyId !== undefined ? [companyId] : [],
          group_ids: groupId !== undefined ? [groupId] : [],
        });
        adminUid = created.ids[0]!;
      }

      await this.auth.provisionPassword(input.tenant, input.email, input.password);
      await this.engine.platformTenants.commit();

      const issued = await this.auth.issueSession(input.tenant, adminUid, 'Signup session');
      return {
        tokenType: 'Bearer' as const,
        accessToken: issued.token,
        expiresAt: issued.expiresAt,
        tenant: input.tenant,
        plan: input.plan,
      };
    } catch (error) {
      await this.engine.platformTenants.remove(input.tenant);
      throw error;
    }
  }

  @Get('tenant')
  @Header('Cache-Control', 'no-store')
  async tenant(@CallerParam() caller: Caller) {
    const identity = await this.resolveCaller(caller);
    await this.engine.env(identity.tenant, identity.uid);
    const handle = await this.engine.tenant(identity.tenant);

    const record = this.engine.platformTenants.get(identity.tenant);
    const effective = this.license.resolveForTenant(identity.tenant);
    const plan = effective.edition;
    const status = record?.status ?? 'active';
    const name = record?.name ?? identity.tenant;

    const [userCountRow] = await handle.driver.query<{ count: number }>({
      text: 'SELECT count(*)::int AS count FROM res_users WHERE id > $1 AND active = true',
      params: [SUPERUSER_ID],
    });
    const [companyCountRow] = await handle.driver.query<{ count: number }>({
      text: 'SELECT count(*)::int AS count FROM res_company',
      params: [],
    });

    return {
      slug: identity.tenant,
      name,
      plan,
      status,
      limits: effective.limits,
      usage: {
        users: userCountRow?.count ?? 0,
        companies: companyCountRow?.count ?? 0,
      },
      license: {
        edition: effective.edition,
        source: effective.source,
        holder: effective.holder,
        licenseId: effective.licenseId,
        features: effective.features,
        issuedAt: effective.issuedAt,
        expiresAt: effective.expiresAt,
        inGracePeriod: effective.inGracePeriod,
        expired: effective.expired,
      },
    };
  }

  @Post('license/activate')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async activateLicense(@CallerParam() caller: Caller, @Body() body: unknown) {
    const identity = await this.resolveCaller(caller);
    const env = await this.engine.env(identity.tenant, identity.uid);
    if (!env.su && !(await userSecurity(env as Parameters<typeof userSecurity>[0])).groups.has('base.group_system')) {
      throw new AccessError('Only Settings administrators can activate a license key');
    }
    const input = licenseActivateRequest.parse(body);
    try {
      const effective = await this.license.activateKey(input.key);
      return { license: effective };
    } catch (error) {
      throw new UnauthorizedException(error instanceof Error ? error.message : 'Invalid license key');
    }
  }

  @Get('tenants')
  @Header('Cache-Control', 'no-store')
  async listTenants(@Req() req: Request) {
    await this.authorizePlatformAdmin(req);
    return { tenants: this.engine.platformTenants.list() };
  }

  @Post('tenants/:slug/status')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async updateTenantStatus(@Req() req: Request, @Param('slug') slug: string, @Body() body: unknown) {
    await this.authorizePlatformAdmin(req);
    const input = tenantStatusRequest.parse(body);
    if (!this.engine.platformTenants.has(slug)) {
      throw new NotFoundException(`Unknown platform tenant '${slug}'`);
    }
    const tenant = await this.engine.platformTenants.setStatus(slug, input.status);
    return { tenant };
  }

  @Post('tenants/:slug/plan')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async updateTenantPlan(@Req() req: Request, @Param('slug') slug: string, @Body() body: unknown) {
    await this.authorizePlatformAdmin(req);
    const input = tenantPlanRequest.parse(body);
    if (!this.engine.platformTenants.has(slug)) {
      throw new NotFoundException(`Unknown platform tenant '${slug}'`);
    }
    const tenant = await this.engine.platformTenants.setPlan(slug, input.plan);
    return { tenant };
  }

  private async authorizePlatformAdmin(req: Request): Promise<void> {
    if (matchesAdminKey(req.header('x-platform-admin-key'), process.env.SAMUD_PLATFORM_ADMIN_KEY)) {
      return;
    }
    const caller = callerFrom(req);
    const identity = await this.resolveCaller(caller);
    if (identity.tenant !== 'default') {
      throw new AccessError('Only default tenant platform administrators can manage tenants');
    }
    const env = await this.engine.env(identity.tenant, identity.uid);
    if (!env.su && !(await userSecurity(env as Parameters<typeof userSecurity>[0])).groups.has('base.group_system')) {
      throw new AccessError('Only Settings administrators can manage tenants');
    }
  }

  private async resolveCaller(caller: Caller): Promise<{ tenant: string; uid: number }> {
    if (caller.bearerToken) {
      const authenticated = await this.auth.authenticate(caller.bearerToken);
      return { tenant: authenticated.tenant, uid: authenticated.uid };
    }
    if (!this.engine.config.devAuth || caller.tenant === undefined || caller.uid === undefined) {
      throw new UnauthorizedException('A valid bearer token is required');
    }
    return { tenant: caller.tenant, uid: caller.uid };
  }
}
