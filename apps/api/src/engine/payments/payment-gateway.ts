import { createHash } from 'node:crypto';
import { ValidationError } from '@samud/engine';
import { generatePromptPayPayload } from './promptpay';

export type PaymentProvider = 'promptpay' | 'omise_card';

export interface PaymentChargeRequest {
  amount: number;
  currency: string;
  reference?: string;
  description?: string;
  /** Required for PromptPay */
  target?: string;
  /** Required for Omise card charges (e.g. tokn_test_...) */
  token?: string;
}

export interface PaymentChargeResult {
  provider: PaymentProvider;
  chargeId: string;
  status: 'pending' | 'successful' | 'failed';
  paid: boolean;
  amount: number;
  currency: 'THB';
  reference: string;
  qrPayload?: string;
  sandbox: boolean;
}

export interface PaymentGatewayAdapter {
  readonly provider: PaymentProvider;
  createCharge(request: PaymentChargeRequest): Promise<PaymentChargeResult>;
}

function deterministicId(prefix: string, seed: string): string {
  const digest = createHash('sha256').update(seed).digest('hex').slice(0, 16);
  return `${prefix}_${digest}`;
}

export class PromptPayGateway implements PaymentGatewayAdapter {
  readonly provider: PaymentProvider = 'promptpay';

  async createCharge(request: PaymentChargeRequest): Promise<PaymentChargeResult> {
    if (request.currency.toUpperCase() !== 'THB') {
      throw new ValidationError(`PromptPay only supports THB currency (received '${request.currency}').`);
    }
    if (!Number.isFinite(request.amount) || request.amount <= 0) {
      throw new ValidationError('Payment amount must be greater than zero.');
    }
    if (!request.target || !request.target.trim()) {
      throw new ValidationError('PromptPay target (mobile number or 13-digit Tax ID) is required.');
    }

    const amount = Math.round(request.amount * 100) / 100;
    const qr = generatePromptPayPayload({ target: request.target, amount });
    const reference = request.reference?.trim() || `PP-${qr.crc}`;
    const chargeId = deterministicId('pp_qr', `${qr.target}|${amount.toFixed(2)}|${reference}`);

    return {
      provider: 'promptpay',
      chargeId,
      status: 'pending',
      paid: false,
      amount,
      currency: 'THB',
      reference,
      qrPayload: qr.payload,
      sandbox: true,
    };
  }
}

export class OmiseSandboxGateway implements PaymentGatewayAdapter {
  readonly provider: PaymentProvider = 'omise_card';

  async createCharge(request: PaymentChargeRequest): Promise<PaymentChargeResult> {
    if (request.currency.toUpperCase() !== 'THB') {
      throw new ValidationError(`Omise sandbox gateway only supports THB currency (received '${request.currency}').`);
    }
    if (!Number.isFinite(request.amount) || request.amount <= 0) {
      throw new ValidationError('Payment amount must be greater than zero.');
    }
    const token = request.token?.trim() ?? '';
    if (!token || !/^tokn_[a-zA-Z0-9_-]{4,}$/.test(token)) {
      throw new ValidationError("Invalid Omise card token: expected a token starting with 'tokn_'.");
    }

    const amount = Math.round(request.amount * 100) / 100;
    const reference = request.reference?.trim() || `OMISE-${token.slice(-6)}`;
    const chargeId = deterministicId('chrg_test', `${token}|${amount.toFixed(2)}|THB|${reference}`);

    return {
      provider: 'omise_card',
      chargeId,
      status: 'successful',
      paid: true,
      amount,
      currency: 'THB',
      reference,
      sandbox: true,
    };
  }
}

const GATEWAYS: Record<PaymentProvider, PaymentGatewayAdapter> = {
  promptpay: new PromptPayGateway(),
  omise_card: new OmiseSandboxGateway(),
};

export function getPaymentGateway(provider: PaymentProvider): PaymentGatewayAdapter {
  const adapter = GATEWAYS[provider];
  if (!adapter) {
    throw new ValidationError(`Unsupported payment provider: '${String(provider)}'`);
  }
  return adapter;
}
