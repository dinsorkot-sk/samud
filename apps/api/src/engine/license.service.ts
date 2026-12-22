import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { EngineService } from './engine.service';
import { PLAN_LIMITS, type PlanLimits, type TenantPlan } from './platform-tenants';

export type LicenseFeature =
  | 'thai_packs'
  | 'ai_copilot'
  | 'multi_company'
  | 'portal'
  | 'audit_export'
  | 'control_plane';

export const PLAN_FEATURES: Record<TenantPlan, readonly LicenseFeature[]> = {
  starter: [],
  pro: ['thai_packs', 'ai_copilot', 'multi_company', 'portal', 'audit_export'],
  enterprise: ['thai_packs', 'ai_copilot', 'multi_company', 'portal', 'audit_export', 'control_plane'],
};

const licensePayloadSchema = z.object({
  licenseId: z.string().min(1).max(120),
  edition: z.enum(['starter', 'pro', 'enterprise']),
  holder: z.string().min(1).max(200),
  maxUsers: z.number().int().positive(),
  maxCompanies: z.number().int().positive(),
  features: z.array(z.enum(['thai_packs', 'ai_copilot', 'multi_company', 'portal', 'audit_export', 'control_plane'])),
  issuedAt: z.string().min(1),
  expiresAt: z.string().nullable().optional(),
  graceDays: z.number().int().min(0).max(90).default(14),
});

export type LicensePayload = z.infer<typeof licensePayloadSchema>;

export interface EffectiveLicense {
  edition: TenantPlan;
  source: 'license_key' | 'saas_plan' | 'default';
  holder: string;
  licenseId: string | null;
  limits: PlanLimits;
  features: LicenseFeature[];
  issuedAt: string | null;
  expiresAt: string | null;
  inGracePeriod: boolean;
  expired: boolean;
}

const LICENSE_PREFIX = 'NX1';

/**
 * Signs a SAMUD license payload into an offline-verifiable `NX1.<payload>.<sig>` token.
 */
export function signLicenseKey(payload: LicensePayload, privateKeyPem: string): string {
  const validated = licensePayloadSchema.parse(payload);
  const encodedPayload = Buffer.from(JSON.stringify(validated), 'utf8').toString('base64url');
  const signingInput = `${LICENSE_PREFIX}.${encodedPayload}`;
  const signature = sign(null, Buffer.from(signingInput, 'utf8'), createPrivateKey(privateKeyPem));
  return `${signingInput}.${signature.toString('base64url')}`;
}

/**
 * Verifies an `NX1.<payload>.<sig>` token against an Ed25519 public key PEM.
 */
export function verifyLicenseKey(token: string, publicKeyPem: string): LicensePayload {
  const trimmed = token.trim();
  const parts = trimmed.split('.');
  if (parts.length !== 3 || parts[0] !== LICENSE_PREFIX || !parts[1] || !parts[2]) {
    throw new Error('Invalid SAMUD license key format');
  }

  const signingInput = `${parts[0]}.${parts[1]}`;
  const signature = Buffer.from(parts[2], 'base64url');
  const valid = verify(null, Buffer.from(signingInput, 'utf8'), createPublicKey(publicKeyPem), signature);
  if (!valid) {
    throw new Error('Invalid SAMUD license key signature');
  }

  const decoded = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as unknown;
  return licensePayloadSchema.parse(decoded);
}

interface StoredLicenseFile {
  key: string;
  activatedAt: string;
}

@Injectable()
export class LicenseService {
  private readonly filePath: string | null;
  private cachedKey: string | null = null;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(@Inject(EngineService) private readonly engine: EngineService) {
    const dataDir = this.engine.config.dataDir;
    this.filePath = dataDir && dataDir !== ':memory:' ? join(dataDir, 'license.json') : null;
    if (this.filePath && existsSync(this.filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<StoredLicenseFile>;
        if (typeof parsed.key === 'string' && parsed.key.trim()) {
          this.cachedKey = parsed.key.trim();
        }
      } catch {
        // Ignore malformed license file and fall back to default/SaaS plan
      }
    }
  }

