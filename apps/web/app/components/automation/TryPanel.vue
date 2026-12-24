<script setup lang="ts">
import { cleanDraft, conditionParts, draftProblem, valueText, type RuleDraft, type TryEffect, type TryResult, type Words } from '~/utils/automation';

const props = defineProps<{ draft: RuleDraft; words: Words }>();
const { t, post, messageOf, metaLabel, moment, day } = useAutomation();

const record = ref<number | undefined>();
const recordName = ref('');
const result = ref<TryResult | null>(null);
const tried = ref<RuleDraft | null>(null);
const error = ref('');
const busy = ref(false);
let run = 0;

const scheduled = computed(() => props.draft.kind === 'schedule');
const problem = computed(() => draftProblem(props.draft));
// an answer about an older version of the rule would mislead
watch(() => JSON.stringify(cleanDraft(props.draft)), () => { run++; busy.value = false; result.value = null; error.value = ''; });
watch(() => props.draft.model, () => { record.value = undefined; recordName.value = ''; });
watch(record, () => { run++; busy.value = false; result.value = null; error.value = ''; });

async function start(): Promise<void> {
  const mine = ++run;
  const draft = cleanDraft(props.draft);
  busy.value = true;
  error.value = '';
  result.value = null;
  try {
    const answer = await post<TryResult>('automation/try', { draft, ...(scheduled.value ? {} : { record: record.value }) });
    if (mine === run) { result.value = answer; tried.value = draft; }
  } catch (cause) {
    if (mine === run) error.value = messageOf(cause);
  } finally {
    if (mine === run) busy.value = false;
  }
}

const checks = computed(() => {
  const answer = result.value;
  const draft = tried.value;
  if (!answer || !draft) return [];
  const { words } = props;
  const list: Array<{ ok: boolean; parts: { text: string; strong?: boolean }[]; actual: string | null }> = [];
  if (answer.state) {
    const model = draft.model!;
    const field = words.labels.fields[model]?.[words.labels.states[model]!];
    list.push({ ok: answer.state.ok, parts: [{ text: `${field?.string ?? t('automation.status')}: ${valueText(field, draft.stateValue, words)}` }], actual: answer.state.actual });
  }
  answer.checks.forEach((check, index) => list.push({ ok: check.ok, parts: conditionParts(draft.conditions[index]!, draft.model, words), actual: check.actual }));
  return list;
});
const shown = (value: string | null | undefined): string => (value ? metaLabel(value) : t('automation.empty'));
const ICONS: Record<TryEffect['type'], string> = { todo: 'i-lucide-list-checks', message: 'i-lucide-message-square', set: 'i-lucide-pencil', email: 'i-lucide-mail' };
function effectText(effect: TryEffect, index: number): { main: string; more: string } {
  const step = tried.value?.steps[index];
  switch (effect.type) {
    case 'todo': return { main: t('automation.effectTodo', { summary: effect.summary ?? '' }), more: effect.user ? t('automation.effectTodoFor', { user: effect.user, date: day(effect.date ?? '') }) : '' };
    case 'message': return { main: t('automation.effectMessage', { text: effect.text ?? '' }), more: '' };
    case 'set': {
      const field = step?.type === 'set' ? props.words.labels.fields[tried.value!.model!]?.[step.field]?.string ?? step.field : '';
      return { main: t('automation.effectSet', { field }), more: effect.ok ? t('automation.effectSetFrom', { before: shown(effect.before), after: shown(effect.after) }) : '' };
    }
    case 'email': return { main: t('automation.effectEmail', { subject: effect.subject ?? '' }), more: effect.ok ? t('automation.effectEmailTo', { to: effect.to || t('automation.noReceiver') }) : '' };
  }
}
/** a step that failed has no result to show, so its card's name stands in */
const effects = computed(() => (result.value?.effects ?? []).map((effect, index) => ({
  ...effect, icon: ICONS[effect.type], ...(effect.ok || effect.type === 'set' ? effectText(effect, index) : { main: `${index + 1}. ${t(`automation.steps.${effect.type}`)}`, more: '' }),
})));
</script>

