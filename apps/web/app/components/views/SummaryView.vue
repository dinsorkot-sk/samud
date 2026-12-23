<script setup lang="ts">
import type { DayRange, SummaryAggregate, SummaryKind, SummaryPeriod, SummaryRow, SummaryTab } from '~/utils/salesSummary';

const props = defineProps<{ tabs: SummaryTab[]; title: string }>();

const PAGE = 1000;
const MAX_ROWS = 20_000;
const LABEL_CHUNK = 200;

const api = useApi();
const auth = useAuthStore();
const toast = useToast();
const { t, locale } = useI18n();
const { metaLabel } = useMetaLabel();
const { formatDate, formatMoney, formatNumber } = useFormatters();
const companyNames = useState<Record<number, string>>('samud_company_names', () => ({}));

interface TabResult { tab: SummaryTab; rows: SummaryRow[]; names: Record<number, string>; currencies: number; failed: boolean }

const period = ref<SummaryPeriod>('month');
const range = ref<DayRange>(summaryRange('month', new Date()));
/** the period of the numbers on the screen, which a change of the dates does not relabel before they arrive */
const shownRange = ref<DayRange>(range.value);
/** the company of the numbers on the screen: its name goes on the paper */
const shownCompany = ref(auth.activeCompany.value);
const results = ref<TabResult[]>([]);
const activeLabel = ref('');
const loading = ref(true);
const printing = ref(false);
let run = 0;

const periods = computed(() => (['today', 'yesterday', 'month', 'lastMonth', 'custom'] as const).map((value) => ({ value, label: t(`summary.${value}`) })));
const validRange = computed(() => isDayRange(range.value));

/** One company for all requests of a run, also when the user switches company meanwhile. */
const inCompany = (company: number | null) => (company === null ? {} : { context: { companyIds: [company] } });

/** Every group, page by page: a list cut short would give a total that is too low. */
async function readGroups(company: number | null, model: string, domain: unknown[], by: string, aggregates: SummaryAggregate[]): Promise<Array<Record<string, unknown>>> {
  const all: Array<Record<string, unknown>> = [];
  for (;;) {
    const { groups } = await api.post<{ groups: Array<Record<string, unknown>> }>(`/model/${model}/read_group`, {
      domain, groupBy: [by], aggregates, limit: PAGE, offset: all.length, ...inCompany(company),
    });
    all.push(...groups);
    if (groups.length < PAGE) return all;
    if (all.length >= MAX_ROWS) throw new Error('too many rows');
  }
}

async function readNames(company: number | null, comodel: string, ids: number[]): Promise<Record<number, string>> {
  const names: Record<number, string> = {};
  for (let i = 0; i < ids.length; i += LABEL_CHUNK) {
    try {
      const res = await api.post<{ records: Array<{ id: number; display_name?: string }> }>(`/model/${comodel}/read`, { ids: ids.slice(i, i + LABEL_CHUNK), fields: ['display_name'], ...inCompany(company) });
      for (const record of res.records) if (record.display_name) names[record.id] = record.display_name;
    } catch {
      // the numbers stay right without the name: the row shows its record number
    }
  }
  return names;
}

async function loadTab(tab: SummaryTab, days: DayRange, company: number | null): Promise<TabResult | null> {
  try {
    const [groups, currencies] = await Promise.all([
      Promise.all(summaryQueries(tab, days).map(async ({ domain, columns }) => ({
        columns, groups: await readGroups(company, tab.model, domain, tab.by, summaryAggregates(columns)),
      }))),
      tab.currency
        ? readGroups(company, tab.currency.model, [...tab.currency.domain, ...periodDomain(tab.currency.date, days)], tab.currency.field, [])
        : Promise.resolve([]),
    ]);
    const rows = summaryRows(tab, days, groups);
    const names = tab.comodel ? await readNames(company, tab.comodel, rows.map((row) => row.key).filter((key): key is number => typeof key === 'number')) : {};
    return { tab, rows, names, currencies: currencies.filter((group) => group[tab.currency!.field] !== null).length, failed: false };
  } catch (err: unknown) {
    // a summary the user may not read is left out; any other failure is shown, never as an empty period
    return isPermissionDeniedError(err) ? null : { tab, rows: [], names: {}, currencies: 0, failed: true };
  }
}

