<script setup lang="ts">
import { ApiError } from '~/composables/useApi';

definePageMeta({
  layout: 'app',
  middleware: ['auth', 'admin', 'company-context'],
});

useSeoMeta({
  title: 'Pack Marketplace — Studio — Nexa ERP',
});

interface PackParamSpec {
  model?: string;
  label?: string;
}

interface PackSummary {
  name: string;
  version: string;
  title: string;
  description: string;
  modules: string[];
  params?: Record<string, PackParamSpec>;
}

interface PackListResponse {
  packs: PackSummary[];
}

interface PackApplyResult {
  pack: string;
  version: string;
  created: {
    models: number;
    fields: number;
    records: number;
    menus: number;
    views: number;
  };
  updated: number;
  unchanged: number;
}

interface ExportedPack {
  name?: string;
  version?: string;
  freshFrom?: string;
  modules?: string[];
  steps?: unknown[];
  [key: string]: unknown;
}

const api = useApi();
const auth = useAuthStore();
const toast = useToast();

const packs = ref<PackSummary[]>([]);
const packsLoading = ref(false);
const packsError = ref<string | null>(null);
const applyingPackName = ref<string | null>(null);
const lastApplyResult = ref<PackApplyResult | null>(null);

const exportedPack = ref<ExportedPack | null>(null);
const exportLoading = ref(false);
const exportError = ref<string | null>(null);
const copied = ref(false);

const exportedJson = computed(() =>
  exportedPack.value ? JSON.stringify(exportedPack.value, null, 2) : '',
);

async function loadPacks(): Promise<void> {
  packsLoading.value = true;
  packsError.value = null;
  try {
    const res = await api.get<PackListResponse>('/packs');
    packs.value = res.packs ?? [];
  } catch (err: unknown) {
    packsError.value = err instanceof ApiError
      ? err.message
      : 'Unable to load built-in starter packs.';
  } finally {
    packsLoading.value = false;
  }
}

async function loadExport(): Promise<void> {
  exportLoading.value = true;
  exportError.value = null;
  try {
    exportedPack.value = await api.get<ExportedPack>('/packs/export');
  } catch (err: unknown) {
    exportError.value = err instanceof ApiError
      ? err.message
      : 'Unable to export tenant app pack.';
  } finally {
    exportLoading.value = false;
  }
}

async function loadAll(): Promise<void> {
  await Promise.all([loadPacks(), loadExport()]);
}

onMounted(() => {
  void loadAll();
});

async function copyExportJson(): Promise<void> {
  if (!exportedJson.value) return;
  try {
    await navigator.clipboard.writeText(exportedJson.value);
    copied.value = true;
    toast.add({
      title: 'Pack JSON copied',
      description: 'The exported pack definition is now on your clipboard.',
      color: 'success',
    });
    setTimeout(() => {
      copied.value = false;
    }, 2000);
  } catch {
    toast.add({
      title: 'Copy failed',
      description: 'Clipboard access was blocked by the browser. Use Download .json instead.',
      color: 'error',
    });
  }
}

