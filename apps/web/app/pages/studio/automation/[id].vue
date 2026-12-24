<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui';
import {
  blankDraft, cleanDraft, draftProblem, sentence, triggerParts,
  type ModelFields, type RuleDraft, type RuleField, type RuleLabels, type RuleMeta, type RuleStep, type RuleTemplate, type RuleView,
} from '~/utils/automation';
import { localizeMessage } from '~/utils/localizeMessage';

definePageMeta({ layout: 'app', middleware: ['auth', 'admin', 'company-context'] });

const { t, locale, get, post, put, messageOf, fieldsByName, wordsOf, ruleName, activeCompany } = useAutomation();
const toast = useToast();
const route = useRoute();
const router = useRouter();

/** "draft" is a rule that is not stored yet: blank, from a template or a copy */
const id = String(route.params.id);
const isNew = id === 'draft';
/** where the next save goes: a new rule that was saved while being typed in must not be created twice */
const storedId = ref(isNew ? null : id);
const MAX_STEPS = 10;

const meta = ref<RuleMeta | null>(null);
const rule = ref<RuleView | null>(null);
const labels = ref<RuleLabels>({ models: {}, states: {}, fields: {}, records: {} });
const draft = ref<RuleDraft | null>(null);
const info = ref<ModelFields | null>(null);
const loading = ref(true);
const error = ref('');
const saving = ref<'keep' | 'on' | null>(null);
const saveError = ref('');
const baseline = ref('');
let run = 0;
let infoRun = 0;

const name = computed(() => (draft.value?.name || (rule.value ? ruleName(rule.value.key, rule.value.name) : t('automation.newRule'))));
useSeoMeta({ title: () => `${name.value} — SAMUD ERP` });

async function loadFields(): Promise<void> {
  const mine = ++infoRun;
  const model = draft.value?.model;
  info.value = null;
  if (!model) return;
  try {
    const answer = await get<ModelFields>(`automation/fields/${model}`);
    if (mine === infoRun) info.value = answer;
  } catch (cause) {
    if (mine === infoRun) saveError.value = messageOf(cause);
  }
}
async function start(): Promise<{ draft: RuleDraft | null; labels: RuleLabels | null; rule: RuleView | null }> {
  if (!isNew) {
    const answer = await get<{ rule: RuleView; labels: RuleLabels }>(`automation/rules/${id}`);
    return { ...answer, draft: answer.rule.kind === 'company' && !answer.rule.customised ? answer.rule.draft : null };
  }
  if (typeof route.query.copy === 'string') {
    const answer = await get<{ rule: RuleView; labels: RuleLabels }>(`automation/rules/${encodeURIComponent(route.query.copy)}`);
    if (answer.rule.draft) return { rule: null, labels: answer.labels, draft: { ...answer.rule.draft, name: t('automation.copyName', { name: answer.rule.name }).slice(0, 120) } };
  }
  if (typeof route.query.template === 'string') {
    const answer = await get<{ templates: RuleTemplate[]; labels: RuleLabels }>('automation/templates', { lang: locale.value });
    const template = answer.templates.find((item) => item.id === route.query.template);
    if (template) return { rule: null, labels: answer.labels, draft: template.draft };
  }
  return { rule: null, labels: null, draft: blankDraft(t('automation.blankName')) };
}
async function load(): Promise<void> {
  const mine = ++run;
  loading.value = true;
  error.value = '';
  saveError.value = '';
  // the page starts again from a blank rule or template: its save must not replace the rule saved before
  if (isNew) storedId.value = null;
  try {
    const [about, first] = await Promise.all([get<RuleMeta>('automation/meta'), start()]);
    if (mine !== run) return;
    meta.value = about;
    rule.value = first.rule;
    if (first.labels) labels.value = first.labels;
    draft.value = first.draft ? JSON.parse(JSON.stringify(first.draft)) as RuleDraft : null;
    baseline.value = draft.value ? JSON.stringify(cleanDraft(draft.value)) : '';
    if (draft.value) await loadFields();
  } catch (cause) {
    if (mine === run) error.value = messageOf(cause);
  } finally {
    if (mine === run) loading.value = false;
  }
}

