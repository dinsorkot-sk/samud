<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui';
import type { FieldMeta } from './FieldInput.vue';
import FieldInput from './FieldInput.vue';

export type One2ManyCommand =
  | { op: 'create'; values: Record<string, unknown> }
  | { op: 'update'; id: number; values: Record<string, unknown> }
  | { op: 'delete'; id: number };

interface ViewNode {
  tag: string;
  attrs?: Record<string, unknown>;
  children?: ViewNode[];
}

interface LineRow {
  _key: string;
  id: number | null;
  values: Record<string, unknown>;
  dirty: Set<string>;
  _deleted: boolean;
}

const props = withDefaults(
  defineProps<{
    fieldName: string;
    comodel: string;
    label?: string;
    recordIds: number[];
    commands?: One2ManyCommand[];
    readonly?: boolean;
  }>(),
  {
    label: undefined,
    commands: () => [],
    readonly: false,
  },
);

const emit = defineEmits<{
  'update:commands': [commands: One2ManyCommand[]];
  'change': [fieldName: string, commands: One2ManyCommand[]];
}>();

const api = useApi();

const loading = ref(false);
const addingLine = ref(false);
const loadError = ref<string | null>(null);
const columnNames = ref<string[]>([]);
const fieldsMeta = ref<Record<string, FieldMeta>>({});
const rows = ref<LineRow[]>([]);
let keySeq = 0;

// A child model that archives has a flag column. It shows as read-only and is never sent with the parent's save: a line is
// archived from its own form. Computed, readonly, and engine-managed fields are likewise never written in O2M commands.
const NEVER_WRITTEN = new Set(['id', 'display_name', 'write_date', 'create_date']);
const archiveField = computed(() => archiveFieldOf(fieldsMeta.value));

function isFieldWritable(field: string): boolean {
  if (NEVER_WRITTEN.has(field) || field === archiveField.value) return false;
  const meta = fieldsMeta.value[field];
  if (!meta) return false;
  return !meta.readonly && !meta.relatedOrComputed;
}

function writableLineValues(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(raw)) {
    if (!isFieldWritable(field)) continue;
    out[field] = value;
  }
  return withoutArchiveFlag(out, archiveField.value);
}

const cellDisabled = (col: string): boolean => props.readonly || !isFieldWritable(col);

function extractViewFields(node: ViewNode | undefined, out: string[] = []): string[] {
  if (!node) return out;
  if (node.tag === 'field' && typeof node.attrs?.name === 'string') {
    if (!out.includes(node.attrs.name)) {
      out.push(node.attrs.name);
    }
  }
  for (const child of node.children ?? []) {
    extractViewFields(child, out);
  }
  return out;
}

function buildCommands(): One2ManyCommand[] {
  const cmds: One2ManyCommand[] = [];
  for (const row of rows.value) {
    if (row._deleted) {
      if (row.id !== null) {
        cmds.push({ op: 'delete', id: row.id });
      }
      continue;
    }
    if (row.id === null) {
      cmds.push({ op: 'create', values: writableLineValues(row.values) });
    } else if (row.dirty.size > 0) {
      const patch: Record<string, unknown> = {};
      for (const field of row.dirty) {
        patch[field] = row.values[field];
      }
      const values = writableLineValues(patch);
      if (Object.keys(values).length > 0) {
        cmds.push({ op: 'update', id: row.id, values });
      }
    }
  }
  return cmds;
}

function emitCommands(): void {
  const cmds = buildCommands();
  emit('update:commands', cmds);
  emit('change', props.fieldName, cmds);
}

async function loadMetadataAndRows(): Promise<void> {
  if (!props.comodel) return;
  loading.value = true;
  loadError.value = null;
  try {
    const [viewRes, fieldsRes] = await Promise.all([
      api.get<{ arch: ViewNode; fields: Record<string, FieldMeta> }>(`/ui/view/${props.comodel}/list`),
      api.post<{ fields: Record<string, FieldMeta> }>(`/model/${props.comodel}/fields_get`, {}),
    ]);
    const extracted = extractViewFields(viewRes.arch);
    const mergedFields: Record<string, FieldMeta> = { ...fieldsRes.fields };
    for (const [name, viewMeta] of Object.entries(viewRes.fields ?? {})) {
      const baseMeta = mergedFields[name];
      mergedFields[name] = {
        ...baseMeta,
        ...viewMeta,
        readonly: Boolean(baseMeta?.readonly || viewMeta.readonly),
        relatedOrComputed: Boolean(baseMeta?.relatedOrComputed || viewMeta.relatedOrComputed),
      };
    }
    fieldsMeta.value = mergedFields;
    columnNames.value = extracted.filter((name) => Boolean(mergedFields[name]));

    if (props.recordIds.length > 0 && columnNames.value.length > 0) {
      const readRes = await api.post<{ records: Array<Record<string, unknown>> }>(
        `/model/${props.comodel}/read`,
        { ids: props.recordIds, fields: columnNames.value },
      );
      rows.value = readRes.records.map((rec) => {
        const values: Record<string, unknown> = {};
        for (const col of columnNames.value) {
          values[col] = rec[col] ?? null;
        }
        return {
          _key: `existing-${String(rec.id)}-${++keySeq}`,
          id: Number(rec.id),
          values,
          dirty: new Set<string>(),
          _deleted: false,
        };
      });
    } else {
      rows.value = [];
    }
  } catch (err: unknown) {
    loadError.value = err instanceof Error ? err.message : 'Unable to load line items.';
  } finally {
    loading.value = false;
  }
}

