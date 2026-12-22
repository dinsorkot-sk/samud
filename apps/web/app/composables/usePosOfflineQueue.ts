import { computed, onMounted, onUnmounted, ref, unref, watch, type ComputedRef, type Ref } from 'vue';

export type PosPaymentMethod = 'cash' | 'promptpay' | 'card';

export interface PosOrderLineInput {
  productId: number | null;
  description: string;
  qty: number;
  unitPrice: number;
  vatRate?: number;
}

export interface PosQueuedOrder {
  clientUid: string;
  sessionId: number;
  paymentMethod: PosPaymentMethod;
  paidAmount: number;
  subtotal: number;
  vatAmount: number;
  totalAmount: number;
  changeAmount: number;
  lines: PosOrderLineInput[];
  createdAt: string;
  lastError?: string;
}

export interface PosSyncItemResult {
  orderId?: number;
  receiptNo?: string;
}

export interface PosSyncSummary {
  synced: number;
  failed: number;
  syncedOrders: Array<{ clientUid: string; orderId?: number; receiptNo?: string }>;
}

const STORAGE_PREFIX = 'samud_pos_offline_queue:';

function generateClientUid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `pos-${crypto.randomUUID()}`;
  }
  return `pos-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function readStoredQueue(storageKey: string): PosQueuedOrder[] {
  if (typeof window === 'undefined' || !window.localStorage) return [];
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as PosQueuedOrder[]) : [];
  } catch {
    return [];
  }
}

function writeStoredQueue(storageKey: string, items: PosQueuedOrder[]): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(items));
  } catch {
    // Ignore storage quota errors
  }
}

/**
 * Offline-capable POS order queue backed by localStorage, keyed per tenant/company.
 */
export function usePosOfflineQueue(
  scopeKey: string | Ref<string> | ComputedRef<string>,
) {
  const resolvedStorageKey = computed(() => `${STORAGE_PREFIX}${unref(scopeKey) || 'default'}`);
  const queue = ref<PosQueuedOrder[]>([]);
  const isOnline = ref<boolean>(typeof navigator !== 'undefined' ? navigator.onLine : true);
  const isSyncing = ref<boolean>(false);

  const pendingCount = computed(() => queue.value.length);

  function loadQueue(): void {
    queue.value = readStoredQueue(resolvedStorageKey.value);
  }

  function persistQueue(): void {
    writeStoredQueue(resolvedStorageKey.value, queue.value);
  }

  function enqueueOrder(
    input: Omit<PosQueuedOrder, 'clientUid' | 'createdAt'> & { clientUid?: string; createdAt?: string },
  ): PosQueuedOrder {
    const item: PosQueuedOrder = {
      ...input,
      clientUid: input.clientUid || generateClientUid(),
      createdAt: input.createdAt || new Date().toISOString(),
    };
    queue.value = [...queue.value, item];
    persistQueue();
    return item;
  }

  function removeOrder(clientUid: string): void {
    queue.value = queue.value.filter((item) => item.clientUid !== clientUid);
    persistQueue();
  }

  function clearQueue(): void {
    queue.value = [];
    persistQueue();
  }

  async function syncQueue(
    syncFn: (order: PosQueuedOrder) => Promise<PosSyncItemResult | void>,
  ): Promise<PosSyncSummary> {
    if (isSyncing.value || !isOnline.value || queue.value.length === 0) {
      return { synced: 0, failed: 0, syncedOrders: [] };
    }

    isSyncing.value = true;
    let synced = 0;
    let failed = 0;
    const syncedOrders: Array<{ clientUid: string; orderId?: number; receiptNo?: string }> = [];

    try {
      const snapshot = [...queue.value];
      for (const item of snapshot) {
        if (typeof navigator !== 'undefined' && !navigator.onLine) {
          isOnline.value = false;
          break;
        }
        try {
          const result = await syncFn(item);
          queue.value = queue.value.filter((q) => q.clientUid !== item.clientUid);
          persistQueue();
          synced += 1;
          syncedOrders.push({
            clientUid: item.clientUid,
            orderId: result?.orderId,
            receiptNo: result?.receiptNo,
          });
        } catch (err: unknown) {
          failed += 1;
          const message = err instanceof Error ? err.message : 'Sync failed';
          queue.value = queue.value.map((q) =>
            q.clientUid === item.clientUid ? { ...q, lastError: message } : q,
          );
          persistQueue();
        }
      }
    } finally {
      isSyncing.value = false;
    }

    return { synced, failed, syncedOrders };
  }

  function handleOnline(): void {
    isOnline.value = true;
  }

  function handleOffline(): void {
    isOnline.value = false;
  }

  watch(resolvedStorageKey, () => {
    loadQueue();
  });

  onMounted(() => {
    isOnline.value = typeof navigator !== 'undefined' ? navigator.onLine : true;
    loadQueue();
    if (typeof window !== 'undefined') {
      window.addEventListener('online', handleOnline);
      window.addEventListener('offline', handleOffline);
    }
  });

  onUnmounted(() => {
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    }
  });

  return {
    queue,
    isOnline,
    isSyncing,
    pendingCount,
    enqueueOrder,
    removeOrder,
    clearQueue,
    syncQueue,
    reloadQueue: loadQueue,
  };
}
