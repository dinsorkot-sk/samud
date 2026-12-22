<script setup lang="ts">
import { ApiError } from '~/composables/useApi';
import {
  usePosOfflineQueue,
  type PosOrderLineInput,
  type PosPaymentMethod,
  type PosQueuedOrder,
} from '~/composables/usePosOfflineQueue';

definePageMeta({
  layout: 'app',
  middleware: ['auth', 'company-context'],
});

useSeoMeta({
  title: 'Point of Sale (POS) — SAMUD ERP',
});

interface PosConfigRecord {
  id: number;
  x_code: string;
  x_name: string;
  x_receipt_prefix?: string;
  x_journal_code?: string;
}

interface PosSessionRecord {
  id: number;
  x_name: string;
  x_config_id?: number | [number, string];
  x_opened_at?: string;
  x_state: string;
  x_opening_cash?: number;
}

interface PosProductRecord {
  id: number;
  x_name: string;
  x_sku?: string | null;
  x_effective_price?: number | null;
  x_list_price?: number | null;
}

interface CartItem {
  productId: number;
  name: string;
  sku?: string | null;
  unitPrice: number;
  qty: number;
}

interface ReceiptPreview {
  receiptNo: string;
  date: string;
  paymentMethod: PosPaymentMethod;
  subtotal: number;
  vatAmount: number;
  totalAmount: number;
  paidAmount: number;
  changeAmount: number;
  lines: PosOrderLineInput[];
  offlineQueued: boolean;
  clientUid?: string;
}

const api = useApi();
const toast = useToast();
const { tenant } = useTenantResolver();
const { activeCompany } = useAuthStore();
const { formatMoney } = useFormatters();

const scopeKey = computed(() => `${tenant.value || 'default'}:${activeCompany.value ?? 'none'}`);
const productsCacheKey = computed(() => `samud_pos_products:${scopeKey.value}`);
const sessionCacheKey = computed(() => `samud_pos_session:${scopeKey.value}`);

const {
  queue,
  isOnline,
  isSyncing,
  pendingCount,
  enqueueOrder,
  syncQueue,
} = usePosOfflineQueue(scopeKey);

const loading = ref(true);
const openingSession = ref(false);
const closingSession = ref(false);
const checkingOut = ref(false);
const packNotInstalled = ref(false);
const permissionDenied = ref(false);
const errorMessage = ref<string | null>(null);
const lastSyncMessage = ref<string | null>(null);

const registers = ref<PosConfigRecord[]>([]);
const selectedConfigId = ref<number | null>(null);
const activeSession = ref<PosSessionRecord | null>(null);
const products = ref<PosProductRecord[]>([]);
const searchQuery = ref('');

const cart = ref<CartItem[]>([]);
const paymentMethod = ref<PosPaymentMethod>('cash');
const paidAmountInput = ref<number>(0);
const paidTouched = ref(false);

const receiptModalOpen = ref(false);
const lastReceipt = ref<ReceiptPreview | null>(null);
const closeSessionModalOpen = ref(false);
const closingCashInput = ref<number>(0);

const round2 = (n: number): number => Math.round((Number(n) || 0) * 100) / 100;

function productPrice(p: PosProductRecord): number {
  const eff = Number(p.x_effective_price ?? 0);
  if (eff > 0) return round2(eff);
  return round2(Number(p.x_list_price ?? 0));
}

const filteredProducts = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  if (!q) return products.value;
  return products.value.filter((p) => {
    const name = String(p.x_name || '').toLowerCase();
    const sku = String(p.x_sku || '').toLowerCase();
    return name.includes(q) || sku.includes(q);
  });
});

const subtotal = computed(() =>
  round2(cart.value.reduce((sum, item) => sum + round2(item.qty * item.unitPrice), 0)),
);
const vatAmount = computed(() => round2(subtotal.value * 0.07));
const grandTotal = computed(() => round2(subtotal.value + vatAmount.value));
const changeAmount = computed(() => Math.max(0, round2((Number(paidAmountInput.value) || 0) - grandTotal.value)));

const canCheckout = computed(() =>
  Boolean(activeSession.value)
  && cart.value.length > 0
  && grandTotal.value > 0
  && round2(Number(paidAmountInput.value) || 0) >= grandTotal.value
  && !checkingOut.value,
);

watch(grandTotal, (nextTotal) => {
  if (!paidTouched.value || paymentMethod.value !== 'cash') {
    paidAmountInput.value = nextTotal;
  }
});

watch(paymentMethod, (method) => {
  if (method !== 'cash') {
    paidAmountInput.value = grandTotal.value;
    paidTouched.value = false;
  }
});

