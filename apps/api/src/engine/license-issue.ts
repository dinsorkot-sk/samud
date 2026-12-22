import { readFileSync } from 'node:fs';
import { signLicenseKey, PLAN_FEATURES, type LicensePayload } from './license.service';
import { PLAN_LIMITS, type TenantPlan } from './platform-tenants';

function argValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1 || index + 1 >= args.length) return undefined;
  return args[index + 1];
}

function main(): void {
  const args = process.argv.slice(2);
  const holder = argValue(args, '--holder') ?? 'SAMUD Customer';
  const edition = (argValue(args, '--edition') ?? 'pro') as TenantPlan;
  if (!(edition in PLAN_LIMITS)) {
    throw new Error(`Invalid edition '${edition}'. Expected starter | pro | enterprise.`);
  }

  const keyPath = argValue(args, '--private-key-file');
  const privateKeyPem = keyPath
    ? readFileSync(keyPath, 'utf8')
    : process.env.SAMUD_LICENSE_PRIVATE_KEY?.replace(/\\n/g, '\n');

  if (!privateKeyPem) {
    throw new Error('Provide --private-key-file <path> or SAMUD_LICENSE_PRIVATE_KEY');
  }

  const days = Number(argValue(args, '--days') ?? '365');
  const expiresAt = Number.isFinite(days) && days > 0
    ? new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString()
    : null;

  const payload: LicensePayload = {
    licenseId: argValue(args, '--id') ?? `lic_${Date.now().toString(36)}`,
    edition,
    holder,
    maxUsers: Number(argValue(args, '--max-users') ?? PLAN_LIMITS[edition].users),
    maxCompanies: Number(argValue(args, '--max-companies') ?? PLAN_LIMITS[edition].companies),
    features: [...PLAN_FEATURES[edition]],
    issuedAt: new Date().toISOString(),
    expiresAt,
    graceDays: 14,
  };

  process.stdout.write(`${signLicenseKey(payload, privateKeyPem)}\n`);
}

main();