/** What people picked on this page, and lists that came with it, are named without asking the server again. */
const words = computed(() => {
  const about = meta.value;
  const model = info.value;
  return wordsOf({
    models: { ...labels.value.models, ...Object.fromEntries((about?.models ?? []).map((item) => [item.model, item.string])) },
    states: { ...labels.value.states, ...(model?.stateField ? { [model.model]: model.stateField } : {}) },
    fields: { ...labels.value.fields, ...(model ? { [model.model]: Object.fromEntries(model.fields.map((field) => [field.name, field])) } : {}) },
    records: {
      ...labels.value.records, ...Object.fromEntries((about?.users ?? []).map((user) => [`res.users:${user.id}`, user.name])),
      ...Object.fromEntries((about?.templates ?? []).map((item) => [`mail.template:${item.id}`, item.name])),
    },
  });
});
const fields = computed<RuleField[]>(() => (info.value ? Object.values(fieldsByName(info.value.fields)) : []));
const parts = computed(() => (draft.value ? sentence(draft.value, words.value) : rule.value ? (rule.value.draft ? sentence(rule.value.draft, words.value) : triggerParts(rule.value, words.value)) : []));
const problem = computed(() => (draft.value ? draftProblem(draft.value) : null));
const dirty = computed(() => !!draft.value && JSON.stringify(cleanDraft(draft.value)) !== baseline.value);
const active = computed(() => rule.value?.active === true);
const named = (key: string, text: string): void => { labels.value = { ...labels.value, records: { ...labels.value.records, [key]: text } }; };

const stepTypes = computed(() => (draft.value?.kind === 'schedule' ? ['todo' as const] : [...(meta.value?.todos ? ['todo' as const, 'message' as const] : []), 'set' as const, 'email' as const]));
const STEP_ICONS: Record<RuleStep['type'], string> = { todo: 'i-lucide-list-checks', message: 'i-lucide-message-square', set: 'i-lucide-pencil', email: 'i-lucide-mail' };
function addStep(type: RuleStep['type']): void {
  const fresh: Record<RuleStep['type'], RuleStep> = {
    todo: { type: 'todo', summary: '', user: { kind: 'user', id: meta.value!.me }, days: 0 }, message: { type: 'message', text: '' }, set: { type: 'set', field: '', value: undefined }, email: { type: 'email', template: 0 },
  };
  draft.value!.steps.push(fresh[type]);
}
const addMenu = computed<DropdownMenuItem[]>(() => stepTypes.value.map((type) => ({
  label: t(`automation.steps.${type}`), description: t(`automation.stepHints.${type}`), icon: STEP_ICONS[type], onSelect: () => addStep(type),
})));
function moveStep(index: number, by: number): void {
  const steps = draft.value!.steps;
  const [step] = steps.splice(index, 1);
  steps.splice(index + by, 0, step!);
}
const stepMenu = (index: number): DropdownMenuItem[] => [
  { label: t('automation.moveUp'), icon: 'i-lucide-arrow-up', disabled: index === 0, onSelect: () => moveStep(index, -1) },
  { label: t('automation.moveDown'), icon: 'i-lucide-arrow-down', disabled: index === draft.value!.steps.length - 1, onSelect: () => moveStep(index, 1) },
  { label: t('automation.removeStep'), icon: 'i-lucide-trash-2', color: 'error', onSelect: () => { draft.value!.steps.splice(index, 1); } },
];

