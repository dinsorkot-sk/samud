import { Body, Controller, HttpCode, Inject, NotFoundException, Post, UnauthorizedException } from '@nestjs/common';
import { ValidationError, type Env } from '@samud/engine';
import { z } from 'zod';
import { AuthService } from '../auth.service';
import { EngineService } from '../engine.service';
import { CallerParam, type Caller } from '../request-env';
import { generatePromptPayPayload } from './promptpay';
import { getPaymentGateway } from './payment-gateway';

const contextSchema = z.strictObject({
  companyIds: z.array(z.number().int().positive().max(2_147_483_647)).max(100).optional(),
}).optional();

const promptPayQrBodySchema = z.strictObject({
  target: z.string().min(10).max(32),
  amount: z.number().positive().max(100_000_000).optional(),
  cartId: z.number().int().positive().max(2_147_483_647).optional(),
  context: contextSchema,
});

const chargeBodySchema = z.strictObject({
  provider: z.enum(['promptpay', 'omise_card']),
  amount: z.number().positive().max(100_000_000),
  currency: z.string().min(3).max(3).default('THB'),
  target: z.string().min(10).max(32).optional(),
  token: z.string().min(5).max(128).optional(),
  reference: z.string().max(128).optional(),
  description: z.string().max(255).optional(),
  cartId: z.number().int().positive().max(2_147_483_647).optional(),
  context: contextSchema,
});

/**
 * Payment Connectors Controller (PromptPay EMVCo QR & Omise Sandbox).
 * Lives strictly in `apps/api/src/engine/payments/` (zero payment logic in `packages/engine/`).
 * Every request is authenticated via RequestEnv so tenant isolation, ACLs, and company rules apply.
 */
@Controller('api/connectors/payments')
export class PaymentsController {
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

  @Post('promptpay/qr')
  @HttpCode(200)
  async generatePromptPayQr(@CallerParam() caller: Caller, @Body() rawBody: unknown) {
    const parsed = promptPayQrBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new ValidationError(parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
    }

    const body = parsed.data;
    const env = await this.env(caller, body.context?.companyIds);

    let amount = body.amount;
    if (body.cartId !== undefined) {
      const [cart] = await env.model('x_shop_cart').browse([body.cartId]).read(['x_name', 'x_total_amount', 'x_state']);
      if (!cart) {
        throw new NotFoundException(`Shop cart #${body.cartId} not found`);
      }
      if (amount === undefined && typeof cart.x_total_amount === 'number' && cart.x_total_amount > 0) {
        amount = cart.x_total_amount;
      }
    }

    return generatePromptPayPayload({
      target: body.target,
      amount,
    });
  }

  @Post('charge')
  @HttpCode(200)
  async createCharge(@CallerParam() caller: Caller, @Body() rawBody: unknown) {
    const parsed = chargeBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new ValidationError(parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
    }

    const body = parsed.data;
    const env = await this.env(caller, body.context?.companyIds);

    let reference = body.reference;
    let cartState: string | undefined;
    if (body.cartId !== undefined) {
      const [cart] = await env.model('x_shop_cart').browse([body.cartId]).read(['x_name', 'x_state']);
      if (!cart) {
        throw new NotFoundException(`Shop cart #${body.cartId} not found`);
      }
      cartState = typeof cart.x_state === 'string' ? cart.x_state : undefined;
      if (!reference && typeof cart.x_name === 'string' && cart.x_name) {
        reference = cart.x_name;
      }
    }

    const gateway = getPaymentGateway(body.provider);
    const result = await gateway.createCharge({
      amount: body.amount,
      currency: body.currency,
      target: body.target,
      token: body.token,
      reference,
      description: body.description,
    });

    if (body.cartId !== undefined && (cartState === 'draft' || cartState === 'pending_payment')) {
      await env.model('x_shop_cart').browse([body.cartId]).write({
        x_payment_method: body.provider,
        x_payment_ref: result.chargeId,
      });
    }

    return result;
  }
}
