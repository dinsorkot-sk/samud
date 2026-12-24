<script setup lang="ts">
import { NUMBER_TYPES, type RuleField, type RuleValue } from '~/utils/automation';

type Value = RuleValue | { days: number } | undefined;
const props = defineProps<{ field: RuleField | undefined; label: string; records: Record<string, string>; /** a date may be counted from the day the rule runs */ relative?: boolean }>();
const value = defineModel<Value>({ required: true });
const emit = defineEmits<{ named: [key: string, name: string] }>();

const { t } = useI18n();
const days = computed(() => (typeof value.value === 'object' ? value.value.days : null));
const yesNo = computed(() => [{ value: true, label: t('automation.yes') }, { value: false, label: t('automation.no') }]);
const dateModes = computed(() => [{ value: 'days', label: t('automation.daysAfterRun') }, { value: 'fixed', label: t('automation.fixedDay') }]);
const plain = computed(() => (typeof value.value === 'object' ? undefined : value.value));

function number(raw: unknown): number | undefined {
  const parsed = raw === '' || raw === null || raw === undefined ? NaN : Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}
</script>

<template>
  <USelect
    v-if="field?.type === 'boolean'"
    :model-value="plain as boolean | undefined" :items="yesNo" :placeholder="t('automation.pick')" :aria-label="label" class="w-full"
    @update:model-value="value = $event as boolean"
  />
  <USelect
    v-else-if="field?.type === 'selection'"
    :model-value="plain as string | undefined" :items="(field.selection ?? []).map(([key, text]) => ({ value: key, label: text }))" :placeholder="t('automation.pick')" :aria-label="label" class="w-full"
    @update:model-value="value = $event as string"
  />
  <AutomationRecordPicker
    v-else-if="field?.type === 'many2one' && field.relation"
    :model-value="plain as number | undefined" :model="field.relation" :label="label" :name="records[`${field.relation}:${plain}`]"
    @picked="emit('named', `${field.relation}:${$event.id}`, $event.name)"
    @update:model-value="value = $event"
  />
  <UInput
    v-else-if="field && NUMBER_TYPES.has(field.type)"
    :model-value="plain as number | undefined" type="number" :step="field.type === 'integer' ? 1 : 'any'" inputmode="decimal" :aria-label="label" class="w-full"
    @update:model-value="value = number($event)"
  />
  <div v-else-if="field?.type === 'date' && relative" class="grid gap-2 sm:grid-cols-2">
    <USelect
      :model-value="days === null ? 'fixed' : 'days'" :items="dateModes" :aria-label="t('automation.newValue')" class="w-full"
      @update:model-value="value = $event === 'days' ? { days: 0 } : undefined"
    />
    <UInput v-if="days !== null" :model-value="days" type="number" step="1" :aria-label="label" @update:model-value="value = { days: number($event) ?? NaN }" />
    <UInput v-else :model-value="plain as string | undefined" type="date" :aria-label="label" @update:model-value="value = ($event as string) || undefined" />
  </div>
  <UInput
    v-else-if="field?.type === 'date'"
    :model-value="plain as string | undefined" type="date" :aria-label="label" class="w-full"
    @update:model-value="value = ($event as string) || undefined"
  />
  <UInput v-else :model-value="plain as string | undefined" :disabled="!props.field" maxlength="500" :aria-label="label" class="w-full" @update:model-value="value = $event as string" />
</template>
