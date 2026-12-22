<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui';

definePageMeta({
  layout: 'app',
  middleware: ['auth', 'admin'],
});

useSeoMeta({
  title: 'Integrations — SAMUD ERP',
});

interface WebhookEndpoint {
  id: number;
  code: string;
  model: string;
  action: string;
  user_id: number | [number, string];
  active: boolean;
}

interface WebhookReceipt {
  id: number;
  endpoint: string;
  event_id: string;
  receipt_key: string;
  create_date?: string;
}

interface ServerActionItem {
  id: number;
  key: string;
  model_name: string;
  type: string;
  name?: string;
  webhook_destination?: string;
}

interface UserOption {
  id: number;
  name: string;
  login: string;
}

interface IssuedApiKey {
  id: number;
  name: string;
  token: string;
  expiresAt: string;
  revoked?: boolean;
}

const api = useApi();
const toast = useToast();
const { formatDate } = useFormatters();

const activeTab = ref('incoming');
const tabs = [
  { label: 'Incoming Webhooks', value: 'incoming', icon: 'i-lucide-webhook' },
  { label: 'Outgoing Webhooks', value: 'outgoing', icon: 'i-lucide-send' },
  { label: 'REST API & Keys', value: 'api', icon: 'i-lucide-key-round' },
];

// ---- Incoming Webhooks state ----
const loadingIncoming = ref(false);
const incomingError = ref<string | null>(null);
const endpoints = ref<WebhookEndpoint[]>([]);
const receipts = ref<WebhookReceipt[]>([]);
const allServerActions = ref<ServerActionItem[]>([]);
const users = ref<UserOption[]>([]);

const endpointModalOpen = ref(false);
const editingEndpointId = ref<number | null>(null);
const savingEndpoint = ref(false);
const endpointFormError = ref<string | null>(null);
const endpointForm = reactive({
  code: '',
  model: '',
  action: '',
  user_id: undefined as number | undefined,
  active: true,
});

// ---- Outgoing Webhooks state ----
const loadingOutgoing = ref(false);
const outgoingActions = ref<ServerActionItem[]>([]);

// ---- REST API & Keys state ----
const apiKeyName = ref('');
const apiKeyPassword = ref('');
const apiKeyExpiryDays = ref<number | undefined>(90);
const creatingApiKey = ref(false);
const apiKeyError = ref<string | null>(null);
const newlyIssuedKey = ref<IssuedApiKey | null>(null);
const sessionIssuedKeys = ref<IssuedApiKey[]>([]);
const revokeKeyId = ref('');
const revokingKey = ref(false);

const endpointColumns: TableColumn<WebhookEndpoint>[] = [
  { id: 'code', accessorKey: 'code', header: 'Code' },
  { id: 'url', header: 'Endpoint URL' },
  { id: 'model', accessorKey: 'model', header: 'Model' },
  { id: 'action', accessorKey: 'action', header: 'Server Action' },
  { id: 'user_id', header: 'Run As User' },
  { id: 'active', accessorKey: 'active', header: 'Active' },
  { id: 'actions', header: () => null },
];

const receiptColumns: TableColumn<WebhookReceipt>[] = [
  { id: 'endpoint', accessorKey: 'endpoint', header: 'Endpoint' },
  { id: 'event_id', accessorKey: 'event_id', header: 'Event ID' },
  { id: 'create_date', accessorKey: 'create_date', header: 'Received At' },
];

const outgoingColumns: TableColumn<ServerActionItem>[] = [
  { id: 'key', accessorKey: 'key', header: 'Action Key' },
  { id: 'model_name', accessorKey: 'model_name', header: 'Model' },
  { id: 'webhook_destination', accessorKey: 'webhook_destination', header: 'Destination' },
];

