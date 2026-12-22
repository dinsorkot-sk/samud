<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui';

definePageMeta({
  layout: 'portal',
});

interface PortalMessageRow {
  id: number;
  date: string | null;
  subject: string | null;
  body: string;
}

interface PortalReadResponse {
  model: string;
  id: number;
  values: Record<string, unknown>;
  messages: PortalMessageRow[];
}

interface DocumentFieldRow {
  key: string;
  label: string;
  rawValue: unknown;
  displayValue: string;
  kind: 'status' | 'money' | 'date' | 'boolean' | 'text';
}

const route = useRoute();
const config = useRuntimeConfig();
const { formatMoney, formatDate, formatNumber, formatTaxId } = useFormatters();

const token = computed(() => {
  const raw = route.query.token;
  return typeof raw === 'string' ? raw.trim() : '';
});

const loading = ref(false);
const documentData = ref<PortalReadResponse | null>(null);
const errorState = ref<{
  title: string;
  description: string;
  color: 'error' | 'warning';
  canRetry: boolean;
} | null>(null);

const documentTitle = computed(() => {
  const values = documentData.value?.values;
  if (!values) return 'Shared Document';
  const candidate = values.name ?? values.x_name ?? values.reference ?? values.number;
  if (typeof candidate === 'string' && candidate.trim()) {
    return candidate.trim();
  }
  return `${formatModelName(documentData.value?.model || '')} #${documentData.value?.id ?? ''}`;
});

useSeoMeta({
  title: () =>
    documentData.value
      ? `${documentTitle.value} — SAMUD Portal`
      : 'Shared Document — SAMUD Portal',
});

const documentCurrency = computed(() => {
  const raw = documentData.value?.values?.currency ?? documentData.value?.values?.x_currency;
  return typeof raw === 'string' && raw.trim() ? raw.trim().toUpperCase() : 'THB';
});

const statusValue = computed(() => {
  const values = documentData.value?.values;
  if (!values) return null;
  const raw = values.state ?? values.status ?? values.x_state ?? values.x_status;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  return raw.trim();
});

const statusBadge = computed<{
  label: string;
  color: 'success' | 'warning' | 'error' | 'info' | 'neutral';
} | null>(() => {
  if (!statusValue.value) return null;
  const normalized = statusValue.value.toLowerCase();
  const label = humanizeKey(statusValue.value);

  if (['paid', 'posted', 'done', 'confirmed', 'approved', 'active', 'completed'].includes(normalized)) {
    return { label, color: 'success' };
  }
  if (['draft', 'open', 'pending', 'in_progress', 'sent', 'waiting'].includes(normalized)) {
    return { label, color: 'warning' };
  }
  if (['cancel', 'cancelled', 'canceled', 'rejected', 'void', 'expired', 'failed'].includes(normalized)) {
    return { label, color: 'error' };
  }
  return { label, color: 'neutral' };
});

function formatModelName(model: string): string {
  if (!model) return 'Document';
  const stripped = model.replace(/^(?:x_|account_|sale_|purchase_|stock_)/, '');
  return stripped
    .split(/[._]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function humanizeKey(key: string): string {
  return key
    .replace(/^x_/, '')
    .split(/[._]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function isMoneyField(key: string): boolean {
  const lower = key.toLowerCase();
  if (lower === 'id' || lower.endsWith('_id') || lower.includes('qty') || lower.includes('quantity')) {
    return false;
  }
  return /(?:amount|total|subtotal|price|tax|residual|balance|fee|cost|discount|paid)/.test(lower);
}

function isDateField(key: string, value: unknown): boolean {
  const lower = key.toLowerCase();
  if (lower.includes('date') || lower.endsWith('_at')) {
    return true;
  }
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}|$)/.test(value.trim());
}

function formatFieldValue(key: string, value: unknown): {
  displayValue: string;
  kind: DocumentFieldRow['kind'];
} {
  if (value === null || value === undefined || value === '') {
    return { displayValue: '—', kind: 'text' };
  }

  if (typeof value === 'boolean') {
    return { displayValue: value ? 'Yes' : 'No', kind: 'boolean' };
  }

  const lower = key.toLowerCase();
  if (['state', 'status', 'x_state', 'x_status'].includes(lower) && typeof value === 'string') {
    return { displayValue: humanizeKey(value), kind: 'status' };
  }

  if (/(?:tax_id|vat|tin)/.test(lower) && typeof value === 'string') {
    return { displayValue: formatTaxId(value), kind: 'text' };
  }

  if (isMoneyField(key) && (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))))) {
    return { displayValue: formatMoney(value, documentCurrency.value), kind: 'money' };
  }

  if (isDateField(key, value) && (typeof value === 'string' || value instanceof Date)) {
    return { displayValue: formatDate(value), kind: 'date' };
  }

  if (typeof value === 'number') {
    return { displayValue: formatNumber(value), kind: 'text' };
  }

  if (typeof value === 'string') {
    return { displayValue: value, kind: 'text' };
  }

  return { displayValue: JSON.stringify(value), kind: 'text' };
}

