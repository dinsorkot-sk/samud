<script setup lang="ts">
import { ApiError } from '~/composables/useApi';

definePageMeta({
  layout: 'app',
  middleware: ['auth', 'company-context'],
});

useSeoMeta({
  title: 'Online Storefront — SAMUD ERP',
});

interface WebsitePageRecord {
  id: number;
  x_slug: string;
  x_title: string;
  x_body_html?: string | null;
  x_published?: boolean;
  x_seo_description?: string | null;
}

interface ProductRecord {
  id: number;
  x_name: string;
  x_sku?: string | null;
  x_list_price?: number | null;
  x_effective_price?: number | null;
}

interface CartItem {
  productId: number;
  name: string;
  sku?: string | null;
  unitPrice: number;
  qty: number;
}

interface PromptPayQrResponse {
  payload: string;
  target: string;
  targetType: 'mobile' | 'tax_id';
  amount?: number;
  currency: 'THB';
  crc: string;
}

interface PaymentChargeResponse {
  provider: 'promptpay' | 'omise_card';
  chargeId: string;
  status: 'pending' | 'successful' | 'failed';
  paid: boolean;
  amount: number;
  currency: 'THB';
  reference: string;
  qrPayload?: string;
  sandbox: boolean;
}

const api = useApi();
const toast = useToast();
const { activeCompany } = useAuthStore();
const { formatMoney } = useFormatters();

const loading = ref(true);
const packNotInstalled = ref(false);
const permissionDenied = ref(false);
const errorMessage = ref<string | null>(null);

const pages = ref<WebsitePageRecord[]>([]);
const selectedSlug = ref<string>('home');
const products = ref<ProductRecord[]>([]);
const searchQuery = ref('');

const cart = ref<CartItem[]>([]);
const checkoutOpen = ref(false);
const submitting = ref(false);
const checkoutError = ref<string | null>(null);

const customerName = ref('');
const customerEmail = ref('');
const customerPhone = ref('');
const paymentMethod = ref<'promptpay' | 'omise_card'>('promptpay');
const promptPayTarget = ref('0812345678');
const omiseToken = ref('tokn_test_5no0123456789');

const paymentResult = ref<{
  cartId: number;
  orderRef: string;
  provider: 'promptpay' | 'omise_card';
  totalAmount: number;
  qrPayload?: string;
  crc?: string;
  chargeId?: string;
  status: string;
} | null>(null);

const activePage = computed(() => {
  return pages.value.find((p) => p.x_slug === selectedSlug.value) ?? pages.value[0] ?? null;
});

const filteredProducts = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  if (!q) return products.value;
  return products.value.filter(
    (p) =>
      p.x_name.toLowerCase().includes(q) ||
      (p.x_sku && p.x_sku.toLowerCase().includes(q)),
  );
});

const cartSubtotal = computed(() =>
  Math.round(cart.value.reduce((sum, item) => sum + item.unitPrice * item.qty, 0) * 100) / 100,
);
const cartVat = computed(() => Math.round(cartSubtotal.value * 0.07 * 100) / 100);
const cartTotal = computed(() => Math.round((cartSubtotal.value + cartVat.value) * 100) / 100);
const cartItemCount = computed(() => cart.value.reduce((sum, item) => sum + item.qty, 0));

function productPrice(p: ProductRecord): number {
  const effective = Number(p.x_effective_price ?? p.x_list_price ?? 0);
  return Number.isFinite(effective) ? effective : 0;
}

function addToCart(product: ProductRecord) {
  const existing = cart.value.find((i) => i.productId === product.id);
  if (existing) {
    existing.qty += 1;
  } else {
    cart.value.push({
      productId: product.id,
      name: product.x_name,
      sku: product.x_sku,
      unitPrice: productPrice(product),
      qty: 1,
    });
  }
}

function updateQty(productId: number, delta: number) {
  const idx = cart.value.findIndex((i) => i.productId === productId);
  if (idx === -1) return;
  const next = cart.value[idx]!.qty + delta;
  if (next <= 0) {
    cart.value.splice(idx, 1);
  } else {
    cart.value[idx]!.qty = next;
  }
}

function clearCart() {
  cart.value = [];
}