  getPublicKeyPem(): string | null {
    const raw = process.env.SAMUD_LICENSE_PUBLIC_KEY?.trim();
    if (!raw) return null;
    return raw.replace(/\\n/g, '\n');
  }

  async activateKey(key: string): Promise<EffectiveLicense> {
    const publicKey = this.getPublicKeyPem();
    if (!publicKey) {
      throw new Error('SAMUD_LICENSE_PUBLIC_KEY is not configured on this server');
    }
    const payload = verifyLicenseKey(key, publicKey);
    const trimmed = key.trim();
    this.cachedKey = trimmed;

    if (this.filePath) {
      const data: StoredLicenseFile = {
        key: trimmed,
        activatedAt: new Date().toISOString(),
      };
      this.writeQueue = this.writeQueue.then(async () => {
        await mkdir(dirname(this.filePath!), { recursive: true });
        const tmpPath = `${this.filePath}.tmp`;
        await writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf8');
        await rename(tmpPath, this.filePath!);
      });
      await this.writeQueue;
    }

    return this.evaluatePayload(payload);
  }

  resolveForTenant(tenantSlug: string, now = new Date()): EffectiveLicense {
    const activeKey = process.env.SAMUD_LICENSE_KEY?.trim() || this.cachedKey;
    const publicKey = this.getPublicKeyPem();

    if (activeKey && publicKey) {
      try {
        const payload = verifyLicenseKey(activeKey, publicKey);
        return this.evaluatePayload(payload, now);
      } catch {
        // Invalid or tampered key falls back to SaaS/starter without locking data
      }
    }

    const record = this.engine.platformTenants.get(tenantSlug);
    if (record) {
      return {
        edition: record.plan,
        source: 'saas_plan',
        holder: record.name,
        licenseId: null,
        limits: PLAN_LIMITS[record.plan],
        features: [...PLAN_FEATURES[record.plan]],
        issuedAt: record.createdAt,
        expiresAt: null,
        inGracePeriod: false,
        expired: false,
      };
    }

    const defaultEdition: TenantPlan = tenantSlug === 'default' ? 'enterprise' : 'starter';
    return {
      edition: defaultEdition,
      source: 'default',
      holder: tenantSlug,
      licenseId: null,
      limits: PLAN_LIMITS[defaultEdition],
      features: [...PLAN_FEATURES[defaultEdition]],
      issuedAt: null,
      expiresAt: null,
      inGracePeriod: false,
      expired: false,
    };
  }

  hasFeature(tenantSlug: string, feature: LicenseFeature): boolean {
    const license = this.resolveForTenant(tenantSlug);
    return license.features.includes(feature);
  }

  private evaluatePayload(payload: LicensePayload, now = new Date()): EffectiveLicense {
    const nowMs = now.getTime();
    let expired = false;
    let inGracePeriod = false;

    if (payload.expiresAt) {
      const expMs = new Date(payload.expiresAt).getTime();
      if (Number.isFinite(expMs) && nowMs > expMs) {
        const graceMs = payload.graceDays * 24 * 60 * 60 * 1000;
        if (nowMs <= expMs + graceMs) {
          inGracePeriod = true;
        } else {
          expired = true;
        }
      }
    }

    if (expired) {
      return {
        edition: 'starter',
        source: 'license_key',
        holder: payload.holder,
        licenseId: payload.licenseId,
        limits: PLAN_LIMITS.starter,
        features: [...PLAN_FEATURES.starter],
        issuedAt: payload.issuedAt,
        expiresAt: payload.expiresAt ?? null,
        inGracePeriod: false,
        expired: true,
      };
    }

    return {
      edition: payload.edition,
      source: 'license_key',
      holder: payload.holder,
      licenseId: payload.licenseId,
      limits: {
        users: payload.maxUsers,
        companies: payload.maxCompanies,
      },
      features: [...payload.features],
      issuedAt: payload.issuedAt,
      expiresAt: payload.expiresAt ?? null,
      inGracePeriod,
      expired: false,
    };
  }
}
