<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui';
import type { FieldMeta } from '~/components/record/FieldInput.vue';

definePageMeta({
  layout: 'app',
  middleware: ['auth', 'company-context'],
});

interface ViewNode {
  tag: string;
  attrs?: Record<string, unknown>;
  children?: ViewNode[];
}

interface ActionResponse {
  xmlId: string;
  type: string;
  name: string;
  model?: string;
  domain?: unknown[];
  context?: Record<string, unknown>;
}

interface SavedFilterItem {
  id: number;
  name: string;
  model: string;
  domain: unknown[];
  context: Record<string, unknown>;
  sort: string | null;
  user_id: number | null;
  is_default: boolean;
}

interface ImportErrorItem {
  row?: number;
  field?: string;
  message: string;
}

interface ImportResult {
  ok: boolean;
  dryRun: boolean;
  ids: number[];
  created: number;
  updated: number;
  errors: ImportErrorItem[];
}

const route = useRoute();
const api = useApi();
const auth = useAuthStore();
const toast = useToast();
const { formatMoney, formatDate, formatNumber } = useFormatters();
const { t } = useI18n();
const { canViewPaymentDetails, salesScope } = useStaffRole();

const actionXmlId = computed(() => String(route.params.actionXmlId || ''));

const loading = ref(true);
const recordsLoading = ref(false);
const errorMessage = ref<string | null>(null);
const permissionDenied = ref(false);

const actionMeta = ref<ActionResponse | null>(null);
const modelName = computed(() => actionMeta.value?.model || '');
const listFields = ref<string[]>([]);
const fieldsMeta = ref<Record<string, FieldMeta>>({});
const records = ref<Array<Record<string, unknown>>>([]);
const totalCount = ref(0);
const m2oLabels = ref<Record<string, Record<number, string>>>({});

// Archive: only a model that opted in has a flag field (fields_get marks it), so the toggle is not shown for the others
const archiveField = computed(() => archiveFieldOf(fieldsMeta.value));
const showArchived = ref(false);
const rowIsArchived = (row: Record<string, unknown>): boolean => isArchivedRow(row, archiveField.value);

// The page number set together with the toggle is one change for the watcher below: one reload, from the first page
function setShowArchived(next: boolean): void {
  page.value = 1;
  showArchived.value = next;
}

// Search, filter, pagination
type ViewMode = 'list' | 'kanban' | 'pivot' | 'graph';

const activeView = ref<ViewMode>('list');
const viewOptions: Array<{ value: ViewMode; label: string; icon: string }> = [
  { value: 'list', label: 'List', icon: 'i-lucide-list' },
  { value: 'kanban', label: 'Kanban', icon: 'i-lucide-kanban' },
  { value: 'pivot', label: 'Pivot', icon: 'i-lucide-table-2' },
  { value: 'graph', label: 'Graph', icon: 'i-lucide-bar-chart-3' },
];

const searchQuery = ref('');
const debouncedSearch = ref('');
const savedFilters = ref<SavedFilterItem[]>([]);
const selectedFilterId = ref<number | 'all'>('all');
const page = ref(1);
const pageSize = 20;

// Save Filter Modal
const saveFilterOpen = ref(false);
const savingFilter = ref(false);
const newFilterName = ref('');
const newFilterShared = ref(false);
const newFilterDefault = ref(false);
const saveFilterError = ref<string | null>(null);

// Import XLSX / CSV Modal
const importModalOpen = ref(false);
const importFile = ref<File | null>(null);
const importLoading = ref(false);
const importResult = ref<ImportResult | null>(null);
const importError = ref<string | null>(null);

// Export state
const exporting = ref(false);

useSeoMeta({
  title: () => `${actionMeta.value?.name || actionXmlId.value} — Nexa ERP`,
});

let searchTimer: ReturnType<typeof setTimeout> | null = null;
watch(searchQuery, (val) => {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    debouncedSearch.value = val.trim();
    page.value = 1;
  }, 300);
});

onBeforeUnmount(() => {
  if (searchTimer) clearTimeout(searchTimer);
});

