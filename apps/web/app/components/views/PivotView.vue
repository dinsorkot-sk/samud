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

const NONE_COL = '__none__';

type AggregateOp = 'count' | 'sum' | 'avg';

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

const rowGroupField = ref<string>('');
const colGroupField = ref<string>(NONE_COL);
const aggregateOp = ref<AggregateOp>('count');
const measureField = ref<string>('');

const loading = ref(false);
const errorMessage = ref<string | null>(null);
const rawGroups = ref<Array<Record<string, unknown>>>([]);
const resolvedLabels = ref<Record<string, Record<number, string>>>({});

watch(
  groupableFields,
  (fields) => {
    if (rowGroupField.value && fields.some((f) => f.name === rowGroupField.value)) return;
    const preferred =
      fields.find((f) => f.type === 'selection' && (f.name === 'state' || f.name === 'status'))
      ?? fields.find((f) => f.type === 'selection')
      ?? fields.find((f) => f.type === 'many2one')
      ?? fields[0];
    rowGroupField.value = preferred?.name ?? '';
  },
  { immediate: true },
);

watch(
  numericFields,
  (fields) => {
    if (measureField.value && fields.some((f) => f.name === measureField.value)) return;
    const preferred =
      fields.find((f) => f.type === 'monetary')
      ?? fields[0];
    measureField.value = preferred?.name ?? '';
    if (!measureField.value && aggregateOp.value !== 'count') {
      aggregateOp.value = 'count';
    }
  },
  { immediate: true },
);

const rowFieldOptions = computed(() =>
  groupableFields.value.map((f) => ({ label: f.label, value: f.name })),
);

const colFieldOptions = computed(() => [
  { label: t('chart.none'), value: NONE_COL },
  ...groupableFields.value
    .filter((f) => f.name !== rowGroupField.value)
    .map((f) => ({ label: f.label, value: f.name })),
]);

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

async function resolveGroupM2oLabels(groups: Array<Record<string, unknown>>, specs: Array<{ field: string; key: string }>) {
  const byComodel = new Map<string, Set<number>>();
  for (const { field, key } of specs) {
    const meta = props.fieldsMeta[field];
    if (meta?.type !== 'many2one') continue;
    const comodel = meta.comodel || meta.relation;
    if (!comodel) continue;
    for (const row of groups) {
      const val = row[key];
      if (typeof val === 'number' && val > 0) {
        if (!byComodel.has(comodel)) byComodel.set(comodel, new Set());
        byComodel.get(comodel)!.add(val);
      }
    }
  }

  const next: Record<string, Record<number, string>> = { ...resolvedLabels.value };
  await Promise.all(
    [...byComodel.entries()].map(async ([comodel, ids]) => {
      const existing = next[comodel] ?? {};
      const missing = [...ids].filter((id) => !(id in existing));
      if (missing.length === 0) return;
      try {
        const res = await api.post<{ records: Array<{ id: number; display_name?: string }> }>(
          `/model/${comodel}/read`,
          { ids: missing, fields: ['display_name'] },
        );
        const updated = { ...existing };
        for (const rec of res.records) {
          updated[rec.id] = String(rec.display_name ?? `#${rec.id}`);
        }
        next[comodel] = updated;
      } catch {
        // Ignore relational label lookup failures
      }
    }),
  );
  resolvedLabels.value = next;
}

async function fetchPivot(): Promise<void> {
  if (!props.modelName || !rowGroupField.value) return;
  if (aggregateOp.value !== 'count' && !measureField.value) return;

  loading.value = true;
  errorMessage.value = null;

  const rowSpec = buildGroupSpec(rowGroupField.value);
  const hasCol = colGroupField.value !== NONE_COL && colGroupField.value !== rowGroupField.value;
  const colSpec = hasCol ? buildGroupSpec(colGroupField.value) : null;

  const groupBy = colSpec ? [rowSpec, colSpec] : [rowSpec];
  const aggregates = aggregateOp.value === 'count'
    ? []
    : [{ field: measureField.value, op: aggregateOp.value }];

  try {
    const res = await api.post<{ groups: Array<Record<string, unknown>> }>(
      `/model/${props.modelName}/read_group`,
      {
        domain: props.domain,
        groupBy,
        aggregates,
        limit: 200,
      },
    );
    rawGroups.value = res.groups ?? [];
    const specs = [{ field: rowGroupField.value, key: rowSpec }];
    if (colSpec) specs.push({ field: colGroupField.value, key: colSpec });
    await resolveGroupM2oLabels(rawGroups.value, specs);
  } catch (err: unknown) {
    errorMessage.value = err instanceof Error ? err.message : t('chart.pivotFailed');
  } finally {
    loading.value = false;
  }
}

