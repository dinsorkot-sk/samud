import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import {
  AccessError, ModuleCatalog, ModuleService, PgTenantManager, PgliteTenantManager, SUPERUSER_ID, ValidationError, activeLangCodes, baseModule, mailModule,
  reportModule, withUserContext, type Env, type ModuleManifest, type TenantHandle,
} from '@samud/engine';
import { loadEngineConfig, type EngineConfig } from './config';
import { PlatformTenantRegistry } from './platform-tenants';

/** Core platform modules; business features are built on them (no-code models, Studio, packs). */
export const MODULES: ModuleManifest[] = [baseModule, mailModule, reportModule];

/** Business modules removed in the generic-engine merge; legacy tenants carrying them are unsupported. */
const REMOVED_LEGACY_MODULES = new Set(['uom', 'product', 'account_core', 'sales_core']);

/**
 * Owns the per-tenant engine instances. Tenants listed in SAMUD_TENANTS or registered in the
 * platform tenant registry can be opened; a tenant is created (with SAMUD_MODULES installed) on first use.
 */
@Injectable()
export class EngineService implements OnApplicationShutdown {
  private readonly logger = new Logger('Engine');
  readonly config: EngineConfig = loadEngineConfig();
  readonly platformTenants = new PlatformTenantRegistry(this.config.registryDir);
  private readonly manager = this.createManager();
  private readonly ready = new Map<string, Promise<TenantHandle>>();
  private closing = false;

  hasTenant(name: string): boolean {
    return this.config.tenants.has(name) || this.platformTenants.has(name);
  }

  tenant(name: string): Promise<TenantHandle> {
    const registered = this.platformTenants.get(name);
    if (registered?.status === 'suspended') {
      return Promise.reject(new AccessError('Tenant is suspended'));
    }
    if (!this.hasTenant(name)) return Promise.reject(new AccessError(`Unknown tenant '${name}'`));
    if (this.closing) return Promise.reject(new Error('The engine is shutting down'));
    let p = this.ready.get(name);
    if (!p) {
      p = this.prepare(name);
      this.ready.set(name, p);
      p.catch(() => this.ready.delete(name));
    }
    return p;
  }

  /**
   * Environment of an authenticated user, carrying the user's language and time zone (res.users
   * lang / tz) in its context. Never the superuser: uid 1 is internal only.
   */
  /** `companyIds` narrows the active companies; each must be one of the user's allowed companies. */
  async env(tenant: string, uid: number, companyIds?: number[]): Promise<Env> {
    if (!Number.isInteger(uid) || uid <= SUPERUSER_ID) throw new AccessError('Invalid user');
    const h = await this.tenant(tenant);
    const env = h.env({ uid, ...(companyIds?.length ? { companyIds } : {}) });
    if (env.su) throw new AccessError('Invalid user');
    // fail early for unknown/archived users (loads the security context once)
    await env.model('res.users').checkAccess('read');
    return withUserContext(env);
  }

  /**
   * Applies explicit request preferences on top of the user's: `lang` must be an active language and
   * `tz` an IANA time zone known to the runtime. Unset values keep the user's preferences.
   */
  async withRequestContext(env: Env, context: { lang?: string | undefined; tz?: string | undefined } = {}): Promise<Env> {
    const patch: Record<string, string> = {};
    if (context.lang !== undefined) {
      if (!(await activeLangCodes(env)).includes(context.lang)) throw new ValidationError(`Language '${context.lang}' is not active`);
      patch.lang = context.lang;
    }
    if (context.tz !== undefined) {
      if (!validTimeZone(context.tz)) throw new ValidationError(`Unknown time zone '${context.tz}'`);
      patch.tz = context.tz;
    }
    return Object.keys(patch).length ? env.withContext(patch) : env;
  }

  private async prepare(name: string): Promise<TenantHandle> {
    const h = await this.manager.open(name);
    const svc = ModuleService.for(h);
    const installed = new Set((await svc.list()).filter((m) => m.state !== 'uninstalled').map((m) => m.name));
    const missing = this.config.modules.filter((m) => !installed.has(m));
    if (missing.length) {
      this.logger.log(`[${name}] installing ${missing.join(', ')}`);
      await svc.install(missing);
    }
    return h;
  }

  /** SAMUD_DB selects the backend: PGlite data dirs (default) or one PostgreSQL database per tenant. */
  private createManager(): PgliteTenantManager | PgTenantManager {
    const common = {
      catalog: new ModuleCatalog(MODULES),
      onWarning: (tenant: string, w: { kind?: string; module?: string; message: string }) => {
        if (w.kind === 'orphan_module' && w.module && REMOVED_LEGACY_MODULES.has(w.module)) {
          this.logger.warn(
            `[${tenant}] Legacy module '${w.module}' was removed in the generic-engine release and is unsupported; recreate this tenant instead of migrating`,
          );
          return;
        }
        this.logger.warn(`[${tenant}] ${w.message}`);
      },
    };
    if (this.config.db === 'postgres') return new PgTenantManager({ ...common, url: this.config.pgUrl! });
    return new PgliteTenantManager({ ...common, ...(this.config.dataDir ? { rootDir: this.config.dataDir } : {}) });
  }

  /**
   * Runs after every onModuleDestroy hook has resolved, so the scheduler worker has finished its pass
   * before the tenant databases close.
   */
  async onApplicationShutdown(): Promise<void> {
    this.closing = true;
    // a tenant still opening (an in-flight request) must be open before closeAll, or its pool would leak
    await Promise.allSettled([...this.ready.values()]);
    await this.manager.closeAll();
  }
}

export function validTimeZone(tz: string): boolean {
  if (!tz || tz.length > 64) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}
