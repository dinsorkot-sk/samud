<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui';
import type { FieldMeta } from '~/components/record/FieldInput.vue';

const props = defineProps<{
  modelName: string;
  fieldsMeta: Record<string, FieldMeta>;
  domain: unknown[];
}>();

const api = useApi();
const { formatMoney, formatDate, formatNumber } = useFormatters();
const { t } = useI18n();

type AggregateOp = 'count' | 'sum' | 'avg';
type ChartMode = 'bar' | 'horizontal' | 'summary';

const groupableFields = computed(() => {
  return Object.entries(props.fieldsMeta)
    .filter(([name, meta]) => {
      if (name === 'id') return false;
      if (meta.relatedOrComputed) return false;
      return !['one2many', 'many2many', 'binary', 'text'].includes(meta.type);
    })
    .map(([name, meta]) => ({
      name,
      label: meta.string || name,
      type: meta.type,
      comodel: meta.comodel || meta.relation || '',
      selection: meta.selection ?? [],
    }));
});

const numericFields = computed(() => {
  return Object.entries(props.fieldsMeta)
    .filter(([name, meta]) => {
      if (name === 'id') return false;
      if (meta.relatedOrComputed) return false;
      return ['integer', 'float', 'monetary'].includes(meta.type);
    })
    .map(([name, meta]) => ({
      name,
      label: meta.string || name,
      type: meta.type,
    }));
});

const dimensionField = ref<string>('');
const aggregateOp = ref<AggregateOp>('count');
const measureField = ref<string>('');
const chartMode = ref<ChartMode>('bar');

const loading = ref(false);
const errorMessage = ref<string | null>(null);
const rawGroups = ref<Array<Record<string, unknown>>>([]);
const resolvedLabels = ref<Record<string, Record<number, string>>>({});

watch(
  groupableFields,
  (fields) => {
    if (dimensionField.value && fields.some((f) => f.name === dimensionField.value)) return;
    const preferred =
      fields.find((f) => f.type === 'selection' && (f.name === 'state' || f.name === 'status'))
      ?? fields.find((f) => f.type === 'selection')
      ?? fields.find((f) => f.type === 'many2one')
      ?? fields[0];
    dimensionField.value = preferred?.name ?? '';
  },
  { immediate: true },
);

watch(
  numericFields,
  (fields) => {
    if (measureField.value && fields.some((f) => f.name === measureField.value)) return;
    const preferred = fields.find((f) => f.type === 'monetary') ?? fields[0];
    measureField.value = preferred?.name ?? '';
    if (!measureField.value && aggregateOp.value !== 'count') {
      aggregateOp.value = 'count';
    }
  },
  { immediate: true },
);

const dimensionOptions = computed(() =>
  groupableFields.value.map((f) => ({ label: f.label, value: f.name })),
);

const opOptions = computed(() => [
  { label: t('chart.count'), value: 'count' as const },
  ...(numericFields.value.length > 0
    ? [
        { label: t('chart.sum'), value: 'sum' as const },
        { label: t('chart.avg'), value: 'avg' as const },
      ]
    : []),
]);

const measureFieldOptions = computed(() =>
  numericFields.value.map((f) => ({ label: f.label, value: f.name })),
);

function buildGroupSpec(fieldName: string): string {
  const meta = props.fieldsMeta[fieldName];
  if (meta && (meta.type === 'date' || meta.type === 'datetime')) {
    return `${fieldName}:month`;
  }
  return fieldName;
}

async function resolveM2oLabels(groups: Array<Record<string, unknown>>, fieldName: string, key: string) {
  const meta = props.fieldsMeta[fieldName];
  if (meta?.type !== 'many2one') return;
  const comodel = meta.comodel || meta.relation;
  if (!comodel) return;

  const ids = new Set<number>();
  for (const g of groups) {
    const val = g[key];
    if (typeof val === 'number' && val > 0) {
      ids.add(val);
    }
  }
  const existing = resolvedLabels.value[comodel] ?? {};
  const missing = [...ids].filter((id) => !(id in existing));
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
    resolvedLabels.value = {
      ...resolvedLabels.value,
      [comodel]: updated,
    };
  } catch {
    // Ignore relational label lookup failures
  }
}