async function save(turnOn: boolean): Promise<void> {
  if (!draft.value || saving.value) return;
  saving.value = turnOn && !active.value ? 'on' : 'keep';
  saveError.value = '';
  try {
    const sent = cleanDraft(draft.value);
    const body = { draft: sent, active: turnOn };
    const answer = storedId.value ? await put<{ rule: RuleView; labels: RuleLabels }>(`automation/rules/${storedId.value}`, body) : await post<{ rule: RuleView; labels: RuleLabels }>('automation/rules', body);
    toast.add({ title: t(turnOn && !active.value ? 'automation.savedOn' : 'automation.saved'), color: 'success' });
    baseline.value = JSON.stringify(sent);
    storedId.value = answer.rule.id;
    rule.value = answer.rule;
    labels.value = { ...answer.labels, records: { ...labels.value.records, ...answer.labels.records } };
    if (answer.rule.id !== id && !dirty.value) await router.replace(`/studio/automation/${answer.rule.id}`);
  } catch (cause) {
    saveError.value = messageOf(cause);
  } finally {
    saving.value = null;
  }
}

function onUnload(event: BeforeUnloadEvent): void {
  if (dirty.value) event.preventDefault();
}
onBeforeRouteLeave(() => !dirty.value || window.confirm(t('automation.leave')));
onMounted(() => { window.addEventListener('beforeunload', onUnload); void load(); });
onBeforeUnmount(() => { run++; infoRun++; window.removeEventListener('beforeunload', onUnload); });
watch(activeCompany, () => {
  if (!dirty.value || window.confirm(t('automation.leaveCompany'))) void load();
});
</script>

