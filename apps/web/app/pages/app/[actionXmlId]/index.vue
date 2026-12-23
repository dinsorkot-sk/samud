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
  viewTypes?: string[];
  /** lifecycle state field: Kanban groups by it and cards move through the record's buttons only */
  stateField?: string;
  /** what the caller may do with this kind of record; absent when the server does not say */
  access?: { create: boolean; write: boolean; unlink: boolean };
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

const route = useRoute();
const api = useApi();
const auth = useAuthStore();
const toast = useToast();
const { formatMoney, formatDate, formatNumber } = useFormatters();
const { t } = useI18n();
const { menuLabel } = useMenuLabel();
const { localizeFields } = useMetaLabel();
const { canViewPaymentDetails, salesScope } = useStaffRole();

const actionXmlId = computed(() => String(route.params.actionXmlId || ''));

const loading = ref(true);
const recordsLoading = ref(false);
const errorMessage = ref<string | null>(null);
const permissionDenied = ref(false);

const actionMeta = ref<ActionResponse | null>(null);
const modelName = computed(() => actionMeta.value?.model || '');
const listFields = ref<string[]>([]);
const serverFields = ref<Record<string, FieldMeta>>({});
const fieldsMeta = computed(() => localizeFields(serverFields.value));
const screenName = computed(() => (actionMeta.value ? menuLabel(actionMeta.value.name) : ''));
/** buttons the server would refuse are not offered (the server still decides) */
const canCreate = computed(() => actionMeta.value?.access?.create !== false);
/** a board whose menu says so (`context.nx_work_queue`) is a work queue: what to do next, not a table to analyse */
const isWorkQueue = computed(() => actionMeta.value?.viewTypes?.[0] === 'kanban' && actionMeta.value.context?.nx_work_queue === true);
/** filter carried by a link from an overview card; shown on the page and removable like any other filter */
const linkedDomain = computed(() => readLinkedDomain(route.query.domain));
const overviewCards = computed(() => (actionMeta.value?.context?.nx_page === 'overview' ? readOverviewCards(actionMeta.value.context.nx_cards) : null));
const summaryTabs = computed(() => (actionMeta.value?.context?.nx_page === 'summary' ? readSummaryTabs(actionMeta.value.context.nx_tabs) : null));
/** a page of its own instead of the records of the model */
const isPage = computed(() => overviewCards.value !== null || summaryTabs.value !== null);
/** fields of the stored kanban view (label + widget per card line); empty: the card uses the list fields */
const cardLines = ref<CardLine[]>([]);
const cardOrder = ref<string | null>(null);
const readFieldNames = computed(() => [...new Set([
  ...listFields.value,
  ...cardLines.value.map((line) => line.name),
  ...(actionMeta.value?.stateField ? [actionMeta.value.stateField] : []),
])]);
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
const viewOptions = computed<Array<{ value: ViewMode; label: string; icon: string }>>(() => [
  { value: 'list', label: t('screen.viewList'), icon: 'i-lucide-list' },
  { value: 'kanban', label: t('screen.viewKanban'), icon: 'i-lucide-kanban' },
]);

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

// Import / Export Modal (XLSX / CSV with column mapping, field selector & templates)
const transferModalOpen = ref(false);
const transferModalMode = ref<'import' | 'export'>('import');

function openTransferModal(mode: 'import' | 'export'): void {
  transferModalMode.value = mode;
  transferModalOpen.value = true;
}

// Quick CSV export state (keeps existing Export button behavior)
const exporting = ref(false);