async function loadStorefront() {
  loading.value = true;
  packNotInstalled.value = false;
  permissionDenied.value = false;
  errorMessage.value = null;

  try {
    const [pageRes, prodRes] = await Promise.all([
      api.post<{ records: WebsitePageRecord[] }>('/model/x_website_page/search_read', {
        domain: [['x_published', '=', true]],
        fields: ['x_slug', 'x_title', 'x_body_html', 'x_published', 'x_seo_description'],
        order: 'id asc',
        limit: 20,
      }),
      api.post<{ records: ProductRecord[] }>('/model/x_product/search_read', {
        domain: [],
        fields: ['x_name', 'x_sku', 'x_list_price'],
        order: 'x_name asc',
        limit: 100,
      }),
    ]);

    pages.value = pageRes.records ?? [];
    if (pages.value.some((p) => p.x_slug === 'home')) {
      selectedSlug.value = 'home';
    } else if (pages.value[0]) {
      selectedSlug.value = pages.value[0].x_slug;
    }
    products.value = prodRes.records ?? [];
  } catch (err: unknown) {
    if (err instanceof ApiError) {
      if (err.status === 404 || /Unknown model|not found/i.test(err.message)) {
        packNotInstalled.value = true;
      } else if (err.status === 403) {
        permissionDenied.value = true;
      } else {
        errorMessage.value = err.message;
      }
    } else {
      errorMessage.value = 'Unable to load storefront data. Please try again.';
    }
  } finally {
    loading.value = false;
  }
}

function openCheckout() {
  if (!cart.value.length) return;
  checkoutError.value = null;
  paymentResult.value = null;
  checkoutOpen.value = true;
}

async function submitCheckout() {
  if (!cart.value.length) {
    checkoutError.value = 'Your shopping cart is empty.';
    return;
  }
  if (!customerName.value.trim()) {
    checkoutError.value = 'Please enter customer name.';
    return;
  }

  submitting.value = true;
  checkoutError.value = null;

  try {
    const companyIds = activeCompany.value ? [activeCompany.value] : undefined;

    // 1. Create x_shop_cart
    const cartCreate = await api.post<{ ids: number[] }>('/model/x_shop_cart/create', {
      values: {
        x_customer_name: customerName.value.trim(),
        x_customer_email: customerEmail.value.trim() || false,
        x_customer_phone: customerPhone.value.trim() || false,
        x_payment_method: paymentMethod.value,
      },
    });
    const cartId = cartCreate.ids?.[0];
    if (!cartId) {
      throw new Error('Failed to create shop cart record.');
    }

    // 2. Create x_shop_cart_line items
    for (const item of cart.value) {
      await api.post('/model/x_shop_cart_line/create', {
        values: {
          x_cart_id: cartId,
          x_product_id: item.productId,
          x_description: item.name,
          x_qty: item.qty,
          x_unit_price: item.unitPrice,
        },
      });
    }

    // 3. Execute Checkout transition (draft -> pending_payment, computes subtotal + VAT 7% + total)
    await api.post('/ui/buttons/x_shop_cart/execute', {
      ids: [cartId],
      action: 'th_ecommerce.cart_checkout',
    });

    const readRes = await api.post<{ records: Array<{ id: number; x_name: string; x_total_amount: number }> }>(
      '/model/x_shop_cart/read',
      {
        ids: [cartId],
        fields: ['x_name', 'x_total_amount'],
      },
    );
    const savedCart = readRes.records?.[0];
    const orderRef = savedCart?.x_name || `SHOP #${cartId}`;
    const totalAmount = Number(savedCart?.x_total_amount ?? cartTotal.value);

    // 4. Call Payment Connector
    if (paymentMethod.value === 'promptpay') {
      const qr = await api.post<PromptPayQrResponse>('/connectors/payments/promptpay/qr', {
        target: promptPayTarget.value.trim(),
        amount: totalAmount,
        cartId,
        ...(companyIds ? { context: { companyIds } } : {}),
      });
      paymentResult.value = {
        cartId,
        orderRef,
        provider: 'promptpay',
        totalAmount,
        qrPayload: qr.payload,
        crc: qr.crc,
        status: 'pending_payment',
      };
    } else {
      const charge = await api.post<PaymentChargeResponse>('/connectors/payments/charge', {
        provider: 'omise_card',
        amount: totalAmount,
        currency: 'THB',
        token: omiseToken.value.trim(),
        reference: orderRef,
        cartId,
        ...(companyIds ? { context: { companyIds } } : {}),
      });
      paymentResult.value = {
        cartId,
        orderRef,
        provider: 'omise_card',
        totalAmount,
        chargeId: charge.chargeId,
        status: charge.status,
      };
    }

    toast.add({
      title: `Order ${orderRef} created`,
      description: paymentMethod.value === 'promptpay'
        ? 'PromptPay QR payload generated. Scan or confirm payment in Shop Orders.'
        : 'Omise sandbox card charge succeeded.',
      color: 'success',
    });
    clearCart();
  } catch (err: unknown) {
    checkoutError.value = err instanceof Error ? err.message : 'Checkout failed. Please try again.';
  } finally {
    submitting.value = false;
  }
}

