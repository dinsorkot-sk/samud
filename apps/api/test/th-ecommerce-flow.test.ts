import 'reflect-metadata';
import { ButtonService, type Env, type TenantHandle } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuthService } from '../src/engine/auth.service';
import { EngineService } from '../src/engine/engine.service';
import { PacksService } from '../src/engine/packs.service';
import { crc16Ccitt, generatePromptPayPayload, verifyPromptPayPayload } from '../src/engine/payments/promptpay';
import { OmiseSandboxGateway, PromptPayGateway } from '../src/engine/payments/payment-gateway';
import { PaymentsController } from '../src/engine/payments/payments.controller';

describe('th_ecommerce V10-T1 pack + payment connectors flow', { timeout: 120_000 }, () => {
  const TENANT = `ecom_flow_${Date.now().toString(36)}`;
  let engine: EngineService;
  let packs: PacksService;
  let auth: AuthService;
  let paymentsController: PaymentsController;
  let handle: TenantHandle;
  let su: Env;
  let companyA: number;
  let companyB: number;
  let ecomUserGroupId: number;
  let ecomManagerGroupId: number;
  let uidUserA: number;
  let uidManagerA: number;
  let uidManagerB: number;
  let userA: Env;
  let managerA: Env;
  let managerB: Env;
  let productShirtId: number;
  let productMugId: number;

  const idOf = (v: unknown): number | null => {
    if (Array.isArray(v)) return typeof v[0] === 'number' ? v[0] : null;
    return typeof v === 'number' ? v : null;
  };

  beforeAll(async () => {
    vi.stubEnv('SAMUD_DB', 'pglite');
    vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
    vi.stubEnv('SAMUD_TENANTS', TENANT);
    vi.stubEnv('SAMUD_MODULES', 'base');
    vi.stubEnv('SAMUD_DEV_AUTH', '1');

    engine = new EngineService();
    packs = new PacksService();
    auth = new AuthService(engine);
    paymentsController = new PaymentsController(engine, auth);
    handle = await engine.tenant(TENANT);
    su = handle.env({ uid: 1 });

    [companyA] = (await su.model('res.company').search([], { limit: 1, order: 'id' })).ids;
    const [thbId] = (await su.withContext({ activeTest: false }).model('res.currency').search([['name', '=', 'THB']], { limit: 1 })).ids;
    expect(thbId).toBeGreaterThan(0);
    await su.withContext({ activeTest: false }).model('res.currency').browse(thbId!).write({ active: true });
    await su.model('res.company').browse(companyA!).write({ currency_id: thbId });

    [companyB] = (await su.model('res.company').create({
      name: 'Chiang Mai Crafts Co., Ltd.',
      currency_id: thbId,
    })).ids;

    const freshEnv = async () => handle.env({ uid: 1 });
    for (const packName of ['th_accounting', 'th_product', 'th_inventory', 'th_sales', 'th_ecommerce'] as const) {
      const pack = await packs.load(packName);
      await packs.apply(handle, freshEnv, pack, { company: companyA! });
    }
    for (const packName of ['th_accounting', 'th_ecommerce'] as const) {
      const pack = await packs.load(packName);
      await packs.apply(handle, freshEnv, pack, { company: companyB! });
    }

    [ecomUserGroupId] = (await su.model('res.groups').search([['code', '=', 'th_ecommerce.user']], { limit: 1 })).ids;
    [ecomManagerGroupId] = (await su.model('res.groups').search([['code', '=', 'th_ecommerce.manager']], { limit: 1 })).ids;
    expect(ecomUserGroupId).toBeGreaterThan(0);
    expect(ecomManagerGroupId).toBeGreaterThan(0);

    [uidUserA] = (await su.model('res.users').create({
      name: 'Shop Staff A',
      login: 'shop.user.a@samud.test',
      company_id: companyA,
      company_ids: [companyA!],
      group_ids: [{ op: 'set', ids: [ecomUserGroupId!] }],
    })).ids;
    [uidManagerA] = (await su.model('res.users').create({
      name: 'Shop Manager A',
      login: 'shop.mgr.a@samud.test',
      company_id: companyA,
      company_ids: [companyA!],
      group_ids: [{ op: 'set', ids: [ecomManagerGroupId!] }],
    })).ids;
    [uidManagerB] = (await su.model('res.users').create({
      name: 'Shop Manager B',
      login: 'shop.mgr.b@samud.test',
      company_id: companyB,
      company_ids: [companyB!],
      group_ids: [{ op: 'set', ids: [ecomManagerGroupId!] }],
    })).ids;

    userA = handle.env({ uid: uidUserA!, companyIds: [companyA!] });
    managerA = handle.env({ uid: uidManagerA!, companyIds: [companyA!] });
    managerB = handle.env({ uid: uidManagerB!, companyIds: [companyB!] });

    [productShirtId] = (await su.model('x_product').create({
      x_name: 'Thai Cotton T-Shirt',
      x_sku: 'SHIRT-001',
      x_list_price: 500,
      x_company_id: companyA,
    })).ids;
    [productMugId] = (await su.model('x_product').create({
      x_name: 'Ceramic Coffee Mug',
      x_sku: 'MUG-001',
      x_list_price: 250,
      x_company_id: companyA,
    })).ids;
  }, 360_000);

  afterAll(async () => {
    await engine?.onApplicationShutdown();
    vi.unstubAllEnvs();
  });

  it('seeds default home page per company and supports website page CRUD', async () => {
    const pagesA = await userA.model('x_website_page').searchRead([], ['x_slug', 'x_title', 'x_published']);
    expect(pagesA.length).toBe(1);
    expect(pagesA[0]?.x_slug).toBe('home');
    expect(pagesA[0]?.x_published).toBe(true);

    const pagesB = await managerB.model('x_website_page').searchRead([], ['x_slug', 'x_published']);
    expect(pagesB.length).toBe(1);
    expect(pagesB[0]?.x_slug).toBe('home');

    // Manager A creates an About Us page
    const [aboutId] = (await managerA.model('x_website_page').create({
      x_slug: 'about-us',
      x_title: 'About Us',
      x_body_html: '<p>Handcrafted in Bangkok.</p>',
      x_published: false,
      x_company_id: companyA,
    })).ids;
    expect(aboutId).toBeGreaterThan(0);

    await managerA.model('x_website_page').browse(aboutId!).write({ x_published: true });
    const [about] = await userA.model('x_website_page').browse(aboutId!).read(['x_slug', 'x_published']);
    expect(about?.x_slug).toBe('about-us');
    expect(about?.x_published).toBe(true);
  });

  it('generates valid EMVCo PromptPay QR payloads with CRC16-CCITT for mobile and 13-digit Tax ID', () => {
    const mobileQr = generatePromptPayPayload({ target: '081-234-5678', amount: 1337.5 });
    expect(mobileQr.targetType).toBe('mobile');
    expect(mobileQr.target).toBe('0066812345678');
    expect(mobileQr.payload).toContain('A000000677010111');
    expect(mobileQr.payload).toContain('01130066812345678');
    expect(mobileQr.payload).toContain('5303764');
    expect(mobileQr.payload).toContain('54071337.50');
    expect(mobileQr.payload).toContain('5802TH');
    expect(verifyPromptPayPayload(mobileQr.payload)).toBe(true);
    expect(crc16Ccitt(mobileQr.payload.slice(0, -4))).toBe(mobileQr.crc);

    const taxIdQr = generatePromptPayPayload({ target: '0105560012345' });
    expect(taxIdQr.targetType).toBe('tax_id');
    expect(taxIdQr.target).toBe('0105560012345');
    expect(taxIdQr.payload).toContain('02130105560012345');
    expect(taxIdQr.payload.startsWith('000201010211')).toBe(true); // static QR
    expect(verifyPromptPayPayload(taxIdQr.payload)).toBe(true);

    expect(() => generatePromptPayPayload({ target: '12345' })).toThrow(/Invalid PromptPay target/i);
  });

  it('runs cart -> checkout -> PromptPay/Omise connectors -> confirm payment -> balanced GL & double-confirm rejection', async () => {
    // 1. Create cart with 2 lines: 2x500 + 1x250 = 1250 subtotal, VAT 7% = 87.50, Total = 1337.50
    const [cartId] = (await userA.model('x_shop_cart').create({
      x_customer_name: 'Niran S.',
      x_customer_email: 'niran@example.com',
      x_customer_phone: '0891234567',
      x_payment_method: 'promptpay',
      x_company_id: companyA,
    })).ids;

    const [cartInit] = await userA.model('x_shop_cart').browse(cartId!).read(['x_name', 'x_state']);
    expect(String(cartInit?.x_name)).toMatch(/^SHOP\/\d{4}/);
    expect(cartInit?.x_state).toBe('draft');

    await userA.model('x_shop_cart_line').create({
      x_cart_id: cartId,
      x_product_id: productShirtId,
      x_description: 'Thai Cotton T-Shirt',
      x_qty: 2,
      x_unit_price: 500,
      x_company_id: companyA,
    });
    await userA.model('x_shop_cart_line').create({
      x_cart_id: cartId,
      x_product_id: productMugId,
      x_description: 'Ceramic Coffee Mug',
      x_qty: 1,
      x_unit_price: 250,
      x_company_id: companyA,
    });

    // 2. Checkout (draft -> pending_payment)
    await new ButtonService(userA).execute('x_shop_cart', [cartId!], { action: 'th_ecommerce.cart_checkout' });
    const [checkedOut] = await userA.model('x_shop_cart').browse(cartId!).read([
      'x_state',
      'x_subtotal',
      'x_vat_amount',
      'x_total_amount',
    ]);
    expect(checkedOut?.x_state).toBe('pending_payment');
    expect(checkedOut?.x_subtotal).toBe(1250);
    expect(checkedOut?.x_vat_amount).toBe(87.5);
    expect(checkedOut?.x_total_amount).toBe(1337.5);

    // 3. PromptPay QR via PaymentsController
    const callerA = { tenant: TENANT, uid: uidUserA };
    const qrRes = await paymentsController.generatePromptPayQr(callerA, {
      target: '0812345678',
      cartId,
      context: { companyIds: [companyA!] },
    });
    expect(qrRes.amount).toBe(1337.5);
    expect(verifyPromptPayPayload(qrRes.payload)).toBe(true);

    // 4. Omise sandbox charge via PaymentsController + gateway determinism check
    const omiseGateway = new OmiseSandboxGateway();
    const directCharge = await omiseGateway.createCharge({
      amount: 1337.5,
      currency: 'THB',
      token: 'tokn_test_ecom_001',
      reference: String(cartInit?.x_name),
    });
    expect(directCharge.status).toBe('successful');
    expect(directCharge.paid).toBe(true);
    expect(directCharge.chargeId).toMatch(/^chrg_test_[0-9a-f]{16}$/);

    const controllerCharge = await paymentsController.createCharge(callerA, {
      provider: 'omise_card',
      amount: 1337.5,
      currency: 'THB',
      token: 'tokn_test_ecom_001',
      cartId,
      context: { companyIds: [companyA!] },
    });
    expect(controllerCharge.chargeId).toBe(directCharge.chargeId);

    const ppGateway = new PromptPayGateway();
    const ppCharge = await ppGateway.createCharge({
      amount: 1337.5,
      currency: 'THB',
      target: '0812345678',
    });
    expect(ppCharge.status).toBe('pending');
    expect(verifyPromptPayPayload(ppCharge.qrPayload!)).toBe(true);

    // 5. Confirm Payment (pending_payment -> paid) by Manager A
    await new ButtonService(managerA).execute('x_shop_cart', [cartId!], {
      action: 'th_ecommerce.cart_confirm_payment',
    });

    const [paidCart] = await managerA.model('x_shop_cart').browse(cartId!).read([
      'x_state',
      'x_move_id',
      'x_payment_ref',
      'x_total_amount',
    ]);
    expect(paidCart?.x_state).toBe('paid');
    expect(paidCart?.x_payment_ref).toBe(directCharge.chargeId);
    const moveId = idOf(paidCart?.x_move_id);
    expect(moveId).toBeGreaterThan(0);

    // 6. Verify balanced GL x_move (SAL journal: Dr 1110 = 1337.50, Cr 4100 = 1250, Cr 2150 = 87.50)
    const [move] = await su.model('x_move').browse(moveId!).read(['x_state', 'x_journal_id', 'x_ref']);
    expect(move?.x_state).toBe('posted');

    const moveLines = await su.model('x_move_line').searchRead(
      [['x_move_id', '=', moveId]],
      ['x_account_id', 'x_debit', 'x_credit'],
    );
    expect(moveLines.length).toBe(3);

    const totalDebit = Math.round(moveLines.reduce((s, l) => s + Number(l.x_debit || 0), 0) * 100) / 100;
    const totalCredit = Math.round(moveLines.reduce((s, l) => s + Number(l.x_credit || 0), 0) * 100) / 100;
    expect(totalDebit).toBe(1337.5);
    expect(totalCredit).toBe(1337.5);

    // 7. Double-confirm rejection via ir.lifecycle
    await expect(
      new ButtonService(managerA).execute('x_shop_cart', [cartId!], {
        action: 'th_ecommerce.cart_confirm_payment',
      }),
    ).rejects.toThrow();

    // 8. Multi-company isolation: Manager B cannot see Company A's cart or pages, nor call payment connector on it
    const cartsSeenByB = await managerB.model('x_shop_cart').searchRead([], ['id', 'x_name']);
    expect(cartsSeenByB.length).toBe(0);

    const callerB = { tenant: TENANT, uid: uidManagerB };
    await expect(
      paymentsController.generatePromptPayQr(callerB, {
        target: '0812345678',
        cartId,
        context: { companyIds: [companyB!] },
      }),
    ).rejects.toThrow(/forbid|not found/i);
  });
});