function extractListFields(node: ViewNode | undefined, out: string[] = []): string[] {
  if (!node) return out;
  if (node.tag === 'field' && typeof node.attrs?.name === 'string') {
    if (!out.includes(node.attrs.name)) {
      out.push(node.attrs.name);
    }
  }
  for (const child of node.children ?? []) {
    extractListFields(child, out);
  }
  return out;
}

const filterOptions = computed(() => [
  { label: t('staff.allRecords'), value: 'all' as const },
  ...savedFilters.value.map((f) => ({
    label: f.name,
    value: f.id,
  })),
]);

const activeFilter = computed(() =>
  typeof selectedFilterId.value === 'number'
    ? savedFilters.value.find((f) => f.id === selectedFilterId.value) ?? null
    : null,
);

const searchTargetFields = computed(() => {
  const candidates = listFields.value.filter((f) => {
    const t = fieldsMeta.value[f]?.type;
    return t === 'char' || t === 'text';
  });
  return candidates.slice(0, 3);
});

function buildDomain(): unknown[] {
  const terms: unknown[] = [];
  if (Array.isArray(actionMeta.value?.domain)) {
    terms.push(...actionMeta.value.domain);
  }
  if (activeFilter.value && Array.isArray(activeFilter.value.domain)) {
    terms.push(...activeFilter.value.domain);
  }
  if (debouncedSearch.value && searchTargetFields.value.length > 0) {
    const fields = searchTargetFields.value;
    for (let i = 0; i < fields.length - 1; i++) {
      terms.push('|');
    }
    for (const f of fields) {
      terms.push([f, 'ilike', debouncedSearch.value]);
    }
  }
  return terms;
}

const activeDomain = computed(() => buildDomain());

async function resolveMany2OneLabels(rows: Array<Record<string, unknown>>): Promise<void> {
  const byComodel = new Map<string, Set<number>>();
  for (const field of listFields.value) {
    const meta = fieldsMeta.value[field];
    if (meta?.type !== 'many2one') continue;
    const comodel = meta.comodel || meta.relation;
    if (!comodel) continue;
    for (const row of rows) {
      const val = row[field];
      if (typeof val === 'number' && val > 0) {
        if (!byComodel.has(comodel)) byComodel.set(comodel, new Set());
        byComodel.get(comodel)!.add(val);
      }
    }
  }

  const nextLabels: Record<string, Record<number, string>> = { ...m2oLabels.value };
  await Promise.all(
    [...byComodel.entries()].map(async ([comodel, idSet]) => {
      const existing = nextLabels[comodel] ?? {};
      const missing = [...idSet].filter((id) => !(id in existing));
      if (missing.length === 0) return;
      try {
        const res = await api.post<{ records: Array<{ id: number; display_name?: string }> }>(
          `/model/${comodel}/read`,
          { ids: missing, fields: ['display_name'] },
        );
        const updated = { ...existing };
        for (const r of res.records) {
          updated[r.id] = String(r.display_name ?? `#${r.id}`);
        }
        nextLabels[comodel] = updated;
      } catch {
        // Ignore relational display errors
      }
    }),
  );
  m2oLabels.value = nextLabels;
}

async function fetchRecords(): Promise<void> {
  if (!modelName.value) return;
  recordsLoading.value = true;
  errorMessage.value = null;
  try {
    const domain = buildDomain();
    const offset = (page.value - 1) * pageSize;
    const readFields = readFieldsWithFlag(listFields.value.length > 0 ? listFields.value : ['display_name'], archiveField.value);
    const order = activeFilter.value?.sort || 'id desc';
    const [searchRes, countRes] = await Promise.all([
      api.post<{ records: Array<Record<string, unknown>> }>(
        `/model/${modelName.value}/search_read`,
        listReadBody({ domain, fields: readFields, offset, limit: pageSize, order }, archiveField.value, showArchived.value),
      ),
      api.post<{ count: number }>(
        `/model/${modelName.value}/search_count`,
        listCountBody(domain, archiveField.value, showArchived.value),
      ),
    ]);
    records.value = searchRes.records;
    totalCount.value = countRes.count;
    await resolveMany2OneLabels(searchRes.records);
  } catch (err: unknown) {
    if (isPermissionDeniedError(err)) {
      permissionDenied.value = true;
      errorMessage.value = null;
    } else {
      errorMessage.value = err instanceof Error ? err.message : 'Unable to load records.';
    }
  } finally {
    recordsLoading.value = false;
  }
}