const fieldRows = computed<DocumentFieldRow[]>(() => {
  const values = documentData.value?.values;
  if (!values) return [];
  return Object.entries(values).map(([key, rawValue]) => {
    const { displayValue, kind } = formatFieldValue(key, rawValue);
    return {
      key,
      label: humanizeKey(key),
      rawValue,
      displayValue,
      kind,
    };
  });
});

const fieldColumns: TableColumn<DocumentFieldRow>[] = [
  { accessorKey: 'label', header: 'Field' },
  { accessorKey: 'displayValue', header: 'Value' },
];

const messageColumns: TableColumn<PortalMessageRow>[] = [
  { accessorKey: 'date', header: 'Date' },
  { accessorKey: 'subject', header: 'Subject' },
  { accessorKey: 'body', header: 'Message' },
];

const financialSummary = computed(() => {
  const values = documentData.value?.values;
  if (!values) return [];

  const summaryKeys: Array<{ key: string; label: string; emphasis?: boolean }> = [
    { key: 'amount_untaxed', label: 'Untaxed Amount' },
    { key: 'amount_tax', label: 'Tax' },
    { key: 'amount_total', label: 'Total', emphasis: true },
    { key: 'amount_residual', label: 'Amount Due' },
  ];

  return summaryKeys
    .filter(({ key }) => values[key] !== undefined && values[key] !== null && values[key] !== '')
    .map(({ key, label, emphasis }) => ({
      key,
      label,
      emphasis: Boolean(emphasis),
      formatted: formatMoney(values[key] as number | string, documentCurrency.value),
    }));
});

function printDocument(): void {
  if (import.meta.client) {
    window.print();
  }
}

async function fetchPortalDocument(): Promise<void> {
  const currentToken = token.value;
  documentData.value = null;

  if (!currentToken) {
    errorState.value = {
      title: 'Missing portal token',
      description: 'This portal link does not include an access token. Please use the full link provided by the sender.',
      color: 'warning',
      canRetry: false,
    };
    return;
  }

  loading.value = true;
  errorState.value = null;

  try {
    const baseURL = String(config.public.apiBase || '/api');
    const response = await $fetch<PortalReadResponse>('/portal/read', {
      baseURL,
      method: 'POST',
      headers: {
        Authorization: `Bearer ${currentToken}`,
      },
    });
    documentData.value = response;
  } catch (err: unknown) {
    const fetchError = err as {
      status?: number;
      statusCode?: number;
      data?: { message?: string };
      message?: string;
    };
    const status = fetchError.status ?? fetchError.statusCode ?? 500;

    if (status === 401 || status === 404) {
      errorState.value = {
        title: 'Portal link unavailable or expired',
        description:
          'This shared document link is invalid, has expired, or has been revoked. Please contact the sender to request a new link.',
        color: 'error',
        canRetry: false,
      };
    } else {
      errorState.value = {
        title: 'Unable to load shared document',
        description:
          fetchError.data?.message ||
          fetchError.message ||
          'An unexpected error occurred while loading the document. Please try again.',
        color: 'error',
        canRetry: true,
      };
    }
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  void fetchPortalDocument();
});

watch(token, (next, prev) => {
  if (import.meta.client && next !== prev) {
    void fetchPortalDocument();
  }
});
</script>