function readCachedJson<T>(key: string, fallback: T): T {
  if (typeof window === 'undefined' || !window.localStorage) return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeCachedJson(key: string, value: unknown): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore quota errors
  }
}

function isLikelyNetworkError(err: unknown): boolean {
  if (typeof navigator !== 'undefined' && !navigator.onLine) return true;
  if (err instanceof ApiError) {
    // 4xx are server validation/auth errors, not connectivity failures
    return err.status === 0 || err.status === 502 || err.status === 503 || err.status === 504;
  }
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return msg.includes('fetch') || msg.includes('network') || msg.includes('offline') || msg.includes('failed to fetch');
}

async function loadInitialData(): Promise<void> {
  loading.value = true;
  errorMessage.value = null;
  packNotInstalled.value = false;
  permissionDenied.value = false;

  // Hydrate from cache first so offline reloads still work
  const cachedProducts = readCachedJson<PosProductRecord[]>(productsCacheKey.value, []);
  if (cachedProducts.length > 0) {
    products.value = cachedProducts;
  }
  const cachedSession = readCachedJson<PosSessionRecord | null>(sessionCacheKey.value, null);
  if (cachedSession) {
    activeSession.value = cachedSession;
  }

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    loading.value = false;
    return;
  }

  try {
    const [configsRes, sessionsRes, productsRes] = await Promise.all([
      api.post<{ records?: PosConfigRecord[] }>('/model/x_pos_config/search_read', {
        domain: [['x_active', '=', true]],
        fields: ['id', 'x_code', 'x_name', 'x_receipt_prefix', 'x_journal_code'],
        order: 'id asc',
      }),
      api.post<{ records?: PosSessionRecord[] }>('/model/x_pos_session/search_read', {
        domain: [['x_state', '=', 'opened']],
        fields: ['id', 'x_name', 'x_config_id', 'x_opened_at', 'x_state', 'x_opening_cash'],
        limit: 1,
        order: 'id desc',
      }),
      api.post<{ records?: PosProductRecord[] }>('/model/x_product/search_read', {
        domain: [],
        fields: ['id', 'x_name', 'x_sku', 'x_effective_price', 'x_list_price'],
        limit: 200,
        order: 'x_name asc',
      }),
    ]);

    registers.value = configsRes.records ?? [];
    if (registers.value.length > 0 && !selectedConfigId.value) {
      selectedConfigId.value = registers.value[0]!.id;
    }

    activeSession.value = sessionsRes.records?.[0] ?? null;
    writeCachedJson(sessionCacheKey.value, activeSession.value);

    products.value = productsRes.records ?? [];
    writeCachedJson(productsCacheKey.value, products.value);
  } catch (err: unknown) {
    if (err instanceof ApiError) {
      if (err.status === 403) {
        permissionDenied.value = true;
      } else if (err.status === 404 || /unknown model|not found/i.test(err.message)) {
        packNotInstalled.value = true;
      } else if (!isLikelyNetworkError(err)) {
        errorMessage.value = err.message;
      }
    } else if (!isLikelyNetworkError(err)) {
      errorMessage.value = err instanceof Error ? err.message : 'Failed to load POS workspace';
    }
  } finally {
    loading.value = false;
  }
}

async function handleOpenSession(): Promise<void> {
  if (!selectedConfigId.value) {
    errorMessage.value = 'No active POS register found. Please configure a register first.';
    return;
  }
  openingSession.value = true;
  errorMessage.value = null;

  try {
    const createRes = await api.post<{ ids?: number[] }>('/model/x_pos_session/create', {
      values: {
        x_config_id: selectedConfigId.value,
        x_opening_cash: 0,
        ...(activeCompany.value ? { x_company_id: activeCompany.value } : {}),
      },
    });
    const sessionId = createRes.ids?.[0];
    if (!sessionId) throw new Error('Failed to create POS session');

    await api.post('/model/x_pos_session/button', {
      ids: [sessionId],
      action: 'th_pos.session_open',
    });

    const readRes = await api.post<{ records?: PosSessionRecord[] }>('/model/x_pos_session/search_read', {
      domain: [['id', '=', sessionId]],
      fields: ['id', 'x_name', 'x_config_id', 'x_opened_at', 'x_state', 'x_opening_cash'],
      limit: 1,
    });
    activeSession.value = readRes.records?.[0] ?? null;
    writeCachedJson(sessionCacheKey.value, activeSession.value);

    toast.add({
      title: 'POS Session Opened',
      description: activeSession.value?.x_name || 'Session is ready for checkout.',
      color: 'success',
    });
  } catch (err: unknown) {
    errorMessage.value = err instanceof Error ? err.message : 'Failed to open POS session';
  } finally {
    openingSession.value = false;
  }
}

