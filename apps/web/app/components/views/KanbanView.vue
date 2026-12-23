<script setup lang="ts">
import type { FieldMeta } from '~/components/record/FieldInput.vue';
import type { ButtonInfo } from '~/composables/useRecordButtons';
import type { CardLine } from '~/utils/viewCards';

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
  /** what a card shows, from the stored kanban view; empty: the first list fields */
  cardLines?: CardLine[];
  /** a list of things to do: empty columns are hidden and each card offers its next step */
  workQueue?: boolean;
  /** a search or filter narrows the records, so "nothing here" does not mean "all done" */
  filtered?: boolean;
  canWrite?: boolean;
}>();

const emit = defineEmits<{
  updated: [];
}>();

const api = useApi();
const toast = useToast();
const { formatMoney, formatDate, formatNumber } = useFormatters();
const { t } = useI18n();
const { metaLabel, localizeFields } = useMetaLabel();
const { buttonLabel, confirmText } = useRecordButtons();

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
      let label = t('kanban.unassigned');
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

const showEmptyColumns = ref(false);
const hasEmptyColumns = computed(() => columns.value.some((c) => c.records.length === 0));
const visibleColumns = computed(() =>
  props.workQueue && !showEmptyColumns.value ? columns.value.filter((c) => c.records.length > 0) : columns.value);

const moveTargetOptions = computed(() =>
  columns.value.map((c) => ({
    label: c.label,
    value: c.key,
  })),
);

const titleLine = computed(() => props.cardLines?.find((line) => line.widget === 'title') ?? null);

const cardFields = computed<CardLine[]>(() => {
  if (props.cardLines?.length) return props.cardLines.filter((line) => line !== titleLine.value && line.name !== groupByField.value);
  const candidates = props.listFields.filter(
    (f) => f !== groupByField.value && f !== 'name' && f !== 'display_name',
  );
  return candidates.slice(0, 4).map((name) => ({ name }));
});

const isBlank = (value: unknown): boolean =>
  value === null || value === undefined || value === '' || (Array.isArray(value) && value.length === 0);

/** lines of a designed card with nothing to say are left out: a card on a phone has no room for dashes */
function shownLines(row: Record<string, unknown>): CardLine[] {
  return props.cardLines?.length ? cardFields.value.filter((line) => !isBlank(row[line.name])) : cardFields.value;
}

const lineLabel = (line: CardLine): string =>
  line.label ? metaLabel(line.label) : props.fieldsMeta[line.name]?.string || line.name;

function cardTitle(row: Record<string, unknown>): string {
  if (titleLine.value && !isBlank(row[titleLine.value.name])) return formatCardValue(row, titleLine.value.name);
  return recordName(row);
}

function recordName(row: Record<string, unknown>): string {
  const name = row.display_name ?? row.name;
  if (name !== null && name !== undefined && String(name).trim() !== '') {
    return String(name);
  }
  return `#${row.id}`;
}

function formatCardValue(row: Record<string, unknown>, field: string): string {
  return formatValue(props.fieldsMeta[field], row[field], props.m2oLabels);
}

function formatValue(meta: FieldMeta | undefined, val: unknown, names: Record<string, Record<number, string>>): string {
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
      return names[comodel]?.[id] ?? `#${id}`;
    }
    case 'selection': {
      const found = meta.selection?.find(([k]) => k === String(val));
      return found ? found[1] : String(val);
    }
    case 'boolean':
      return val ? t('screen.yes') : t('screen.no');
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
      title: t('kanban.moved'),
      description: t('kanban.movedDesc', { name: cardTitle(row), column: targetCol?.label ?? targetKey }),
      color: 'success',
    });
    emit('updated');
  } catch (err: unknown) {
    moveError.value = err instanceof Error ? err.message : t('kanban.moveFailedDesc');
  } finally {
    movingRecordId.value = null;
  }
}

// Child records shown on a card (a one2many line of the view that names its columns)
const childFields = ref<Record<string, Record<string, FieldMeta>>>({});
const childRows = ref<Record<string, Record<number, Record<string, unknown>>>>({});
const childNames = ref<Record<string, Record<number, string>>>({});
const childError = ref(false);
let childRun = 0;

const idsOf = (value: unknown): number[] => (Array.isArray(value) ? value.filter((v): v is number => typeof v === 'number') : []);