function downloadExportJson(): void {
  if (!exportedJson.value) return;
  const fileName = `${exportedPack.value?.name || 'nexa-tenant-pack'}.json`;
  const blob = new Blob([exportedJson.value], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}

/**
 * Pack menus are visible to the pack's own roles only, and a Settings administrator holds none of them, so a freshly
 * installed pack looks empty. Offer (never force) to join its manager group: roles stay an explicit decision.
 */
async function offerManagerRole(pack: PackSummary): Promise<void> {
  const code = `${pack.name}.manager`;
  const uid = auth.me.value?.uid;
  if (!uid || auth.me.value?.groups.includes(code)) return;
  try {
    const found = await api.post<{ records: Array<{ id: number; name: string }> }>('/model/res.groups/search_read', {
      domain: [['code', '=', code]], fields: ['id', 'name'], limit: 1,
    });
    const group = found.records?.[0];
    if (!group) return;
    toast.add({
      title: `You don't have a role in ${pack.title || pack.name} yet`,
      description: `Its menus are shown to its roles only. Join "${group.name}" to use it now, or assign roles in Users & Invites.`,
      color: 'info',
      duration: 15000,
      actions: [{
        label: 'Add me as Manager',
        onClick: async () => {
          try {
            await api.post('/model/res.users/write', { ids: [uid], values: { group_ids: [{ op: 'link', id: group.id }] } });
            await auth.fetchMe();
            await auth.fetchMenus();
            toast.add({ title: `You are now ${group.name}`, color: 'success' });
          } catch (err: unknown) {
            toast.add({ title: 'Could not add the role', description: err instanceof ApiError ? err.message : undefined, color: 'error' });
          }
        },
      }],
    });
  } catch {
    // Optional hint only
  }
}

async function applyPack(pack: PackSummary): Promise<void> {
  applyingPackName.value = pack.name;
  try {
    const params: Record<string, number> = {};
    if (pack.params && Object.prototype.hasOwnProperty.call(pack.params, 'company')) {
      const companyId = auth.activeCompany.value;
      if (typeof companyId === 'number' && companyId > 0) {
        params.company = companyId;
      }
    }

    const result = await api.post<PackApplyResult>(
      `/packs/${encodeURIComponent(pack.name)}/apply`,
      { params },
    );
    lastApplyResult.value = result;

    // Refresh menus so any new pack menus appear in the sidebar immediately
    try {
      await auth.fetchMenus();
    } catch {
      // Non-fatal if menu refresh fails
    }

    const createdTotal =
      result.created.models
      + result.created.fields
      + result.created.records
      + result.created.menus
      + result.created.views;

    toast.add({
      title: `${pack.title || pack.name} applied`,
      description: `Created ${createdTotal}, updated ${result.updated}, unchanged ${result.unchanged}.`,
      color: 'success',
    });
    await offerManagerRole(pack);
  } catch (err: unknown) {
    toast.add({
      title: `Failed to apply ${pack.title || pack.name}`,
      description: err instanceof ApiError ? err.message : 'Unable to apply starter pack.',
      color: 'error',
    });
  } finally {
    applyingPackName.value = null;
  }
}
</script>

<template>
  <div class="space-y-6">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <h1 class="text-2xl font-semibold tracking-tight">Pack Marketplace</h1>
      <div class="flex items-center gap-2">
        <UButton
          label="Refresh"
          icon="i-lucide-refresh-cw"
          color="neutral"
          variant="ghost"
          :loading="packsLoading || exportLoading"
          @click="loadAll()"
        />
      </div>
    </div>
        <!-- Built-in Official Packs -->
        <UCard>
          <template #header>
            <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <h2 class="text-base font-semibold">Built-in Official Packs</h2>
                <p class="text-xs text-muted mt-0.5">
                  Install idempotent starter packs for Thai accounting, sales, CRM, purchasing, and inventory.
                </p>
              </div>
              <UBadge
                :label="`${packs.length} available`"
                color="neutral"
                variant="subtle"
              />
            </div>
          </template>

          <div class="space-y-4">
            <UAlert
              v-if="lastApplyResult"
              color="success"
              variant="subtle"
              icon="i-lucide-check-circle"
              :title="`Applied ${lastApplyResult.pack} v${lastApplyResult.version}`"
              :description="`Created ${lastApplyResult.created.models} models, ${lastApplyResult.created.fields} fields, ${lastApplyResult.created.records} records, ${lastApplyResult.created.menus} menus, ${lastApplyResult.created.views} views. Updated: ${lastApplyResult.updated}, Unchanged: ${lastApplyResult.unchanged}.`"
            />

            <UAlert
              v-if="packsError"
              color="error"
              variant="subtle"
              icon="i-lucide-alert-circle"
              title="Unable to load official packs"
              :description="packsError"
            >
              <template #actions>
                <UButton
                  label="Retry"
                  color="error"
                  variant="outline"
                  size="xs"
                  @click="loadPacks()"
                />
              </template>
            </UAlert>

            <div v-else-if="packsLoading && packs.length === 0" class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              <USkeleton class="h-44 w-full" />
              <USkeleton class="h-44 w-full" />
              <USkeleton class="h-44 w-full" />
            </div>

            <UEmpty
              v-else-if="packs.length === 0"
              icon="i-lucide-package"
              title="No starter packs available"
              description="Built-in starter packs shipped with the API will appear here."
            />

            <div v-else class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              <UCard
                v-for="pack in packs"
                :key="pack.name"
                class="flex flex-col justify-between"
              >
                <div class="space-y-2">
                  <div class="flex items-start justify-between gap-2">
                    <div class="min-w-0">
                      <h3 class="font-semibold text-sm truncate">{{ pack.title || pack.name }}</h3>
                      <p class="font-mono text-xs text-muted truncate">{{ pack.name }}</p>
                    </div>
                    <UBadge :label="`v${pack.version}`" color="info" variant="subtle" />
                  </div>

                  <p class="text-xs text-muted line-clamp-3">
                    {{ pack.description }}
                  </p>

                  <div v-if="pack.modules?.length" class="flex flex-wrap gap-1 pt-1">
                    <UBadge
                      v-for="mod in pack.modules"
                      :key="mod"
                      :label="mod"
                      color="neutral"
                      variant="outline"
                      size="xs"
                    />
                  </div>
                </div>

                <div class="mt-4 pt-3 border-t border-default flex justify-end">
                  <UButton
                    label="Apply Pack"
                    icon="i-lucide-download"
                    size="xs"
                    color="primary"
                    :loading="applyingPackName === pack.name"
                    :disabled="applyingPackName !== null && applyingPackName !== pack.name"
                    @click="applyPack(pack)"
                  />
                </div>
              </UCard>
            </div>
          </div>
        </UCard>

        <!-- Export Tenant App as Pack -->
        <UCard>
          <template #header>
            <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h2 class="text-base font-semibold">Export Tenant App as Pack</h2>
                <p class="text-xs text-muted mt-0.5">
                  Export your custom Studio models, fields, and views as a reusable Nexa Starter Pack JSON.
                </p>
              </div>
              <div class="flex flex-wrap items-center gap-2">
                <UButton
                  label="Re-export"
                  icon="i-lucide-refresh-cw"
                  size="xs"
                  color="neutral"
                  variant="ghost"
                  :loading="exportLoading"
                  @click="loadExport()"
                />
                <UButton
                  :label="copied ? 'Copied' : 'Copy JSON'"
                  :icon="copied ? 'i-lucide-check' : 'i-lucide-copy'"
                  size="xs"
                  color="neutral"
                  variant="outline"
                  :disabled="!exportedJson"
                  @click="copyExportJson()"
                />
                <UButton
                  label="Download .json"
                  icon="i-lucide-file-down"
                  size="xs"
                  color="primary"
                  :disabled="!exportedJson"
                  @click="downloadExportJson()"
                />
              </div>
            </div>
          </template>

          <UAlert
            v-if="exportError"
            color="error"
            variant="subtle"
            icon="i-lucide-alert-circle"
            title="Unable to export pack"
            :description="exportError"
          >
            <template #actions>
              <UButton
                label="Retry"
                color="error"
                variant="outline"
                size="xs"
                @click="loadExport()"
              />
            </template>
          </UAlert>

          <div v-else-if="exportLoading && !exportedPack" class="space-y-2">
            <USkeleton class="h-6 w-48" />
            <USkeleton class="h-64 w-full" />
          </div>

          <div v-else-if="exportedPack" class="space-y-3">
            <div class="flex flex-wrap items-center gap-2 text-xs text-muted">
              <UBadge
                v-if="exportedPack.name"
                :label="exportedPack.name"
                color="neutral"
                variant="subtle"
              />
              <UBadge
                v-if="exportedPack.version"
                :label="`v${exportedPack.version}`"
                color="info"
                variant="subtle"
              />
              <span>
                {{ Array.isArray(exportedPack.steps) ? exportedPack.steps.length : 0 }} steps
              </span>
            </div>

            <pre
              class="p-4 rounded-lg bg-elevated border border-default text-xs font-mono overflow-x-auto max-h-96 overflow-y-auto"
            ><code>{{ exportedJson }}</code></pre>
          </div>
        </UCard>
      </div>
</template>
