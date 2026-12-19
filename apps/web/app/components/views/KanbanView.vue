<script setup lang="ts">
import type { FieldMeta } from '~/components/record/FieldInput.vue';

const props = defineProps<{
  modelName: string;
  actionXmlId: string;
  fieldsMeta: Record<string, FieldMeta>;
  listFields: string[];
  records: Array<Record<string, unknown>>;
  m2oLabels: Record<string, Record<number, string>>;
  loading?: boolean;
  /** lifecycle state field of the model: the default grouping, and cards in it move only through the record's buttons */
  stateField?: string;
}>();

const emit = defineEmits<{
  updated: [];
}>();

const api = useApi();
const toast = useToast();
const { formatMoney, formatDate, formatNumber } = useFormatters();
const { t, locale } = useI18n();

// The list page reads the flag with its rows when the toggle is on, so an archived card can carry the same mark as a list row
const archiveField = computed(() => archiveFieldOf(props.fieldsMeta));
const rowIsArchived = (row: Record<string, unknown>): boolean => isArchivedRow(row, archiveField.value);

const UNASSIGNED_KEY = '__unassigned__';

const groupableFields = computed(() => {
  return Object.entries(props.fieldsMeta)
    .filter(([, meta]) => meta.type === 'selection' || meta.type === 'many2one')
    .map(([name, meta]) => ({
      name,
      label: meta.string || name,
      type: meta.type,
      comodel: meta.comodel || meta.relation || '',
      selection: meta.selection ?? [],
    }));
});

const groupByField = ref<string>('');
// a lifecycle state changes only through transitions (checks, numbering, stock...): no drag / "move to" for it
const moveLocked = computed(() => Boolean(props.stateField) && groupByField.value === props.stateField);
const movingRecordId = ref<number | null>(null);
const moveError = ref<string | null>(null);
const m2oOptions = ref<Array<{ id: number; display_name: string }>>([]);

// Auto-detect default grouping field when fieldsMeta changes
watch(
  groupableFields,
  (fields) => {
    if (groupByField.value && fields.some((f) => f.name === groupByField.value)) {
      return;
    }
    const preferred =
      (props.stateField ? fields.find((f) => f.name === props.stateField) : undefined)
      ?? fields.find((f) => f.type === 'selection' && ['state', 'status', 'x_state', 'x_status'].includes(f.name))
      ?? fields.find((f) => f.type === 'selection' && props.listFields.includes(f.name))
      ?? fields.find((f) => f.type === 'selection')
      ?? fields.find((f) => f.type === 'many2one' && !['company_id', 'create_uid', 'write_uid'].includes(f.name))
      ?? fields[0];
    groupByField.value = preferred?.name ?? '';
  },
  { immediate: true },
);

const activeGroupMeta = computed(() =>
  groupableFields.value.find((f) => f.name === groupByField.value) ?? null,
);

const groupFieldOptions = computed(() =>
  groupableFields.value.map((f) => ({
    label: f.label,
    value: f.name,
  })),
);

async function loadM2oGroupOptions() {
  const meta = activeGroupMeta.value;
  if (!meta || meta.type !== 'many2one' || !meta.comodel) {
    m2oOptions.value = [];
    return;
  }
  try {
    const res = await api.post<{ records: Array<{ id: number; display_name: string }> }>(
      `/model/${meta.comodel}/name_search`,
      { name: '', domain: [], limit: 50 },
    );
    m2oOptions.value = res.records ?? [];
  } catch {
    m2oOptions.value = [];
  }
}

watch(activeGroupMeta, () => {
  void loadM2oGroupOptions();
}, { immediate: true });

interface KanbanColumn {
  key: string;
  label: string;
  rawValue: string | number | null;
  records: Array<Record<string, unknown>>;
}

function getColumnKey(val: unknown): string {
  if (val === null || val === undefined || val === '' || val === false) {
    return UNASSIGNED_KEY;
  }
  return String(val);
}