<template>
  <div class="space-y-6" aria-live="polite">
    <UAlert
      v-if="errorState"
      :color="errorState.color"
      variant="subtle"
      icon="i-lucide-alert-circle"
      :title="errorState.title"
      :description="errorState.description"
      class="print:hidden"
    >
      <template v-if="errorState.canRetry" #actions>
        <UButton
          label="Try Again"
          icon="i-lucide-refresh-cw"
          color="neutral"
          variant="outline"
          size="xs"
          :loading="loading"
          @click="fetchPortalDocument"
        />
      </template>
    </UAlert>

    <UCard v-else-if="loading && !documentData">
      <div class="py-10 flex flex-col items-center justify-center gap-3 text-center">
        <UIcon name="i-lucide-loader-circle" class="size-6 animate-spin text-muted" />
        <p class="text-sm text-muted">Loading shared document...</p>
      </div>
    </UCard>

    <template v-else-if="documentData">
      <UCard>
        <template #header>
          <div class="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4">
            <div class="space-y-1">
              <div class="flex flex-wrap items-center gap-2.5">
                <h1 class="text-xl font-semibold tracking-tight">
                  {{ documentTitle }}
                </h1>
                <UBadge
                  v-if="statusBadge"
                  :label="statusBadge.label"
                  :color="statusBadge.color"
                  variant="subtle"
                />
              </div>
              <p class="text-sm text-muted">
                {{ formatModelName(documentData.model) }}
                <span aria-hidden="true">·</span>
                <span class="font-mono">#{{ documentData.id }}</span>
              </p>
            </div>

            <div class="flex items-center gap-2 print:hidden">
              <UButton
                label="Print"
                icon="i-lucide-printer"
                color="neutral"
                variant="outline"
                size="sm"
                @click="printDocument"
              />
            </div>
          </div>
        </template>

        <div class="space-y-6">
          <div v-if="fieldRows.length > 0">
            <div class="hidden md:block">
              <UTable :data="fieldRows" :columns="fieldColumns" :loading="loading">
                <template #label-cell="{ row }">
                  <span class="font-medium text-sm">{{ row.original.label }}</span>
                </template>
                <template #displayValue-cell="{ row }">
                  <UBadge
                    v-if="row.original.kind === 'status' && statusBadge"
                    :label="statusBadge.label"
                    :color="statusBadge.color"
                    variant="subtle"
                  />
                  <span
                    v-else
                    :class="[
                      'text-sm',
                      row.original.kind === 'money' ? 'font-mono tabular-nums font-medium' : '',
                      row.original.displayValue === '—' ? 'text-muted' : '',
                    ]"
                  >
                    {{ row.original.displayValue }}
                  </span>
                </template>
              </UTable>
            </div>

            <div class="md:hidden space-y-3">
              <UCard
                v-for="row in fieldRows"
                :key="row.key"
                variant="subtle"
              >
                <div class="flex items-start justify-between gap-3">
                  <span class="text-xs font-medium uppercase tracking-wide text-muted">
                    {{ row.label }}
                  </span>
                  <UBadge
                    v-if="row.kind === 'status' && statusBadge"
                    :label="statusBadge.label"
                    :color="statusBadge.color"
                    variant="subtle"
                    size="sm"
                  />
                  <span
                    v-else
                    :class="[
                      'text-sm text-right break-words',
                      row.kind === 'money' ? 'font-mono tabular-nums font-medium' : '',
                      row.displayValue === '—' ? 'text-muted' : '',
                    ]"
                  >
                    {{ row.displayValue }}
                  </span>
                </div>
              </UCard>
            </div>
          </div>

          <UEmpty
            v-else
            icon="i-lucide-file-text"
            title="No document fields shared"
            description="This portal link does not expose any fields for this record."
          />

          <div
            v-if="financialSummary.length > 0"
            class="border-t border-default pt-4 flex flex-col items-end gap-1.5"
          >
            <div
              v-for="item in financialSummary"
              :key="item.key"
              class="w-full sm:w-72 flex items-center justify-between gap-4 text-sm"
            >
              <span :class="item.emphasis ? 'font-semibold' : 'text-muted'">
                {{ item.label }}
              </span>
              <span
                :class="[
                  'font-mono tabular-nums',
                  item.emphasis ? 'font-semibold text-base' : '',
                ]"
              >
                {{ item.formatted }}
              </span>
            </div>
          </div>
        </div>
      </UCard>

      <UCard v-if="documentData.messages.length > 0">
        <template #header>
          <div class="flex items-center justify-between gap-2">
            <h2 class="text-base font-semibold">Messages</h2>
            <UBadge
              :label="String(documentData.messages.length)"
              color="neutral"
              variant="subtle"
              size="sm"
            />
          </div>
        </template>

        <div class="hidden md:block">
          <UTable :data="documentData.messages" :columns="messageColumns">
            <template #date-cell="{ row }">
              <span class="text-sm text-muted whitespace-nowrap">
                {{ formatDate(row.original.date) }}
              </span>
            </template>
            <template #subject-cell="{ row }">
              <span class="text-sm font-medium">
                {{ row.original.subject || 'Update' }}
              </span>
            </template>
            <template #body-cell="{ row }">
              <!-- eslint-disable-next-line vue/no-v-html -->
              <div class="text-sm prose prose-sm dark:prose-invert max-w-none" v-html="row.original.body" />
            </template>
          </UTable>
        </div>

        <div class="md:hidden space-y-3">
          <UCard
            v-for="msg in documentData.messages"
            :key="msg.id"
            variant="subtle"
          >
            <div class="space-y-2">
              <div class="flex items-center justify-between gap-2">
                <span class="text-sm font-medium">
                  {{ msg.subject || 'Update' }}
                </span>
                <span class="text-xs text-muted whitespace-nowrap">
                  {{ formatDate(msg.date) }}
                </span>
              </div>
              <!-- eslint-disable-next-line vue/no-v-html -->
              <div class="text-sm prose prose-sm dark:prose-invert max-w-none" v-html="msg.body" />
            </div>
          </UCard>
        </div>
      </UCard>
    </template>
  </div>
</template>
