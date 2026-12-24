<script setup lang="ts">
import type { RuleDraft, RuleField, RuleMeta, RulePerson, RuleStep } from '~/utils/automation';

const props = defineProps<{ meta: RuleMeta; draft: RuleDraft; fields: RuleField[]; records: Record<string, string> }>();
const step = defineModel<RuleStep>({ required: true });
const emit = defineEmits<{ named: [key: string, name: string] }>();
const { t } = useI18n();

const scheduled = computed(() => props.draft.kind === 'schedule');
const people = computed(() => [
  { value: 'actor', label: t(scheduled.value ? 'automation.scheduleActor' : 'automation.actor') },
  ...(scheduled.value ? [] : props.fields.filter((field) => field.type === 'many2one' && field.relation === 'res.users')
    .map((field) => ({ value: `field:${field.name}`, label: t('automation.fromField', { field: field.string }) }))),
  ...props.meta.users.map((user) => ({ value: `user:${user.id}`, label: user.name })),
]);
const person = computed(() => {
  if (step.value.type !== 'todo') return undefined;
  const { user } = step.value;
  return user.kind === 'actor' ? 'actor' : user.kind === 'field' ? `field:${user.field}` : user.id ? `user:${user.id}` : undefined;
});
function setPerson(value: string): void {
  if (step.value.type !== 'todo') return;
  const at = value.indexOf(':');
  const rest = value.slice(at + 1);
  const user: RulePerson = value === 'actor' ? { kind: 'actor' } : value.startsWith('field:') ? { kind: 'field', field: rest } : { kind: 'user', id: Number(rest) };
  step.value.user = user;
}
/** an emptied box is "not filled in", not zero */
const whole = (raw: unknown): number => (raw === '' || raw === null || raw === undefined ? NaN : Number(raw));
const settable = computed(() => props.fields.filter((field) => field.settable).map((field) => ({ value: field.name, label: field.string })));
const target = computed(() => { const now = step.value; return now.type === 'set' ? props.fields.find((field) => field.name === now.field) : undefined; });
function setTarget(name: string): void {
  if (step.value.type !== 'set') return;
  step.value.field = name;
  const type = props.fields.find((field) => field.name === name)?.type;
  step.value.value = type === 'boolean' ? true : type === 'date' ? { days: 0 } : undefined;
}
const templates = computed(() => props.meta.templates.filter((item) => item.model === props.draft.model).map((item) => ({ value: item.id, label: item.name })));
</script>

<template>
  <div v-if="step.type === 'todo'" class="space-y-3">
    <UFormField :label="t('automation.subject')"><AutomationTokenText v-model="step.summary" :fields="fields" :no-fields="scheduled" :max="300" :label="t('automation.subject')" /></UFormField>
    <div class="grid gap-3 sm:grid-cols-2">
      <UFormField :label="t('automation.who')">
        <USelectMenu
          :model-value="person" :items="people" value-key="value" :placeholder="t('automation.pick')" :search-input="{ placeholder: t('automation.search') }" :aria-label="t('automation.who')" class="w-full"
          @update:model-value="setPerson($event as string)"
        />
      </UFormField>
      <UFormField :label="t('automation.within')" :help="t('automation.withinHint')">
        <UInput :model-value="step.days" type="number" min="0" max="365" step="1" class="w-full" @update:model-value="step.days = whole($event)" />
      </UFormField>
    </div>
  </div>
  <UFormField v-else-if="step.type === 'message'" :label="t('automation.messageText')">
    <AutomationTokenText v-model="step.text" :fields="fields" :max="2000" long :label="t('automation.messageText')" />
  </UFormField>
  <div v-else-if="step.type === 'set'" class="space-y-3">
    <UFormField :label="t('automation.field')">
      <USelectMenu
        :model-value="step.field || undefined" :items="settable" value-key="value" :placeholder="t('automation.pickField')" :search-input="{ placeholder: t('automation.search') }"
        :aria-label="t('automation.field')" class="w-full" @update:model-value="setTarget($event as string)"
      />
    </UFormField>
    <UFormField v-if="step.field" :label="t('automation.newValue')">
      <AutomationValue v-model="step.value" :field="target" :records="records" relative :label="t('automation.newValue')" @named="(key, name) => emit('named', key, name)" />
    </UFormField>
  </div>
  <div v-else class="space-y-2">
    <UFormField v-if="templates.length" :label="t('automation.template')">
      <USelect :model-value="step.template || undefined" :items="templates" :placeholder="t('automation.pick')" class="w-full" @update:model-value="step.template = $event as number" />
    </UFormField>
    <p v-else class="text-sm text-muted">{{ t('automation.noTemplates') }}</p>
    <p v-if="!meta.mailReady" class="text-xs text-warning">{{ t('automation.noMail') }}</p>
  </div>
</template>