const restReference = [
  { method: 'POST', path: '/api/model/:model/search_read', desc: 'Query records with domain, fields, offset, limit, order' },
  { method: 'POST', path: '/api/model/:model/read', desc: 'Read specific records by IDs' },
  { method: 'POST', path: '/api/model/:model/create', desc: 'Create a new record (supports Idempotency-Key)' },
  { method: 'POST', path: '/api/model/:model/write', desc: 'Update existing records by IDs' },
  { method: 'POST', path: '/api/model/:model/unlink', desc: 'Delete records by IDs' },
  { method: 'POST', path: '/api/model/:model/export', desc: 'Export records as JSON, CSV, or XLSX' },
  { method: 'POST', path: '/api/model/:model/import/preview', desc: 'Detect CSV/XLSX headers, sample rows & suggested field mapping' },
  { method: 'POST', path: '/api/model/:model/import', desc: 'Import CSV/XLSX/JSON rows with optional columnMap & dryRun' },
  { method: 'POST', path: '/api/webhooks/:code', desc: 'Invoke an active incoming webhook endpoint (idempotent by eventId)' },
  { method: 'POST', path: '/api/connectors/etax/invoice/:id/validate', desc: 'Validate a posted Thai invoice against RD e-Tax rules' },
  { method: 'POST', path: '/api/connectors/etax/invoice/:id/xml', desc: 'Generate ETDA TaxInvoice_CrossIndustryInvoice v2.0 XML' },
];

const restRefColumns: TableColumn<typeof restReference[number]>[] = [
  { id: 'method', accessorKey: 'method', header: 'Method' },
  { id: 'path', accessorKey: 'path', header: 'Endpoint' },
  { id: 'desc', accessorKey: 'desc', header: 'Description' },
];

function webhookUrlFor(code: string): string {
  const origin = import.meta.client ? window.location.origin : '';
  return `${origin}/api/webhooks/${code}`;
}

function userLabel(userVal: number | [number, string]): string {
  if (Array.isArray(userVal)) return userVal[1] || `#${userVal[0]}`;
  const found = users.value.find((u) => u.id === userVal);
  return found ? `${found.name} (${found.login})` : `#${userVal}`;
}

async function copyText(text: string, label: string): Promise<void> {
  if (!import.meta.client || !navigator.clipboard) return;
  try {
    await navigator.clipboard.writeText(text);
    toast.add({ title: `${label} copied`, color: 'success' });
  } catch {
    toast.add({ title: 'Copy failed', color: 'error' });
  }
}

async function loadIncomingData(): Promise<void> {
  loadingIncoming.value = true;
  incomingError.value = null;
  try {
    const [epRes, rcRes, actRes, usrRes] = await Promise.all([
      api.post<{ records: WebhookEndpoint[] }>('/model/ir.webhook.endpoint/search_read', {
        domain: [],
        fields: ['code', 'model', 'action', 'user_id', 'active'],
        order: 'id desc',
        limit: 100,
      }),
      api.post<{ records: WebhookReceipt[] }>('/model/ir.webhook.receipt/search_read', {
        domain: [],
        fields: ['endpoint', 'event_id', 'receipt_key', 'create_date'],
        order: 'id desc',
        limit: 50,
      }),
      api.post<{ records: ServerActionItem[] }>('/model/ir.actions.server/search_read', {
        domain: [],
        fields: ['key', 'model_name', 'type', 'webhook_destination'],
        order: 'key asc',
        limit: 200,
      }),
      api.post<{ records: UserOption[] }>('/model/res.users/search_read', {
        domain: [['id', '>=', 2]],
        fields: ['name', 'login'],
        order: 'id asc',
        limit: 100,
      }),
    ]);
    endpoints.value = epRes.records ?? [];
    receipts.value = rcRes.records ?? [];
    allServerActions.value = actRes.records ?? [];
    outgoingActions.value = (actRes.records ?? []).filter((a) => a.type === 'webhook');
    users.value = usrRes.records ?? [];
  } catch (err: unknown) {
    incomingError.value = err instanceof Error ? err.message : 'Unable to load webhook configuration.';
  } finally {
    loadingIncoming.value = false;
  }
}

