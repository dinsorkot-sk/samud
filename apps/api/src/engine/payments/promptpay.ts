import { ValidationError } from '@samud/engine';

export interface PromptPayPayloadInput {
  /** 10-digit Thai mobile number (e.g. 0812345678) or 13-digit Tax ID / National ID */
  target: string;
  /** Optional THB amount (> 0). When omitted, a static QR is generated. */
  amount?: number;
}

export interface PromptPayPayloadResult {
  payload: string;
  target: string;
  targetType: 'mobile' | 'tax_id';
  amount?: number;
  currency: 'THB';
  crc: string;
}

const PROMPTPAY_AID = 'A000000677010111';

function tlv(tag: string, value: string): string {
  const len = value.length.toString().padStart(2, '0');
  return `${tag}${len}${value}`;
}

/**
 * CRC-16/CCITT-FALSE (polynomial 0x1021, initial value 0xFFFF, no reflection, no final XOR).
 * Required by EMVCo Merchant-Presented QR Code Specification (Tag 63).
 */
export function crc16Ccitt(input: string): string {
  let crc = 0xffff;
  for (let i = 0; i < input.length; i += 1) {
    crc ^= (input.charCodeAt(i) & 0xff) << 8;
    for (let bit = 0; bit < 8; bit += 1) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

function normalizePromptPayTarget(raw: string): { subTag: '01' | '02'; formatted: string; targetType: 'mobile' | 'tax_id' } {
  const digits = raw.replace(/[^0-9]/g, '');

  // 10-digit Thai mobile number starting with 0 (e.g. 0812345678 -> 0066812345678)
  if (/^0\d{9}$/.test(digits)) {
    return {
      subTag: '01',
      formatted: `0066${digits.slice(1)}`,
      targetType: 'mobile',
    };
  }

  // International Thai mobile format: 66 + 9 digits -> 0066 + 9 digits
  if (/^66\d{9}$/.test(digits)) {
    return {
      subTag: '01',
      formatted: `00${digits}`,
      targetType: 'mobile',
    };
  }

  // Already formatted 0066 + 9 digits (13 digits starting with 0066)
  if (/^0066\d{9}$/.test(digits)) {
    return {
      subTag: '01',
      formatted: digits,
      targetType: 'mobile',
    };
  }

  // 13-digit Thai Tax ID or National ID
  if (/^\d{13}$/.test(digits)) {
    return {
      subTag: '02',
      formatted: digits,
      targetType: 'tax_id',
    };
  }

  throw new ValidationError(
    'Invalid PromptPay target: provide a 10-digit Thai mobile number (e.g. 0812345678) or a 13-digit Tax ID / National ID.',
  );
}

/**
 * Generates an EMVCo-compliant Thailand PromptPay QR payload string with CRC16-CCITT checksum.
 */
export function generatePromptPayPayload(input: PromptPayPayloadInput): PromptPayPayloadResult {
  if (!input || typeof input.target !== 'string' || !input.target.trim()) {
    throw new ValidationError('PromptPay target is required.');
  }

  const { subTag, formatted, targetType } = normalizePromptPayTarget(input.target.trim());

  let formattedAmount: string | undefined;
  let normalizedAmount: number | undefined;
  if (input.amount !== undefined && input.amount !== null) {
    if (typeof input.amount !== 'number' || !Number.isFinite(input.amount) || input.amount <= 0) {
      throw new ValidationError('PromptPay amount must be a positive finite number.');
    }
    normalizedAmount = Math.round(input.amount * 100) / 100;
    formattedAmount = normalizedAmount.toFixed(2);
  }

  const merchantAccountInfo = tlv('00', PROMPTPAY_AID) + tlv(subTag, formatted);

  const segments: string[] = [
    tlv('00', '01'), // Payload Format Indicator
    tlv('01', formattedAmount ? '12' : '11'), // 12 = Dynamic QR (with amount), 11 = Static QR
    tlv('29', merchantAccountInfo), // PromptPay Merchant Account Information
    tlv('53', '764'), // Transaction Currency: THB (ISO 4217)
  ];

  if (formattedAmount) {
    segments.push(tlv('54', formattedAmount)); // Transaction Amount
  }

  segments.push(tlv('58', 'TH')); // Country Code

  const bodyWithCrcTag = `${segments.join('')}6304`;
  const crc = crc16Ccitt(bodyWithCrcTag);
  const payload = `${bodyWithCrcTag}${crc}`;

  return {
    payload,
    target: formatted,
    targetType,
    amount: normalizedAmount,
    currency: 'THB',
    crc,
  };
}

/**
 * Verifies the EMVCo CRC16-CCITT checksum (Tag 63) of a PromptPay QR payload.
 */
export function verifyPromptPayPayload(payload: string): boolean {
  if (typeof payload !== 'string' || payload.length < 12) return false;
  const crcMarkerIndex = payload.length - 8;
  if (payload.slice(crcMarkerIndex, crcMarkerIndex + 4) !== '6304') return false;
  const body = payload.slice(0, payload.length - 4);
  const expectedCrc = payload.slice(payload.length - 4).toUpperCase();
  return crc16Ccitt(body) === expectedCrc;
}