async function initializeWorkspace(): Promise<void> {
  if (!actionXmlId.value) return;
  loading.value = true;
  errorMessage.value = null;
  permissionDenied.value = false;
  try {
    const action = await api.get<ActionResponse>(`/ui/action/${actionXmlId.value}`);
    actionMeta.value = action;
    if (action.context?.nx_page === 'reconciliation') {
      await navigateTo('/app/reconciliation', { replace: true });
      return;
    }
    if (!action.model) {
      errorMessage.value = `Action '${action.name}' does not target a model.`;
      return;
    }

    const [viewRes, fieldsRes, filtersRes] = await Promise.all([
      api.get<{ arch: ViewNode; fields: Record<string, FieldMeta> }>(`/ui/view/${action.model}/list`),
      api.post<{ fields: Record<string, FieldMeta> }>(`/model/${action.model}/fields_get`, {}),
      api.post<{ filters: SavedFilterItem[] }>(`/model/${action.model}/filters/list`, {}),
    ]);

    const mergedFields: Record<string, FieldMeta> = { ...fieldsRes.fields, ...viewRes.fields };
    fieldsMeta.value = mergedFields;
    const extracted = extractListFields(viewRes.arch);
    listFields.value = extracted.filter((f) => Boolean(mergedFields[f]));
    savedFilters.value = filtersRes.filters ?? [];

    const defaultFilter = savedFilters.value.find((f) => f.is_default);
    selectedFilterId.value = defaultFilter ? defaultFilter.id : 'all';

    await fetchRecords();
  } catch (err: unknown) {
    if (isPermissionDeniedError(err)) {
      permissionDenied.value = true;
      errorMessage.value = null;
    } else {
      errorMessage.value = err instanceof Error ? err.message : 'Failed to initialize workspace.';
    }
  } finally {
    loading.value = false;
  }
}

watch(actionXmlId, () => {
  page.value = 1;
  showArchived.value = false;
  searchQuery.value = '';
  debouncedSearch.value = '';
  void initializeWorkspace();
}, { immediate: true });

watch([page, debouncedSearch, selectedFilterId, showArchived], () => {
  if (!loading.value && modelName.value) {
    void fetchRecords();
  }
});

const tableColumns = computed<TableColumn<Record<string, unknown>>[]>(() => {
  const cols: TableColumn<Record<string, unknown>>[] = listFields.value.map((field) => ({
    id: field,
    accessorKey: field,
    header: fieldsMeta.value[field]?.string || field,
  }));
  cols.push({ id: 'open', header: () => null });
  return cols;
});

function selectionLabel(field: string, value: unknown): string {
  const key = String(value ?? '');
  if ((field === 'x_payment_state' || field === 'x_payment_status') && ['not_paid', 'in_payment', 'partial', 'paid', 'reversed'].includes(key)) {
    return t(`staff.paymentState.${key}` as Parameters<typeof t>[0]);
  }
  const found = fieldsMeta.value[field]?.selection?.find(([k]) => k === key);
  return found ? found[1] : key || '-';
}

const isSalesModel = computed(() =>
  modelName.value === 'x_sale_order' || modelName.value === 'x_sale_invoice',
);

const scopeBadgeLabel = computed(() => {
  if (!isSalesModel.value) return null;
  if (salesScope.value === 'own') return t('staff.scopeOwnSales');
  if (salesScope.value === 'team') return t('staff.scopeTeamSales');
  if (salesScope.value === 'all') return t('staff.scopeAllSales');
  return null;
});

function stateBadgeColor(value: unknown): 'neutral' | 'primary' | 'success' | 'warning' | 'error' | 'info' {
  const val = String(value ?? '').toLowerCase();
  if (['done', 'posted', 'paid', 'sale', 'confirmed', 'approved', 'active'].includes(val)) return 'success';
  if (['cancel', 'cancelled', 'rejected', 'error', 'overdue', 'failed'].includes(val)) return 'error';
  if (['sent', 'pending', 'waiting', 'in_progress', 'today'].includes(val)) return 'warning';
  if (['draft', 'new', 'planned'].includes(val)) return 'neutral';
  return 'info';
}