async function load(): Promise<void> {
  const company = auth.activeCompany.value;
  if (company !== shownCompany.value) {
    // never one company's numbers under the name of another
    run++;
    results.value = [];
    shownCompany.value = company;
  }
  if (!validRange.value) return;
  const current = ++run;
  loading.value = true;
  const days = { ...range.value };
  const loaded = await Promise.all(props.tabs.map((tab) => loadTab(tab, days, company)));
  if (current !== run) return;
  results.value = loaded.filter((result): result is TabResult => result !== null);
  if (!results.value.some((result) => result.tab.label === activeLabel.value)) activeLabel.value = results.value[0]?.tab.label ?? '';
  shownRange.value = days;
  loading.value = false;
}

function choosePeriod(next: SummaryPeriod): void {
  period.value = next;
  if (next !== 'custom') range.value = summaryRange(next, new Date());
}

watch([range, () => props.tabs, auth.activeCompany], () => { void load(); }, { immediate: true, deep: true });

const tabItems = computed(() => results.value.map(({ tab }) => ({ label: metaLabel(tab.label), value: tab.label })));
const active = computed(() => results.value.find((result) => result.tab.label === activeLabel.value) ?? null);

const show = (kind: SummaryKind, value: number): string => (kind === 'money' ? formatMoney(value, '') : formatNumber(value, kind === 'count' ? 0 : 4));

function rowLabel(result: TabResult, key: SummaryRow['key']): string {
  if (key === null) return t('chart.unassigned');
  if (typeof key === 'number') return result.names[key] ?? `#${key}`;
  if (key.length === 7) {
    return new Intl.DateTimeFormat(locale.value === 'th' ? 'th-TH' : 'en-GB', { month: 'long', year: 'numeric' }).format(new Date(`${key}-01T00:00:00`));
  }
  return dayLabel(key);
}
const dayLabel = (day: string): string => formatDate(day, locale.value === 'th' ? 'th-TH' : 'iso');

const table = computed(() => {
  const result = active.value;
  if (!result) return null;
  const { tab, rows } = result;
  const total = summaryTotal(tab, rows);
  return {
    first: tab.comodel ? metaLabel(tab.label) : t(groupsByMonth(shownRange.value) ? 'summary.monthColumn' : 'summary.dayColumn'),
    columns: tab.columns.map((column) => metaLabel(column.label)),
    rows: rows.map((row) => ({ key: String(row.key), label: rowLabel(result, row.key), cells: tab.columns.map((column) => show(column.kind, row.values[column.key]!)) })),
    total: tab.columns.map((column) => show(column.kind, total[column.key]!)),
    totalLabel: t('chart.total'),
  };
});

const company = computed(() => companyNames.value[shownCompany.value ?? 0] ?? '');
const periodLabel = computed(() => (shownRange.value.from === shownRange.value.to
  ? dayLabel(shownRange.value.from)
  : `${dayLabel(shownRange.value.from)} - ${dayLabel(shownRange.value.to)}`));
const canOutput = computed(() => !loading.value && validRange.value && active.value !== null && !active.value.failed && active.value.rows.length > 0);

