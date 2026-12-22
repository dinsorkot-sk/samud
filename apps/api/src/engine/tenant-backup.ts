import { backupOfflinePgliteTenant, backupPgTenant, recoverOfflinePgliteTenant, recoverPgTenant, ValidationError } from '@samud/engine';
import { loadEngineConfig } from './config';

async function main(): Promise<void> {
  const [command, tenant, archive, recovery, ...unexpected] = process.argv.slice(2);
  const config = loadEngineConfig();
  if (!tenant || !config.tenants.has(tenant)) throw new ValidationError('Tenant is not configured in SAMUD_TENANTS');
  if (!archive || unexpected.length) throw new ValidationError('Usage: tenant:backup backup-offline|backup-postgres|recover-staged|recover-postgres <tenant> <archive> [new-data-root]');
  if (command === 'backup-offline' && config.db === 'pglite' && config.dataDir && !recovery) {
    await backupOfflinePgliteTenant(tenant, config.dataDir, archive);
  } else if (command === 'recover-staged' && config.db === 'pglite' && config.dataDir && recovery) {
    await recoverOfflinePgliteTenant(tenant, config.dataDir, archive, recovery);
  } else if (command === 'backup-postgres' && config.db === 'postgres' && config.pgUrl && !recovery) {
    await backupPgTenant(tenant, config.pgUrl, archive);
  } else if (command === 'recover-postgres' && config.db === 'postgres' && !recovery) {
    const target = process.env.SAMUD_RECOVERY_PG_URL;
    if (!target) throw new ValidationError('SAMUD_RECOVERY_PG_URL must identify the isolated PostgreSQL recovery cluster');
    await recoverPgTenant(tenant, target, archive);
  } else {
    throw new ValidationError('Invalid backup command, database backend or arguments');
  }
  console.log(command.startsWith('backup') ? 'Tenant backup verified.' : 'Tenant recovery verified in isolated storage.');
}

void main().catch((error: unknown) => {
  console.error(error instanceof ValidationError ? error.message : 'Tenant backup operation failed; check filesystem permissions, paths, and database health.');
  process.exitCode = 1;
});
