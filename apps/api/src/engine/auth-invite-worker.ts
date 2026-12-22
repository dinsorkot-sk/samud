import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { loadAuthKeyRing, loadInviteOrigins } from './auth-config';
import { deliverOneInvitation } from './auth-invite-mail';
import { ensureAuthStore } from './auth-store';
import { EngineService } from './engine.service';
import { SmtpMailService } from './smtp-mail.service';

@Injectable()
export class AuthInviteWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('AuthInviteWorker');
  private readonly keys = loadAuthKeyRing();
  private readonly origins = loadInviteOrigins();
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private stopped = false;

  constructor(
    @Inject(EngineService) private readonly engine: EngineService,
    @Inject(SmtpMailService) private readonly smtp: SmtpMailService,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.keys || !this.origins.size || process.env.SAMUD_AUTH_INVITE_WORKER === '0') return;
    this.timer = setInterval(() => { void this.tick(); }, 5_000);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    await this.running;
  }

  tick(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.running ??= this.run().finally(() => { this.running = undefined; });
    return this.running;
  }

  private async run(): Promise<void> {
    const keys = this.keys;
    if (!keys) return;
    for (const [tenant, origin] of this.origins) {
      if (this.stopped) return;
      if (!this.engine.config.tenants.has(tenant)) continue;
      try {
        const transport = this.smtp.configuredTransportFor(tenant);
        if (!transport) continue;
        const db = (await this.engine.tenant(tenant)).driver;
        await ensureAuthStore(db);
        await deliverOneInvitation(db, tenant, origin, keys, transport);
      } catch {
        this.logger.warn('Invitation outbox pass failed');
      }
    }
  }
}