async function readInChunks(model: string, ids: number[], fields: string[]): Promise<Array<Record<string, unknown>>> {
  const chunks: number[][] = [];
  for (let i = 0; i < ids.length; i += 200) chunks.push(ids.slice(i, i + 200));
  const answers = await Promise.all(chunks.map((part) =>
    api.post<{ records: Array<Record<string, unknown>> }>(`/model/${model}/read`, { ids: part, fields })));
  return answers.flatMap((a) => a.records);
}

async function loadChildren(): Promise<void> {
  const current = ++childRun;
  childError.value = false;
  for (const line of props.cardLines ?? []) {
    const meta = props.fieldsMeta[line.name];
    const comodel = meta?.comodel || meta?.relation;
    const ids = [...new Set(props.records.flatMap((row) => idsOf(row[line.name])))];
    if (meta?.type !== 'one2many' || !comodel || !line.columns?.length || ids.length === 0) continue;
    try {
      const { fields } = await api.post<{ fields: Record<string, FieldMeta> }>(`/model/${comodel}/fields_get`, {});
      const columns = line.columns.filter((name) => Boolean(fields[name]));
      const rows = await readInChunks(comodel, ids, columns);
      const wanted = new Map<string, Set<number>>();
      for (const name of columns) {
        const target = fields[name]!.type === 'many2one' ? fields[name]!.comodel || fields[name]!.relation : undefined;
        if (!target) continue;
        const set = wanted.get(target) ?? wanted.set(target, new Set()).get(target)!;
        for (const row of rows) if (typeof row[name] === 'number') set.add(row[name]);
      }
      const names: Record<string, Record<number, string>> = {};
      await Promise.all([...wanted].filter(([, set]) => set.size > 0).map(async ([model, set]) => {
        names[model] = Object.fromEntries((await readInChunks(model, [...set], ['display_name'])).map((r) => [Number(r.id), String(r.display_name)]));
      }));
      if (current !== childRun) return;
      childFields.value = { ...childFields.value, [line.name]: fields };
      childRows.value = { ...childRows.value, [line.name]: Object.fromEntries(rows.map((r) => [Number(r.id), r])) };
      childNames.value = { ...childNames.value, ...names };
    } catch {
      if (current === childRun) childError.value = true;
    }
  }
}

const childMeta = computed(() => Object.fromEntries(Object.entries(childFields.value).map(([name, fields]) => [name, localizeFields(fields)])));

function childLines(row: Record<string, unknown>, line: CardLine): Array<{ id: number; text: string }> {
  return idsOf(row[line.name]).flatMap((id) => {
    const child = childRows.value[line.name]?.[id];
    if (!child) return [];
    const text = (line.columns ?? []).filter((name) => !isBlank(child[name]))
      .map((name) => formatValue(childMeta.value[line.name]?.[name], child[name], childNames.value)).join(' ');
    return [{ id, text }];
  });
}

// Next step of each card: the record's own workflow buttons, so rights, checks and confirmations stay on the server
const steps = ref<Record<number, ButtonInfo>>({});
const stepsError = ref(false);
const runningId = ref<number | null>(null);
const confirming = ref<{ row: Record<string, unknown>; btn: ButtonInfo } | null>(null);
let stepRun = 0;

async function loadSteps(): Promise<void> {
  const current = ++stepRun;
  stepsError.value = false;
  const ids = props.records.filter((row) => !rowIsArchived(row)).map((row) => Number(row.id));
  if (!props.workQueue || !props.stateField || ids.length === 0) {
    steps.value = {};
    return;
  }
  try {
    const { buttons } = await api.post<{ buttons: ButtonInfo[] }>(`/ui/buttons/${props.modelName}`, {});
    const size = buttonProbeChunk(buttons.length);
    const chunks: number[][] = [];
    for (let i = 0; i < ids.length; i += size) chunks.push(ids.slice(i, i + size));
    const nextSteps: Record<number, ButtonInfo> = {};
    // rights and guard only: running every step of every card to see if it would work is too slow for a board, so a
    // rule inside the step (stock, credit limit) shows as a message when it is pressed
    for (const part of chunks) {
      const answer = await api.post<{ buttons: ButtonInfo[] }>(`/ui/buttons/${props.modelName}`, { ids: part, dryRun: false });
      for (const id of part) {
        const step = nextStepButton(answer.buttons, id);
        if (step) nextSteps[id] = step;
      }
      if (current !== stepRun) return;
    }
    steps.value = nextSteps;
  } catch {
    if (current !== stepRun) return;
    steps.value = {};
    stepsError.value = true;
  }
}

watch(() => [props.records, props.cardLines, props.canWrite], () => {
  void loadChildren();
  void loadSteps();
}, { immediate: true });