async function loadOutgoingData(): Promise<void> {
  loadingOutgoing.value = true;
  try {
    const res = await api.post<{ records: ServerActionItem[] }>('/model/ir.actions.server/search_read', {
      domain: [['type', '=', 'webhook']],
      fields: ['key', 'model_name', 'type', 'webhook_destination'],
      order: 'key asc',
      limit: 100,
    });
    outgoingActions.value = res.records ?? [];
  } catch {
    outgoingActions.value = [];
  } finally {
    loadingOutgoing.value = false;
  }
}

function openCreateEndpoint(): void {
  editingEndpointId.value = null;
  endpointFormError.value = null;
  endpointForm.code = '';
  endpointForm.model = allServerActions.value[0]?.model_name || '';
  endpointForm.action = allServerActions.value[0]?.key || '';
  endpointForm.user_id = users.value[0]?.id;
  endpointForm.active = true;
  endpointModalOpen.value = true;
}

function openEditEndpoint(ep: WebhookEndpoint): void {
  editingEndpointId.value = ep.id;
  endpointFormError.value = null;
  endpointForm.code = ep.code;
  endpointForm.model = ep.model;
  endpointForm.action = ep.action;
  endpointForm.user_id = Array.isArray(ep.user_id) ? ep.user_id[0] : ep.user_id;
  endpointForm.active = ep.active;
  endpointModalOpen.value = true;
}

function onSelectActionKey(key: string): void {
  endpointForm.action = key;
  const match = allServerActions.value.find((a) => a.key === key);
  if (match) {
    endpointForm.model = match.model_name;
  }
}

async function handleSaveEndpoint(): Promise<void> {
  if (!endpointForm.code.trim() || !endpointForm.model.trim() || !endpointForm.action.trim() || !endpointForm.user_id) {
    endpointFormError.value = 'Code, model, server action, and integration user are required.';
    return;
  }
  savingEndpoint.value = true;
  endpointFormError.value = null;
  try {
    const values = {
      code: endpointForm.code.trim(),
      model: endpointForm.model.trim(),
      action: endpointForm.action.trim(),
      user_id: endpointForm.user_id,
      active: endpointForm.active,
    };
    if (editingEndpointId.value) {
      await api.post('/model/ir.webhook.endpoint/write', {
        ids: [editingEndpointId.value],
        values,
      });
      toast.add({ title: 'Webhook endpoint updated', color: 'success' });
    } else {
      await api.post('/model/ir.webhook.endpoint/create', { values });
      toast.add({ title: 'Webhook endpoint created', color: 'success' });
    }
    endpointModalOpen.value = false;
    await loadIncomingData();
  } catch (err: unknown) {
    endpointFormError.value = err instanceof Error ? err.message : 'Unable to save webhook endpoint.';
  } finally {
    savingEndpoint.value = false;
  }
}

async function toggleEndpointActive(ep: WebhookEndpoint, next: boolean): Promise<void> {
  try {
    await api.post('/model/ir.webhook.endpoint/write', {
      ids: [ep.id],
      values: { active: next },
    });
    ep.active = next;
    toast.add({ title: next ? 'Endpoint enabled' : 'Endpoint disabled', color: 'success' });
  } catch (err: unknown) {
    toast.add({
      title: 'Update failed',
      description: err instanceof Error ? err.message : 'Unable to toggle endpoint.',
      color: 'error',
    });
  }
}

async function deleteEndpoint(ep: WebhookEndpoint): Promise<void> {
  try {
    await api.post('/model/ir.webhook.endpoint/unlink', { ids: [ep.id] });
    toast.add({ title: `Deleted endpoint '${ep.code}'`, color: 'success' });
    await loadIncomingData();
  } catch (err: unknown) {
    toast.add({
      title: 'Delete failed',
      description: err instanceof Error ? err.message : 'Unable to delete endpoint.',
      color: 'error',
    });
  }
}