<template>
  <div class="mx-auto flex w-full max-w-6xl flex-col gap-5 p-4 sm:p-6">
    <UBreadcrumb :items="[{ label: t('automation.title'), to: '/studio/automation' }, { label: name }]" />
    <UAlert v-if="error" color="error" variant="subtle" icon="i-lucide-circle-alert" :description="error" role="alert" :actions="[{ label: t('automation.retry'), onClick: () => { void load(); } }]" />
    <div v-else-if="loading" class="space-y-3"><USkeleton class="h-10 w-72" /><USkeleton class="h-16" /><USkeleton class="h-80" /></div>

    <template v-else-if="rule && !draft">
      <h1 class="text-2xl font-semibold tracking-tight">{{ name }}</h1>
      <p class="rounded-xl border border-default bg-elevated/40 p-4"><AutomationSentence :parts="parts" /></p>
      <UAlert
        :color="rule.kind === 'system' ? 'info' : 'warning'" variant="subtle" :icon="rule.kind === 'system' ? 'i-lucide-shield-check' : 'i-lucide-lock'"
        :title="t(rule.kind === 'system' ? 'automation.systemTitle' : 'automation.lockedTitle')" :description="t(rule.kind === 'system' ? 'automation.systemIntro' : 'automation.lockedText')"
        :actions="[{ label: t('automation.openAdvanced'), to: '/studio/automation/advanced', color: 'neutral', variant: 'outline' }]"
      />
      <AutomationHistory :rule="rule.id" :rule-label="name" @clear="router.push('/studio/automation?tab=history')" />
    </template>

    <template v-else-if="draft && meta">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <h1 class="sr-only">{{ name }}</h1>
        <UInput v-model="draft.name" size="xl" variant="ghost" trailing-icon="i-lucide-pencil" maxlength="120" :aria-label="t('automation.ruleName')" class="min-w-60 flex-1" :ui="{ base: 'text-xl font-semibold' }" />
        <div class="flex flex-wrap items-center gap-2">
          <UBadge :label="t(active ? 'automation.isOn' : 'automation.notOn')" :color="active ? 'success' : 'neutral'" variant="subtle" />
          <span v-if="dirty" class="text-xs text-muted">{{ t('automation.unsaved') }}</span>
          <UButton
            :label="t(active ? 'automation.saveOn' : 'automation.saveDraft')" :color="active ? 'primary' : 'neutral'" :variant="active ? 'solid' : 'outline'" :loading="saving === 'keep'"
            :disabled="!!problem || saving !== null" @click="save(active)"
          />
          <UButton v-if="!active" :label="t('automation.turnOn')" :loading="saving === 'on'" :disabled="!!problem || saving !== null" @click="save(true)" />
        </div>
      </div>
      <UAlert v-if="saveError" color="error" variant="subtle" icon="i-lucide-circle-alert" :description="saveError" role="alert" />
      <UAlert v-else-if="rule?.problem" color="error" variant="subtle" icon="i-lucide-circle-alert" :title="t('automation.needsFix')" :description="localizeMessage(rule.problem, locale)" />
      <p class="rounded-xl border border-primary/30 bg-primary/5 p-4 text-base" data-testid="rule-sentence"><AutomationSentence :parts="parts" /></p>

      <div class="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <div>
          <section class="rounded-xl border border-default bg-default p-4">
            <h2 class="mb-3 flex items-center gap-2 font-semibold"><UIcon name="i-lucide-zap" class="size-4 text-primary" />{{ t('automation.whenLabel') }}</h2>
            <AutomationWhenCard v-model="draft" :meta="meta" :info="info" :fields="fields" @model="loadFields" />
          </section>
          <template v-if="draft.kind !== 'schedule'">
            <div class="ml-6 h-4 w-px bg-accented" />
            <section class="rounded-xl border border-default bg-default p-4">
              <h2 class="mb-3 flex items-center gap-2 font-semibold"><UIcon name="i-lucide-filter" class="size-4 text-primary" />{{ t('automation.ifLabel') }}</h2>
              <AutomationConditionsCard v-model="draft" :fields="fields" :unpaid="info?.unpaid ?? false" :records="words.labels.records" @named="named" />
            </section>
          </template>
          <template v-for="(step, index) in draft.steps" :key="index">
            <div class="ml-6 h-4 w-px bg-accented" />
            <section class="rounded-xl border border-default bg-default p-4">
              <div class="mb-3 flex items-center justify-between gap-2">
                <h2 class="flex min-w-0 items-center gap-2 font-semibold">
                  <UIcon :name="STEP_ICONS[step.type]" class="size-4 shrink-0 text-primary" />
                  <span class="text-muted">{{ t('automation.doLabel', { number: index + 1 }) }}</span>{{ t(`automation.steps.${step.type}`) }}
                </h2>
                <UDropdownMenu :items="stepMenu(index)"><UButton icon="i-lucide-ellipsis" color="neutral" variant="ghost" size="sm" :aria-label="t('automation.stepMenu', { number: index + 1 })" /></UDropdownMenu>
              </div>
              <AutomationStepCard v-model="draft.steps[index]!" :meta="meta" :draft="draft" :fields="fields" :records="words.labels.records" @named="named" />
            </section>
          </template>
          <div class="ml-6 h-4 w-px bg-accented" />
          <div class="flex items-center gap-3">
            <UDropdownMenu v-if="draft.steps.length < MAX_STEPS" :items="addMenu">
              <UButton :label="t('automation.addStep')" icon="i-lucide-plus" color="neutral" variant="outline" :disabled="draft.kind !== 'schedule' && !draft.model" />
            </UDropdownMenu>
            <span v-if="!draft.steps.length" class="text-sm text-muted">{{ t('automation.noStepsYet') }}</span>
          </div>
          <UCollapsible class="mt-5">
            <UButton :label="t('automation.howItWorks')" color="neutral" variant="ghost" trailing-icon="i-lucide-chevron-down" size="sm" />
            <template #content>
              <ul class="mt-2 list-disc space-y-1 pl-6 text-sm text-muted">
                <li>{{ t('automation.aboutRights') }}</li>
                <li>{{ t('automation.aboutCompany') }}</li>
                <li>{{ t('automation.aboutAdvanced') }} <NuxtLink to="/studio/automation/advanced" class="text-primary hover:underline">{{ t('automation.openAdvanced') }}</NuxtLink></li>
              </ul>
            </template>
          </UCollapsible>
        </div>
        <AutomationTryPanel class="lg:sticky lg:top-4" :draft="draft" :words="words" />
      </div>
    </template>
  </div>
</template>