async function handleCloseSession(): Promise<void> {
  if (!activeSession.value) return;
  if (pendingCount.value > 0) {
    errorMessage.value = 'Please sync all pending offline orders before closing the session.';
    closeSessionModalOpen.value = false;
    return;
  }
  closingSession.value = true;
  errorMessage.value = null;

  try {
    const sessionId = activeSession.value.id;
    await api.post('/model/x_pos_session/write', {
      ids: [sessionId],
      values: { x_closing_cash: round2(closingCashInput.value) },
    });
    await api.post('/model/x_pos_session/button', {
      ids: [sessionId],
      action: 'th_pos.session_close',
    });
    activeSession.value = null;
    writeCachedJson(sessionCacheKey.value, null);
    closeSessionModalOpen.value = false;
    cart.value = [];

    toast.add({
      title: 'POS Session Closed',
      description: 'Session totals have been aggregated.',
      color: 'success',
    });
  } catch (err: unknown) {
    errorMessage.value = err instanceof Error ? err.message : 'Failed to close POS session';
  } finally {
    closingSession.value = false;
  }
}

function addToCart(product: PosProductRecord): void {
  const existing = cart.value.find((item) => item.productId === product.id);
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

function updateCartQty(productId: number, delta: number): void {
  const idx = cart.value.findIndex((item) => item.productId === productId);
  if (idx === -1) return;
  const nextQty = cart.value[idx]!.qty + delta;
  if (nextQty <= 0) {
    cart.value.splice(idx, 1);
  } else {
    cart.value[idx]!.qty = nextQty;
  }
}

function removeFromCart(productId: number): void {
  cart.value = cart.value.filter((item) => item.productId !== productId);
}

function clearCart(): void {
  cart.value = [];
  paidAmountInput.value = 0;
  paidTouched.value = false;
}

async function submitOrderToApi(payload: {
  clientUid: string;
  sessionId: number;
  paymentMethod: PosPaymentMethod;
  paidAmount: number;
  lines: PosOrderLineInput[];
}): Promise<{
  orderId: number;
  receiptNo: string;
  date: string;
  subtotal: number;
  vatAmount: number;
  totalAmount: number;
  paidAmount: number;
  changeAmount: number;
}> {
  // Idempotency check: if an order with this clientUid was already created/posted, reuse it
  const existingRes = await api.post<{
    records?: Array<{
      id: number;
      x_name: string;
      x_date: string;
      x_state: string;
      x_subtotal: number;
      x_vat_amount: number;
      x_total_amount: number;
      x_paid_amount: number;
      x_change_amount: number;
    }>;
  }>('/model/x_pos_order/search_read', {
    domain: [['x_client_uid', '=', payload.clientUid]],
    fields: ['id', 'x_name', 'x_date', 'x_state', 'x_subtotal', 'x_vat_amount', 'x_total_amount', 'x_paid_amount', 'x_change_amount'],
    limit: 1,
  });

  let orderId = existingRes.records?.[0]?.id;
  const existingState = existingRes.records?.[0]?.x_state;

  if (!orderId) {
    const orderRes = await api.post<{ ids?: number[] }>('/model/x_pos_order/create', {
      values: {
        x_session_id: payload.sessionId,
        x_payment_method: payload.paymentMethod,
        x_paid_amount: round2(payload.paidAmount),
        x_client_uid: payload.clientUid,
        ...(activeCompany.value ? { x_company_id: activeCompany.value } : {}),
      },
    });
    orderId = orderRes.ids?.[0];
    if (!orderId) throw new Error('Failed to create POS order');

    for (const line of payload.lines) {
      await api.post('/model/x_pos_order_line/create', {
        values: {
          x_order_id: orderId,
          ...(line.productId ? { x_product_id: line.productId } : {}),
          x_description: line.description,
          x_qty: line.qty,
          x_unit_price: round2(line.unitPrice),
          x_vat_rate: line.vatRate ?? 7,
          ...(activeCompany.value ? { x_company_id: activeCompany.value } : {}),
        },
      });
    }
  }

  if (existingState !== 'posted') {
    await api.post('/model/x_pos_order/button', {
      ids: [orderId],
      action: 'th_pos.order_pay_post',
    });
  }

  const readRes = await api.post<{
    records?: Array<{
      id: number;
      x_name: string;
      x_date: string;
      x_subtotal: number;
      x_vat_amount: number;
      x_total_amount: number;
      x_paid_amount: number;
      x_change_amount: number;
    }>;
  }>('/model/x_pos_order/search_read', {
    domain: [['id', '=', orderId]],
    fields: ['id', 'x_name', 'x_date', 'x_subtotal', 'x_vat_amount', 'x_total_amount', 'x_paid_amount', 'x_change_amount'],
    limit: 1,
  });

  const posted = readRes.records?.[0];
  return {
    orderId,
    receiptNo: posted?.x_name || `ABB/#${orderId}`,
    date: posted?.x_date || new Date().toISOString().slice(0, 10),
    subtotal: Number(posted?.x_subtotal ?? 0),
    vatAmount: Number(posted?.x_vat_amount ?? 0),
    totalAmount: Number(posted?.x_total_amount ?? 0),
    paidAmount: Number(posted?.x_paid_amount ?? payload.paidAmount),
    changeAmount: Number(posted?.x_change_amount ?? 0),
  };
}

async function handleCheckout(): Promise<void> {
  if (!activeSession.value || cart.value.length === 0) return;

  const paid = round2(Number(paidAmountInput.value) || 0);
  if (paid < grandTotal.value) {
    errorMessage.value = `Paid amount (${formatMoney(paid, 'THB')}) is less than grand total (${formatMoney(grandTotal.value, 'THB')}).`;
    return;
  }

  checkingOut.value = true;
  errorMessage.value = null;

  const lines: PosOrderLineInput[] = cart.value.map((item) => ({
    productId: item.productId,
    description: item.name,
    qty: item.qty,
    unitPrice: item.unitPrice,
    vatRate: 7,
  }));

  const currentSubtotal = subtotal.value;
  const currentVat = vatAmount.value;
  const currentTotal = grandTotal.value;
  const currentChange = changeAmount.value;
  const sessionId = activeSession.value.id;
  const method = paymentMethod.value;

  const queueLocally = () => {
    const queued = enqueueOrder({
      sessionId,
      paymentMethod: method,
      paidAmount: paid,
      subtotal: currentSubtotal,
      vatAmount: currentVat,
      totalAmount: currentTotal,
      changeAmount: currentChange,
      lines,
    });
    lastReceipt.value = {
      receiptNo: `OFFLINE-${queued.clientUid.slice(-6).toUpperCase()}`,
      date: new Date().toISOString().slice(0, 10),
      paymentMethod: method,
      subtotal: currentSubtotal,
      vatAmount: currentVat,
      totalAmount: currentTotal,
      paidAmount: paid,
      changeAmount: currentChange,
      lines,
      offlineQueued: true,
      clientUid: queued.clientUid,
    };
    clearCart();
    receiptModalOpen.value = true;
    toast.add({
      title: 'Order Queued Offline',
      description: 'Saved locally and will auto-sync to ERP when connection returns.',
      color: 'warning',
    });
  };

  if (!isOnline.value || (typeof navigator !== 'undefined' && !navigator.onLine)) {
    queueLocally();
    checkingOut.value = false;
    return;
  }

  const clientUid = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? `pos-${crypto.randomUUID()}`
    : `pos-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

  try {
    const posted = await submitOrderToApi({
      clientUid,
      sessionId,
      paymentMethod: method,
      paidAmount: paid,
      lines,
    });
    lastReceipt.value = {
      receiptNo: posted.receiptNo,
      date: posted.date,
      paymentMethod: method,
      subtotal: posted.subtotal,
      vatAmount: posted.vatAmount,
      totalAmount: posted.totalAmount,
      paidAmount: posted.paidAmount,
      changeAmount: posted.changeAmount,
      lines,
      offlineQueued: false,
      clientUid,
    };
    clearCart();
    receiptModalOpen.value = true;
    toast.add({
      title: 'ABB Receipt Issued',
      description: `${posted.receiptNo} posted to accounting.`,
      color: 'success',
    });
  } catch (err: unknown) {
    if (isLikelyNetworkError(err)) {
      queueLocally();
    } else {
      errorMessage.value = err instanceof Error ? err.message : 'Checkout failed';
    }
  } finally {
    checkingOut.value = false;
  }
}

async function handleSyncNow(): Promise<void> {
  if (!isOnline.value || pendingCount.value === 0 || isSyncing.value) return;
  errorMessage.value = null;

  const summary = await syncQueue(async (order: PosQueuedOrder) => {
    const posted = await submitOrderToApi({
      clientUid: order.clientUid,
      sessionId: order.sessionId,
      paymentMethod: order.paymentMethod,
      paidAmount: order.paidAmount,
      lines: order.lines,
    });
    return { orderId: posted.orderId, receiptNo: posted.receiptNo };
  });

  if (summary.synced > 0) {
    lastSyncMessage.value = `Synced ${summary.synced} offline order${summary.synced === 1 ? '' : 's'} to ERP.`;
    toast.add({
      title: 'Offline Orders Synced',
      description: lastSyncMessage.value,
      color: 'success',
    });
  }
  if (summary.failed > 0) {
    errorMessage.value = `${summary.failed} queued order(s) could not be synced yet. Please retry when ready.`;
  }
}

function printReceipt(): void {
  if (typeof window !== 'undefined') {
    window.print();
  }
}

watch(isOnline, async (online) => {
  if (online && pendingCount.value > 0) {
    await handleSyncNow();
  }
});

watch(activeCompany, async () => {
  await loadInitialData();
});

onMounted(async () => {
  await loadInitialData();
  if (isOnline.value && pendingCount.value > 0) {
    await handleSyncNow();
  }
});
</script>

<template>
  <div class="space-y-6 p-4 sm:p-6">
    <!-- Top Header & Connectivity Bar -->
    <div class="flex flex-wrap items-center justify-between gap-4 border-b border-default pb-4">
      <div>
        <h1 class="text-2xl font-semibold text-highlighted">
          Point of Sale (POS)
        </h1>
        <p class="text-sm text-muted">
          Thai Abbreviated Tax Invoice (ใบกำกับภาษีอย่างย่อ / ABB) &amp; Offline Checkout
        </p>
      </div>

      <div class="flex flex-wrap items-center gap-3">
        <!-- Online / Offline Status Badge -->
        <UBadge
          data-testid="pos-connection-status"
          :color="isOnline ? 'success' : 'warning'"
          variant="subtle"
          size="lg"
        >
          <span class="inline-flex items-center gap-1.5">
            <UIcon :name="isOnline ? 'i-lucide-wifi' : 'i-lucide-wifi-off'" class="size-4" />
            <span>{{ isOnline ? 'Online' : 'Offline Mode' }}</span>
          </span>
        </UBadge>

        <!-- Pending Offline Queue Count -->
        <UBadge
          data-testid="pos-pending-count"
          :color="pendingCount > 0 ? 'warning' : 'neutral'"
          variant="soft"
          size="lg"
        >
          Pending Offline Orders: {{ pendingCount }}
        </UBadge>

        <!-- Sync Now Button -->
        <UButton
          data-testid="pos-sync-now-btn"
          icon="i-lucide-refresh-cw"
          color="primary"
          variant="soft"
          :loading="isSyncing"
          :disabled="!isOnline || pendingCount === 0 || isSyncing"
          @click="handleSyncNow"
        >
          Sync Now
        </UButton>

        <!-- Active Session Chip + Close Session -->
        <template v-if="activeSession">
          <UBadge color="info" variant="outline" size="lg" data-testid="pos-active-session">
            Session: {{ activeSession.x_name }}
          </UBadge>
          <UButton
            data-testid="pos-close-session-btn"
            icon="i-lucide-lock"
            color="neutral"
            variant="outline"
            :disabled="!isOnline || pendingCount > 0"
            @click="closeSessionModalOpen = true"
          >
            Close Session
          </UButton>
        </template>
      </div>
    </div>

    <!-- Offline Mode Notice -->
    <UAlert
      v-if="!isOnline"
      color="warning"
      variant="soft"
      icon="i-lucide-wifi-off"
      title="Working Offline"
      description="You can continue adding cached products and checking out. Orders are saved locally and will automatically sync when internet connection is restored."
    />

    <!-- Sync Success Banner -->
    <UAlert
      v-if="lastSyncMessage && pendingCount === 0"
      data-testid="pos-sync-success-alert"
      color="success"
      variant="soft"
      icon="i-lucide-check-circle"
      :title="lastSyncMessage"
      :close="true"
      @update:open="lastSyncMessage = null"
    />

    <!-- Error Banner -->
    <UAlert
      v-if="errorMessage"
      color="error"
      variant="soft"
      icon="i-lucide-alert-circle"
      title="POS Action Failed"
      :description="errorMessage"
      :close="true"
      @update:open="errorMessage = null"
    />

    <!-- Loading / Empty / Error States -->
    <div v-if="loading" class="grid grid-cols-1 gap-6 lg:grid-cols-3">
      <USkeleton class="h-80 lg:col-span-2" />
      <USkeleton class="h-80" />
    </div>

    <UAlert
      v-else-if="permissionDenied"
      color="error"
      variant="soft"
      icon="i-lucide-shield-alert"
      title="Access Denied"
      description="Your account does not have POS user permissions. Ask an administrator to assign POS / User or POS / Manager."
    />

    <UAlert
      v-else-if="packNotInstalled"
      color="warning"
      variant="soft"
      icon="i-lucide-package-x"
      title="POS Starter Pack Not Installed"
      description="Install the Thailand Point of Sale (th_pos) starter pack from Packs before opening the POS register."
    />

    <!-- Open Session Prompt when no session is open -->
    <UCard v-else-if="!activeSession" class="mx-auto max-w-lg">
      <template #header>
        <div class="flex items-center gap-2">
          <UIcon name="i-lucide-store" class="size-5 text-primary" />
          <h2 class="text-lg font-semibold text-highlighted">
            Open a POS Session
          </h2>
        </div>
      </template>

      <div class="space-y-4">
        <p class="text-sm text-muted">
          Select a register and open a session to start issuing ABB receipts.
        </p>

        <div v-if="registers.length > 0" class="space-y-2">
          <label for="pos-register-select" class="block text-sm font-medium text-default">
            Register
          </label>
          <select
            id="pos-register-select"
            v-model="selectedConfigId"
            class="w-full rounded-md border border-default bg-default px-3 py-2 text-sm text-default focus:outline-none focus:ring-2 focus:ring-primary"
          >
            <option v-for="reg in registers" :key="reg.id" :value="reg.id">
              {{ reg.x_code }} — {{ reg.x_name }}
            </option>
          </select>
        </div>

        <UButton
          data-testid="pos-open-session-btn"
          color="primary"
          size="lg"
          block
          icon="i-lucide-play"
          :loading="openingSession"
          :disabled="!isOnline || !selectedConfigId"
          @click="handleOpenSession"
        >
          Open Session
        </UButton>
      </div>
    </UCard>

    <!-- Main POS Workspace: Product Catalog + Cart -->
    <div v-else class="grid grid-cols-1 gap-6 lg:grid-cols-3">
      <!-- Left: Product Search & Catalog -->
      <div class="space-y-4 lg:col-span-2">
        <div class="flex items-center gap-3">
          <UInput
            v-model="searchQuery"
            data-testid="pos-product-search"
            icon="i-lucide-search"
            placeholder="Search products by name or SKU..."
            aria-label="Search products"
            class="flex-1"
          />
          <UButton
            v-if="searchQuery"
            color="neutral"
            variant="ghost"
            icon="i-lucide-x"
            aria-label="Clear product search"
            @click="searchQuery = ''"
          />
        </div>

        <div
          v-if="filteredProducts.length === 0"
          class="rounded-lg border border-dashed border-default p-8 text-center text-sm text-muted"
        >
          No products found. Add products in the Product Catalog or adjust your search.
        </div>

        <div v-else class="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
          <button
            v-for="prod in filteredProducts"
            :key="prod.id"
            type="button"
            data-testid="pos-product-card"
            :data-product-id="prod.id"
            class="flex flex-col justify-between rounded-lg border border-default bg-default p-4 text-left transition hover:border-primary focus:outline-none focus:ring-2 focus:ring-primary"
            @click="addToCart(prod)"
          >
            <div>
              <div class="font-medium text-highlighted">
                {{ prod.x_name }}
              </div>
              <div v-if="prod.x_sku" class="mt-0.5 text-xs text-muted">
                SKU: {{ prod.x_sku }}
              </div>
            </div>
            <div class="mt-4 flex items-center justify-between">
              <span class="text-base font-semibold text-primary">
                {{ formatMoney(productPrice(prod), 'THB') }}
              </span>
              <span class="text-xs text-muted">+ Add</span>
            </div>
          </button>
        </div>

        <!-- Pending Offline Orders List (when queued) -->
        <UCard v-if="queue.length > 0" data-testid="pos-offline-queue-panel">
          <template #header>
            <div class="flex items-center justify-between">
              <h2 class="text-sm font-semibold text-highlighted">
                Queued Offline Orders ({{ queue.length }})
              </h2>
              <UBadge color="warning" variant="subtle">
                Waiting for sync
              </UBadge>
            </div>
          </template>
          <ul class="divide-y divide-default text-sm">
            <li
              v-for="item in queue"
              :key="item.clientUid"
              class="flex flex-wrap items-center justify-between gap-2 py-2"
            >
              <div>
                <div class="font-medium text-default">
                  {{ item.clientUid }}
                </div>
                <div class="text-xs text-muted">
                  {{ item.lines.length }} item(s) · {{ item.paymentMethod.toUpperCase() }}
                  <span v-if="item.lastError" class="text-error"> · {{ item.lastError }}</span>
                </div>
              </div>
              <div class="font-semibold text-highlighted">
                {{ formatMoney(item.totalAmount, 'THB') }}
              </div>
            </li>
          </ul>
        </UCard>
      </div>

      <!-- Right: Cart & Checkout Panel -->
      <UCard class="h-fit">
        <template #header>
          <div class="flex items-center justify-between">
            <h2 class="text-lg font-semibold text-highlighted">
              Current Order
            </h2>
            <UButton
              v-if="cart.length > 0"
              size="xs"
              color="neutral"
              variant="ghost"
              @click="clearCart"
            >
              Clear
            </UButton>
          </div>
        </template>

        <div class="space-y-4">
          <!-- Cart Items -->
          <div
            v-if="cart.length === 0"
            class="rounded-md border border-dashed border-default py-8 text-center text-sm text-muted"
          >
            Tap a product to add it to the cart.
          </div>

          <ul v-else class="divide-y divide-default">
            <li
              v-for="item in cart"
              :key="item.productId"
              data-testid="pos-cart-item"
              class="flex items-center justify-between gap-2 py-2.5"
            >
              <div class="min-w-0 flex-1">
                <div class="truncate text-sm font-medium text-highlighted">
                  {{ item.name }}
                </div>
                <div class="text-xs text-muted">
                  {{ formatMoney(item.unitPrice, 'THB') }} each
                </div>
              </div>

              <div class="flex items-center gap-1">
                <UButton
                  size="xs"
                  color="neutral"
                  variant="soft"
                  icon="i-lucide-minus"
                  :aria-label="`Decrease quantity for ${item.name}`"
                  @click="updateCartQty(item.productId, -1)"
                />
                <span class="w-7 text-center text-sm font-medium">{{ item.qty }}</span>
                <UButton
                  size="xs"
                  color="neutral"
                  variant="soft"
                  icon="i-lucide-plus"
                  :aria-label="`Increase quantity for ${item.name}`"
                  @click="updateCartQty(item.productId, 1)"
                />
                <UButton
                  size="xs"
                  color="error"
                  variant="ghost"
                  icon="i-lucide-trash-2"
                  :aria-label="`Remove ${item.name}`"
                  @click="removeFromCart(item.productId)"
                />
              </div>

              <div class="w-20 text-right text-sm font-semibold text-highlighted">
                {{ formatMoney(round2(item.qty * item.unitPrice), 'THB') }}
              </div>
            </li>
          </ul>

          <!-- Totals Breakdown -->
          <div class="space-y-1.5 border-t border-default pt-3 text-sm">
            <div class="flex justify-between text-muted">
              <span>Subtotal (Excl. VAT)</span>
              <span data-testid="pos-subtotal">{{ formatMoney(subtotal, 'THB') }}</span>
            </div>
            <div class="flex justify-between text-muted">
              <span>VAT 7%</span>
              <span data-testid="pos-vat">{{ formatMoney(vatAmount, 'THB') }}</span>
            </div>
            <div class="flex justify-between border-t border-default pt-2 text-base font-bold text-highlighted">
              <span>Grand Total</span>
              <span data-testid="pos-grand-total">{{ formatMoney(grandTotal, 'THB') }}</span>
            </div>
          </div>

          <!-- Payment Method -->
          <div class="space-y-2">
            <span class="block text-sm font-medium text-default">Payment Method</span>
            <div class="grid grid-cols-3 gap-2">
              <UButton
                data-testid="pos-pay-method-cash"
                size="sm"
                :color="paymentMethod === 'cash' ? 'primary' : 'neutral'"
                :variant="paymentMethod === 'cash' ? 'solid' : 'outline'"
                block
                @click="paymentMethod = 'cash'"
              >
                Cash
              </UButton>
              <UButton
                data-testid="pos-pay-method-promptpay"
                size="sm"
                :color="paymentMethod === 'promptpay' ? 'primary' : 'neutral'"
                :variant="paymentMethod === 'promptpay' ? 'solid' : 'outline'"
                block
                @click="paymentMethod = 'promptpay'"
              >
                PromptPay
              </UButton>
              <UButton
                data-testid="pos-pay-method-card"
                size="sm"
                :color="paymentMethod === 'card' ? 'primary' : 'neutral'"
                :variant="paymentMethod === 'card' ? 'solid' : 'outline'"
                block
                @click="paymentMethod = 'card'"
              >
                Card
              </UButton>
            </div>
          </div>

          <!-- Paid Amount & Change -->
          <div class="space-y-2">
            <label for="pos-paid-amount" class="block text-sm font-medium text-default">
              Paid Amount (THB)
            </label>
            <UInput
              id="pos-paid-amount"
              v-model.number="paidAmountInput"
              data-testid="pos-paid-amount"
              type="number"
              min="0"
              step="0.01"
              @input="paidTouched = true"
            />
            <div class="flex items-center justify-between text-sm">
              <span class="text-muted">Change</span>
              <span data-testid="pos-change-amount" class="font-semibold text-success">
                {{ formatMoney(changeAmount, 'THB') }}
              </span>
            </div>
          </div>

          <!-- Checkout CTA -->
          <UButton
            data-testid="pos-checkout-btn"
            color="primary"
            size="lg"
            block
            icon="i-lucide-receipt"
            :loading="checkingOut"
            :disabled="!canCheckout"
            @click="handleCheckout"
          >
            {{ isOnline ? 'Checkout / Issue ABB Receipt' : 'Queue Offline Receipt' }}
          </UButton>
        </div>
      </UCard>
    </div>

    <!-- ABB Receipt Preview Modal -->
    <UModal v-model:open="receiptModalOpen" title="ABB Tax Invoice Receipt">
      <template #body>
        <div v-if="lastReceipt" data-testid="pos-receipt-modal" class="space-y-4 text-sm">
          <UAlert
            v-if="lastReceipt.offlineQueued"
            data-testid="pos-offline-queued-notice"
            color="warning"
            variant="soft"
            icon="i-lucide-cloud-off"
            title="Queued Offline"
            :description="`Saved locally (${lastReceipt.clientUid}). Official ABB receipt number will be assigned automatically when connection returns.`"
          />

          <div class="rounded-md border border-default p-4 space-y-3">
            <div class="text-center">
              <div class="text-base font-bold text-highlighted">
                ใบกำกับภาษีอย่างย่อ / ABB Tax Invoice
              </div>
              <div class="text-xs text-muted">
                Receipt No.: <strong data-testid="pos-receipt-no">{{ lastReceipt.receiptNo }}</strong> · Date: {{ lastReceipt.date }}
              </div>
            </div>

            <ul class="divide-y divide-default border-y border-default py-2">
              <li
                v-for="(line, idx) in lastReceipt.lines"
                :key="idx"
                class="flex justify-between py-1"
              >
                <span>{{ line.description }} × {{ line.qty }}</span>
                <span>{{ formatMoney(round2(line.qty * line.unitPrice), 'THB') }}</span>
              </li>
            </ul>

            <div class="space-y-1">
              <div class="flex justify-between text-muted">
                <span>Subtotal</span>
                <span>{{ formatMoney(lastReceipt.subtotal, 'THB') }}</span>
              </div>
              <div class="flex justify-between text-muted">
                <span>VAT 7%</span>
                <span>{{ formatMoney(lastReceipt.vatAmount, 'THB') }}</span>
              </div>
              <div class="flex justify-between font-bold text-highlighted">
                <span>Grand Total</span>
                <span>{{ formatMoney(lastReceipt.totalAmount, 'THB') }}</span>
              </div>
              <div class="flex justify-between text-muted">
                <span>Paid ({{ lastReceipt.paymentMethod.toUpperCase() }})</span>
                <span>{{ formatMoney(lastReceipt.paidAmount, 'THB') }}</span>
              </div>
              <div class="flex justify-between text-muted">
                <span>Change</span>
                <span>{{ formatMoney(lastReceipt.changeAmount, 'THB') }}</span>
              </div>
            </div>

            <div class="pt-2 text-center text-xs font-semibold text-highlighted">
              VAT INCLUDED / ราคารวมภาษีมูลค่าเพิ่มแล้ว
            </div>
          </div>
        </div>
      </template>
      <template #footer>
        <div class="flex justify-end gap-2">
          <UButton color="neutral" variant="outline" icon="i-lucide-printer" @click="printReceipt">
            Print
          </UButton>
          <UButton color="primary" data-testid="pos-receipt-close-btn" @click="receiptModalOpen = false">
            Done
          </UButton>
        </div>
      </template>
    </UModal>

    <!-- Close Session Confirmation Modal -->
    <UModal v-model:open="closeSessionModalOpen" title="Close POS Session">
      <template #body>
        <div class="space-y-4 text-sm">
          <p class="text-muted">
            Enter counted closing cash to close session <strong>{{ activeSession?.x_name }}</strong> and aggregate all posted orders.
          </p>
          <div class="space-y-1.5">
            <label for="pos-closing-cash" class="block text-sm font-medium text-default">
              Closing Cash (THB)
            </label>
            <UInput
              id="pos-closing-cash"
              v-model.number="closingCashInput"
              type="number"
              min="0"
              step="0.01"
            />
          </div>
        </div>
      </template>
      <template #footer>
        <div class="flex justify-end gap-2">
          <UButton color="neutral" variant="outline" @click="closeSessionModalOpen = false">
            Cancel
          </UButton>
          <UButton
            color="primary"
            :loading="closingSession"
            @click="handleCloseSession"
          >
            Confirm Close Session
          </UButton>
        </div>
      </template>
    </UModal>
  </div>
</template>
