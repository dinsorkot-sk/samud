import { createHash } from 'node:crypto';
import type { EtaxDocumentTypeCode } from './etax-xml.builder';

export interface EtaxSubmissionMeta {
  documentNumber: string;
  documentTypeCode: EtaxDocumentTypeCode;
  sellerTaxId: string;
}

export interface EtaxSubmissionResult {
  accepted: boolean;
  mode: 'sandbox' | 'live';
  referenceId: string;
  submittedAt: string;
  message: string;
}

/**
 * Pluggable transport interface for submitting signed ETDA e-Tax Invoice XML
 * to the Thai Revenue Department (RD) or an accredited e-Tax Service Provider.
 */
export interface EtaxGatewayAdapter {
  readonly mode: 'sandbox' | 'live';
  submit(xml: string, meta: EtaxSubmissionMeta): Promise<EtaxSubmissionResult>;
}

/**
 * Local sandbox gateway stub for testing and pre-production validation without
 * live RD / digital certificate (.p12) credentials.
 */
export class SandboxEtaxGateway implements EtaxGatewayAdapter {
  readonly mode = 'sandbox' as const;

  async submit(xml: string, meta: EtaxSubmissionMeta): Promise<EtaxSubmissionResult> {
    if (!xml.trim().startsWith('<?xml')) {
      return {
        accepted: false,
        mode: this.mode,
        referenceId: '',
        submittedAt: new Date().toISOString(),
        message: 'Payload is not a valid XML document.',
      };
    }
    const digest = createHash('sha256')
      .update(`${meta.sellerTaxId}:${meta.documentTypeCode}:${meta.documentNumber}:${xml}`)
      .digest('hex')
      .slice(0, 12)
      .toUpperCase();
    return {
      accepted: true,
      mode: this.mode,
      referenceId: `SANDBOX-ETAX-${digest}`,
      submittedAt: new Date().toISOString(),
      message: `Sandbox accepted e-Tax document ${meta.documentNumber} (type ${meta.documentTypeCode}). Configure a live RD / service-provider adapter for production submission.`,
    };
  }
}