async function fetchGraphData(): Promise<void> {
  if (!props.modelName || !dimensionField.value) return;
  if (aggregateOp.value !== 'count' && !measureField.value) return;

  loading.value = true;
  errorMessage.value = null;

  const dimSpec = buildGroupSpec(dimensionField.value);
  const aggregates = aggregateOp.value === 'count'
    ? []
    : [{ field: measureField.value, op: aggregateOp.value }];

  try {
    const res = await api.post<{ groups: Array<Record<string, unknown>> }>(
      `/model/${props.modelName}/read_group`,
      {
        domain: props.domain,
        groupBy: [dimSpec],
        aggregates,
        limit: 50,
      },
    );
    rawGroups.value = res.groups ?? [];
    await resolveM2oLabels(rawGroups.value, dimensionField.value, dimSpec);
  } catch (err: unknown) {
    errorMessage.value = err instanceof Error ? err.message : t('chart.graphFailed');
  } finally {
    loading.value = false;
  }
}

watch(
  [() => props.modelName, () => props.domain, dimensionField, aggregateOp, measureField],
  () => {
    void fetchGraphData();
  },
  { immediate: true, deep: true },
);

function formatGroupLabel(fieldName: string, raw: unknown): string {
  if (raw === null || raw === undefined || raw === '') return t('chart.unassigned');
  const meta = props.fieldsMeta[fieldName];
  if (!meta) return String(raw);
  switch (meta.type) {
    case 'selection': {
      const found = meta.selection?.find(([k]) => k === String(raw));
      return found ? found[1] : String(raw);
    }
    case 'many2one': {
      const comodel = meta.comodel || meta.relation || '';
      const id = Number(raw);
      return resolvedLabels.value[comodel]?.[id] ?? `#${id}`;
    }
    case 'date':
    case 'datetime':
      return formatDate(raw as string | Date);
    case 'boolean':
      return raw ? t('screen.yes') : t('screen.no');
    default:
      return String(raw);
  }
}

function formatMeasure(val: number): string {
  if (aggregateOp.value === 'count') {
    return formatNumber(val, 0);
  }
  const meta = props.fieldsMeta[measureField.value];
  if (meta?.type === 'monetary') {
    return formatMoney(val);
  }
  return formatNumber(val);
}

interface ChartPoint {
  key: string;
  label: string;
  count: number;
  value: number;
  formattedValue: string;
  percent: number;
}

const chartPoints = computed<ChartPoint[]>(() => {
  if (!dimensionField.value) return [];
  const dimSpec = buildGroupSpec(dimensionField.value);
  const items = rawGroups.value.map((g, idx) => {
    const raw = g[dimSpec];
    const count = Number(g.__count ?? 0);
    const val = aggregateOp.value === 'count'
      ? count
      : Number(g[`${measureField.value}_${aggregateOp.value}`] ?? 0);
    const safeVal = Number.isFinite(val) ? val : 0;
    return {
      key: raw === null || raw === undefined ? `__null_${idx}` : String(raw),
      label: formatGroupLabel(dimensionField.value, raw),
      count,
      value: safeVal,
      formattedValue: formatMeasure(safeVal),
    };
  });

  const maxVal = Math.max(...items.map((i) => Math.max(0, i.value)), 0);
  return items.map((item) => ({
    ...item,
    percent: maxVal > 0 ? Math.max(4, Math.round((Math.max(0, item.value) / maxVal) * 100)) : 0,
  }));
});

