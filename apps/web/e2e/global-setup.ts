import { saveErpState, setupErpWorkspace } from './helpers/erp';

/** Creates one tenant with every Thai pack (shared by the ERP specs; each test seeds its own records). */
export default async function globalSetup(): Promise<void> {
  saveErpState(await setupErpWorkspace());
}