watch(
  [() => props.modelName, () => props.domain, rowGroupField, colGroupField, aggregateOp, measureField],
  () => {
    void fetchPivot();
  },
  { immediate: true, deep: true },
);

function formatGroupValue(fieldName: string, raw: unknown): string {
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

function extractMeasure(group: Record<string, unknown>): number {
  if (aggregateOp.value === 'count') {
    return Number(group.__count ?? 0);
  }
  const key = `${measureField.value}_${aggregateOp.value}`;
  const val = group[key];
  const num = Number(val ?? 0);
  return Number.isFinite(num) ? num : 0;
}

function formatMeasureValue(val: number): string {
  if (aggregateOp.value === 'count') {
    return formatNumber(val, 0);
  }
  const meta = props.fieldsMeta[measureField.value];
  if (meta?.type === 'monetary') {
    return formatMoney(val);
  }
  return formatNumber(val);
}

const hasColGroup = computed(() =>
  colGroupField.value !== NONE_COL && colGroupField.value !== rowGroupField.value,
);

const colKeys = computed(() => {
  if (!hasColGroup.value) return [];
  const colSpec = buildGroupSpec(colGroupField.value);
  const map = new Map<string, string>();
  for (const g of rawGroups.value) {
    const raw = g[colSpec];
    const key = raw === null || raw === undefined ? '__null__' : String(raw);
    if (!map.has(key)) {
      map.set(key, formatGroupValue(colGroupField.value, raw));
    }
  }
  return Array.from(map.entries()).map(([key, label]) => ({ key, label }));
});

const matrixRows = computed<Array<Record<string, unknown>>>(() => {
  if (!rowGroupField.value) return [];
  const rowSpec = buildGroupSpec(rowGroupField.value);
  const colSpec = hasColGroup.value ? buildGroupSpec(colGroupField.value) : null;

  const rowMap = new Map<string, { label: string; values: Record<string, number>; count: number; total: number }>();

  for (const g of rawGroups.value) {
    const rawRow = g[rowSpec];
    const rKey = rawRow === null || rawRow === undefined ? '__null__' : String(rawRow);
    if (!rowMap.has(rKey)) {
      rowMap.set(rKey, {
        label: formatGroupValue(rowGroupField.value, rawRow),
        values: {},
        count: 0,
        total: 0,
      });
    }
    const entry = rowMap.get(rKey)!;
    const val = extractMeasure(g);
    entry.count += 1;

    if (colSpec) {
      const rawCol = g[colSpec];
      const cKey = rawCol === null || rawCol === undefined ? '__null__' : String(rawCol);
      entry.values[cKey] = val;
      entry.total += val;
    } else {
      entry.values.__measure__ = val;
      entry.total = val;
    }
  }

  return Array.from(rowMap.entries()).map(([rKey, entry]) => {
    const row: Record<string, unknown> = {
      __key: rKey,
      rowLabel: entry.label,
    };
    if (colSpec) {
      for (const col of colKeys.value) {
        const cellVal = entry.values[col.key];
        row[`col_${col.key}`] = cellVal !== undefined ? formatMeasureValue(cellVal) : '-';
      }
      const totalDisplay = aggregateOp.value === 'avg' && entry.count > 0
        ? entry.total / entry.count
        : entry.total;
      row.total = formatMeasureValue(totalDisplay);
    } else {
      row.measure = formatMeasureValue(entry.values.__measure__ ?? 0);
    }
    return row;
  });
});

const measureHeader = computed(() => {
  if (aggregateOp.value === 'count') return t('chart.count');
  const fieldLabel = props.fieldsMeta[measureField.value]?.string || measureField.value;
  return `${t(aggregateOp.value === 'sum' ? 'chart.sum' : 'chart.avg')} (${fieldLabel})`;
});

const tableColumns = computed<TableColumn<Record<string, unknown>>[]>(() => {
  const rowHeader = props.fieldsMeta[rowGroupField.value]?.string || rowGroupField.value || t('chart.group');
  const cols: TableColumn<Record<string, unknown>>[] = [
    { id: 'rowLabel', accessorKey: 'rowLabel', header: rowHeader },
  ];
  if (hasColGroup.value) {
    for (const col of colKeys.value) {
      cols.push({
        id: `col_${col.key}`,
        accessorKey: `col_${col.key}`,
        header: col.label,
      });
    }
    cols.push({
      id: 'total',
      accessorKey: 'total',
      header: aggregateOp.value === 'avg' ? t('chart.avg') : t('chart.total'),
    });
  } else {
    cols.push({
      id: 'measure',
      accessorKey: 'measure',
      header: measureHeader.value,
    });
  }
  return cols;
});
</script>

<template>
  <div class="flex flex-col gap-4">
    <div class="flex flex-wrap items-end gap-3">
      <UFormField :label="t('chart.rows')" size="xs">
        <USelect
          v-model="rowGroupField"
          :items="rowFieldOptions"
          value-key="value"
          label-key="label"
          size="sm"
          class="w-44"
          :disabled="rowFieldOptions.length === 0"
        />
      </UFormField>

      <UFormField :label="t('chart.columns')" size="xs">
        <USelect
          v-model="colGroupField"
          :items="colFieldOptions"
          value-key="value"
          label-key="label"
          size="sm"
          class="w-44"
          :disabled="rowFieldOptions.length === 0"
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

      <UButton
        :label="t('chart.refresh')"
        icon="i-lucide-refresh-cw"
        color="neutral"
        variant="outline"
        size="sm"
        :loading="loading"
        @click="fetchPivot"
      />
    </div>

    <UAlert
      v-if="errorMessage"
      color="error"
      variant="subtle"
      icon="i-lucide-alert-circle"
      :title="t('chart.pivotFailed')"
      :description="errorMessage"
    >
      <template #actions>
        <UButton
          :label="t('staff.retry')"
          color="error"
          variant="outline"
          size="xs"
          :loading="loading"
          @click="fetchPivot"
        />
      </template>
    </UAlert>

    <UEmpty
      v-else-if="rowFieldOptions.length === 0"
      icon="i-lucide-table-2"
      :title="t('chart.pivotUnavailable')"
      :description="t('chart.noGroupable')"
    />

    <UEmpty
      v-else-if="!loading && matrixRows.length === 0"
      icon="i-lucide-inbox"
      :title="t('chart.pivotEmpty')"
      :description="t('chart.noMatch')"
    />

    <template v-else>
      <div class="hidden md:block overflow-x-auto">
        <UTable
          :data="matrixRows"
          :columns="tableColumns"
          :loading="loading"
        />
      </div>

      <div class="flex flex-col gap-3 md:hidden">
        <UCard v-for="row in matrixRows" :key="String(row.__key)">
          <div class="flex flex-col gap-2">
            <div class="font-semibold text-sm">
              {{ row.rowLabel }}
            </div>
            <div v-if="hasColGroup" class="flex flex-col gap-1 text-xs">
              <div
                v-for="col in colKeys"
                :key="col.key"
                class="flex items-center justify-between gap-2"
              >
                <span class="text-muted">{{ col.label }}</span>
                <span class="font-medium">{{ row[`col_${col.key}`] }}</span>
              </div>
              <div class="flex items-center justify-between gap-2 pt-1 border-t border-default/60 font-semibold">
                <span>{{ aggregateOp === 'avg' ? t('chart.avg') : t('chart.total') }}</span>
                <span>{{ row.total }}</span>
              </div>
            </div>
            <div v-else class="flex items-center justify-between gap-2 text-xs">
              <span class="text-muted">{{ measureHeader }}</span>
              <span class="font-semibold">{{ row.measure }}</span>
            </div>
          </div>
        </UCard>
      </div>
    </template>
  </div>
</template>