const summaryStats = computed(() => {
  const pts = chartPoints.value;
  const totalValue = pts.reduce((acc, p) => acc + p.value, 0);
  const totalCount = pts.reduce((acc, p) => acc + p.count, 0);
  const avgValue = pts.length > 0 ? totalValue / pts.length : 0;
  const top = pts.reduce<ChartPoint | null>(
    (best, cur) => (!best || cur.value > best.value ? cur : best),
    null,
  );
  return {
    groups: pts.length,
    totalCount,
    totalFormatted: formatMeasure(totalValue),
    avgFormatted: formatMeasure(avgValue),
    topLabel: top?.label ?? '-',
    topValue: top?.formattedValue ?? '-',
  };
});

const measureHeader = computed(() => {
  if (aggregateOp.value === 'count') return t('chart.count');
  const fieldLabel = props.fieldsMeta[measureField.value]?.string || measureField.value;
  return `${t(aggregateOp.value === 'sum' ? 'chart.sum' : 'chart.avg')} (${fieldLabel})`;
});

const tableColumns = computed<TableColumn<ChartPoint>[]>(() => [
  {
    id: 'label',
    accessorKey: 'label',
    header: props.fieldsMeta[dimensionField.value]?.string || dimensionField.value || t('chart.group'),
  },
  {
    id: 'count',
    accessorKey: 'count',
    header: t('chart.records'),
  },
  {
    id: 'formattedValue',
    accessorKey: 'formattedValue',
    header: measureHeader.value,
  },
]);
</script>

