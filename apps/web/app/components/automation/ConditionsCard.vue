<script setup lang="ts">
import { UNPAID, operatorKey, type RuleCondition, type RuleDraft, type RuleField, type RuleOperator } from '~/utils/automation';

const props = defineProps<{ fields: RuleField[]; unpaid: boolean; records: Record<string, string> }>();
const draft = defineModel<RuleDraft>({ required: true });
const emit = defineEmits<{ named: [key: string, name: string] }>();
const { t } = useI18n();

const MAX = 20;
const byName = computed(() => new Map(props.fields.map((field) => [field.name, field])));
const choices = computed(() => [
  ...(props.unpaid ? [{ value: UNPAID, label: t('automation.payment') }] : []),
  ...props.fields.filter((field) => field.operators.length).map((field) => ({ value: field.name, label: field.string })),
]);
const matches = computed(() => [{ value: 'all' as const, label: t('automation.matchAll') }, { value: 'any' as const, label: t('automation.matchAny') }]);
const payments = computed(() => [{ value: true, label: t('automation.paymentUnpaid') }, { value: false, label: t('automation.paymentPaid') }]);
const operators = (item: RuleCondition) => {
  const field = byName.value.get(item.field);
  return (field?.operators ?? []).map((value) => ({ value, label: t(`automation.ops.${operatorKey(value, field?.type).slice(3) as 'eq'}`) }));
};

function setField(item: RuleCondition, name: string): void {
  const field = byName.value.get(name);
  item.field = name;
  item.op = name === UNPAID ? '=' : field?.operators[0] ?? '=';
  item.value = name === UNPAID || field?.type === 'boolean' ? true : undefined;
}
function setOperator(item: RuleCondition, op: RuleOperator): void {
  item.op = op;
  if (op === 'set' || op === 'unset') item.value = undefined;
}
</script>

<template>
  <div class="space-y-3">
    <p v-if="!draft.conditions.length" class="text-sm text-muted">{{ t('automation.always') }}</p>
    <USelect v-else-if="draft.conditions.length > 1" v-model="draft.match" :items="matches" :aria-label="t('automation.match')" class="w-full sm:w-64" />
    <div v-for="(item, index) in draft.conditions" :key="index" class="flex items-start gap-2 rounded-lg bg-elevated/50 p-2">
      <div class="grid min-w-0 flex-1 gap-2 sm:grid-cols-3">
        <USelectMenu
          :model-value="item.field || undefined" :items="choices" value-key="value" :placeholder="t('automation.pickField')" :search-input="{ placeholder: t('automation.search') }"
          :aria-label="`${t('automation.field')} ${index + 1}`" class="w-full" @update:model-value="setField(item, $event as string)"
        />
        <USelect
          v-if="item.field === UNPAID" :model-value="item.value as boolean" :items="payments" :aria-label="`${t('automation.value')} ${index + 1}`" class="w-full sm:col-span-2"
          @update:model-value="item.value = $event as boolean"
        />
        <template v-else-if="item.field">
          <USelect
            :model-value="item.op" :items="operators(item)" :aria-label="`${t('automation.comparison')} ${index + 1}`" class="w-full"
            @update:model-value="setOperator(item, $event as RuleOperator)"
          />
          <AutomationValue
            v-if="item.op !== 'set' && item.op !== 'unset'" :model-value="item.value" :field="byName.get(item.field)" :records="records" :label="`${t('automation.value')} ${index + 1}`"
            @update:model-value="item.value = $event as RuleCondition['value']" @named="(key, name) => emit('named', key, name)"
          />
        </template>
      </div>
      <UButton icon="i-lucide-x" color="neutral" variant="ghost" size="sm" :aria-label="t('automation.removeCondition')" @click="draft.conditions.splice(index, 1)" />
    </div>
    <UButton
      v-if="draft.conditions.length < MAX" :label="t('automation.addCondition')" icon="i-lucide-plus" color="neutral" variant="ghost" size="sm" :disabled="!draft.model"
      @click="draft.conditions.push({ field: '', op: '=' })"
    />
  </div>
</template>