function formatCellValue(row: Record<string, unknown>, field: string): string {
  const meta = fieldsMeta.value[field];
  const val = row[field];
  if (val === null || val === undefined || val === '') return '-';
  if (!meta) return String(val);

  switch (meta.type) {
    case 'monetary':
      return formatMoney(val as number | string);
    case 'float':
    case 'integer':
      return formatNumber(val as number | string);
    case 'date':
    case 'datetime':
      return formatDate(val as string);
    case 'many2one': {
      const comodel = meta.comodel || meta.relation || '';
      const id = typeof val === 'number' ? val : Number(val);
      return m2oLabels.value[comodel]?.[id] ?? `#${id}`;
    }
    case 'selection':
      return selectionLabel(field, val);
    case 'boolean':
      return val ? 'Yes' : 'No';
    default:
      return String(val);
  }
}

async function handleSaveFilter(): Promise<void> {
  if (!modelName.value || !newFilterName.value.trim()) return;
  savingFilter.value = true;
  saveFilterError.value = null;
  try {
    const res = await api.post<{ id: number }>(`/model/${modelName.value}/filters/create`, {
      name: newFilterName.value.trim(),
      domain: buildDomain(),
      shared: auth.isAdmin.value ? newFilterShared.value : false,
      isDefault: newFilterDefault.value,
    });
    const filtersRes = await api.post<{ filters: SavedFilterItem[] }>(
      `/model/${modelName.value}/filters/list`,
      {},
    );
    savedFilters.value = filtersRes.filters ?? [];
    selectedFilterId.value = res.id;
    newFilterName.value = '';
    newFilterShared.value = false;
    newFilterDefault.value = false;
    saveFilterOpen.value = false;
    toast.add({ title: 'Filter saved', color: 'success' });
  } catch (err: unknown) {
    saveFilterError.value = err instanceof Error ? err.message : 'Unable to save filter.';
  } finally {
    savingFilter.value = false;
  }
}