async function handleCreateApiKey(): Promise<void> {
  if (!apiKeyName.value.trim() || !apiKeyPassword.value) return;
  creatingApiKey.value = true;
  apiKeyError.value = null;
  try {
    const body: Record<string, unknown> = {
      name: apiKeyName.value.trim(),
      password: apiKeyPassword.value,
    };
    if (apiKeyExpiryDays.value && apiKeyExpiryDays.value > 0) {
      body.expiresInDays = Number(apiKeyExpiryDays.value);
    }
    const issued = await api.post<IssuedApiKey>('/auth/api-keys', body);
    newlyIssuedKey.value = issued;
    sessionIssuedKeys.value = [issued, ...sessionIssuedKeys.value];
    apiKeyName.value = '';
    apiKeyPassword.value = '';
    toast.add({ title: 'API key created', color: 'success' });
  } catch (err: unknown) {
    apiKeyError.value = err instanceof Error ? err.message : 'Unable to create API key.';
  } finally {
    creatingApiKey.value = false;
  }
}

async function handleRevokeApiKey(id: number): Promise<void> {
  if (!Number.isInteger(id) || id <= 0) return;
  revokingKey.value = true;
  try {
    await api.post(`/auth/api-keys/${id}/revoke`, {});
    sessionIssuedKeys.value = sessionIssuedKeys.value.map((k) =>
      k.id === id ? { ...k, revoked: true } : k,
    );
    if (newlyIssuedKey.value?.id === id) {
      newlyIssuedKey.value = null;
    }
    revokeKeyId.value = '';
    toast.add({ title: `API key #${id} revoked`, color: 'success' });
  } catch (err: unknown) {
    toast.add({
      title: 'Revoke failed',
      description: err instanceof Error ? err.message : 'Unable to revoke API key.',
      color: 'error',
    });
  } finally {
    revokingKey.value = false;
  }
}

onMounted(() => {
  void loadIncomingData();
});
</script>

