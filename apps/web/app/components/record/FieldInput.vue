<script setup lang="ts">
import {
  CalendarDate,
  DateFormatter,
  Time,
  type ZonedDateTime,
  getLocalTimeZone,
  parseAbsoluteToLocal,
  parseDate,
  toCalendarDate,
  toCalendarDateTime,
  toTime,
  toZoned,
  today,
} from '@internationalized/date';

export interface FieldMeta {
  type: string;
  string?: string;
  required?: boolean;
  readonly?: boolean;
  help?: string;
  selection?: ReadonlyArray<readonly [string, string]>;
  comodel?: string;
  relation?: string;
  relatedOrComputed?: boolean;
  digits?: [number, number];
  groups?: string[];
}

interface SelectOption {
  label: string;
  value: string | number;
}

const props = withDefaults(
  defineProps<{
    fieldName: string;
    fieldMeta: FieldMeta;
    modelValue: unknown;
    disabled?: boolean;
    hideLabel?: boolean;
    displayLabel?: string;
    nodeGroups?: string[];
    /** shown under the field (red) — e.g. a required value missing on save */
    error?: string;
  }>(),
  {
    error: undefined,
    disabled: false,
    hideLabel: false,
    displayLabel: undefined,
    nodeGroups: undefined,
  },
);

const emit = defineEmits<{
  'update:modelValue': [value: unknown];
  'change': [fieldName: string, value: unknown];
}>();

const api = useApi();
const auth = useAuthStore();
const { t, locale } = useI18n();

const isVisible = computed(() => {
  const requiredGroups = props.nodeGroups?.length
    ? props.nodeGroups
    : props.fieldMeta.groups;
  if (!requiredGroups || requiredGroups.length === 0) return true;
  const userGroups = auth.me.value?.groups ?? [];
  return requiredGroups.some((g) => userGroups.includes(g));
});

const isReadonly = computed(() => Boolean(props.disabled || props.fieldMeta.readonly));
const labelText = computed(() => props.fieldMeta.string || props.fieldName);
const comodel = computed(() => props.fieldMeta.comodel || props.fieldMeta.relation || '');

// Selection options
const selectionItems = computed<SelectOption[]>(() =>
  (props.fieldMeta.selection ?? []).map(([value, label]) => ({
    value,
    label,
  })),
);

// Many2one async search state
const m2oItems = ref<Array<{ label: string; value: number }>>([]);
const m2oLoading = ref(false);
const m2oSearchTerm = ref('');
/** the menu fixes its text when it mounts: draw it again once the name of the current record has arrived */
const m2oRender = ref(0);
const m2oLabel = computed(() => m2oItems.value.find((item) => item.value === props.modelValue)?.label ?? '');
let m2oSearchTimer: ReturnType<typeof setTimeout> | null = null;

async function ensureM2oLabel(id: number): Promise<void> {
  if (!comodel.value) return;
  if (m2oItems.value.some((item) => item.value === id)) return;
  if (props.displayLabel) {
    m2oItems.value = [{ label: props.displayLabel, value: id }, ...m2oItems.value];
    return;
  }
  try {
    const res = await api.post<{ records: Array<{ id: number; display_name?: string }> }>(
      `/model/${comodel.value}/read`,
      { ids: [id], fields: ['display_name'] },
    );
    const rec = res.records[0];
    if (rec) {
      m2oItems.value = [
        { label: String(rec.display_name ?? rec.id), value: rec.id },
        ...m2oItems.value.filter((i) => i.value !== rec.id),
      ];
    }
  } catch (err: unknown) {
    m2oItems.value = [{ label: isPermissionDeniedError(err) ? t('screen.noAccessValue') : `#${id}`, value: id }, ...m2oItems.value];
  }
  m2oRender.value += 1;
}

async function searchM2o(term: string): Promise<void> {
  if (!comodel.value) return;
  m2oLoading.value = true;
  try {
    const res = await api.post<{ records: Array<{ id: number; display_name: string }> }>(
      `/model/${comodel.value}/name_search`,
      { name: term, limit: 20 },
    );
    const fetched = res.records.map((r) => ({ label: r.display_name, value: r.id }));
    const currentId = typeof props.modelValue === 'number' ? props.modelValue : null;
    if (currentId !== null && !fetched.some((i) => i.value === currentId)) {
      const existing = m2oItems.value.find((i) => i.value === currentId);
      if (existing) fetched.unshift(existing);
    }
    m2oItems.value = fetched;
  } catch {
    // Keep existing items on transient search error
  } finally {
    m2oLoading.value = false;
  }
}

