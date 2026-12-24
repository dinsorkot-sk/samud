import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { deliverWebhooks, purgeAutomationHistory, SchedulerService, SUPERUSER_ID, vacuumTransientModels } from '@samud/engine';
import { purgeFieldLocations } from './field/field.service';
import { EngineService } from './engine.service';
import { loadWebhookSenders, type WebhookSenders } from './webhook-delivery';

/** Jobs claimed per `runDue` call; a full batch is followed by another until MAX_BATCHES_PER_TICK. */
const BATCH = 10;
const MAX_BATCHES_PER_TICK = 20;

/**
 * Scheduler worker (GAP-CRON-1). Enabled with SAMUD_SCHEDULER=1: every SAMUD_SCHEDULER_INTERVAL_MS it
 * runs the due scheduled jobs (ir.cron / time automations) of each tenant in SAMUD_TENANTS.
 * Ticks never overlap. Several API instances may run it: jobs are claimed with FOR UPDATE SKIP LOCKED,
 * so a due job runs once. A job runs as its configured user; the superuser env only claims and dispatches.
 */
@Injectable()
export class SchedulerWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('Scheduler');
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private stopped = false;
  /** last day (UTC) on which old driver locations of a tenant were deleted */
  private readonly locationsPurged = new Map<string, string>();
  private readonly webhookSenders: WebhookSenders;
  /** keys already reported as failing; a job failing every interval is warned about once per process */
  private readonly reported = new Set<string>();

  constructor(@Inject(EngineService) private readonly engine: EngineService) {
    this.webhookSenders = loadWebhookSenders(process.env.SAMUD_WEBHOOK_DESTINATIONS, engine.config.tenants);
  }

  onApplicationBootstrap(): void {
    const interval = this.engine.config.schedulerIntervalMs;
    if (interval === null) return;
    this.logger.log(`Running due jobs every ${interval} ms for ${this.engine.config.tenants.size} tenant(s)`);
    this.timer = setInterval(() => { void this.tick(); }, interval);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running;
  }

  /** One pass over every tenant. Returns immediately when a pass is already running. */
  tick(now?: Date): Promise<void> {
    if (this.running || this.stopped) return this.running ?? Promise.resolve();
    this.running = this.runAll(now).finally(() => { this.running = null; });
    return this.running;
  }

  private async runAll(now?: Date): Promise<void> {
    const tickTime = now ?? new Date();
    const retention = this.engine.config.transientRetentionMs;
    for (const tenant of this.engine.config.tenants) {
      if (this.stopped) return;
      try {
        const handle = await this.engine.tenant(tenant);
        const scheduler = new SchedulerService(handle.env({ uid: SUPERUSER_ID }));
        for (let batch = 0; batch < MAX_BATCHES_PER_TICK && !this.stopped; batch += 1) {
          const result = await scheduler.runDue(new Map(), BATCH, now ?? new Date());
          const fresh = result.failed.filter((key) => !this.reported.has(tenant + ':' + key));
          for (const key of fresh) this.reported.add(tenant + ':' + key);
          for (const key of result.completed) this.reported.delete(tenant + ':' + key);
          if (fresh.length) this.logger.warn(`Tenant '${tenant}': jobs failed (see nx_scheduled_job.last_error): ${fresh.join(', ')}`);
          if (result.completed.length + result.failed.length < BATCH) break;
        }
        if (retention !== null && !this.stopped) {
          await vacuumTransientModels(handle, new Date(tickTime.getTime() - retention));
        }
        const day = tickTime.toISOString().slice(0, 10);
        if (!this.stopped && this.locationsPurged.get(tenant) !== day) {
          await purgeFieldLocations(handle.driver, handle.env({ uid: SUPERUSER_ID }));
          await purgeAutomationHistory(handle.env({ uid: SUPERUSER_ID }));
          this.locationsPurged.set(tenant, day);
        }
        const senders = this.webhookSenders.get(tenant);
        if (senders?.size && !this.stopped) await deliverWebhooks(handle.driver, senders);
      } catch (error) {
        this.logger.error(`Tenant '${tenant}': scheduler pass failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}
