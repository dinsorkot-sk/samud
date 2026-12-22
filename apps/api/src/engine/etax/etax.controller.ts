import { Body, Controller, HttpCode, Inject, NotFoundException, Param, Post, UnauthorizedException } from '@nestjs/common';
import { ValidationError, type Env } from '@samud/engine';
import { z } from 'zod';
import { AuthService } from '../auth.service';
import { EngineService } from '../engine.service';
import { CallerParam, type Caller } from '../request-env';
import {
  buildEtaxInvoiceXml,
  validateEtaxInvoice,
  type EtaxDocumentTypeCode,
  type EtaxInvoiceInput,
  type EtaxLineItem,
  type EtaxParty,
} from './etax-xml.builder';

const recordId = z.coerce.number().int().positive().max(2_147_483_647);
const etaxRequestBody = z.strictObject({
  context: z.strictObject({
    companyIds: z.array(z.number().int().positive().max(2_147_483_647)).max(100).optional(),
  }).optional(),
}).optional();

const MOVE_TYPE_TO_ETAX: Record<string, EtaxDocumentTypeCode> = {
  out_invoice: '388',
  out_refund: '81',
  out_debit: '80',
};

function asString(val: unknown): string {
  return typeof val === 'string' ? val : '';
}

function asNumber(val: unknown): number {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim()) {
    const parsed = Number(val);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function asId(val: unknown): number | null {
  if (typeof val === 'number' && Number.isInteger(val) && val > 0) return val;
  if (Array.isArray(val) && typeof val[0] === 'number' && val[0] > 0) return val[0];
  return null;
}

/**
 * Thai Revenue Department (RD) e-Tax Invoice Connector.
 * Lives exclusively in `apps/api` (zero tax/domain logic in `packages/engine`).
 * Every call runs in the authenticated caller's tenant Env so ACLs and company rules apply.
 */
@Controller('api/connectors/etax')
export class EtaxController {
  constructor(
    @Inject(EngineService) private readonly engine: EngineService,
    @Inject(AuthService) private readonly auth: AuthService,
  ) {}

  private async env(caller: Caller, companyIds?: number[]): Promise<Env> {
    if (caller.bearerToken) {
      const authenticated = await this.auth.authenticate(caller.bearerToken);
      return this.engine.env(authenticated.tenant, authenticated.uid, companyIds);
    }
    if (!this.engine.config.devAuth || caller.tenant === undefined || caller.uid === undefined) {
      throw new UnauthorizedException('A valid bearer token is required');
    }
    return this.engine.env(caller.tenant, caller.uid, companyIds);
  }

  private async loadMoveAsEtaxInput(env: Env, id: number): Promise<EtaxInvoiceInput> {
    const moveFieldsMeta = await env.model('x_move').fieldsGet();
    const desiredMoveFields = [
      'x_name', 'x_move_type', 'x_state', 'x_date', 'x_company_id', 'x_partner_id',
      'x_currency_id', 'x_vat_rate', 'x_amount_untaxed', 'x_amount_vat', 'x_amount_total',
      'x_amount_untaxed_thb', 'x_amount_vat_thb', 'x_amount_total_thb',
      'x_branch_id', 'x_origin_move_id', 'x_dn_origin_id', 'x_cn_reason', 'x_cn_reason_text',
      'x_dn_reason', 'x_dn_reason_text',
    ].filter((f) => f in moveFieldsMeta);

    const [move] = await env.model('x_move').browse([id]).read(desiredMoveFields);
    if (!move) {
      throw new NotFoundException(`Invoice #${id} not found`);
    }

    if (move.x_state !== 'posted') {
      throw new ValidationError(`Only posted invoices can be exported to e-Tax XML (current status: '${String(move.x_state ?? 'unknown')}')`);
    }

    const moveType = asString(move.x_move_type);
    const documentTypeCode = MOVE_TYPE_TO_ETAX[moveType];
    if (!documentTypeCode) {
      throw new ValidationError(
        `Move type '${moveType}' is not supported for Thai e-Tax Invoice (supported: out_invoice, out_refund, out_debit)`,
      );
    }

    // Load Seller (Company + its Partner + optional Branch)
    const companyId = asId(move.x_company_id);
    const seller: EtaxParty = { name: '', taxId: '', branchCode: '00000', countryCode: 'TH' };
    if (companyId) {
      const companyFieldsMeta = await env.model('res.company').fieldsGet();
      const companyReadFields = ['name', 'partner_id', 'x_branch_code'].filter((f) => f in companyFieldsMeta);
      const [company] = await env.model('res.company').browse([companyId]).read(companyReadFields);
      if (company) {
        seller.name = asString(company.name);
        if (asString(company.x_branch_code)) seller.branchCode = asString(company.x_branch_code);
        const companyPartnerId = asId(company.partner_id);
        if (companyPartnerId) {
          const partnerFieldsMeta = await env.model('res.partner').fieldsGet();
          const partnerReadFields = ['name', 'vat', 'street', 'city', 'zip', 'email', 'phone', 'x_branch_code']
            .filter((f) => f in partnerFieldsMeta);
          const [cp] = await env.model('res.partner').browse([companyPartnerId]).read(partnerReadFields);
          if (cp) {
            if (!seller.name) seller.name = asString(cp.name);
            seller.taxId = asString(cp.vat);
            if (!asString(company.x_branch_code) && asString(cp.x_branch_code)) {
              seller.branchCode = asString(cp.x_branch_code);
            }
            seller.street = asString(cp.street) || undefined;
            seller.city = asString(cp.city) || undefined;
            seller.postalCode = asString(cp.zip) || undefined;
            seller.email = asString(cp.email) || undefined;
            seller.phone = asString(cp.phone) || undefined;
          }
        }
      }
    }

    // Override branch code/address if move specifies an x_branch_id
    const branchId = asId(move.x_branch_id);
    if (branchId) {
      const [branch] = await env.model('x_branch').browse([branchId]).read(['x_code', 'x_address']);
      if (branch) {
        if (asString(branch.x_code)) seller.branchCode = asString(branch.x_code);
        if (asString(branch.x_address)) seller.street = asString(branch.x_address);
      }
    }

    // Load Buyer (Partner)
    const partnerId = asId(move.x_partner_id);
    const buyer: EtaxParty = { name: '', taxId: '', branchCode: '00000', countryCode: 'TH' };
    if (partnerId) {
      const partnerFieldsMeta = await env.model('res.partner').fieldsGet();
      const partnerReadFields = ['name', 'vat', 'street', 'city', 'zip', 'email', 'phone', 'x_branch_code']
        .filter((f) => f in partnerFieldsMeta);
      const [partner] = await env.model('res.partner').browse([partnerId]).read(partnerReadFields);
      if (partner) {
        buyer.name = asString(partner.name);
        buyer.taxId = asString(partner.vat);
        if (asString(partner.x_branch_code)) buyer.branchCode = asString(partner.x_branch_code);
        buyer.street = asString(partner.street) || undefined;
        buyer.city = asString(partner.city) || undefined;
        buyer.postalCode = asString(partner.zip) || undefined;
        buyer.email = asString(partner.email) || undefined;
        buyer.phone = asString(partner.phone) || undefined;
      }
    }

    // Currency code
    let currencyCode = 'THB';
    const currencyId = asId(move.x_currency_id);
    if (currencyId) {
      const [currency] = await env.model('res.currency').browse([currencyId]).read(['name']);
      if (currency && asString(currency.name)) {
        currencyCode = asString(currency.name).toUpperCase();
      }
    }

    // Original invoice reference for CN (81) / DN (80)
    let originalDocumentNumber: string | undefined;
    let originalDocumentDate: string | undefined;
    const originMoveId = documentTypeCode === '81'
      ? asId(move.x_origin_move_id)
      : documentTypeCode === '80'
        ? asId(move.x_dn_origin_id) ?? asId(move.x_origin_move_id)
        : null;
    if (originMoveId) {
      const [origin] = await env.model('x_move').browse([originMoveId]).read(['x_name', 'x_date']);
      if (origin) {
        originalDocumentNumber = asString(origin.x_name) || undefined;
        originalDocumentDate = asString(origin.x_date) || undefined;
      }
    }

    const purpose = documentTypeCode === '81'
      ? (asString(move.x_cn_reason_text) || asString(move.x_cn_reason) || undefined)
      : documentTypeCode === '80'
        ? (asString(move.x_dn_reason_text) || asString(move.x_dn_reason) || undefined)
        : undefined;

    // Base lines from x_move_line
    const lineRows = await env.model('x_move_line').searchRead(
      [['x_move_id', '=', id], ['x_role', '=', 'base']],
      ['x_name', 'x_debit', 'x_credit'],
    );
    const vatRate = asNumber(move.x_vat_rate);
    const lines: EtaxLineItem[] = lineRows.map((row, idx) => {
      const amount = Math.abs(asNumber(row.x_credit) - asNumber(row.x_debit));
      return {
        lineId: String(idx + 1),
        description: asString(row.x_name) || `Line ${idx + 1}`,
        quantity: 1,
        unitCode: 'C62',
        unitPrice: amount,
        lineTotal: amount,
        vatRate,
      };
    });

    const untaxedAmount = Math.abs(asNumber(move.x_amount_untaxed_thb ?? move.x_amount_untaxed));
    const vatAmount = Math.abs(asNumber(move.x_amount_vat_thb ?? move.x_amount_vat));
    const grandTotal = Math.abs(asNumber(move.x_amount_total_thb ?? move.x_amount_total)) || (untaxedAmount + vatAmount);

    return {
      documentTypeCode,
      documentNumber: asString(move.x_name),
      issueDate: asString(move.x_date),
      currencyCode,
      seller,
      buyer,
      lines,
      untaxedAmount,
      vatRate,
      vatAmount,
      grandTotal,
      purpose,
      originalDocumentNumber,
      originalDocumentDate,
    };
  }

  @Post('invoice/:id/validate')
  @HttpCode(200)
  async validateInvoice(@CallerParam() caller: Caller, @Param('id') rawId: string, @Body() body?: unknown) {
    const id = recordId.parse(rawId);
    const parsed = etaxRequestBody.parse(body);
    const env = await this.env(caller, parsed?.context?.companyIds);
    const input = await this.loadMoveAsEtaxInput(env, id);
    const validation = validateEtaxInvoice(input);
    return {
      ...validation,
      documentTypeCode: input.documentTypeCode,
      documentNumber: input.documentNumber,
    };
  }

  @Post('invoice/:id/xml')
  @HttpCode(200)
  async generateInvoiceXml(@CallerParam() caller: Caller, @Param('id') rawId: string, @Body() body?: unknown) {
    const id = recordId.parse(rawId);
    const parsed = etaxRequestBody.parse(body);
    const env = await this.env(caller, parsed?.context?.companyIds);
    const input = await this.loadMoveAsEtaxInput(env, id);
    const validation = validateEtaxInvoice(input);
    if (!validation.valid) {
      const summary = validation.errors.map((e) => `${e.field}: ${e.message}`).join('; ');
      throw new ValidationError(`e-Tax validation failed: ${summary}`);
    }
    const xml = buildEtaxInvoiceXml(input);
    const safeDoc = input.documentNumber.replace(/[^A-Za-z0-9_-]+/g, '_') || `invoice_${id}`;
    return {
      xml,
      filename: `etax_${input.documentTypeCode}_${safeDoc}.xml`,
      documentTypeCode: input.documentTypeCode,
      documentNumber: input.documentNumber,
      validation,
    };
  }
}