function exportCsv(): void {
  const result = active.value;
  if (!result || !table.value) return;
  const { tab, rows } = result;
  const total = summaryTotal(tab, rows);
  const csv = toCsv([
    [table.value.first, ...table.value.columns],
    ...rows.map((row) => [typeof row.key === 'string' ? row.key : rowLabel(result, row.key), ...tab.columns.map((column) => row.values[column.key]!)]),
    [t('chart.total'), ...tab.columns.map((column) => total[column.key]!)],
  ]);
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `${props.title}_${metaLabel(tab.label)}_${shownRange.value.from}_${shownRange.value.to}.csv`.replace(/[\\/:*?"<>|\s]+/g, '-');
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  toast.add({ title: t('summary.exported'), color: 'success', icon: 'i-lucide-check-circle' });
}

async function print(): Promise<void> {
  printing.value = true;
  await nextTick();
  window.addEventListener('afterprint', () => { printing.value = false; }, { once: true });
  window.print();
}
</script>

<template>
  <div class="flex flex-col gap-4">
    <div class="flex flex-wrap items-end justify-between gap-3">
      <div class="flex flex-wrap items-end gap-2">
        <USelect
          :model-value="period"
          :items="periods"
          :aria-label="t('summary.period')"
          icon="i-lucide-calendar"
          class="w-44"
          data-testid="summary-period"
          @update:model-value="choosePeriod($event as SummaryPeriod)"
        />
        <template v-if="period === 'custom'">
          <UFormField :label="t('summary.from')" size="xs">
            <UInput v-model="range.from" type="date" size="md" data-testid="summary-from" />
          </UFormField>
          <UFormField :label="t('summary.to')" size="xs">
            <UInput v-model="range.to" type="date" size="md" data-testid="summary-to" />
          </UFormField>
        </template>
      </div>
      <div class="flex items-center gap-2">
        <UButton :label="t('staff.print')" icon="i-lucide-printer" color="neutral" variant="outline" :disabled="!canOutput" @click="print" />
        <UButton :label="t('summary.exportCsv')" icon="i-lucide-download" color="neutral" variant="outline" :disabled="!canOutput" @click="exportCsv" />
      </div>
    </div>

    <UAlert v-if="!validRange" color="warning" variant="subtle" icon="i-lucide-calendar-x" :description="t('summary.badRange')" />
    <div v-else-if="loading && results.length === 0" class="flex flex-col gap-3">
      <USkeleton class="h-20" />
      <USkeleton class="h-56" />
    </div>
    <UEmpty v-else-if="!active || !table" icon="i-lucide-chart-column" :title="t('overview.empty')" />

    <template v-else>
      <UTabs v-model="activeLabel" :items="tabItems" :content="false" class="w-full sm:w-auto sm:self-start" />

      <div class="flex flex-col gap-4 transition-opacity" :class="loading ? 'opacity-50' : ''" :aria-busy="loading" data-testid="summary-body">
        <UAlert v-if="active.failed" color="error" variant="subtle" icon="i-lucide-alert-circle" :description="t('summary.failed')">
          <template #actions>
            <UButton :label="t('staff.retry')" color="error" variant="outline" size="xs" :loading="loading" @click="load" />
          </template>
        </UAlert>
        <UEmpty v-else-if="active.rows.length === 0" icon="i-lucide-receipt-text" :title="t('summary.none')" :description="periodLabel" />

        <template v-else>
          <UAlert v-if="active.currencies > 1" color="warning" variant="subtle" icon="i-lucide-triangle-alert" :description="t('summary.currencies')" />
          <p class="text-sm text-muted">{{ periodLabel }}</p>

          <dl class="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <div v-for="(column, i) in table.columns" :key="column" class="rounded-lg border border-default p-3">
              <dt class="text-sm text-muted">{{ column }}</dt>
              <dd class="text-lg font-semibold tabular-nums sm:text-xl">{{ table.total[i] }}</dd>
            </div>
          </dl>

          <div class="hidden overflow-x-auto rounded-lg border border-default md:block">
            <ViewsSummaryTable v-bind="table" />
          </div>
          <ul class="flex flex-col gap-2 md:hidden" data-testid="summary-cards">
            <li v-for="row in table.rows" :key="row.key" class="rounded-lg border border-default p-3">
              <p class="font-medium break-words">{{ row.label }}</p>
              <dl class="mt-2 flex flex-col gap-1 text-sm">
                <div v-for="(column, i) in table.columns" :key="column" class="flex justify-between gap-3">
                  <dt class="text-muted">{{ column }}</dt>
                  <dd class="tabular-nums">{{ row.cells[i] }}</dd>
                </div>
              </dl>
            </li>
          </ul>
          <p v-if="active.tab.note" class="text-sm text-muted">{{ metaLabel(active.tab.note) }}</p>
        </template>
      </div>
    </template>

    <!-- the paper: outside the app shell, whose fixed, scrolling panels would print only the visible part -->
    <Teleport v-if="printing && active && table" to="body">
      <section class="samud-print-sheet" data-testid="summary-print">
        <h1 class="text-xl font-semibold">{{ title }}: {{ metaLabel(active.tab.label) }}</h1>
        <p class="text-sm">{{ [company, periodLabel].filter(Boolean).join(' | ') }}</p>
        <p v-if="active.currencies > 1" class="text-sm font-semibold">{{ t('summary.currencies') }}</p>
        <ViewsSummaryTable v-bind="table" class="mt-4" />
        <p v-if="active.tab.note" class="mt-3 text-xs">{{ metaLabel(active.tab.note) }}</p>
      </section>
    </Teleport>
  </div>
</template>