watch(
  () => props.modelValue,
  (val) => {
    if (props.fieldMeta.type === 'many2one' && typeof val === 'number' && val > 0) {
      void ensureM2oLabel(val);
    }
  },
  { immediate: true },
);

watch(m2oSearchTerm, (term) => {
  if (props.fieldMeta.type !== 'many2one') return;
  if (m2oSearchTimer) clearTimeout(m2oSearchTimer);
  m2oSearchTimer = setTimeout(() => {
    void searchM2o(term);
  }, 250);
});

onBeforeUnmount(() => {
  if (m2oSearchTimer) clearTimeout(m2oSearchTimer);
});

function emitValue(next: unknown): void {
  emit('update:modelValue', next);
  emit('change', props.fieldName, next);
}

// Typed bindings for individual input types
const textValue = computed({
  get: () => (props.modelValue === null || props.modelValue === undefined ? '' : String(props.modelValue)),
  set: (val: string) => emitValue(val),
});

const numberValue = computed({
  get: () => {
    if (props.modelValue === null || props.modelValue === undefined || props.modelValue === '') return undefined;
    const n = Number(props.modelValue);
    return Number.isFinite(n) ? n : undefined;
  },
  set: (val: number | undefined) => emitValue(val ?? 0),
});

const boolValue = computed({
  get: () => Boolean(props.modelValue),
  set: (val: boolean) => emitValue(val),
});

const dateOpen = ref(false);

const calendarValue = computed<CalendarDate | undefined>({
  get: () => {
    if (typeof props.modelValue !== 'string' || !props.modelValue) return undefined;
    try {
      return parseDate(props.modelValue.slice(0, 10));
    } catch {
      return undefined;
    }
  },
  set: (val: CalendarDate | undefined) => {
    emitValue(val ? val.toString() : null);
    dateOpen.value = false;
  },
});

const dateLabel = computed(() => {
  const value = calendarValue.value;
  if (!value) return '';
  return new DateFormatter(locale.value, { dateStyle: 'medium' }).format(value.toDate(getLocalTimeZone()));
});

// Datetimes are stored as UTC ISO strings and edited in the browser's local time zone.
const datetimeOpen = ref(false);

const zonedValue = computed<ZonedDateTime | undefined>(() => {
  if (typeof props.modelValue !== 'string' || !props.modelValue) return undefined;
  try {
    const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(props.modelValue) ? props.modelValue : `${props.modelValue}Z`;
    return parseAbsoluteToLocal(iso.replace(' ', 'T'));
  } catch {
    return undefined;
  }
});

function emitZoned(date: CalendarDate, time: Time): void {
  const zoned = toZoned(toCalendarDateTime(date, time), getLocalTimeZone());
  emitValue(zoned.toDate().toISOString());
}

const datetimeDate = computed<CalendarDate | undefined>({
  get: () => (zonedValue.value ? toCalendarDate(zonedValue.value) : undefined),
  set: (val: CalendarDate | undefined) => {
    if (!val) {
      emitValue(null);
      return;
    }
    emitZoned(val, zonedValue.value ? toTime(zonedValue.value) : new Time(0, 0));
  },
});

const datetimeTime = computed<Time | undefined>({
  get: () => (zonedValue.value ? toTime(zonedValue.value) : undefined),
  set: (val: Time | undefined) => {
    const date = datetimeDate.value ?? today(getLocalTimeZone());
    emitZoned(date, val ?? new Time(0, 0));
  },
});

const datetimeLabel = computed(() => {
  const value = zonedValue.value;
  if (!value) return '';
  return new DateFormatter(locale.value, { dateStyle: 'medium', timeStyle: 'short' }).format(value.toDate());
});

const selectionValue = computed({
  get: () => (props.modelValue === null || props.modelValue === undefined ? undefined : String(props.modelValue)),
  set: (val: string | undefined) => emitValue(val ?? null),
});

const m2oValue = computed({
  get: () => (typeof props.modelValue === 'number' ? props.modelValue : undefined),
  set: (val: number | undefined) => emitValue(val ?? null),
});

const numberStep = computed(() => {
  if (props.fieldMeta.type === 'integer') return 1;
  if (props.fieldMeta.digits) return 10 ** -props.fieldMeta.digits[1];
  return 0.01;
});
</script>