const columns = computed<KanbanColumn[]>(() => {
  const meta = activeGroupMeta.value;
  if (!meta) return [];

  const colMap = new Map<string, KanbanColumn>();

  if (meta.type === 'selection') {
    for (const [val, label] of meta.selection) {
      colMap.set(String(val), {
        key: String(val),
        label,
        rawValue: val,
        records: [],
      });
    }
  } else if (meta.type === 'many2one') {
    for (const opt of m2oOptions.value) {
      colMap.set(String(opt.id), {
        key: String(opt.id),
        label: opt.display_name,
        rawValue: opt.id,
        records: [],
      });
    }
  }

  for (const rec of props.records) {
    const raw = rec[meta.name];
    const key = getColumnKey(raw);
    if (!colMap.has(key)) {
      let label = 'Unassigned';
      if (key !== UNASSIGNED_KEY) {
        if (meta.type === 'many2one') {
          const id = Number(raw);
          label = props.m2oLabels[meta.comodel]?.[id] ?? `#${id}`;
        } else {
          label = key;
        }
      }
      colMap.set(key, {
        key,
        label,
        rawValue: key === UNASSIGNED_KEY ? null : (meta.type === 'many2one' ? Number(raw) : String(raw)),
        records: [],
      });
    }
    colMap.get(key)!.records.push(rec);
  }

  return Array.from(colMap.values());
});

const moveTargetOptions = computed(() =>
  columns.value.map((c) => ({
    label: c.label,
    value: c.key,
  })),
);

const cardFields = computed(() => {
  const candidates = props.listFields.filter(
    (f) => f !== groupByField.value && f !== 'name' && f !== 'display_name',
  );
  return candidates.slice(0, 4);
});

function cardTitle(row: Record<string, unknown>): string {
  const name = row.display_name ?? row.name;
  if (name !== null && name !== undefined && String(name).trim() !== '') {
    return String(name);
  }
  return `#${row.id}`;
}

function formatCardValue(row: Record<string, unknown>, field: string): string {
  const meta = props.fieldsMeta[field];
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
      return props.m2oLabels[comodel]?.[id] ?? `#${id}`;
    }
    case 'selection': {
      const found = meta.selection?.find(([k]) => k === String(val));
      return found ? found[1] : String(val);
    }
    case 'boolean':
      return val ? 'Yes' : 'No';
    default:
      return String(val);
  }
}

async function moveRecord(row: Record<string, unknown>, targetKey: string): Promise<void> {
  const meta = activeGroupMeta.value;
  if (!meta || !props.modelName) return;
  const recordId = Number(row.id);
  if (!Number.isFinite(recordId) || recordId <= 0) return;

  const currentKey = getColumnKey(row[meta.name]);
  if (currentKey === targetKey) return;

  const targetCol = columns.value.find((c) => c.key === targetKey);
  const nextValue = targetCol
    ? targetCol.rawValue
    : targetKey === UNASSIGNED_KEY
      ? null
      : meta.type === 'many2one'
        ? Number(targetKey)
        : targetKey;

  movingRecordId.value = recordId;
  moveError.value = null;

  try {
    await api.post(`/model/${props.modelName}/write`, {
      ids: [recordId],
      values: { [meta.name]: nextValue },
    });
    toast.add({
      title: 'Record updated',
      description: `Moved ${cardTitle(row)} to ${targetCol?.label ?? targetKey}.`,
      color: 'success',
    });
    emit('updated');
  } catch (err: unknown) {
    moveError.value = err instanceof Error ? err.message : 'Unable to move record to the selected column.';
  } finally {
    movingRecordId.value = null;
  }
}
</script>