watch(activeCompany, () => {
  loadStorefront();
});

onMounted(() => {
  loadStorefront();
});
</script>

<template>
  <div class="mx-auto max-w-7xl space-y-6 p-4 sm:p-6">
    <!-- Top Header -->
    <div class="flex flex-wrap items-center justify-between gap-4">
      <div>
        <h1 class="text-2xl font-semibold text-highlighted">Online Storefront</h1>
        <p class="text-sm text-muted">Browse published pages, shop products, and pay with PromptPay QR or Omise.</p>
      </div>
      <div class="flex items-center gap-2">
        <UButton
          icon="i-lucide-refresh-cw"
          color="neutral"
          variant="outline"
          :loading="loading"
          aria-label="Refresh storefront"
          @click="loadStorefront"
        >
          Refresh
        </UButton>
        <UButton
          icon="i-lucide-shopping-cart"
          color="primary"
          :disabled="!cart.length"
          @click="openCheckout"
        >
          Checkout ({{ cartItemCount }})
        </UButton>
      </div>
    </div>

    <!-- Loading State -->
    <div v-if="loading" class="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      <USkeleton v-for="i in 6" :key="i" class="h-40 w-full rounded-lg" />
    </div>

    <!-- Pack Not Installed State -->
    <UAlert
      v-else-if="packNotInstalled"
      color="warning"
      variant="subtle"
      icon="i-lucide-package-x"
      title="eCommerce Pack Not Installed"
      description="Install the 'th_ecommerce' pack in Settings → Packs to enable Website Pages and Online Storefront."
    />

    <!-- Permission Denied State -->
    <UAlert
      v-else-if="permissionDenied"
      color="error"
      variant="subtle"
      icon="i-lucide-shield-alert"
      title="Access Denied"
      description="You do not have permission to view storefront records. Ask an administrator to assign the eCommerce User role."
    />

    <!-- Error State -->
    <UAlert
      v-else-if="errorMessage"
      color="error"
      variant="subtle"
      icon="i-lucide-alert-circle"
      title="Failed to Load Storefront"
      :description="errorMessage"
    />

    <!-- Main Storefront Content -->
    <template v-else>
      <!-- Published Website Pages / Hero -->
      <UCard v-if="pages.length">
        <template #header>
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex flex-wrap items-center gap-2">
              <UButton
                v-for="page in pages"
                :key="page.id"
                size="sm"
                :color="selectedSlug === page.x_slug ? 'primary' : 'neutral'"
                :variant="selectedSlug === page.x_slug ? 'solid' : 'ghost'"
                @click="selectedSlug = page.x_slug"
              >
                {{ page.x_title }}
              </UButton>
            </div>
            <UBadge color="success" variant="subtle">Published</UBadge>
          </div>
        </template>

        <div v-if="activePage" class="space-y-2">
          <h2 class="text-xl font-semibold text-highlighted">{{ activePage.x_title }}</h2>
          <p v-if="activePage.x_seo_description" class="text-sm text-muted">
            {{ activePage.x_seo_description }}
          </p>
          <div
            v-if="activePage.x_body_html"
            class="prose prose-sm dark:prose-invert max-w-none pt-1"
            v-html="activePage.x_body_html"
          />
        </div>
      </UCard>

      <!-- Catalog + Cart Split -->
      <div class="grid gap-6 lg:grid-cols-3">
        <!-- Product Catalog -->
        <div class="space-y-4 lg:col-span-2">
          <div class="flex flex-wrap items-center justify-between gap-3">
            <h2 class="text-lg font-semibold text-highlighted">Product Catalog</h2>
            <UInput
              v-model="searchQuery"
              icon="i-lucide-search"
              placeholder="Search products or SKU..."
              aria-label="Search products"
              class="w-full sm:w-64"
            />
          </div>

          <UCard v-if="!filteredProducts.length">
            <p class="py-6 text-center text-sm text-muted">
              No products found. Add products in the Product Catalog to display them here.
            </p>
          </UCard>

          <div v-else class="grid gap-4 sm:grid-cols-2">
            <UCard v-for="product in filteredProducts" :key="product.id">
              <div class="flex h-full flex-col justify-between gap-3">
                <div>
                  <div class="flex items-start justify-between gap-2">
                    <h3 class="font-medium text-highlighted">{{ product.x_name }}</h3>
                    <UBadge v-if="product.x_sku" color="neutral" variant="subtle" size="xs">
                      {{ product.x_sku }}
                    </UBadge>
                  </div>
                  <p class="mt-2 text-lg font-semibold text-primary">
                    {{ formatMoney(productPrice(product)) }}
                  </p>
                </div>
                <UButton
                  block
                  size="sm"
                  icon="i-lucide-plus"
                  color="primary"
                  variant="soft"
                  @click="addToCart(product)"
                >
                  Add to Cart
                </UButton>
              </div>
            </UCard>
          </div>
        </div>

        <!-- Shopping Cart Sidebar -->
        <div class="space-y-4">
          <UCard>
            <template #header>
              <div class="flex items-center justify-between">
                <h2 class="text-lg font-semibold text-highlighted">Shopping Cart</h2>
                <UButton
                  v-if="cart.length"
                  size="xs"
                  color="neutral"
                  variant="ghost"
                  @click="clearCart"
                >
                  Clear
                </UButton>
              </div>
            </template>

            <div v-if="!cart.length" class="py-8 text-center text-sm text-muted">
              Your cart is empty. Add products from the catalog to begin checkout.
            </div>

            <div v-else class="space-y-4">
              <ul class="divide-y divide-default">
                <li
                  v-for="item in cart"
                  :key="item.productId"
                  class="flex items-center justify-between gap-2 py-3 first:pt-0"
                >
                  <div class="min-w-0 flex-1">
                    <p class="truncate text-sm font-medium text-highlighted">{{ item.name }}</p>
                    <p class="text-xs text-muted">{{ formatMoney(item.unitPrice) }} each</p>
                  </div>
                  <div class="flex items-center gap-1">
                    <UButton
                      size="xs"
                      color="neutral"
                      variant="outline"
                      icon="i-lucide-minus"
                      :aria-label="`Decrease quantity for ${item.name}`"
                      @click="updateQty(item.productId, -1)"
                    />
                    <span class="w-7 text-center text-sm font-medium">{{ item.qty }}</span>
                    <UButton
                      size="xs"
                      color="neutral"
                      variant="outline"
                      icon="i-lucide-plus"
                      :aria-label="`Increase quantity for ${item.name}`"
                      @click="updateQty(item.productId, 1)"
                    />
                  </div>
                </li>
              </ul>

              <div class="space-y-1.5 border-t border-default pt-3 text-sm">
                <div class="flex justify-between text-muted">
                  <span>Subtotal</span>
                  <span>{{ formatMoney(cartSubtotal) }}</span>
                </div>
                <div class="flex justify-between text-muted">
                  <span>VAT 7%</span>
                  <span>{{ formatMoney(cartVat) }}</span>
                </div>
                <div class="flex justify-between border-t border-default pt-2 text-base font-semibold text-highlighted">
                  <span>Total (THB)</span>
                  <span>{{ formatMoney(cartTotal) }}</span>
                </div>
              </div>

              <UButton block color="primary" icon="i-lucide-credit-card" @click="openCheckout">
                Proceed to Checkout
              </UButton>
            </div>
          </UCard>
        </div>
      </div>
    </template>

    <!-- Checkout Modal -->
    <UModal v-model:open="checkoutOpen" title="Checkout & Payment">
      <template #body>
        <div v-if="paymentResult" class="space-y-4">
          <UAlert
            color="success"
            variant="subtle"
            icon="i-lucide-check-circle"
            :title="`Order ${paymentResult.orderRef} Submitted`"
            :description="`Total: ${formatMoney(paymentResult.totalAmount)} — Status: ${paymentResult.status}`"
          />

          <div v-if="paymentResult.qrPayload" class="space-y-2 rounded-lg border border-default p-4">
            <p class="text-sm font-medium text-highlighted">PromptPay EMVCo QR Payload (CRC: {{ paymentResult.crc }})</p>
            <code class="block break-all rounded bg-elevated p-2 text-xs text-muted">
              {{ paymentResult.qrPayload }}
            </code>
          </div>

          <div v-if="paymentResult.chargeId" class="space-y-1 rounded-lg border border-default p-4 text-sm">
            <p class="font-medium text-highlighted">Omise Sandbox Charge</p>
            <p class="text-muted">Charge ID: <code class="text-highlighted">{{ paymentResult.chargeId }}</code></p>
            <p class="text-muted">Status: <UBadge color="success" variant="subtle">{{ paymentResult.status }}</UBadge></p>
          </div>

          <div class="flex justify-end">
            <UButton color="primary" @click="checkoutOpen = false">Done</UButton>
          </div>
        </div>

        <form v-else class="space-y-4" @submit.prevent="submitCheckout">
          <UAlert
            v-if="checkoutError"
            color="error"
            variant="subtle"
            icon="i-lucide-alert-circle"
            :description="checkoutError"
          />

          <UFormField label="Customer Name" required>
            <UInput v-model="customerName" placeholder="Somchai Jaidee" required class="w-full" />
          </UFormField>

          <div class="grid gap-3 sm:grid-cols-2">
            <UFormField label="Email">
              <UInput v-model="customerEmail" type="email" placeholder="somchai@example.com" class="w-full" />
            </UFormField>
            <UFormField label="Phone">
              <UInput v-model="customerPhone" type="tel" placeholder="0812345678" class="w-full" />
            </UFormField>
          </div>

          <UFormField label="Payment Method">
            <div class="grid grid-cols-2 gap-2">
              <UButton
                type="button"
                block
                :color="paymentMethod === 'promptpay' ? 'primary' : 'neutral'"
                :variant="paymentMethod === 'promptpay' ? 'solid' : 'outline'"
                icon="i-lucide-qr-code"
                @click="paymentMethod = 'promptpay'"
              >
                PromptPay QR
              </UButton>
              <UButton
                type="button"
                block
                :color="paymentMethod === 'omise_card' ? 'primary' : 'neutral'"
                :variant="paymentMethod === 'omise_card' ? 'solid' : 'outline'"
                icon="i-lucide-credit-card"
                @click="paymentMethod = 'omise_card'"
              >
                Omise Card
              </UButton>
            </div>
          </UFormField>

          <UFormField v-if="paymentMethod === 'promptpay'" label="Merchant PromptPay ID (Mobile or 13-digit Tax ID)" required>
            <UInput v-model="promptPayTarget" placeholder="0812345678" required class="w-full" />
          </UFormField>

          <UFormField v-else label="Omise Sandbox Card Token" required>
            <UInput v-model="omiseToken" placeholder="tokn_test_5no0123456789" required class="w-full" />
          </UFormField>

          <div class="rounded-lg bg-elevated p-3 text-sm">
            <div class="flex justify-between text-muted">
              <span>Subtotal</span>
              <span>{{ formatMoney(cartSubtotal) }}</span>
            </div>
            <div class="flex justify-between text-muted">
              <span>VAT 7%</span>
              <span>{{ formatMoney(cartVat) }}</span>
            </div>
            <div class="mt-1 flex justify-between font-semibold text-highlighted">
              <span>Total Due (THB)</span>
              <span>{{ formatMoney(cartTotal) }}</span>
            </div>
          </div>

          <div class="flex justify-end gap-2 pt-2">
            <UButton type="button" color="neutral" variant="outline" @click="checkoutOpen = false">
              Cancel
            </UButton>
            <UButton type="submit" color="primary" :loading="submitting">
              {{ paymentMethod === 'promptpay' ? 'Generate PromptPay QR' : 'Pay with Omise' }}
            </UButton>
          </div>
        </form>
      </template>
    </UModal>
  </div>
</template>
