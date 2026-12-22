import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SamudApi, PASSWORD, oneId, signupWorkspace, today, uid, type Values, type Workspace } from './api';

const here = dirname(fileURLToPath(import.meta.url));
export const ERP_STATE_FILE = join(here, '..', '.state', 'erp.json');

/** Thai starter packs in dependency order. */
export const PACKS = ['th_accounting', 'th_product', 'th_inventory', 'th_sales', 'th_purchasing', 'th_crm'] as const;

/** One shared tenant with every Thai pack installed (installing packs takes ~1 min, so it is done once). */
export interface ErpState extends Workspace {
  thb: number;
  uom: number;
  tax: number;
  accounts: Record<string, number>;
  salesUser: { id: number; login: string; token: string };
  accountant: { id: number; login: string; token: string };
  /** A second tenant without packs for auth / studio / admin tests (signup installs ~15 s and blocks the API). */
  plain: Workspace;
}

export async function setupErpWorkspace(): Promise<ErpState> {
  const ws = await signupWorkspace('บริษัท สมุด เทรดดิ้ง จำกัด');
  const api = await SamudApi.create(ws.token, ws.tenant);
  try {
    // a fresh tenant ships THB inactive: activate it and use it as company currency
    const [thbRow] = await api.searchRead('res.currency', [['name', '=', 'THB'], ['active', 'in', [true, false]]], ['id'], { limit: 1 });
    const thb = thbRow!.id as number;
    await api.write('res.currency', [thb], { active: true });
    await api.write('res.company', [ws.companyId], { currency_id: thb });
    for (const pack of PACKS) {
      await api.post(`/packs/${pack}/apply`, { params: { company: ws.companyId } });
    }
    const company = await api.read('res.company', ws.companyId, ['partner_id']);
    await api.write('res.partner', [oneId(company.partner_id)], {
      vat: '0105551234567', street: '99 ถนนสีลม', city: 'กรุงเทพมหานคร',
    });
    const accounts: Record<string, number> = {};
    for (const a of await api.searchRead('x_account', [['x_company_id', '=', ws.companyId]], ['x_code'])) {
      accounts[a.x_code as string] = a.id as number;
    }
    const uom = await api.create('x_uom', { x_name: 'ชิ้น', x_category: 'unit', x_factor: 1, x_company_id: ws.companyId });
    const tax = await api.create('x_tax', { x_name: 'ภาษีมูลค่าเพิ่ม 7%', x_amount: 7, x_price_include: false, x_company_id: ws.companyId });

    const makeUser = async (name: string, groups: string[]) => {
      const groupIds = [];
      for (const code of groups) groupIds.push(await api.searchOne('res.groups', [['code', '=', code]]));
      const login = `${uid('u')}@${ws.tenant}.example.com`;
      const id = await api.create('res.users', {
        name, login, company_id: ws.companyId, company_ids: [ws.companyId],
        group_ids: [{ op: 'set', ids: groupIds }],
      });
      await api.post(`/auth/users/${id}/password`, { currentPassword: ws.password, password: PASSWORD });
      const res = await api.raw('POST', '/auth/login', { tenant: ws.tenant, login, password: PASSWORD });
      const token = ((await res.json()) as { accessToken: string }).accessToken;
      return { id, login, token };
    };
    const salesUser = await makeUser('สมชาย ฝ่ายขาย', ['base.group_user', 'th_sales.user']);
    const accountant = await makeUser('สมหญิง นักบัญชี', ['base.group_user', 'th_accounting.manager']);
    const plain = await signupWorkspace('สตูดิโอ ทดสอบ');
    return { ...ws, thb, uom, tax, accounts, salesUser, accountant, plain };
  } finally {
    await api.dispose();
  }
}

export function saveErpState(state: ErpState): void {
  mkdirSync(dirname(ERP_STATE_FILE), { recursive: true });
  writeFileSync(ERP_STATE_FILE, JSON.stringify(state, null, 2));
}

export function loadErpState(): ErpState {
  if (!existsSync(ERP_STATE_FILE)) throw new Error(`Missing ${ERP_STATE_FILE}: global setup did not run`);
  return JSON.parse(readFileSync(ERP_STATE_FILE, 'utf8')) as ErpState;
}

/** Seeding helpers bound to the shared ERP tenant; every call creates uniquely named records. */
export class Seed {
  constructor(public readonly api: SamudApi, public readonly st: ErpState, public readonly admin: SamudApi = api) {}

  async dispose(): Promise<void> {
    await this.api.dispose();
    if (this.admin !== this.api) await this.admin.dispose();
  }

  get company(): number {
    return this.st.companyId;
  }

  partner(name = `บริษัท ลูกค้า ${uid()} จำกัด`, extra: Values = {}): Promise<number> {
    return this.admin.create('res.partner', {
      name, vat: '3109900123453', x_branch_code: '00000', street: '9 ถนนพระราม 4', city: 'กรุงเทพมหานคร',
      company_id: this.company, ...extra,
    });
  }

  product(name = `สินค้า ${uid()}`, price = 1000): Promise<number> {
    return this.admin.create('x_product', {
      x_name: name, x_sku: uid('SKU-').toUpperCase(), x_uom_id: this.st.uom, x_tax_id: this.st.tax,
      x_list_price: price, x_company_id: this.company,
    });
  }