<template>
  <section class="rounded-xl border border-default bg-default p-4" :aria-label="t('automation.tryTitle')">
    <h2 class="flex items-center gap-2 font-semibold"><UIcon name="i-lucide-flask-conical" class="size-4 text-primary" />{{ t('automation.tryTitle') }}</h2>
    <p class="mt-1 text-sm text-muted">{{ t(scheduled ? 'automation.trySchedule' : 'automation.tryText') }}</p>
    <div class="mt-3 flex items-start gap-2">
      <AutomationRecordPicker
        v-if="!scheduled && draft.model" v-model="record" :model="draft.model" :name="recordName" :label="t('automation.pickRecord')" class="flex-1"
        @picked="recordName = $event.name"
      />
      <UButton :label="t('automation.tryAction')" icon="i-lucide-play" color="primary" variant="soft" :loading="busy" :disabled="!!problem || (!scheduled && !record)" @click="start" />
    </div>
    <p v-if="problem" class="mt-2 text-xs text-muted">{{ t('automation.tryFirst', { problem: t(`automation.problems.${problem}`) }) }}</p>
    <UAlert v-if="error" class="mt-3" color="error" variant="subtle" icon="i-lucide-circle-alert" :description="error" role="alert" />
    <div v-if="result" class="mt-4 space-y-4 text-sm" aria-live="polite">
      <ul v-if="checks.length" class="space-y-2">
        <li v-for="(check, index) in checks" :key="index" class="flex gap-2">
          <UIcon :name="check.ok ? 'i-lucide-check' : 'i-lucide-x'" class="mt-0.5 size-4 shrink-0" :class="check.ok ? 'text-success' : 'text-error'" />
          <span class="min-w-0"><AutomationSentence :parts="check.parts" /><span v-if="check.actual !== null" class="text-muted"> ({{ t('automation.actual', { value: shown(check.actual) }) }})</span></span>
        </li>
      </ul>
      <p v-if="result.date" :class="result.date.past ? 'text-warning' : 'text-muted'">
        {{ result.date.due ? t(result.date.past ? 'automation.duePast' : 'automation.due', { date: day(result.date.due) }) : t('automation.noDue') }}
      </p>
      <p v-if="result.nextRun" class="text-muted">{{ t('automation.tryNext', { when: moment(result.nextRun) }) }}</p>
      <p v-if="!result.matched" class="rounded-lg bg-elevated p-3 font-medium">{{ t('automation.willNot') }}</p>
      <div v-else>
        <p class="font-medium">{{ t('automation.willDo', { count: draft.steps.length }) }}</p>
        <ul class="mt-2 space-y-2">
          <li v-for="(effect, index) in effects" :key="index" class="flex gap-2 rounded-lg border border-default p-2.5">
            <UIcon :name="effect.icon" class="mt-0.5 size-4 shrink-0" :class="effect.ok ? 'text-primary' : 'text-error'" />
            <div class="min-w-0 break-words">
              <p>{{ effect.main }}</p>
              <p v-if="effect.more" class="text-xs text-muted">{{ effect.more }}</p>
              <p v-if="effect.blind" class="text-xs text-warning">{{ t('automation.effectBlind', { user: effect.user ?? '' }) }}</p>
              <p v-if="!effect.ok" class="text-xs text-error">{{ t('automation.effectFailed', { error: effect.error ?? '' }) }}</p>
            </div>
          </li>
        </ul>
      </div>
      <p v-if="result.recent" class="border-t border-default pt-3 text-muted">{{ t('automation.recent', result.recent) }}</p>
    </div>
    <p v-if="!scheduled" class="mt-4 flex gap-2 rounded-lg bg-warning/10 p-3 text-xs text-warning">
      <UIcon name="i-lucide-triangle-alert" class="size-4 shrink-0" />{{ t(draft.kind === 'date' ? 'automation.stopWarningDate' : 'automation.stopWarning') }}
    </p>
  </section>
</template>