async function handleExport(): Promise<void> {
  if (!modelName.value || listFields.value.length === 0) return;
  exporting.value = true;
  try {
    const res = await api.post<{ csv: string }>(`/model/${modelName.value}/export`, {
      fields: listFields.value,
      domain: buildDomain(),
      format: 'csv',
    });
    const blob = new Blob([res.csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${modelName.value.replace(/\./g, '_')}_export.csv`;
    link.click();
    URL.revokeObjectURL(url);
    toast.add({ title: 'Export downloaded', color: 'success' });
  } catch (err: unknown) {
    toast.add({
      title: 'Export failed',
      description: err instanceof Error ? err.message : 'Unable to export records.',
      color: 'error',
    });
  } finally {
    exporting.value = false;
  }
}

function onImportFileChange(event: Event): void {
  const input = event.target as HTMLInputElement;
  importFile.value = input.files?.[0] ?? null;
  importResult.value = null;
  importError.value = null;
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const base64 = result.includes(',') ? result.split(',')[1] || '' : result;
      resolve(base64);
    };
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });
}

async function runImport(dryRun: boolean): Promise<void> {
  if (!modelName.value || !importFile.value) return;
  importLoading.value = true;
  importError.value = null;
  try {
    const file = importFile.value;
    const isCsv = file.name.toLowerCase().endsWith('.csv');
    const payload = isCsv
      ? { csv: await file.text(), dryRun }
      : { xlsx: await readFileAsBase64(file), dryRun };

    const res = await api.post<ImportResult>(`/model/${modelName.value}/import`, payload);
    importResult.value = res;
    if (!dryRun && res.ok) {
      toast.add({
        title: 'Import completed',
        description: `Created ${res.created}, updated ${res.updated}.`,
        color: 'success',
      });
      importModalOpen.value = false;
      importFile.value = null;
      await fetchRecords();
    }
  } catch (err: unknown) {
    importError.value = err instanceof Error ? err.message : 'Import failed.';
  } finally {
    importLoading.value = false;
  }
}

// An empty list is only "nothing created yet" when nothing narrows it: the archived toggle counts as a filter
const narrowed = computed(() => Boolean(debouncedSearch.value) || selectedFilterId.value !== 'all' || showArchived.value);

function clearFilters(): void {
  showArchived.value = false;
  searchQuery.value = '';
  debouncedSearch.value = '';
  selectedFilterId.value = 'all';
  page.value = 1;
}

const showingRange = computed(() => {
  if (totalCount.value === 0) return 'Showing 0 of 0';
  const start = (page.value - 1) * pageSize + 1;
  const end = Math.min(page.value * pageSize, totalCount.value);
  return `Showing ${start}–${end} of ${totalCount.value}`;
});
</script>

<template>
  <div class="flex flex-col gap-4 p-6">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="flex flex-wrap items-center gap-3">
        <h1 class="text-2xl font-semibold tracking-tight">
          {{ actionMeta?.name || actionXmlId }}
        </h1>
        <UBadge
          v-if="!loading && !permissionDenied"
          :label="`${totalCount}`"
          color="neutral"
          variant="subtle"
          size="sm"
        />
        <UBadge
          v-if="!loading && !permissionDenied && scopeBadgeLabel"
          :label="scopeBadgeLabel"
          color="info"
          variant="subtle"
          size="xs"
        />
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <UButton
          :label="t('staff.import')"
          icon="i-lucide-upload"
          color="neutral"
          variant="outline"
          size="sm"
          :disabled="!modelName || permissionDenied"
          @click="importModalOpen = true"
        />
        <UButton
          :label="t('staff.export')"
          icon="i-lucide-download"
          color="neutral"
          variant="outline"
          size="sm"
          :loading="exporting"
          :disabled="!modelName || totalCount === 0 || permissionDenied"
          @click="handleExport"
        />
        <UButton
          :label="t('staff.newRecord')"
          icon="i-lucide-plus"
          color="primary"
          size="sm"
          :to="`/app/${actionXmlId}/new`"
          :disabled="!modelName || permissionDenied"
        />
      </div>
    </div>

    <UAlert
      v-if="!loading && !permissionDenied && modelName === 'x_sale_invoice' && !canViewPaymentDetails"
      color="info"
      variant="subtle"
      icon="i-lucide-info"
      :description="t('staff.paymentStatusOnlyNotice')"
    />

    <UDashboardToolbar>
      <template #left>
        <div class="flex flex-wrap items-center gap-2 w-full sm:w-auto">
          <UInput
            v-model="searchQuery"
            icon="i-lucide-search"
            :placeholder="t('staff.searchPlaceholder')"
            size="sm"
            class="w-full sm:w-64"
          />
          <USelectMenu
            v-model="selectedFilterId"
            :items="filterOptions"
            value-key="value"
            label-key="label"
            size="sm"
            class="w-full sm:w-48"
          />
          <USwitch
            v-if="canToggleArchived(archiveField, activeView)"
            :model-value="showArchived"
            :label="t('archive.showArchived')"
            size="sm"
            @update:model-value="setShowArchived"
          />
        </div>
      </template>

      <template #right>
        <div class="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label="View switcher"
            class="flex items-center gap-0.5 rounded-md border border-default p-0.5"
          >
            <UButton
              v-for="view in viewOptions"
              :key="view.value"
              :label="view.label"
              :icon="view.icon"
              size="xs"
              :color="activeView === view.value ? 'primary' : 'neutral'"
              :variant="activeView === view.value ? 'solid' : 'ghost'"
              :aria-pressed="activeView === view.value"
              @click="activeView = view.value"
            />
          </div>
          <UButton
            :label="t('staff.saveFilter')"
            icon="i-lucide-bookmark-plus"
            color="neutral"
            variant="ghost"
            size="sm"
            :disabled="!modelName || permissionDenied"
            @click="saveFilterOpen = true"
          />
        </div>
      </template>
    </UDashboardToolbar>

    <UEmpty
      v-if="permissionDenied"
      icon="i-lucide-shield-alert"
      :title="t('staff.permissionDeniedTitle')"
      :description="t('staff.permissionDeniedDesc')"
    >
      <template #actions>
        <UButton
          :label="t('staff.backToWorkspace')"
          icon="i-lucide-arrow-left"
          color="primary"
          to="/app"
        />
      </template>
    </UEmpty>

    <UAlert
      v-else-if="errorMessage"
      color="error"
      variant="subtle"
      icon="i-lucide-alert-circle"
      :title="t('staff.loadErrorTitle')"
      :description="errorMessage"
    >
      <template #actions>
        <UButton
          :label="t('staff.retry')"
          color="error"
          variant="outline"
          size="xs"
          :loading="loading || recordsLoading"
          @click="initializeWorkspace"
        />
      </template>
    </UAlert>

    <ViewsKanbanView
      v-else-if="activeView === 'kanban' && modelName"
      :model-name="modelName"
      :action-xml-id="actionXmlId"
      :fields-meta="fieldsMeta"
      :list-fields="listFields"
      :records="records"
      :m2o-labels="m2oLabels"
      :loading="loading || recordsLoading"
      @updated="fetchRecords"
    />

    <ViewsPivotView
      v-else-if="activeView === 'pivot' && modelName"
      :model-name="modelName"
      :fields-meta="fieldsMeta"
      :domain="activeDomain"
    />

    <ViewsGraphView
      v-else-if="activeView === 'graph' && modelName"
      :model-name="modelName"
      :fields-meta="fieldsMeta"
      :domain="activeDomain"
    />

    <UEmpty
      v-else-if="!loading && !recordsLoading && records.length === 0"
      icon="i-lucide-inbox"
      :title="t('staff.emptyTitle')"
      :description="
        narrowed
          ? t('staff.emptyFilteredDesc')
          : t('staff.emptyDefaultDesc')
      "
    >
      <template #actions>
        <UButton
          v-if="narrowed"
          :label="t('staff.clearFilters')"
          color="neutral"
          variant="outline"
          @click="clearFilters"
        />
        <UButton
          :label="t('staff.newRecord')"
          icon="i-lucide-plus"
          color="primary"
          :to="`/app/${actionXmlId}/new`"
        />
      </template>
    </UEmpty>

    <template v-else>
      <div class="hidden md:block">
        <UTable
          :data="records"
          :columns="tableColumns"
          :loading="loading || recordsLoading"
          :meta="{ class: { tr: (row) => (rowIsArchived(row.original) ? 'opacity-60' : '') } }"
        >
          <template v-for="field in listFields" :key="field" #[`${field}-cell`]="{ row }">
            <UBadge
              v-if="fieldsMeta[field]?.type === 'selection'"
              :label="formatCellValue(row.original, field)"
              :color="stateBadgeColor(row.original[field])"
              variant="subtle"
              size="xs"
            />
            <UBadge
              v-else-if="fieldsMeta[field]?.type === 'boolean'"
              :label="row.original[field] ? 'Yes' : 'No'"
              :color="row.original[field] ? 'success' : 'neutral'"
              variant="subtle"
              size="xs"
            />
            <NuxtLink
              v-else
              :to="`/app/${actionXmlId}/${row.original.id}`"
              class="text-sm hover:underline"
            >
              {{ formatCellValue(row.original, field) }}
            </NuxtLink>
          </template>

          <template #open-cell="{ row }">
            <div class="flex items-center justify-end gap-2">
              <UBadge
                v-if="rowIsArchived(row.original)"
                :label="t('archive.archivedBadge')"
                color="warning"
                variant="subtle"
                size="xs"
              />
              <UButton
                :label="t('common.open')"
                :to="`/app/${actionXmlId}/${row.original.id}`"
                trailing-icon="i-lucide-arrow-right"
                color="primary"
                variant="ghost"
                size="xs"
              />
            </div>
          </template>
        </UTable>
      </div>

      <div class="flex flex-col gap-3 md:hidden">
        <UCard v-for="row in records" :key="String(row.id)" :class="rowIsArchived(row) ? 'opacity-60' : ''">
          <div class="flex flex-col gap-2">
            <div v-if="rowIsArchived(row)">
              <UBadge :label="t('archive.archivedBadge')" color="warning" variant="subtle" size="xs" />
            </div>
            <div
              v-for="field in listFields"
              :key="field"
              class="flex items-center justify-between gap-2 text-sm"
            >
              <span class="text-xs text-muted">{{ fieldsMeta[field]?.string || field }}</span>
              <UBadge
                v-if="fieldsMeta[field]?.type === 'selection'"
                :label="formatCellValue(row, field)"
                :color="stateBadgeColor(row[field])"
                variant="subtle"
                size="xs"
              />
              <span v-else class="font-medium text-right">
                {{ formatCellValue(row, field) }}
              </span>
            </div>

            <div class="pt-2">
              <UButton
                label="Open"
                :to="`/app/${actionXmlId}/${row.id}`"
                trailing-icon="i-lucide-arrow-right"
                color="primary"
                variant="subtle"
                size="xs"
                block
              />
            </div>
          </div>
        </UCard>
      </div>

      <div class="flex flex-wrap items-center justify-between gap-3 pt-2">
        <span class="text-xs text-muted">{{ showingRange }}</span>
        <UPagination
          v-if="totalCount > pageSize"
          v-model:page="page"
          :total="totalCount"
          :items-per-page="pageSize"
          size="sm"
        />
      </div>
    </template>

    <UModal
      v-model:open="saveFilterOpen"
      title="Save Current Filter"
      description="Save the active search and filter criteria for quick reuse."
    >
      <template #body>
        <div class="flex flex-col gap-4">
          <UAlert
            v-if="saveFilterError"
            color="error"
            variant="subtle"
            :description="saveFilterError"
          />

          <UFormField label="Filter Name" required>
            <UInput v-model="newFilterName" placeholder="e.g. My Active Orders" class="w-full" />
          </UFormField>

          <UCheckbox
            v-if="auth.isAdmin.value"
            v-model="newFilterShared"
            label="Share with all users"
          />
          <UCheckbox
            v-model="newFilterDefault"
            label="Set as default filter"
          />
        </div>
      </template>

      <template #footer>
        <div class="flex justify-end gap-2 w-full">
          <UButton label="Cancel" color="neutral" variant="ghost" @click="saveFilterOpen = false" />
          <UButton
            label="Save Filter"
            color="primary"
            :loading="savingFilter"
            :disabled="!newFilterName.trim()"
            @click="handleSaveFilter"
          />
        </div>
      </template>
    </UModal>

    <UModal
      v-model:open="importModalOpen"
      title="Import Records"
      description="Upload an XLSX or CSV file. Run a validation check before importing."
    >
      <template #body>
        <div class="flex flex-col gap-4">
          <UFormField label="Spreadsheet (.xlsx or .csv)">
            <input
              type="file"
              accept=".xlsx,.csv"
              class="block w-full text-sm file:mr-3 file:py-1.5 file:px-3 file:rounded-md file:border file:border-default file:text-xs file:font-medium"
              @change="onImportFileChange"
            >
          </UFormField>

          <UAlert
            v-if="importError"
            color="error"
            variant="subtle"
            icon="i-lucide-alert-circle"
            :description="importError"
          />

          <UAlert
            v-if="importResult"
            :color="importResult.ok ? 'success' : 'warning'"
            variant="subtle"
            :title="importResult.dryRun ? 'Validation Preview' : 'Import Summary'"
            :description="`Created: ${importResult.created} · Updated: ${importResult.updated} · Errors: ${importResult.errors.length}`"
          />

          <ul v-if="importResult?.errors?.length" class="text-xs text-error space-y-1 max-h-40 overflow-y-auto">
            <li v-for="(err, idx) in importResult.errors" :key="idx">
              {{ err.row ? `Row ${err.row}: ` : '' }}{{ err.field ? `[${err.field}] ` : '' }}{{ err.message }}
            </li>
          </ul>
        </div>
      </template>

      <template #footer>
        <div class="flex justify-end gap-2 w-full">
          <UButton label="Cancel" color="neutral" variant="ghost" @click="importModalOpen = false" />
          <UButton
            label="Test (Dry Run)"
            color="neutral"
            variant="outline"
            :loading="importLoading"
            :disabled="!importFile"
            @click="runImport(true)"
          />
          <UButton
            label="Import"
            color="primary"
            :loading="importLoading"
            :disabled="!importFile"
            @click="runImport(false)"
          />
        </div>
      </template>
    </UModal>
  </div>
</template>