  async saleOrder(qty = 2, price = 1000): Promise<{ orderId: number; partnerId: number; productId: number; name: string }> {
    const partnerId = await this.partner();
    const productId = await this.product(undefined, price);
    const name = uid('QT-').toUpperCase();
    const orderId = await this.api.create('x_sale_order', {
      x_name: name, x_partner_id: partnerId, x_currency_id: this.st.thb, x_company_id: this.company,
      x_line_ids: [{ op: 'create', values: {
        x_product_id: productId, x_name: 'สินค้าทดสอบ', x_qty: qty, x_uom_id: this.st.uom, x_tax_id: this.st.tax,
        x_price_unit: price, x_company_id: this.company,
      } }],
    });
    return { orderId, partnerId, productId, name };
  }

  /** Sales flow through the API up to a posted sale invoice (used by tests that start after invoicing). */
  async postedSaleInvoice(qty = 2, price = 1000): Promise<{ orderId: number; invoiceId: number; moveId: number; partnerId: number }> {
    const so = await this.saleOrder(qty, price);
    await this.api.button('x_sale_order', [so.orderId], 'th_sales.confirm');
    const order = await this.admin.read('x_sale_order', so.orderId, ['x_delivery_id']);
    await this.api.button('x_sale_delivery', [oneId(order.x_delivery_id)], 'th_sales.delivery_validate');
    await this.api.button('x_sale_order', [so.orderId], 'th_sales.create_invoice');
    const invoiceId = oneId((await this.admin.read('x_sale_order', so.orderId, ['x_invoice_id'])).x_invoice_id);
    await this.api.button('x_sale_invoice', [invoiceId], 'th_sales.invoice_post');
    const moveId = oneId((await this.admin.read('x_sale_invoice', invoiceId, ['x_move_id'])).x_move_id);
    return { orderId: so.orderId, invoiceId, moveId, partnerId: so.partnerId };
  }

  /** Draft customer document (out_invoice / out_refund / out_debit) with AR, revenue and output VAT lines. */
  async draftMove(type: string, base: number, partnerId: number, extra: Values = {}): Promise<number> {
    const acc = this.st.accounts;
    const vat = Math.round(base * 7) / 100;
    const s = type === 'out_refund' ? -1 : 1;
    const thb = this.st.thb;
    const lines: [string, string, string, number][] = [
      ['ลูกหนี้การค้า', '1120', 'receivable', s * (base + vat)],
      ['รายได้จากการขาย', '4100', 'base', -s * base],
      ['ภาษีขาย', '2150', 'vat', -s * vat],
    ];
    return this.api.create('x_move', {
      x_move_type: type, x_company_id: this.company, x_currency_id: thb, x_company_currency_id: thb,
      x_partner_id: partnerId, x_date: today(), x_vat_rate: 7, ...extra,
      x_line_ids: lines.map(([n, a, r, amt]) => ({ op: 'create', values: {
        x_name: n, x_account_id: acc[a], x_role: r, ...(r === 'receivable' ? { x_partner_id: partnerId } : {}),
        x_debit: Math.max(amt, 0), x_credit: Math.max(-amt, 0), x_amount_currency: amt,
        x_currency_id: thb, x_company_currency_id: thb, x_company_id: this.company,
      } })),
    });
  }

  async postedMove(type: string, base: number, partnerId: number, extra: Values = {}): Promise<number> {
    const id = await this.draftMove(type, base, partnerId, extra);
    await this.api.button('x_move', [id], 'th_accounting.move_post');
    return id;
  }

  /** Balanced manual journal entry (type entry) between two account codes. */
  draftEntry(debitCode: string, creditCode: string, amount: number, ref = uid('JV-')): Promise<number> {
    const thb = this.st.thb;
    const line = (code: string, dr: number, cr: number) => ({ op: 'create', values: {
      x_name: ref, x_account_id: this.st.accounts[code], x_debit: dr, x_credit: cr, x_amount_currency: dr - cr,
      x_currency_id: thb, x_company_currency_id: thb, x_company_id: this.company,
    } });
    return this.api.create('x_move', {
      x_move_type: 'entry', x_company_id: this.company, x_currency_id: thb, x_company_currency_id: thb,
      x_date: today(), x_ref: ref, x_line_ids: [line(debitCode, amount, 0), line(creditCode, 0, amount)],
    });
  }

  inboundPayment(partnerId: number, amount: number): Promise<number> {
    const thb = this.st.thb;
    return this.api.create('x_payment', {
      x_payment_type: 'inbound', x_company_id: this.company, x_currency_id: thb, x_company_currency_id: thb,
      x_partner_id: partnerId, x_date: today(), x_amount: amount,
      x_bank_account_id: this.st.accounts['1110'], x_receivable_id: this.st.accounts['1120'],
    });
  }
}

export async function erpSeed(token?: string): Promise<Seed> {
  const st = loadErpState();
  const admin = await SamudApi.create(st.token, st.tenant);
  return new Seed(token && token !== st.token ? await SamudApi.create(token, st.tenant) : admin, st, admin);
}
