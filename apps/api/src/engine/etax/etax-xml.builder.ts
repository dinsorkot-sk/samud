export type EtaxDocumentTypeCode = '388' | '81' | '80';

export const ETAX_DOCUMENT_TYPE_NAMES: Record<EtaxDocumentTypeCode, { en: string; th: string }> = {
  '388': { en: 'Tax Invoice', th: 'ใบกำกับภาษี' },
  '81': { en: 'Credit Note', th: 'ใบลดหนี้' },
  '80': { en: 'Debit Note', th: 'ใบเพิ่มหนี้' },
};

export interface EtaxParty {
  name: string;
  taxId: string;
  branchCode: string;
  street?: string;
  city?: string;
  postalCode?: string;
  countryCode?: string;
  email?: string;
  phone?: string;
}

export interface EtaxLineItem {
  lineId: string;
  description: string;
  quantity: number;
  unitCode?: string;
  unitPrice: number;
  lineTotal: number;
  vatRate?: number;
}

export interface EtaxInvoiceInput {
  documentTypeCode: EtaxDocumentTypeCode;
  documentNumber: string;
  issueDate: string; // YYYY-MM-DD
  currencyCode: string;
  seller: EtaxParty;
  buyer: EtaxParty;
  lines: EtaxLineItem[];
  untaxedAmount: number;
  vatRate: number;
  vatAmount: number;
  grandTotal: number;
  purposeCode?: string;
  purpose?: string;
  originalDocumentNumber?: string;
  originalDocumentDate?: string;
  creationDateTime?: string;
}

export interface EtaxValidationIssue {
  field: string;
  code: string;
  message: string;
}

export interface EtaxValidationResult {
  valid: boolean;
  errors: EtaxValidationIssue[];
  warnings: EtaxValidationIssue[];
}

const DIGITS_13 = /^\d{13}$/;
const DIGITS_5 = /^\d{5}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const VALID_DOC_TYPES = new Set<string>(['388', '81', '80']);

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function fmtAmount(n: number): string {
  return round2(n).toFixed(2);
}

/**
 * Validates a 13-digit Thai Tax Identification Number (เลขประจำตัวผู้เสียภาษีอากร)
 * using the official Thai Revenue Department modulus-11 check digit algorithm.
 */
export function isValidThaiTaxId(raw: string): boolean {
  const cleaned = raw.trim();
  if (!DIGITS_13.test(cleaned)) return false;
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    sum += Number(cleaned[i]) * (13 - i);
  }
  const checkDigit = (11 - (sum % 11)) % 10;
  return checkDigit === Number(cleaned[12]);
}

/** Validates a 5-digit Thai Revenue Department branch code (`00000` for head office). */
export function isValidThaiBranchCode(raw: string): boolean {
  return DIGITS_5.test(raw.trim());
}