<template>
  <div class="flex flex-col gap-4">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="flex items-center gap-2">
        <span class="text-xs font-medium text-muted">Group by</span>
        <USelect
          v-model="groupByField"
          :items="groupFieldOptions"
          value-key="value"
          label-key="label"
          placeholder="Select field"
          size="sm"
          class="w-48"
          :disabled="groupFieldOptions.length === 0"
        />
      </div>
      <span v-if="moveLocked" class="text-xs text-muted flex items-center gap-1">
        <UIcon name="i-lucide-info" class="size-3.5" />
        {{ locale === 'th' ? 'เปลี่ยนสถานะด้วยปุ่มในเอกสาร' : 'Change the status with the buttons on the record' }}
      </span>
      <span class="text-xs text-muted">
        {{ columns.length }} {{ columns.length === 1 ? 'column' : 'columns' }} · {{ records.length }} {{ records.length === 1 ? 'record' : 'records' }}
      </span>
    </div>

    <UAlert
      v-if="moveError"
      color="error"
      variant="subtle"
      icon="i-lucide-alert-circle"
      title="Failed to move record"
      :description="moveError"
      :close="{ onClick: () => { moveError = null; } }"
    />

    <UEmpty
      v-if="groupFieldOptions.length === 0"
      icon="i-lucide-columns-3"
      title="Kanban view unavailable"
      description="This model has no selection or relational fields to group records by."
    />

    <UEmpty
      v-else-if="!loading && records.length === 0"
      icon="i-lucide-inbox"
      title="No records found"
      description="No records match your active search or filter."
    />

    <div
      v-else
      class="flex gap-4 items-start overflow-x-auto pb-2 snap-x"
    >
      <div
        v-for="col in columns"
        :key="col.key"
        class="flex flex-col gap-3 rounded-lg border border-default bg-elevated/40 p-3 min-w-[260px] w-[280px] shrink-0 snap-start"
      >
        <div class="flex items-center justify-between gap-2 px-1">
          <h3 class="text-sm font-semibold truncate">
            {{ col.label }}
          </h3>
          <UBadge
            :label="String(col.records.length)"
            color="neutral"
            variant="subtle"
            size="xs"
          />
        </div>

        <div v-if="col.records.length === 0" class="py-6 text-center text-xs text-muted">
          No records in this column
        </div>

        <div v-else class="flex flex-col gap-2.5">
          <UCard
            v-for="row in col.records"
            :key="String(row.id)"
            class="shadow-xs"
            :class="rowIsArchived(row) ? 'opacity-60' : ''"
          >
            <div class="flex flex-col gap-2">
              <div class="flex items-start justify-between gap-2">
                <NuxtLink
                  :to="`/app/${actionXmlId}/${row.id}`"
                  class="text-sm font-medium hover:underline line-clamp-2"
                >
                  {{ cardTitle(row) }}
                </NuxtLink>
                <UButton
                  :to="`/app/${actionXmlId}/${row.id}`"
                  icon="i-lucide-arrow-up-right"
                  color="neutral"
                  variant="ghost"
                  size="xs"
                  aria-label="Open record"
                />
              </div>

              <div v-if="rowIsArchived(row)">
                <UBadge :label="t('archive.archivedBadge')" color="warning" variant="subtle" size="xs" />
              </div>

              <div v-if="cardFields.length > 0" class="flex flex-col gap-1 text-xs">
                <div
                  v-for="field in cardFields"
                  :key="field"
                  class="flex items-center justify-between gap-2"
                >
                  <span class="text-muted truncate">{{ fieldsMeta[field]?.string || field }}</span>
                  <span class="font-medium text-right truncate">
                    {{ formatCardValue(row, field) }}
                  </span>
                </div>
              </div>

              <div v-if="!moveLocked" class="pt-2 border-t border-default/60 flex items-center justify-between gap-2">
                <span class="text-[11px] text-muted shrink-0">Move to</span>
                <USelect
                  :model-value="col.key"
                  :items="moveTargetOptions"
                  value-key="value"
                  label-key="label"
                  size="xs"
                  class="w-full"
                  :disabled="movingRecordId === Number(row.id)"
                  @update:model-value="(val) => moveRecord(row, String(val))"
                />
              </div>
            </div>
          </UCard>
        </div>
      </div>
    </div>
  </div>
</template>