<template>
  <div class="flex flex-col gap-4">
    <div class="flex flex-wrap items-end justify-between gap-3">
      <div class="flex flex-wrap items-end gap-3">
        <UFormField :label="t('chart.groupBy')" size="xs">
          <USelect
            v-model="dimensionField"
            :items="dimensionOptions"
            value-key="value"
            label-key="label"
            size="sm"
            class="w-44"
            :disabled="dimensionOptions.length === 0"
          />
        </UFormField>

        <UFormField :label="t('chart.aggregate')" size="xs">
          <USelect
            v-model="aggregateOp"
            :items="opOptions"
            value-key="value"
            label-key="label"
            size="sm"
            class="w-32"
          />
        </UFormField>

        <UFormField v-if="aggregateOp !== 'count'" :label="t('chart.measure')" size="xs">
          <USelect
            v-model="measureField"
            :items="measureFieldOptions"
            value-key="value"
            label-key="label"
            size="sm"
            class="w-44"
            :disabled="measureFieldOptions.length === 0"
          />
        </UFormField>
      </div>

      <div class="flex items-center gap-1 rounded-md border border-default p-0.5">
        <UButton
          :label="t('chart.bar')"
          icon="i-lucide-bar-chart-3"
          size="xs"
          :color="chartMode === 'bar' ? 'primary' : 'neutral'"
          :variant="chartMode === 'bar' ? 'solid' : 'ghost'"
          :aria-pressed="chartMode === 'bar'"
          @click="chartMode = 'bar'"
        />
        <UButton
          :label="t('chart.horizontal')"
          icon="i-lucide-bar-chart-horizontal"
          size="xs"
          :color="chartMode === 'horizontal' ? 'primary' : 'neutral'"
          :variant="chartMode === 'horizontal' ? 'solid' : 'ghost'"
          :aria-pressed="chartMode === 'horizontal'"
          @click="chartMode = 'horizontal'"
        />
        <UButton
          :label="t('chart.summary')"
          icon="i-lucide-layout-grid"
          size="xs"
          :color="chartMode === 'summary' ? 'primary' : 'neutral'"
          :variant="chartMode === 'summary' ? 'solid' : 'ghost'"
          :aria-pressed="chartMode === 'summary'"
          @click="chartMode = 'summary'"
        />
      </div>
    </div>

    <UAlert
      v-if="errorMessage"
      color="error"
      variant="subtle"
      icon="i-lucide-alert-circle"
      :title="t('chart.graphFailed')"
      :description="errorMessage"
    >
      <template #actions>
        <UButton
          :label="t('staff.retry')"
          color="error"
          variant="outline"
          size="xs"
          :loading="loading"
          @click="fetchGraphData"
        />
      </template>
    </UAlert>

    <UEmpty
      v-else-if="dimensionOptions.length === 0"
      icon="i-lucide-bar-chart-3"
      :title="t('chart.graphUnavailable')"
      :description="t('chart.noGroupable')"
    />

    <UEmpty
      v-else-if="!loading && chartPoints.length === 0"
      icon="i-lucide-inbox"
      :title="t('chart.graphEmpty')"
      :description="t('chart.noMatch')"
    />

    <template v-else>
      <UCard v-if="chartMode === 'bar'">
        <div
          role="img"
          :aria-label="t('chart.barAria', { measure: measureHeader, field: fieldsMeta[dimensionField]?.string || dimensionField })"
          class="flex items-end gap-3 overflow-x-auto pt-4 pb-2 min-h-[220px]"
        >
          <div
            v-for="pt in chartPoints"
            :key="pt.key"
            class="flex flex-col items-center gap-2 min-w-[64px] flex-1"
          >
            <span class="text-[11px] font-medium text-muted tabular-nums">
              {{ pt.formattedValue }}
            </span>
            <div class="w-full max-w-[48px] h-36 flex items-end justify-center bg-elevated/50 rounded-t">
              <svg
                class="w-full h-full"
                viewBox="0 0 40 100"
                preserveAspectRatio="none"
                aria-hidden="true"
              >
                <title>{{ pt.label }}: {{ pt.formattedValue }}</title>
                <rect
                  x="0"
                  :y="100 - pt.percent"
                  width="40"
                  :height="pt.percent"
                  rx="4"
                  class="fill-primary"
                />
              </svg>
            </div>
            <span class="text-xs text-center truncate w-full max-w-[96px]" :title="pt.label">
              {{ pt.label }}
            </span>
          </div>
        </div>
      </UCard>

      <UCard v-else-if="chartMode === 'horizontal'">
        <div
          role="img"
          :aria-label="t('chart.horizontalAria', { measure: measureHeader, field: fieldsMeta[dimensionField]?.string || dimensionField })"
          class="flex flex-col gap-3"
        >
          <div
            v-for="pt in chartPoints"
            :key="pt.key"
            class="flex flex-col gap-1"
          >
            <div class="flex items-center justify-between gap-2 text-xs">
              <span class="font-medium truncate">{{ pt.label }}</span>
              <span class="text-muted tabular-nums shrink-0">{{ pt.formattedValue }}</span>
            </div>
            <div class="w-full h-3 rounded-full bg-elevated overflow-hidden">
              <div
                class="h-full rounded-full bg-primary transition-all"
                :style="{ width: `${pt.percent}%` }"
                role="progressbar"
                :aria-valuenow="pt.value"
                :aria-label="`${pt.label}: ${pt.formattedValue}`"
              />
            </div>
          </div>
        </div>
      </UCard>

      <div v-else class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <UCard>
          <div class="text-xs text-muted">{{ t('chart.totalOf', { measure: measureHeader }) }}</div>
          <div class="text-2xl font-semibold mt-1 tabular-nums">{{ summaryStats.totalFormatted }}</div>
        </UCard>
        <UCard>
          <div class="text-xs text-muted">{{ t('chart.avgPerGroup') }}</div>
          <div class="text-2xl font-semibold mt-1 tabular-nums">{{ summaryStats.avgFormatted }}</div>
        </UCard>
        <UCard>
          <div class="text-xs text-muted">{{ t('chart.topGroup') }}</div>
          <div class="text-lg font-semibold mt-1 truncate">{{ summaryStats.topLabel }}</div>
          <div class="text-xs text-muted tabular-nums">{{ summaryStats.topValue }}</div>
        </UCard>
        <UCard>
          <div class="text-xs text-muted">{{ t('chart.groupsRecords') }}</div>
          <div class="text-2xl font-semibold mt-1 tabular-nums">
            {{ summaryStats.groups }} / {{ formatNumber(summaryStats.totalCount, 0) }}
          </div>
        </UCard>
      </div>

      <UTable
        :data="chartPoints"
        :columns="tableColumns"
        :loading="loading"
      />
    </template>
  </div>
</template>