<template>
  <UFormField
    v-if="isVisible"
    :label="hideLabel ? undefined : labelText"
    :name="fieldName"
    :required="fieldMeta.required && !isReadonly"
    :help="hideLabel ? undefined : fieldMeta.help"
    :error="error || undefined"
    :data-field="fieldName"
  >
    <UTextarea
      v-if="fieldMeta.type === 'text' || fieldMeta.type === 'html'"
      v-model="textValue"
      :disabled="isReadonly"
      :rows="3"
      class="w-full"
    />

    <UInputNumber
      v-else-if="fieldMeta.type === 'integer' || fieldMeta.type === 'float' || fieldMeta.type === 'monetary'"
      v-model="numberValue"
      :step="numberStep"
      :disabled="isReadonly"
      class="w-full"
    />

    <USwitch
      v-else-if="fieldMeta.type === 'boolean'"
      v-model="boolValue"
      :disabled="isReadonly"
    />

    <div v-else-if="fieldMeta.type === 'date'" class="flex w-full items-center gap-1">
      <UPopover v-model:open="dateOpen" :disabled="isReadonly" class="flex-1">
        <UButton
          color="neutral"
          variant="outline"
          icon="i-lucide-calendar"
          :disabled="isReadonly"
          class="w-full justify-start"
          :class="dateLabel ? '' : 'text-dimmed'"
          :aria-label="labelText"
        >
          {{ dateLabel || '—' }}
        </UButton>
        <template #content>
          <UCalendar v-model="calendarValue" class="p-2" />
        </template>
      </UPopover>
      <UButton
        v-if="calendarValue && !isReadonly && !fieldMeta.required"
        color="neutral"
        variant="ghost"
        icon="i-lucide-x"
        :aria-label="t('screen.clearField', { name: labelText })"
        @click="calendarValue = undefined"
      />
    </div>

    <div v-else-if="fieldMeta.type === 'datetime'" class="flex w-full items-center gap-1">
      <UPopover v-model:open="datetimeOpen" :disabled="isReadonly" class="flex-1">
        <UButton
          color="neutral"
          variant="outline"
          icon="i-lucide-calendar-clock"
          :disabled="isReadonly"
          class="w-full justify-start"
          :class="datetimeLabel ? '' : 'text-dimmed'"
          :aria-label="labelText"
        >
          {{ datetimeLabel || '—' }}
        </UButton>
        <template #content>
          <div class="flex flex-col gap-2 p-2">
            <UCalendar v-model="datetimeDate" />
            <div class="flex items-center gap-2">
              <UInputTime v-model="datetimeTime" :hour-cycle="24" class="flex-1" />
              <UButton
                color="neutral"
                variant="soft"
                icon="i-lucide-check"
                :aria-label="t('screen.doneField', { name: labelText })"
                @click="datetimeOpen = false"
              />
            </div>
          </div>
        </template>
      </UPopover>
      <UButton
        v-if="zonedValue && !isReadonly && !fieldMeta.required"
        color="neutral"
        variant="ghost"
        icon="i-lucide-x"
        :aria-label="t('screen.clearField', { name: labelText })"
        @click="datetimeDate = undefined"
      />
    </div>

    <USelect
      v-else-if="fieldMeta.type === 'selection'"
      v-model="selectionValue"
      :items="selectionItems"
      value-key="value"
      label-key="label"
      :disabled="isReadonly"
      :placeholder="isReadonly ? '-' : t('screen.selectPlaceholder')"
      class="w-full"
    />

    <UInput
      v-else-if="fieldMeta.type === 'many2one' && isReadonly"
      :model-value="m2oLabel"
      disabled
      class="w-full"
    />

    <UInputMenu
      v-else-if="fieldMeta.type === 'many2one'"
      :key="m2oRender"
      v-model="m2oValue"
      v-model:search-term="m2oSearchTerm"
      :items="m2oItems"
      value-key="value"
      label-key="label"
      :loading="m2oLoading"
      :placeholder="t('screen.searchPlaceholder')"
      class="w-full"
      @update:open="(open: boolean) => { if (open && m2oItems.length === 0) void searchM2o(m2oSearchTerm); }"
    />

    <UInput
      v-else-if="fieldMeta.type === 'char' && isReadonly && paymentStateKey(fieldName, modelValue)"
      :model-value="t(paymentStateKey(fieldName, modelValue)!)"
      disabled
      class="w-full"
    />

    <UInput
      v-else-if="fieldMeta.type === 'char'"
      v-model="textValue"
      :disabled="isReadonly"
      class="w-full"
    />

    <div v-else class="text-xs text-muted py-1.5 px-2 rounded border border-default bg-elevated">
      {{ modelValue ?? '-' }}
    </div>
  </UFormField>
</template>