watch(
  () => [props.comodel, props.recordIds.join(',')] as const,
  () => {
    void loadMetadataAndRows();
  },
  { immediate: true },
);

const visibleRows = computed(() => rows.value.filter((r) => !r._deleted));

const tableColumns = computed<TableColumn<LineRow>[]>(() => {
  const cols: TableColumn<LineRow>[] = columnNames.value.map((name) => ({
    id: name,
    header: fieldsMeta.value[name]?.string || name,
  }));
  if (!props.readonly) {
    cols.push({ id: 'actions', header: () => null });
  }
  return cols;
});

async function addLine(): Promise<void> {
  if (props.readonly || columnNames.value.length === 0) return;
  addingLine.value = true;
  try {
    let defaults: Record<string, unknown> = {};
    try {
      const res = await api.post<{ values: Record<string, unknown> }>(
        `/model/${props.comodel}/default_get`,
        { fields: columnNames.value },
      );
      defaults = res.values ?? {};
    } catch {
      // Fall back to empty defaults if default_get fails
    }
    const values: Record<string, unknown> = {};
    for (const col of columnNames.value) {
      values[col] = defaults[col] ?? null;
    }
    rows.value.push({
      _key: `new-${++keySeq}`,
      id: null,
      values,
      dirty: new Set(columnNames.value.filter(isFieldWritable)),
      _deleted: false,
    });
    emitCommands();
  } finally {
    addingLine.value = false;
  }
}

function updateCell(row: LineRow, col: string, value: unknown): void {
  row.values[col] = value;
  row.dirty.add(col);
  emitCommands();
}

function removeLine(row: LineRow): void {
  if (row.id === null) {
    rows.value = rows.value.filter((r) => r._key !== row._key);
  } else {
    row._deleted = true;
  }
  emitCommands();
}
</script>

<template>
  <div class="flex flex-col gap-3">
    <div class="flex items-center justify-between gap-2">
      <h3 class="text-sm font-semibold">
        {{ label || fieldName }}
      </h3>
      <UButton
        v-if="!readonly"
        label="Add Line"
        icon="i-lucide-plus"
        size="xs"
        color="primary"
        variant="subtle"
        :loading="addingLine"
        @click="addLine"
      />
    </div>

    <UAlert
      v-if="loadError"
      color="error"
      variant="subtle"
      icon="i-lucide-alert-circle"
      title="Failed to load lines"
      :description="loadError"
    />

    <div v-else-if="visibleRows.length === 0 && !loading" class="text-xs text-muted border border-dashed border-default rounded-lg p-4 text-center">
      No lines added yet.
    </div>

    <template v-else>
      <div class="hidden md:block overflow-x-auto">
        <UTable :data="visibleRows" :columns="tableColumns" :loading="loading">
          <template v-for="col in columnNames" :key="col" #[`${col}-cell`]="{ row }">
            <div class="min-w-28">
              <FieldInput
                :field-name="col"
                :field-meta="fieldsMeta[col] ?? { type: 'char', string: col }"
                :model-value="row.original.values[col]"
                :disabled="cellDisabled(col)"
                hide-label
                @update:model-value="(val: unknown) => updateCell(row.original, col, val)"
              />
            </div>
          </template>

          <template v-if="!readonly" #actions-cell="{ row }">
            <div class="flex justify-end">
              <UButton
                icon="i-lucide-trash-2"
                aria-label="Delete line"
                size="xs"
                color="error"
                variant="ghost"
                @click="removeLine(row.original)"
              />
            </div>
          </template>
        </UTable>
      </div>

      <div class="flex flex-col gap-2 md:hidden">
        <UCard v-for="row in visibleRows" :key="row._key">
          <div class="flex flex-col gap-3">
            <FieldInput
              v-for="col in columnNames"
              :key="col"
              :field-name="col"
              :field-meta="fieldsMeta[col] ?? { type: 'char', string: col }"
              :model-value="row.values[col]"
              :disabled="cellDisabled(col)"
              @update:model-value="(val: unknown) => updateCell(row, col, val)"
            />

            <div v-if="!readonly" class="flex justify-end">
              <UButton
                label="Delete"
                icon="i-lucide-trash-2"
                size="xs"
                color="error"
                variant="subtle"
                @click="removeLine(row)"
              />
            </div>
          </div>
        </UCard>
      </div>
    </template>
  </div>
</template>
