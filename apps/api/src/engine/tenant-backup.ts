import { backupOfflinePgliteTenant, backupPgTenant, recoverOfflinePgliteTenant, recoverPgTenant, ValidationError } from '@samud/engine';
import { backupAll, recoverAll } from './backup-all';
import { loadEngineConfig } from './config';

const USAGE = `Usage:
  tenant:backup backup-all <folder>                      every workspace, into a new dated folder
  tenant:backup recover-all <backup> <new-data-folder>   every workspace of a backup (PGlite)
  tenant:backup backup-offline|backup-postgres <workspace> <archive>
  tenant:backup recover-staged <workspace> <archive> <new-data-folder>
  tenant:backup recover-postgres <workspace> <archive>`;

async function main(): Promise<void> {
  const [command, first, second, third, ...unexpected] = process.argv.slice(2);
  const config = loadEngineConfig();
  if (command === 'backup-all') {
    if (!first || second) throw new ValidationError(USAGE);
    const ignore = new Set((process.env.SAMUD_BACKUP_IGNORE ?? '').split(',').map((name) => name.trim()).filter(Boolean));
    const result = await backupAll(config, first, Number(process.env.SAMUD_BACKUP_KEEP?.trim() || 14), new Date(), ignore);
    console.log(`Saved: ${result.saved.join(', ') || 'nothing'}\nFolder: ${result.path}`);
    if (result.empty.length) console.log(`No data yet: ${result.empty.join(', ')}`);
    if (result.ignored.length) console.log(`NOT saved, because of SAMUD_BACKUP_IGNORE: ${result.ignored.join(', ')}`);
    console.log(`Licence: ${result.licensed ? 'saved' : 'none found in SAMUD_DATA_DIR'}`);
    if (result.removed.length) console.log(`Removed old backups: ${result.removed.join(', ')}`);
    for (const { tenant, reason } of result.failed) console.error(`FAILED ${tenant}: ${reason}`);
    if (result.failed.length) {
      console.error('NOT COMPLETE: this set does not count as a backup, and older sets were kept.');
      process.exitCode = 1;
    }
    return;
  }
  if (command === 'recover-all') {
    if (!first || !second || third) throw new ValidationError(USAGE);
    const tenants = await recoverAll(config, first, second);
    console.log(`Restored and verified: ${tenants.join(', ')}\nTo use it, stop the API and set SAMUD_DATA_DIR to the new folder. If you use SAMUD_REGISTRY_DIR, copy platform-tenants.json there.`);
    return;
  }
  const [tenant, archive, recovery] = [first, second, third];
  if (!tenant || !archive || unexpected.length) throw new ValidationError(USAGE);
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