const confirmOpen = computed({
  get: () => confirming.value !== null,
  set: (open: boolean) => { if (!open) confirming.value = null; },
});

function pressStep(row: Record<string, unknown>): void {
  const btn = steps.value[Number(row.id)];
  if (!btn || runningId.value !== null) return;
  if (recordButtonNeedsConfirm(btn)) confirming.value = { row, btn };
  else void runStep(row, btn);
}

async function runStep(row: Record<string, unknown>, btn: ButtonInfo): Promise<void> {
  const id = Number(row.id);
  if (runningId.value !== null) return;
  runningId.value = id;
  try {
    await api.post(`/model/${props.modelName}/button`, {
      ids: [id],
      ...(btn.action ? { action: btn.action } : { method: btn.method }),
    });
    toast.add({ title: t('kanban.stepDone', { name: buttonLabel(btn) }), description: cardTitle(row), color: 'success' });
  } catch (err: unknown) {
    toast.add({
      title: t('screen.actionFailed'),
      description: err instanceof Error ? metaLabel(err.message) : undefined,
      color: 'error',
    });
  } finally {
    runningId.value = null;
    confirming.value = null;
    // also after a failure: someone else may have moved the record meanwhile
    emit('updated');
  }
}
</script>

<template>
  <div class="flex flex-col gap-4">
    <div class="flex flex-wrap items-center justify-between gap-3" :class="workQueue ? 'max-md:hidden' : ''">
      <div class="flex items-center gap-2">
        <span class="text-xs font-medium text-muted">{{ t('kanban.groupBy') }}</span>
        <USelect
          v-model="groupByField"
          :items="groupFieldOptions"
          value-key="value"
          label-key="label"
          :placeholder="t('kanban.selectField')"
          size="sm"
          class="w-48"
          :disabled="groupFieldOptions.length === 0"
        />
      </div>
      <span v-if="moveLocked && !workQueue" class="text-xs text-muted flex items-center gap-1">
        <UIcon name="i-lucide-info" class="size-3.5" />
        {{ t('kanban.lifecycleHint') }}
      </span>
      <UButton
        v-if="workQueue && hasEmptyColumns"
        :label="showEmptyColumns ? t('kanban.hideEmpty') : t('kanban.showEmpty')"
        color="neutral"
        variant="ghost"
        size="xs"
        @click="showEmptyColumns = !showEmptyColumns"
      />
      <span class="text-xs text-muted">
        {{ t('kanban.counts', { columns: visibleColumns.length, records: records.length }) }}
      </span>
    </div>

    <UAlert
      v-if="moveError"
      color="error"
      variant="subtle"
      icon="i-lucide-alert-circle"
      :title="t('kanban.moveFailed')"
      :description="moveError"
      :close="{ onClick: () => { moveError = null; } }"
    />
    <UAlert v-if="childError" color="warning" variant="subtle" icon="i-lucide-alert-circle" :description="t('kanban.linesFailed')" />
    <UAlert v-if="stepsError" color="warning" variant="subtle" icon="i-lucide-alert-circle" :description="t('kanban.stepsFailed')" />

    <UEmpty
      v-if="groupFieldOptions.length === 0"
      icon="i-lucide-columns-3"
      :title="t('kanban.unavailable')"
      :description="t('kanban.unavailableDesc')"
    />

    <UEmpty
      v-else-if="!loading && records.length === 0"
      :icon="workQueue && !filtered ? 'i-lucide-circle-check' : 'i-lucide-inbox'"
      :title="workQueue && !filtered ? t('kanban.queueDone') : t('kanban.emptyTitle')"
      :description="workQueue && !filtered ? t('kanban.queueDoneDesc') : t('kanban.emptyDesc')"
    >
      <template v-if="workQueue" #actions>
        <UButton :label="t('kanban.refresh')" icon="i-lucide-refresh-cw" color="neutral" variant="outline" @click="emit('updated')" />
      </template>
    </UEmpty>

    <div
      v-else
      class="flex gap-4 items-start md:flex-row md:overflow-x-auto md:snap-x pb-2"
      :class="workQueue ? 'flex-col' : 'overflow-x-auto snap-x'"
    >
      <div
        v-for="col in visibleColumns"
        :key="col.key"
        class="flex flex-col gap-3 rounded-lg border border-default bg-elevated/40 p-3 md:shrink-0 snap-start"
        :class="[workQueue ? 'w-full md:w-[320px]' : 'min-w-[260px] w-[280px] shrink-0', col.records.length === 0 && workQueue ? 'max-md:hidden' : '']"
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
          {{ t('kanban.emptyColumn') }}
        </div>

        <div v-else class="flex flex-col gap-2.5">
          <UCard
            v-for="row in col.records"
            :key="String(row.id)"
            data-testid="kanban-card"
            class="shadow-xs"
            :class="rowIsArchived(row) ? 'opacity-60' : ''"
          >
            <div class="flex flex-col gap-2">
              <div class="flex items-start justify-between gap-2">
                <NuxtLink
                  :to="`/app/${actionXmlId}/${row.id}`"
                  class="font-medium hover:underline"
                  :class="workQueue ? 'text-base' : 'text-sm line-clamp-2'"
                >
                  {{ cardTitle(row) }}
                  <span v-if="titleLine && cardTitle(row) !== recordName(row)" class="block text-xs font-normal text-muted">{{ recordName(row) }}</span>
                </NuxtLink>
                <UButton
                  :to="`/app/${actionXmlId}/${row.id}`"
                  icon="i-lucide-arrow-up-right"
                  color="neutral"
                  variant="ghost"
                  :size="workQueue ? 'md' : 'xs'"
                  :aria-label="t('kanban.openRecord')"
                />
              </div>

              <div v-if="rowIsArchived(row)">
                <UBadge :label="t('archive.archivedBadge')" color="warning" variant="subtle" size="xs" />
              </div>

              <div v-if="shownLines(row).length > 0" class="flex flex-col gap-1.5" :class="workQueue ? 'text-sm' : 'text-xs'">
                <template v-for="line in shownLines(row)" :key="line.name">
                  <ul v-if="fieldsMeta[line.name]?.type === 'one2many'" class="flex flex-col gap-1 border-y border-default py-2">
                    <li v-for="child in childLines(row, line)" :key="child.id" class="font-medium">{{ child.text }}</li>
                  </ul>
                  <UButton
                    v-else-if="line.widget === 'phone' && telHref(row[line.name])"
                    :to="telHref(row[line.name])!"
                    external
                    icon="i-lucide-phone"
                    :label="String(row[line.name])"
                    color="neutral"
                    variant="outline"
                    class="min-h-11"
                    block
                  />
                  <UButton
                    v-else-if="line.widget === 'url' && safeWebUrl(row[line.name])"
                    :to="safeWebUrl(row[line.name])!"
                    target="_blank"
                    rel="noopener noreferrer"
                    icon="i-lucide-external-link"
                    :label="line.label ? metaLabel(line.label) : t('kanban.openLink')"
                    color="neutral"
                    variant="outline"
                    class="min-h-11"
                    block
                  />
                  <div v-else-if="line.widget === 'text'">
                    <span class="block text-xs text-muted">{{ lineLabel(line) }}</span>
                    <span class="whitespace-pre-line">{{ formatCardValue(row, line.name) }}</span>
                  </div>
                  <div v-else class="flex items-center justify-between gap-2">
                    <span class="text-muted truncate">{{ lineLabel(line) }}</span>
                    <span class="font-medium text-right truncate">
                      {{ formatCardValue(row, line.name) }}
                    </span>
                  </div>
                </template>
              </div>

              <UButton
                v-if="steps[Number(row.id)]"
                data-testid="card-next-step"
                :label="buttonLabel(steps[Number(row.id)]!)"
                color="primary"
                size="lg"
                class="min-h-12"
                block
                :loading="runningId === Number(row.id)"
                :disabled="loading || runningId !== null"
                @click="pressStep(row)"
              />

              <div v-if="!moveLocked && canWrite !== false" class="pt-2 border-t border-default/60 flex items-center justify-between gap-2">
                <span class="text-[11px] text-muted shrink-0">{{ t('kanban.moveTo') }}</span>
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

    <slot name="footer" />

    <UModal
      v-model:open="confirmOpen"
      :title="t('staff.confirmActionTitle', { action: buttonLabel(confirming?.btn ?? null) })"
      :description="confirmText(confirming?.btn ?? null)"
    >
      <template #footer>
        <div class="flex justify-end gap-2 w-full">
          <UButton :label="t('common.cancel')" color="neutral" variant="ghost" class="min-h-11" @click="confirming = null" />
          <UButton
            data-testid="confirm-action"
            :label="buttonLabel(confirming?.btn ?? null)"
            class="min-h-11"
            :loading="runningId !== null"
            @click="confirming && runStep(confirming.row, confirming.btn)"
          />
        </div>
      </template>
    </UModal>
  </div>
</template>