/** Strips illegal XML 1.0 control characters and escapes special XML entities. */
export function escapeXml(value: string): string {
  // Strip XML 1.0 forbidden control chars (keep \t, \n, \r)
  // eslint-disable-next-line no-control-regex
  const safe = value.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
  return safe
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function isValidCalendarDate(dateStr: string): boolean {
  if (!ISO_DATE.test(dateStr)) return false;
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m! - 1 && dt.getUTCDate() === d;
}

export function validateEtaxInvoice(input: EtaxInvoiceInput): EtaxValidationResult {
  const errors: EtaxValidationIssue[] = [];
  const warnings: EtaxValidationIssue[] = [];

  if (!VALID_DOC_TYPES.has(input.documentTypeCode)) {
    errors.push({
      field: 'documentTypeCode',
      code: 'ETAX_DOC_TYPE',
      message: 'Document type code must be 388 (Tax Invoice), 81 (Credit Note), or 80 (Debit Note).',
    });
  }

  if (!input.documentNumber || !input.documentNumber.trim()) {
    errors.push({
      field: 'documentNumber',
      code: 'ETAX_DOC_NUMBER',
      message: 'Document number is required.',
    });
  }

  if (!input.issueDate || !isValidCalendarDate(input.issueDate.trim())) {
    errors.push({
      field: 'issueDate',
      code: 'ETAX_ISSUE_DATE',
      message: 'Issue date must be a valid calendar date in YYYY-MM-DD format.',
    });
  }

  if (input.currencyCode?.trim().toUpperCase() !== 'THB') {
    errors.push({
      field: 'currencyCode',
      code: 'ETAX_CURRENCY',
      message: `Thai RD e-Tax Invoice requires THB currency (received '${input.currencyCode || ''}').`,
    });
  }

  // Seller validation
  if (!input.seller?.name?.trim()) {
    errors.push({ field: 'seller.name', code: 'ETAX_SELLER_NAME', message: 'Seller legal name is required.' });
  }
  if (!input.seller?.taxId || !isValidThaiTaxId(input.seller.taxId)) {
    errors.push({
      field: 'seller.taxId',
      code: 'ETAX_SELLER_TAX_ID',
      message: 'Seller Tax ID must be a valid 13-digit Thai Tax ID with a valid check digit.',
    });
  }
  if (!input.seller?.branchCode || !isValidThaiBranchCode(input.seller.branchCode)) {
    errors.push({
      field: 'seller.branchCode',
      code: 'ETAX_SELLER_BRANCH',
      message: 'Seller branch code must be exactly 5 digits (00000 for head office).',
    });
  }

  // Buyer validation
  if (!input.buyer?.name?.trim()) {
    errors.push({ field: 'buyer.name', code: 'ETAX_BUYER_NAME', message: 'Buyer legal name is required.' });
  }
  if (!input.buyer?.taxId || !isValidThaiTaxId(input.buyer.taxId)) {
    errors.push({
      field: 'buyer.taxId',
      code: 'ETAX_BUYER_TAX_ID',
      message: 'Buyer Tax ID must be a valid 13-digit Thai Tax ID with a valid check digit.',
    });
  }
  if (!input.buyer?.branchCode || !isValidThaiBranchCode(input.buyer.branchCode)) {
    errors.push({
      field: 'buyer.branchCode',
      code: 'ETAX_BUYER_BRANCH',
      message: 'Buyer branch code must be exactly 5 digits (00000 for head office).',
    });
  }

  // Credit Note / Debit Note reference requirements
  if (input.documentTypeCode === '81' || input.documentTypeCode === '80') {
    if (!input.originalDocumentNumber?.trim()) {
      errors.push({
        field: 'originalDocumentNumber',
        code: 'ETAX_ORIGIN_DOC',
        message: 'Credit Notes (81) and Debit Notes (80) require the original Tax Invoice number.',
      });
    }
    if (!input.purpose?.trim()) {
      warnings.push({
        field: 'purpose',
        code: 'ETAX_PURPOSE_RECOMMENDED',
        message: 'Providing a reason/purpose is recommended for Credit Notes and Debit Notes.',
      });
    }
  }

  // Line items
  if (!Array.isArray(input.lines) || input.lines.length === 0) {
    errors.push({
      field: 'lines',
      code: 'ETAX_LINES_EMPTY',
      message: 'At least one invoice line item is required.',
    });
  } else {
    input.lines.forEach((line, idx) => {
      if (!line.description?.trim()) {
        errors.push({
          field: `lines[${idx}].description`,
          code: 'ETAX_LINE_DESC',
          message: `Line ${idx + 1} description is required.`,
        });
      }
      if (!Number.isFinite(line.quantity) || line.quantity <= 0) {
        errors.push({
          field: `lines[${idx}].quantity`,
          code: 'ETAX_LINE_QTY',
          message: `Line ${idx + 1} quantity must be a positive number.`,
        });
      }
      if (!Number.isFinite(line.lineTotal) || line.lineTotal < 0) {
        errors.push({
          field: `lines[${idx}].lineTotal`,
          code: 'ETAX_LINE_TOTAL',
          message: `Line ${idx + 1} total must be a non-negative number.`,
        });
      }
    });
  }

  // VAT & Monetary totals
  if (!Number.isFinite(input.untaxedAmount) || input.untaxedAmount < 0) {
    errors.push({ field: 'untaxedAmount', code: 'ETAX_UNTAXED', message: 'Untaxed amount must be non-negative.' });
  }
  if (!Number.isFinite(input.vatRate) || input.vatRate < 0) {
    errors.push({ field: 'vatRate', code: 'ETAX_VAT_RATE', message: 'VAT rate must be non-negative.' });
  } else if (input.vatRate !== 7 && input.vatRate !== 0) {
    warnings.push({
      field: 'vatRate',
      code: 'ETAX_NONSTANDARD_VAT',
      message: `Standard Thai VAT rate is 7% (or 0% zero-rated); received ${input.vatRate}%.`,
    });
  }

  if (Number.isFinite(input.untaxedAmount) && Number.isFinite(input.vatRate) && Number.isFinite(input.vatAmount)) {
    const expectedVat = round2(input.untaxedAmount * (input.vatRate / 100));
    if (Math.abs(round2(input.vatAmount) - expectedVat) > 0.02) {
      errors.push({
        field: 'vatAmount',
        code: 'ETAX_VAT_MISMATCH',
        message: `VAT amount (${fmtAmount(input.vatAmount)}) does not match ${input.vatRate}% of untaxed amount (${fmtAmount(expectedVat)}).`,
      });
    }
  }

  if (Number.isFinite(input.untaxedAmount) && Number.isFinite(input.vatAmount) && Number.isFinite(input.grandTotal)) {
    const expectedGrand = round2(input.untaxedAmount + input.vatAmount);
    if (Math.abs(round2(input.grandTotal) - expectedGrand) > 0.02) {
      errors.push({
        field: 'grandTotal',
        code: 'ETAX_TOTAL_MISMATCH',
        message: `Grand total (${fmtAmount(input.grandTotal)}) does not match untaxed + VAT (${fmtAmount(expectedGrand)}).`,
      });
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}

function renderPartyAddress(party: EtaxParty): string {
  const parts: string[] = [];
  if (party.postalCode?.trim()) {
    parts.push(`          <ram:PostcodeCode>${escapeXml(party.postalCode.trim())}</ram:PostcodeCode>`);
  }
  if (party.street?.trim()) {
    parts.push(`          <ram:LineOne>${escapeXml(party.street.trim())}</ram:LineOne>`);
  }
  if (party.city?.trim()) {
    parts.push(`          <ram:CityName>${escapeXml(party.city.trim())}</ram:CityName>`);
  }
  parts.push(`          <ram:CountryID>${escapeXml((party.countryCode?.trim() || 'TH').toUpperCase())}</ram:CountryID>`);
  return `        <ram:PostalTradeAddress>\n${parts.join('\n')}\n        </ram:PostalTradeAddress>`;
}

function renderParty(tag: 'SellerTradeParty' | 'BuyerTradeParty', party: EtaxParty): string {
  const txid = `${party.taxId.trim()}${party.branchCode.trim()}`;
  const emailXml = party.email?.trim()
    ? `\n        <ram:DefinedTradeContact>\n          <ram:EmailURIUniversalCommunication>\n            <ram:URIID>${escapeXml(party.email.trim())}</ram:URIID>\n          </ram:EmailURIUniversalCommunication>\n        </ram:DefinedTradeContact>`
    : '';
  return [
    `      <ram:${tag}>`,
    `        <ram:Name>${escapeXml(party.name.trim())}</ram:Name>`,
    '        <ram:SpecifiedTaxRegistration>',
    `          <ram:ID schemeID="TXID">${escapeXml(txid)}</ram:ID>`,
    '        </ram:SpecifiedTaxRegistration>',
    renderPartyAddress(party) + emailXml,
    `      </ram:${tag}>`,
  ].join('\n');
}

/**
 * Generates an ETDA TaxInvoice_CrossIndustryInvoice (v2.0) compliant XML document
 * for Thai Revenue Department (RD) e-Tax Invoice / e-Receipt submission.
 */
export function buildEtaxInvoiceXml(input: EtaxInvoiceInput): string {
  const docMeta = ETAX_DOCUMENT_TYPE_NAMES[input.documentTypeCode] ?? ETAX_DOCUMENT_TYPE_NAMES['388'];
  const issueDateTime = `${input.issueDate.trim()}T00:00:00`;
  const creationDateTime = input.creationDateTime ?? new Date().toISOString().replace(/\.\d{3}Z$/, '');
  const currency = input.currencyCode.trim().toUpperCase();

  const purposeXml = input.purpose?.trim()
    ? `\n    <ram:Purpose>${escapeXml(input.purpose.trim())}</ram:Purpose>${
      input.purposeCode?.trim() ? `\n    <ram:PurposeCode>${escapeXml(input.purposeCode.trim())}</ram:PurposeCode>` : ''
    }`
    : '';

  const originRefXml = input.originalDocumentNumber?.trim()
    ? [
      '      <ram:AdditionalReferencedDocument>',
      `        <ram:IssuerAssignedID>${escapeXml(input.originalDocumentNumber.trim())}</ram:IssuerAssignedID>`,
      ...(input.originalDocumentDate?.trim()
        ? [`        <ram:IssueDateTime>${escapeXml(input.originalDocumentDate.trim())}T00:00:00</ram:IssueDateTime>`]
        : []),
      '        <ram:ReferenceTypeCode>388</ram:ReferenceTypeCode>',
      '      </ram:AdditionalReferencedDocument>',
    ].join('\n')
    : '';

  const lineItemsXml = input.lines.map((line, index) => {
    const lineId = line.lineId || String(index + 1);
    const unitCode = line.unitCode?.trim() || 'C62';
    const lineVatRate = line.vatRate ?? input.vatRate;
    const lineVatAmount = round2(line.lineTotal * (lineVatRate / 100));
    return [
      '    <ram:IncludedSupplyChainTradeLineItem>',
      '      <ram:AssociatedDocumentLineDocument>',
      `        <ram:LineID>${escapeXml(lineId)}</ram:LineID>`,
      '      </ram:AssociatedDocumentLineDocument>',
      '      <ram:SpecifiedTradeProduct>',
      `        <ram:Name>${escapeXml(line.description.trim())}</ram:Name>`,
      '      </ram:SpecifiedTradeProduct>',
      '      <ram:SpecifiedLineTradeAgreement>',
      '        <ram:GrossPriceProductTradePrice>',
      `          <ram:ChargeAmount currencyID="${escapeXml(currency)}">${fmtAmount(line.unitPrice)}</ram:ChargeAmount>`,
      '        </ram:GrossPriceProductTradePrice>',
      '      </ram:SpecifiedLineTradeAgreement>',
      '      <ram:SpecifiedLineTradeDelivery>',
      `        <ram:BilledQuantity unitCode="${escapeXml(unitCode)}">${line.quantity}</ram:BilledQuantity>`,
      '      </ram:SpecifiedLineTradeDelivery>',
      '      <ram:SpecifiedLineTradeSettlement>',
      '        <ram:ApplicableTradeTax>',
      '          <ram:TypeCode>VAT</ram:TypeCode>',
      `          <ram:CalculatedRate>${fmtAmount(lineVatRate)}</ram:CalculatedRate>`,
      `          <ram:BasisAmount currencyID="${escapeXml(currency)}">${fmtAmount(line.lineTotal)}</ram:BasisAmount>`,
      `          <ram:CalculatedAmount currencyID="${escapeXml(currency)}">${fmtAmount(lineVatAmount)}</ram:CalculatedAmount>`,
      '        </ram:ApplicableTradeTax>',
      '        <ram:SpecifiedTradeSettlementLineMonetarySummation>',
      `          <ram:TaxTotalAmount currencyID="${escapeXml(currency)}">${fmtAmount(lineVatAmount)}</ram:TaxTotalAmount>`,
      `          <ram:NetLineTotalAmount currencyID="${escapeXml(currency)}">${fmtAmount(line.lineTotal)}</ram:NetLineTotalAmount>`,
      `          <ram:NetIncludingTaxesLineTotalAmount currencyID="${escapeXml(currency)}">${fmtAmount(line.lineTotal + lineVatAmount)}</ram:NetIncludingTaxesLineTotalAmount>`,
      '        </ram:SpecifiedTradeSettlementLineMonetarySummation>',
      '      </ram:SpecifiedLineTradeSettlement>',
      '    </ram:IncludedSupplyChainTradeLineItem>',
    ].join('\n');
  }).join('\n');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rsm:TaxInvoice_CrossIndustryInvoice',
    '  xmlns:rsm="urn:etda:uncefact:data:standard:TaxInvoice_CrossIndustryInvoice:2"',
    '  xmlns:ram="urn:etda:uncefact:data:standard:TaxInvoice_ReusableAggregateBusinessInformationEntity:2"',
    '  xmlns:qdt="urn:etda:uncefact:data:standard:QualifiedDataType:1"',
    '  xmlns:udt="urn:un:unece:uncefact:data:standard:UnqualifiedDataType:16">',
    '  <rsm:ExchangedDocumentContext>',
    '    <ram:GuidelineSpecifiedDocumentContextParameter>',
    '      <ram:ID schemeAgencyID="ETDA" schemeVersionID="v2.0">ER3-2560</ram:ID>',
    '    </ram:GuidelineSpecifiedDocumentContextParameter>',
    '  </rsm:ExchangedDocumentContext>',
    '  <rsm:ExchangedDocument>',
    `    <ram:ID>${escapeXml(input.documentNumber.trim())}</ram:ID>`,
    `    <ram:Name>${escapeXml(docMeta.th)}</ram:Name>`,
    `    <ram:TypeCode>${escapeXml(input.documentTypeCode)}</ram:TypeCode>`,
    `    <ram:IssueDateTime>${escapeXml(issueDateTime)}</ram:IssueDateTime>${purposeXml}`,
    `    <ram:CreationDateTime>${escapeXml(creationDateTime)}</ram:CreationDateTime>`,
    '  </rsm:ExchangedDocument>',
    '  <rsm:SupplyChainTradeTransaction>',
    '    <ram:ApplicableHeaderTradeAgreement>',
    renderParty('SellerTradeParty', input.seller),
    renderParty('BuyerTradeParty', input.buyer),
    ...(originRefXml ? [originRefXml] : []),
    '    </ram:ApplicableHeaderTradeAgreement>',
    '    <ram:ApplicableHeaderTradeDelivery/>',
    '    <ram:ApplicableHeaderTradeSettlement>',
    `      <ram:InvoiceCurrencyCode>${escapeXml(currency)}</ram:InvoiceCurrencyCode>`,
    '      <ram:ApplicableTradeTax>',
    '        <ram:TypeCode>VAT</ram:TypeCode>',
    `        <ram:CalculatedRate>${fmtAmount(input.vatRate)}</ram:CalculatedRate>`,
    `        <ram:BasisAmount currencyID="${escapeXml(currency)}">${fmtAmount(input.untaxedAmount)}</ram:BasisAmount>`,
    `        <ram:CalculatedAmount currencyID="${escapeXml(currency)}">${fmtAmount(input.vatAmount)}</ram:CalculatedAmount>`,
    '      </ram:ApplicableTradeTax>',
    '      <ram:SpecifiedTradeSettlementHeaderMonetarySummation>',
    `        <ram:LineTotalAmount currencyID="${escapeXml(currency)}">${fmtAmount(input.untaxedAmount)}</ram:LineTotalAmount>`,
    `        <ram:TaxBasisTotalAmount currencyID="${escapeXml(currency)}">${fmtAmount(input.untaxedAmount)}</ram:TaxBasisTotalAmount>`,
    `        <ram:TaxTotalAmount currencyID="${escapeXml(currency)}">${fmtAmount(input.vatAmount)}</ram:TaxTotalAmount>`,
    `        <ram:GrandTotalAmount currencyID="${escapeXml(currency)}">${fmtAmount(input.grandTotal)}</ram:GrandTotalAmount>`,
    '      </ram:SpecifiedTradeSettlementHeaderMonetarySummation>',
    '    </ram:ApplicableHeaderTradeSettlement>',
    lineItemsXml,
    '  </rsm:SupplyChainTradeTransaction>',
    '</rsm:TaxInvoice_CrossIndustryInvoice>',
  ].join('\n');
}
