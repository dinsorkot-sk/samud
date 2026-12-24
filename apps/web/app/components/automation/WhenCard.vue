<script setup lang="ts">
import { type ModelFields, type RuleDraft, type RuleEvent, type RuleField, type RuleMeta } from '~/utils/automation';

const props = defineProps<{ meta: RuleMeta; info: ModelFields | null; fields: RuleField[] }>();
const draft = defineModel<RuleDraft>({ required: true });
const emit = defineEmits<{ model: [] }>();
const { t, documentLabel, locale } = useAutomation();

const kinds = computed(() => (['event', 'date', ...(props.meta.todos ? ['schedule'] as const : [])] as const).map((value) => ({ value, label: t(`automation.kinds.${value}`) })));
const documents = computed(() => props.meta.models.map((item) => ({ value: item.model, label: documentLabel(item.model, item.string) })).sort((a, b) => a.label.localeCompare(b.label, locale.value)));
const events = computed(() => (['create', 'state', 'change', 'create_or_write', 'write'] as const)
  .filter((value) => value !== 'state' || !props.info || props.info.stateField).map((value) => ({ value, label: t(`automation.events.${value}`) })));
const states = computed(() => (props.fields.find((field) => field.name === props.info?.stateField)?.selection ?? []).map(([value, label]) => ({ value, label })));
const choices = computed(() => props.fields.filter((field) => field.watchable).map((field) => ({ value: field.name, label: field.string })));
const dates = computed(() => props.fields.filter((field) => field.type === 'date' || field.type === 'datetime').map((field) => ({ value: field.name, label: field.string })));
const weekdays = computed(() => ([1, 2, 3, 4, 5, 6, 0] as const).map((value) => ({ value, label: t(`automation.say.weekday.${value}`) })));
const every = computed(() => [{ value: 'day' as const, label: t('automation.everyDay') }, { value: 'week' as const, label: t('automation.everyWeek') }]);
const sides = computed(() => [{ value: 'before' as const, label: t('automation.dateBefore') }, { value: 'on' as const, label: t('automation.dateOn') }, { value: 'after' as const, label: t('automation.dateAfter') }]);
const offset = computed(() => draft.value.date?.offsetDays ?? 0);
const side = computed(() => (offset.value === 0 ? 'on' : offset.value < 0 ? 'before' : 'after'));

function setKind(kind: RuleDraft['kind']): void {
  if (kind === draft.value.kind) return;
  draft.value.kind = kind;
  if (kind === 'event') draft.value.event ??= 'create';
  if (kind === 'date') draft.value.date ??= { field: dates.value.length === 1 ? dates.value[0]!.value : '', offsetDays: 0 };
  if (kind === 'schedule') {
    draft.value.schedule ??= { every: 'week', weekday: 1, time: '09:00' };
    draft.value.steps = draft.value.steps.filter((step) => step.type === 'todo' && step.user.kind !== 'field');
  }
}
/** Fields belong to a document, so another document starts its conditions and steps again. */
function setModel(model: string): void {
  if (model === draft.value.model) return;
  draft.value.model = model;
  draft.value.stateValue = undefined;
  draft.value.changeField = undefined;
  if (draft.value.event === 'state') draft.value.event = 'create';
  if (draft.value.date) draft.value.date.field = '';
  draft.value.conditions = [];
  draft.value.steps = draft.value.steps.filter((step) => step.type === 'todo' || step.type === 'message')
    .map((step) => (step.type === 'todo' && step.user.kind === 'field' ? { ...step, user: { kind: 'actor' } } : step));
  emit('model');
}
function setDays(value: number): void {
  if (draft.value.date) draft.value.date.offsetDays = side.value === 'before' ? -value : value;
}
function setEvery(value: 'day' | 'week'): void {
  draft.value.schedule!.every = value;
  if (value === 'week') draft.value.schedule!.weekday ??= 1;
}
</script>

<template>
  <div class="space-y-3">
    <UFormField :label="t('automation.kind')">
      <USelect :model-value="draft.kind" :items="kinds" class="w-full" @update:model-value="setKind($event as RuleDraft['kind'])" />
    </UFormField>
    <template v-if="draft.kind === 'schedule' && draft.schedule">
      <div class="grid gap-3 sm:grid-cols-3">
        <UFormField :label="t('automation.every')"><USelect :model-value="draft.schedule.every" :items="every" class="w-full" @update:model-value="setEvery($event as 'day' | 'week')" /></UFormField>
        <UFormField v-if="draft.schedule.every === 'week'" :label="t('automation.weekday')"><USelect :model-value="draft.schedule.weekday as 0 | undefined" :items="weekdays" class="w-full" @update:model-value="draft.schedule.weekday = Number($event)" /></UFormField>
        <UFormField :label="t('automation.time')"><UInput v-model="draft.schedule.time" type="time" class="w-full" /></UFormField>
      </div>
      <p class="text-xs text-muted">{{ t('automation.zone', { zone: meta.timezone }) }}</p>
    </template>
    <template v-else>
      <div class="grid gap-3 sm:grid-cols-2">
        <UFormField :label="t('automation.document')">
          <USelectMenu
            :model-value="draft.model" :items="documents" value-key="value" :placeholder="t('automation.pickDocument')" :search-input="{ placeholder: t('automation.search') }"
            :aria-label="t('automation.document')" class="w-full" @update:model-value="setModel($event as string)"
          />
        </UFormField>
        <UFormField v-if="draft.kind === 'event'" :label="t('automation.happens')">
          <USelect :model-value="draft.event" :items="events" :disabled="!draft.model" class="w-full" @update:model-value="draft.event = $event as RuleEvent" />
        </UFormField>
        <UFormField v-if="draft.kind === 'event' && draft.event === 'state'" :label="t('automation.status')">
          <USelect v-model="draft.stateValue" :items="states" :placeholder="t('automation.pickStatus')" class="w-full" />
        </UFormField>
        <UFormField v-if="draft.kind === 'event' && draft.event === 'change'" :label="t('automation.field')">
          <USelectMenu
            v-model="draft.changeField" :items="choices" value-key="value" :placeholder="t('automation.pickField')" :search-input="{ placeholder: t('automation.search') }"
            :aria-label="t('automation.field')" class="w-full"
          />
        </UFormField>
        <template v-if="draft.kind === 'date' && draft.date">
          <UFormField :label="t('automation.dateField')">
            <USelect :model-value="draft.date.field || undefined" :items="dates" :disabled="!draft.model" :placeholder="t('automation.pick')" class="w-full" @update:model-value="draft.date.field = $event as string" />
          </UFormField>
          <UFormField :label="t('automation.dateWhen')">
            <USelect
              :model-value="side" :items="sides" class="w-full"
              @update:model-value="draft.date.offsetDays = $event === 'on' ? 0 : (Math.abs(offset) || 3) * ($event === 'before' ? -1 : 1)"
            />
          </UFormField>
          <UFormField v-if="side !== 'on'" :label="t('automation.days')">
            <UInput :model-value="Math.abs(offset)" type="number" min="1" max="365" step="1" class="w-full" @change="setDays(Math.max(1, Math.round(Number(($event.target as HTMLInputElement).value)) || 1))" />
          </UFormField>
        </template>
      </div>
      <p v-if="draft.kind === 'date'" class="text-xs text-muted">{{ t('automation.dateHint') }}</p>
      <p v-else-if="draft.event === 'write' || draft.event === 'create_or_write'" class="text-xs text-warning">{{ t('automation.writeHint') }}</p>
    </template>
  </div>
</template>
