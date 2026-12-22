import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export type TenantPlan = 'starter' | 'pro' | 'enterprise';
export type TenantStatus = 'active' | 'suspended';

export interface PlatformTenant {
  slug: string;
  name: string;
  plan: TenantPlan;
  status: TenantStatus;
  createdAt: string;
}

export interface PlanLimits {
  users: number;
  companies: number;
}

export const PLAN_LIMITS: Record<TenantPlan, PlanLimits> = {
  starter: { users: 3, companies: 1 },
  pro: { users: 25, companies: 5 },
  enterprise: { users: 1000, companies: 100 },
};

/**
 * Registry of dynamically provisioned SaaS tenants.
 * Persisted to `<registryDir>/platform-tenants.json` when `registryDir` is configured
 * (defaulting to `SAMUD_DATA_DIR`, overridable via `SAMUD_REGISTRY_DIR`), or kept in memory when null.
 */
export class PlatformTenantRegistry {
  private readonly filePath: string | null;
  private readonly tenants = new Map<string, PlatformTenant>();
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(registryDir: string | null) {
    this.filePath = registryDir ? join(registryDir, 'platform-tenants.json') : null;
    if (this.filePath && existsSync(this.filePath)) {
      const raw = readFileSync(this.filePath, 'utf8').trim();
      if (raw) {
        const parsed = JSON.parse(raw) as PlatformTenant[];
        for (const entry of parsed) {
          this.tenants.set(entry.slug, entry);
        }
      }
    }
  }

  has(slug: string): boolean {
    return this.tenants.has(slug);
  }

  get(slug: string): PlatformTenant | undefined {
    return this.tenants.get(slug);
  }

  list(): PlatformTenant[] {
    return [...this.tenants.values()];
  }

  /**
   * Synchronously reserves a slug in memory before async tenant provisioning,
   * preventing concurrent signups from claiming the same slug.
   */
  reserve(input: { slug: string; name: string; plan: TenantPlan; status?: TenantStatus }): PlatformTenant {
    if (this.tenants.has(input.slug)) {
      throw new Error(`Tenant '${input.slug}' already exists`);
    }
    const record: PlatformTenant = {
      slug: input.slug,
      name: input.name,
      plan: input.plan,
      status: input.status ?? 'active',
      createdAt: new Date().toISOString(),
    };
    this.tenants.set(record.slug, record);
    return record;
  }

  async commit(): Promise<void> {
    await this.persist();
  }

  async remove(slug: string): Promise<void> {
    if (!this.tenants.delete(slug)) return;
    await this.persist();
  }

  async setStatus(slug: string, status: TenantStatus): Promise<PlatformTenant> {
    const existing = this.tenants.get(slug);
    if (!existing) {
      throw new Error(`Unknown platform tenant '${slug}'`);
    }
    const updated: PlatformTenant = { ...existing, status };
    this.tenants.set(slug, updated);
    await this.persist();
    return updated;
  }

  async setPlan(slug: string, plan: TenantPlan): Promise<PlatformTenant> {
    const existing = this.tenants.get(slug);
    if (!existing) {
      throw new Error(`Unknown platform tenant '${slug}'`);
    }
    const updated: PlatformTenant = { ...existing, plan };
    this.tenants.set(slug, updated);
    await this.persist();
    return updated;
  }

  private async persist(): Promise<void> {
    if (!this.filePath) return;
    const filePath = this.filePath;
    const payload = JSON.stringify([...this.tenants.values()], null, 2);
    const writeOp = this.writeQueue.then(async () => {
      await mkdir(dirname(filePath), { recursive: true });
      const tmpPath = `${filePath}.tmp`;
      await writeFile(tmpPath, payload, 'utf8');
      await rename(tmpPath, filePath);
    });
    this.writeQueue = writeOp.catch(() => undefined);
    await writeOp;
  }
}