<template>
  <div class="flex flex-col gap-6 p-6 max-w-6xl mx-auto">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h1 class="text-2xl font-semibold tracking-tight">Integrations</h1>
        <p class="text-sm text-muted">
          Manage incoming and outgoing webhooks, API keys, and REST endpoints for external systems.
        </p>
      </div>
      <UButton
        label="Refresh"
        icon="i-lucide-refresh-cw"
        color="neutral"
        variant="outline"
        size="sm"
        :loading="loadingIncoming || loadingOutgoing"
        @click="activeTab === 'outgoing' ? loadOutgoingData() : loadIncomingData()"
      />
    </div>

    <UTabs v-model="activeTab" :items="tabs" class="w-full" />

    <!-- TAB 1: INCOMING WEBHOOKS -->
    <div v-if="activeTab === 'incoming'" class="flex flex-col gap-6">
      <UAlert
        v-if="incomingError"
        color="error"
        variant="subtle"
        icon="i-lucide-alert-circle"
        :description="incomingError"
      />

      <UCard>
        <template #header>
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 class="text-base font-semibold">Incoming Webhook Endpoints</h2>
              <p class="text-xs text-muted">
                External systems POST to <code>/api/webhooks/&lt;code&gt;</code> with a Bearer API key and idempotent <code>eventId</code>.
              </p>
            </div>
            <UButton
              label="New Endpoint"
              icon="i-lucide-plus"
              color="primary"
              size="sm"
              @click="openCreateEndpoint"
            />
          </div>
        </template>

        <UEmpty
          v-if="!loadingIncoming && endpoints.length === 0"
          icon="i-lucide-webhook"
          title="No incoming webhooks configured"
          description="Create an endpoint to trigger a server action from external events."
        />

        <UTable
          v-else
          :data="endpoints"
          :columns="endpointColumns"
          :loading="loadingIncoming"
        >
          <template #code-cell="{ row }">
            <span class="font-mono text-xs font-medium">{{ row.original.code }}</span>
          </template>

          <template #url-cell="{ row }">
            <div class="flex items-center gap-1.5">
              <code class="text-xs text-muted">/api/webhooks/{{ row.original.code }}</code>
              <UButton
                icon="i-lucide-copy"
                color="neutral"
                variant="ghost"
                size="xs"
                aria-label="Copy webhook URL"
                @click="copyText(webhookUrlFor(row.original.code), 'Webhook URL')"
              />
            </div>
          </template>

          <template #user_id-cell="{ row }">
            <span class="text-xs">{{ userLabel(row.original.user_id) }}</span>
          </template>

          <template #active-cell="{ row }">
            <USwitch
              :model-value="row.original.active"
              size="sm"
              @update:model-value="(val) => toggleEndpointActive(row.original, Boolean(val))"
            />
          </template>

          <template #actions-cell="{ row }">
            <div class="flex items-center justify-end gap-1">
              <UButton
                icon="i-lucide-pencil"
                color="neutral"
                variant="ghost"
                size="xs"
                aria-label="Edit endpoint"
                @click="openEditEndpoint(row.original)"
              />
              <UButton
                icon="i-lucide-trash-2"
                color="error"
                variant="ghost"
                size="xs"
                aria-label="Delete endpoint"
                @click="deleteEndpoint(row.original)"
              />
            </div>
          </template>
        </UTable>
      </UCard>

      <UCard>
        <template #header>
          <div class="flex items-center justify-between gap-3">
            <div>
              <h2 class="text-base font-semibold">Recent Webhook Receipts</h2>
              <p class="text-xs text-muted">
                Processed idempotency receipts (<code>ir.webhook.receipt</code>). Duplicate event IDs are ignored safely.
              </p>
            </div>
            <UBadge :label="`${receipts.length}`" color="neutral" variant="subtle" size="sm" />
          </div>
        </template>

        <UEmpty
          v-if="!loadingIncoming && receipts.length === 0"
          icon="i-lucide-receipt"
          title="No webhook receipts yet"
          description="Receipts appear here once an incoming webhook endpoint is called."
        />

        <UTable
          v-else
          :data="receipts"
          :columns="receiptColumns"
          :loading="loadingIncoming"
        >
          <template #endpoint-cell="{ row }">
            <span class="font-mono text-xs">{{ row.original.endpoint }}</span>
          </template>
          <template #event_id-cell="{ row }">
            <span class="font-mono text-xs">{{ row.original.event_id }}</span>
          </template>
          <template #create_date-cell="{ row }">
            <span class="text-xs text-muted">
              {{ row.original.create_date ? formatDate(row.original.create_date) : '—' }}
            </span>
          </template>
        </UTable>
      </UCard>
    </div>

    <!-- TAB 2: OUTGOING WEBHOOKS -->
    <div v-else-if="activeTab === 'outgoing'" class="flex flex-col gap-6">
      <UAlert
        color="info"
        variant="subtle"
        icon="i-lucide-shield-check"
        title="HMAC-SHA256 Signed Outbox Delivery"
        description="Outgoing webhook actions enqueue events into nx_webhook_outbox and are delivered asynchronously with X-Samud-Signature, X-Samud-Timestamp, and Idempotency-Key headers. Destinations are configured via SAMUD_WEBHOOK_DESTINATIONS on the API server."
      />

      <UCard>
        <template #header>
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 class="text-base font-semibold">Configured Outgoing Webhook Actions</h2>
              <p class="text-xs text-muted">
                Server actions of type <code>webhook</code> registered in <code>ir.actions.server</code>.
              </p>
            </div>
            <UButton
              label="Open Studio Automation"
              icon="i-lucide-external-link"
              color="neutral"
              variant="outline"
              size="sm"
              to="/studio/views"
            />
          </div>
        </template>

        <UEmpty
          v-if="!loadingOutgoing && outgoingActions.length === 0"
          icon="i-lucide-send"
          title="No outgoing webhook actions configured"
          description="Create a server action with type 'webhook' in Studio to emit signed outbound events."
        />

        <UTable
          v-else
          :data="outgoingActions"
          :columns="outgoingColumns"
          :loading="loadingOutgoing"
        >
          <template #key-cell="{ row }">
            <span class="font-mono text-xs font-medium">{{ row.original.key }}</span>
          </template>
          <template #model_name-cell="{ row }">
            <span class="font-mono text-xs">{{ row.original.model_name }}</span>
          </template>
          <template #webhook_destination-cell="{ row }">
            <UBadge
              :label="row.original.webhook_destination || '—'"
              color="neutral"
              variant="subtle"
              size="xs"
            />
          </template>
        </UTable>
      </UCard>
    </div>

    <!-- TAB 3: REST API & KEYS -->
    <div v-else class="flex flex-col gap-6">
      <div class="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <UCard>
          <template #header>
            <h2 class="text-base font-semibold">Create Personal API Key</h2>
            <p class="text-xs text-muted">
              Issue a Bearer token for external scripts, webhooks, or CI integrations. Requires your current login password.
            </p>
          </template>

          <div class="flex flex-col gap-4">
            <UAlert
              v-if="apiKeyError"
              color="error"
              variant="subtle"
              icon="i-lucide-alert-circle"
              :description="apiKeyError"
            />

            <UAlert
              v-if="newlyIssuedKey"
              color="success"
              variant="subtle"
              icon="i-lucide-key-round"
              title="Copy your API key now — it will not be shown again"
            >
              <template #description>
                <div class="flex flex-col gap-2 mt-1">
                  <div class="flex items-center gap-2">
                    <code class="text-xs break-all bg-default/60 px-2 py-1 rounded border border-default flex-1">
                      {{ newlyIssuedKey.token }}
                    </code>
                    <UButton
                      label="Copy"
                      icon="i-lucide-copy"
                      size="xs"
                      color="primary"
                      @click="copyText(newlyIssuedKey.token, 'API Key')"
                    />
                  </div>
                  <span class="text-xs text-muted">
                    Key ID: #{{ newlyIssuedKey.id }} · Expires: {{ formatDate(newlyIssuedKey.expiresAt) }}
                  </span>
                </div>
              </template>
            </UAlert>

            <UFormField label="Key Name" required>
              <UInput v-model="apiKeyName" placeholder="e.g. Accounting Sync Bot" class="w-full" />
            </UFormField>

            <UFormField label="Your Current Password" required>
              <UInput v-model="apiKeyPassword" type="password" placeholder="Confirm password" class="w-full" />
            </UFormField>

            <UFormField label="Expiration (Days, 1–365)">
              <UInput v-model.number="apiKeyExpiryDays" type="number" min="1" max="365" class="w-full" />
            </UFormField>

            <div class="flex justify-end">
              <UButton
                label="Generate API Key"
                icon="i-lucide-key-round"
                color="primary"
                :loading="creatingApiKey"
                :disabled="!apiKeyName.trim() || !apiKeyPassword"
                @click="handleCreateApiKey"
              />
            </div>
          </div>
        </UCard>

        <UCard>
          <template #header>
            <h2 class="text-base font-semibold">Revoke API Key</h2>
            <p class="text-xs text-muted">
              Immediately invalidate an API key by its numeric Key ID.
            </p>
          </template>

          <div class="flex flex-col gap-4">
            <div class="flex items-end gap-2">
              <UFormField label="API Key ID" class="flex-1">
                <UInput v-model="revokeKeyId" type="number" min="1" placeholder="e.g. 12" class="w-full" />
              </UFormField>
              <UButton
                label="Revoke"
                color="error"
                variant="outline"
                :loading="revokingKey"
                :disabled="!revokeKeyId"
                @click="handleRevokeApiKey(Number(revokeKeyId))"
              />
            </div>

            <div v-if="sessionIssuedKeys.length > 0" class="flex flex-col gap-2 pt-2 border-t border-default">
              <span class="text-xs font-medium text-muted">Issued in this session</span>
              <div
                v-for="item in sessionIssuedKeys"
                :key="item.id"
                class="flex items-center justify-between gap-2 text-xs rounded-md border border-default px-3 py-2"
              >
                <div>
                  <span class="font-medium">#{{ item.id }} {{ item.name }}</span>
                  <span class="text-muted ml-2">Expires {{ formatDate(item.expiresAt) }}</span>
                </div>
                <UBadge v-if="item.revoked" label="Revoked" color="error" variant="subtle" size="xs" />
                <UButton
                  v-else
                  label="Revoke"
                  color="error"
                  variant="ghost"
                  size="xs"
                  :loading="revokingKey"
                  @click="handleRevokeApiKey(item.id)"
                />
              </div>
            </div>
          </div>
        </UCard>
      </div>

      <UCard>
        <template #header>
          <h2 class="text-base font-semibold">Generic REST API Reference</h2>
          <p class="text-xs text-muted">
            All requests require <code>Authorization: Bearer &lt;token&gt;</code> and enforce tenant ACLs and record rules.
          </p>
        </template>

        <UTable :data="restReference" :columns="restRefColumns">
          <template #method-cell="{ row }">
            <UBadge :label="row.original.method" color="primary" variant="subtle" size="xs" />
          </template>
          <template #path-cell="{ row }">
            <code class="text-xs">{{ row.original.path }}</code>
          </template>
        </UTable>
      </UCard>
    </div>

    <!-- CREATE / EDIT INCOMING WEBHOOK MODAL -->
    <UModal
      v-model:open="endpointModalOpen"
      :title="editingEndpointId ? 'Edit Incoming Webhook' : 'New Incoming Webhook'"
      description="Map an incoming webhook code to a server action and integration user."
    >
      <template #body>
        <div class="flex flex-col gap-4">
          <UAlert
            v-if="endpointFormError"
            color="error"
            variant="subtle"
            icon="i-lucide-alert-circle"
            :description="endpointFormError"
          />

          <UFormField label="Endpoint Code" required hint="Lowercase letters, digits, underscores (e.g. payment_notify)">
            <UInput v-model="endpointForm.code" placeholder="e.g. payment_notify" class="w-full" />
          </UFormField>

          <UFormField label="Server Action" required>
            <select
              :value="endpointForm.action"
              class="w-full rounded-md border border-default bg-default px-2.5 py-1.5 text-sm"
              @change="(e: Event) => onSelectActionKey((e.target as HTMLSelectElement).value)"
            >
              <option value="">— Select server action —</option>
              <option v-for="act in allServerActions" :key="act.key" :value="act.key">
                {{ act.key }} ({{ act.model_name }})
              </option>
            </select>
          </UFormField>

          <UFormField label="Target Model" required>
            <UInput v-model="endpointForm.model" placeholder="e.g. res.partner" class="w-full" />
          </UFormField>

          <UFormField label="Integration User" required>
            <select
              v-model.number="endpointForm.user_id"
              class="w-full rounded-md border border-default bg-default px-2.5 py-1.5 text-sm"
            >
              <option :value="undefined">— Select user —</option>
              <option v-for="u in users" :key="u.id" :value="u.id">
                {{ u.name }} ({{ u.login }})
              </option>
            </select>
          </UFormField>

          <USwitch v-model="endpointForm.active" label="Endpoint active" />
        </div>
      </template>

      <template #footer>
        <div class="flex justify-end gap-2 w-full">
          <UButton label="Cancel" color="neutral" variant="ghost" @click="endpointModalOpen = false" />
          <UButton
            :label="editingEndpointId ? 'Save Changes' : 'Create Endpoint'"
            color="primary"
            :loading="savingEndpoint"
            @click="handleSaveEndpoint"
          />
        </div>
      </template>
    </UModal>
  </div>
</template>