/** Occasional tools, in one menu so the daily buttons stand out */
const moreItems = computed(() => [
  [
    { label: t('screen.viewPivot'), icon: 'i-lucide-table-2', onSelect: () => { activeView.value = 'pivot'; } },
    { label: t('screen.viewGraph'), icon: 'i-lucide-bar-chart-3', onSelect: () => { activeView.value = 'graph'; } },
    { label: t('staff.saveFilter'), icon: 'i-lucide-bookmark-plus', onSelect: () => { saveFilterOpen.value = true; } },
  ],
  [
    ...(canCreate.value ? [{ label: t('staff.import'), icon: 'i-lucide-upload', onSelect: () => openTransferModal('import') }] : []),
    { label: t('staff.export'), icon: 'i-lucide-download', disabled: totalCount.value === 0 || exporting.value, onSelect: () => { void handleExport(); } },
    { label: t('screen.exportXlsx'), icon: 'i-lucide-file-spreadsheet', disabled: totalCount.value === 0, onSelect: () => openTransferModal('export') },
  ],
]);

useSeoMeta({
  title: () => `${screenName.value || actionXmlId.value} — SAMUD ERP`,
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
  if (linkedDomain.value) terms.push(...linkedDomain.value);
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
  for (const field of readFieldNames.value) {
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

// what the list was last asked for; a change made while the page still loads is picked up after it
const listRequest = computed(() => JSON.stringify([page.value, debouncedSearch.value, selectedFilterId.value, showArchived.value, linkedDomain.value]));
let requestedList = '';
let fetchSeq = 0;

async function fetchRecords(): Promise<void> {
  if (!modelName.value) return;
  const seq = ++fetchSeq;
  requestedList = listRequest.value;
  recordsLoading.value = true;
  errorMessage.value = null;
  try {
    const domain = buildDomain();
    const offset = (page.value - 1) * pageSize;
    const readFields = readFieldsWithFlag([...new Set([...readFieldNames.value, 'display_name'])], archiveField.value);
    const order = activeFilter.value?.sort || (isWorkQueue.value && cardOrder.value) || 'id desc';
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
    if (seq !== fetchSeq) return; // a newer request answers instead
    // the last page became empty (its cards were finished): go to the page that is now the last
    const lastPage = Math.max(1, Math.ceil(countRes.count / pageSize));
    if (searchRes.records.length === 0 && page.value > lastPage) {
      page.value = lastPage;
      return;
    }
    records.value = searchRes.records;
    totalCount.value = countRes.count;
    await resolveMany2OneLabels(searchRes.records);
  } catch (err: unknown) {
    if (seq !== fetchSeq) return;
    if (isPermissionDeniedError(err)) {
      permissionDenied.value = true;
      errorMessage.value = null;
    } else {
      errorMessage.value = err instanceof Error ? err.message : t('staff.loadErrorTitle');
    }
  } finally {
    if (seq === fetchSeq) recordsLoading.value = false;
  }
}

/** Menus that open a page of their own instead of a list. */
const OWN_PAGES: Record<string, string> = {
  reconciliation: '/app/reconciliation',
  field_monitor: '/app/field/monitor',
  field_my_jobs: '/app/field/my-jobs',
  field_places: '/app/field/places',
};

async function initializeWorkspace(): Promise<void> {
  if (!actionXmlId.value) return;
  loading.value = true;
  errorMessage.value = null;
  permissionDenied.value = false;
  try {
    const action = await api.get<ActionResponse>(`/ui/action/${actionXmlId.value}`);
    actionMeta.value = action;
    const ownPage = OWN_PAGES[String(action.context?.nx_page ?? '')];
    if (ownPage) {
      await navigateTo(ownPage, { replace: true });
      return;
    }
    if (action.context?.nx_page === 'overview' || action.context?.nx_page === 'summary') return;
    if (!action.model) {
      errorMessage.value = `Action '${action.name}' does not target a model.`;
      return;
    }

    const boardFirst = action.viewTypes?.[0] === 'kanban';
    const [viewRes, fieldsRes, filtersRes, cardRes] = await Promise.all([
      api.get<{ arch: ViewNode; fields: Record<string, FieldMeta> }>(`/ui/view/${action.model}/list`),
      api.post<{ fields: Record<string, FieldMeta> }>(`/model/${action.model}/fields_get`, {}),
      api.post<{ filters: SavedFilterItem[] }>(`/model/${action.model}/filters/list`, {}),
      action.viewTypes?.includes('kanban')
        ? api.get<{ xmlId: string | null; arch: ViewNode; fields: Record<string, FieldMeta> }>(`/ui/view/${action.model}/kanban`)
        : Promise.resolve(null),
    ]);

    // an action that lists kanban first opens as a board (work queues)
    activeView.value = boardFirst ? 'kanban' : 'list';

    const mergedFields: Record<string, FieldMeta> = { ...fieldsRes.fields, ...cardRes?.fields, ...viewRes.fields };
    serverFields.value = mergedFields;
    cardLines.value = cardRes?.xmlId ? readCardLines(cardRes.arch).filter((line) => Boolean(mergedFields[line.name])) : [];
    cardOrder.value = readCardOrder(cardRes?.arch);
    const extracted = extractListFields(viewRes.arch);
    listFields.value = extracted.filter((f) => Boolean(mergedFields[f]));
    savedFilters.value = filtersRes.filters ?? [];

    const defaultFilter = savedFilters.value.find((f) => f.is_default);
    selectedFilterId.value = defaultFilter ? defaultFilter.id : 'all';

    await fetchRecords();
    if (requestedList !== listRequest.value) await fetchRecords();
  } catch (err: unknown) {
    if (isPermissionDeniedError(err)) {
      permissionDenied.value = true;
      errorMessage.value = null;
    } else {
      errorMessage.value = err instanceof Error ? err.message : t('staff.loadErrorTitle');
    }
  } finally {
    loading.value = false;
  }
}

watch(actionXmlId, () => {
  page.value = 1;
  showArchived.value = route.query.archived === '1';
  searchQuery.value = '';
  debouncedSearch.value = '';
  void initializeWorkspace();
}, { immediate: true });

watch(linkedDomain, () => { page.value = 1; });
watch([page, debouncedSearch, selectedFilterId, showArchived, linkedDomain], () => {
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
  const payment = paymentStateKey(field, value);
  if (payment) return t(payment);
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
      return val ? t('screen.yes') : t('screen.no');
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
    toast.add({ title: t('screen.filterSaved'), color: 'success' });
  } catch (err: unknown) {
    saveFilterError.value = err instanceof Error ? err.message : t('screen.saveFailed');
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
    toast.add({ title: t('screen.exportDone'), color: 'success' });
  } catch (err: unknown) {
    toast.add({
      title: t('screen.exportFailed'),
      description: err instanceof Error ? err.message : t('screen.exportFailed'),
      color: 'error',
    });
  } finally {
    exporting.value = false;
  }
}

// An empty list is only "nothing created yet" when nothing narrows it: the archived toggle counts as a filter
const narrowed = computed(() => Boolean(debouncedSearch.value) || selectedFilterId.value !== 'all' || linkedDomain.value !== null || showArchived.value);

function clearFilters(): void {
  showArchived.value = false;
  searchQuery.value = '';
  debouncedSearch.value = '';
  selectedFilterId.value = 'all';
  page.value = 1;
  clearLinkedDomain();
}

function clearLinkedDomain(): void {
  if (route.query.domain === undefined && route.query.archived === undefined) return;
  const { domain: _domain, archived: _archived, ...query } = route.query;
  void navigateTo({ query }, { replace: true });
}

const showingRange = computed(() => {
  if (totalCount.value === 0) return t('screen.showing', { from: 0, to: 0, total: 0 });
  const start = (page.value - 1) * pageSize + 1;
  const end = Math.min(page.value * pageSize, totalCount.value);
  return t('screen.showing', { from: start, to: end, total: totalCount.value });
});
</script>

<template>
  <div class="flex flex-col gap-4 p-3 sm:p-6">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="flex flex-wrap items-center gap-3">
        <h1 class="text-2xl font-semibold tracking-tight">
          {{ screenName || actionXmlId }}
        </h1>
        <UBadge
          v-if="!loading && !permissionDenied && !isPage"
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
          v-if="canCreate && !isWorkQueue && !summaryTabs"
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

    <UDashboardToolbar v-if="!isPage && !permissionDenied" :class="isWorkQueue && !narrowed ? 'max-md:hidden' : ''">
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
          <UButton
            v-if="linkedDomain"
            data-testid="linked-filter"
            :label="t('overview.linkedFilter')"
            :aria-label="t('overview.removeLinkedFilter')"
            trailing-icon="i-lucide-x"
            color="primary"
            variant="soft"
            size="sm"
            @click="clearLinkedDomain"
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
            :aria-label="t('screen.viewSwitcher')"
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
          <UDropdownMenu :items="moreItems" :content="{ align: 'end' }">
            <UButton
              data-testid="list-more"
              :label="t('screen.more')"
              icon="i-lucide-ellipsis"
              color="neutral"
              variant="ghost"
              size="sm"
              :loading="exporting"
              :disabled="!modelName || loading || permissionDenied"
            />
          </UDropdownMenu>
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

    <ViewsOverviewView v-else-if="overviewCards" :cards="overviewCards" />
    <ViewsSummaryView v-else-if="summaryTabs" :key="actionXmlId" :tabs="summaryTabs" :title="screenName" />

    <ViewsKanbanView
      v-else-if="activeView === 'kanban' && modelName"
      :model-name="modelName"
      :action-xml-id="actionXmlId"
      :fields-meta="fieldsMeta"
      :list-fields="listFields"
      :card-lines="cardLines"
      :work-queue="isWorkQueue"
      :filtered="narrowed"
      :can-write="actionMeta?.access?.write !== false"
      :records="records"
      :m2o-labels="m2oLabels"
      :loading="loading || recordsLoading"
      :state-field="actionMeta?.stateField"
      @updated="fetchRecords"
    >
      <template #footer>
        <div v-if="totalCount > pageSize" class="flex flex-wrap items-center justify-between gap-3">
          <span class="text-xs text-muted">{{ showingRange }}</span>
          <UPagination v-model:page="page" :total="totalCount" :items-per-page="pageSize" size="sm" />
        </div>
      </template>
    </ViewsKanbanView>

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
          : canCreate ? t('staff.emptyDefaultDesc') : t('screen.emptyReadOnly')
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
          v-if="canCreate"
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
              :label="row.original[field] ? t('screen.yes') : t('screen.no')"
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
                :label="t('common.open')"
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
      :title="t('screen.saveFilterTitle')"
      :description="t('screen.saveFilterDesc')"
    >
      <template #body>
        <div class="flex flex-col gap-4">
          <UAlert
            v-if="saveFilterError"
            color="error"
            variant="subtle"
            :description="saveFilterError"
          />

          <UFormField :label="t('screen.filterName')" required>
            <UInput v-model="newFilterName" :placeholder="t('screen.filterNamePlaceholder')" class="w-full" />
          </UFormField>

          <UCheckbox
            v-if="auth.isAdmin.value"
            v-model="newFilterShared"
            :label="t('screen.filterShare')"
          />
          <UCheckbox
            v-model="newFilterDefault"
            :label="t('screen.filterDefault')"
          />
        </div>
      </template>

      <template #footer>
        <div class="flex justify-end gap-2 w-full">
          <UButton :label="t('common.cancel')" color="neutral" variant="ghost" @click="saveFilterOpen = false" />
          <UButton
            :label="t('staff.saveFilter')"
            color="primary"
            :loading="savingFilter"
            :disabled="!newFilterName.trim()"
            @click="handleSaveFilter"
          />
        </div>
      </template>
    </UModal>

    <RecordImportExportModal
      v-model:open="transferModalOpen"
      :mode="transferModalMode"
      :model-name="modelName"
      :fields-meta="fieldsMeta"
      :list-fields="listFields"
      :domain="activeDomain"
      @imported="fetchRecords"
    />
  </div>
</template>
