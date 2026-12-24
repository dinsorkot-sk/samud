<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui';
import { plain, runMoment, sentence, triggerParts, type Part, type RuleLabels, type RuleView } from '~/utils/automation';

definePageMeta({ layout: 'app', middleware: ['auth', 'admin', 'company-context'] });

const { t, locale, get, post, del, messageOf, wordsOf, ruleName, isGuard, moment, activeCompany } = useAutomation();
useSeoMeta({ title: () => `${t('automation.title')} — SAMUD ERP` });
const toast = useToast();
const route = useRoute();
const router = useRouter();

type Tab = 'company' | 'system' | 'history';
const tab = computed<Tab>(() => (route.query.tab === 'system' || route.query.tab === 'history' ? route.query.tab : 'company'));
const historyRule = computed(() => (typeof route.query.rule === 'string' ? route.query.rule : undefined));
const show = (next: Tab, rule?: string) => router.replace({ query: { ...(next === 'company' ? {} : { tab: next }), ...(rule ? { rule } : {}) } });

const rules = ref<RuleView[]>([]);
const labels = ref<RuleLabels>({ models: {}, states: {}, fields: {}, records: {} });
const loading = ref(true);
const error = ref('');
const search = ref('');
const busy = ref<string | null>(null);
const turningOff = ref<RuleView | null>(null);
const understood = ref(false);
const removing = ref<RuleView | null>(null);
let run = 0;

async function load(): Promise<void> {
  const mine = ++run;
  loading.value = true;
  error.value = '';
  try {
    const answer = await get<{ rules: RuleView[]; labels: RuleLabels }>('automation/rules');
    if (mine === run) { rules.value = answer.rules; labels.value = answer.labels; }
  } catch (cause) {
    if (mine === run) error.value = messageOf(cause);
  } finally {
    if (mine === run) loading.value = false;
  }
}
onMounted(load);
watch(activeCompany, load);
onBeforeUnmount(() => { run++; });

const words = computed(() => wordsOf(labels.value));
interface Row { rule: RuleView; name: string; parts: Part[]; icon: string; guard: boolean }
const rows = computed<Row[]>(() => rules.value.map((rule) => ({
  rule, name: ruleName(rule.key, rule.name), guard: isGuard(rule),
  parts: rule.draft ? sentence(rule.draft, words.value) : triggerParts(rule, words.value),
  icon: rule.kind === 'system' ? (isGuard(rule) ? 'i-lucide-shield-check' : 'i-lucide-settings-2') : rule.trigger === 'schedule' || rule.trigger === 'on_time' ? 'i-lucide-calendar-clock' : 'i-lucide-zap',
})));
const companyRows = computed(() => rows.value.filter((row) => row.rule.kind === 'company'));
const systemRows = computed(() => rows.value.filter((row) => row.rule.kind === 'system'));
const listed = computed(() => {
  if (tab.value !== 'system') return companyRows.value;
  const wanted = search.value.trim().toLowerCase();
  return wanted ? systemRows.value.filter((row) => `${row.name} ${plain(row.parts)}`.toLowerCase().includes(wanted)) : systemRows.value;
});
const tabs = computed(() => [
  { value: 'company' as const, label: t('automation.company', { count: companyRows.value.length }) },
  { value: 'system' as const, label: t('automation.system', { count: systemRows.value.length }) },
  { value: 'history' as const, label: t('automation.history') },
]);
const historyName = computed(() => rows.value.find((row) => row.rule.id === historyRule.value)?.name);

type Status = { text: string; icon: string; tone: string; link?: string };
function statusOf({ rule, guard }: Row): Status {
  if (rule.problem) return { text: t('automation.needsFix'), icon: 'i-lucide-circle-alert', tone: 'text-error', link: t('automation.seeAndFix') };
  if (!rule.active) return { text: t('automation.off'), icon: 'i-lucide-circle-pause', tone: 'text-muted' };
  const last = rule.lastRun;
  if (last && !last.ok) {
    return guard
      ? { text: t('automation.stopped', { when: moment(last.at) }), icon: 'i-lucide-shield-check', tone: 'text-muted', link: t('automation.seeWhy') }
      : { text: t('automation.failedRun', { when: moment(last.at) }), icon: 'i-lucide-circle-alert', tone: 'text-error', link: t(rule.kind === 'system' ? 'automation.seeWhy' : 'automation.seeAndFix') };
  }
  if (last) {
    const { day, time, date } = runMoment(last.at, new Date(), locale.value);
    return { text: day === 'today' ? t('automation.ranToday', { time }) : day === 'yesterday' ? t('automation.ranYesterday') : t('automation.ranOn', { date }), icon: 'i-lucide-check', tone: 'text-success' };
  }
  return rule.nextRun
    ? { text: t('automation.nextRun', { when: moment(rule.nextRun) }), icon: 'i-lucide-clock', tone: 'text-muted' }
    : { text: t('automation.neverRan'), icon: 'i-lucide-clock', tone: 'text-muted' };
}
const statusLink = (rule: RuleView): string => (rule.problem ? `/studio/automation/${rule.id}` : `/studio/automation?tab=history&rule=${rule.id}`);

async function toggle(rule: RuleView, active: boolean, confirm = false): Promise<void> {
  busy.value = rule.id;
  try {
    await post(`automation/rules/${rule.id}/active`, { active, confirm });
    turningOff.value = null;
    toast.add({ title: t(active ? 'automation.switchedOn' : 'automation.switchedOff'), color: 'success' });
    await load();
  } catch (cause) {
    toast.add({ title: messageOf(cause), color: 'error' });
  } finally {
    busy.value = null;
  }
}
function flip(rule: RuleView, active: boolean): void {
  if (rule.kind === 'system' && !active) {
    understood.value = false;
    turningOff.value = rule;
  } else void toggle(rule, active);
}
async function remove(): Promise<void> {
  const rule = removing.value;
  if (!rule) return;
  busy.value = rule.id;
  try {
    await del(`automation/rules/${rule.id}`);
    removing.value = null;
    toast.add({ title: t('automation.removed'), color: 'success' });
    await load();
  } catch (cause) {
    toast.add({ title: messageOf(cause), color: 'error' });
  } finally {
    busy.value = null;
  }
}
const menu = ({ rule }: Row): DropdownMenuItem[][] => [
  [
    ...(rule.kind === 'company' ? [{ label: t('automation.edit'), icon: 'i-lucide-pencil', to: `/studio/automation/${rule.id}` }] : []),
    ...(rule.draft && rule.kind === 'company' ? [{ label: t('automation.copy'), icon: 'i-lucide-copy', to: `/studio/automation/draft?copy=${rule.id}` }] : []),
    { label: t('automation.showHistory'), icon: 'i-lucide-history', onSelect: () => { void show('history', rule.id); } },
  ],
  ...(rule.kind === 'company' ? [[{ label: t('automation.remove'), icon: 'i-lucide-trash-2', color: 'error' as const, onSelect: () => { removing.value = rule; } }]] : []),
];
</script>

<template>
  <div class="mx-auto flex w-full max-w-5xl flex-col gap-5 p-4 sm:p-6">
    <div class="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h1 class="text-2xl font-semibold tracking-tight">{{ t('automation.title') }}</h1>
        <p class="text-sm text-muted">{{ t('automation.subtitle') }}</p>
      </div>
      <div class="flex items-center gap-2">
        <UButton :label="t('automation.advanced')" color="neutral" variant="ghost" to="/studio/automation/advanced" />
        <UButton :label="t('automation.newRule')" icon="i-lucide-plus" to="/studio/automation/new" />
      </div>
    </div>

    <nav class="flex gap-1 overflow-x-auto border-b border-default" :aria-label="t('automation.title')">
      <button
        v-for="item in tabs" :key="item.value" type="button" class="-mb-px whitespace-nowrap border-b-2 px-3 py-2 text-sm font-medium"
        :class="tab === item.value ? 'border-primary text-primary' : 'border-transparent text-muted hover:text-default'" :aria-current="tab === item.value ? 'page' : undefined" @click="show(item.value)"
      >{{ item.label }}</button>
    </nav>

    <AutomationHistory v-if="tab === 'history'" :rule="historyRule" :rule-label="historyName" @clear="show('history')" />
    <template v-else>
      <template v-if="tab === 'system'">
        <p class="text-sm text-muted">{{ t('automation.systemIntro') }}</p>
        <UInput v-model="search" icon="i-lucide-search" :placeholder="t('automation.searchSystem')" :aria-label="t('automation.searchSystem')" class="w-full sm:max-w-sm" />
      </template>
      <UAlert v-if="error" color="error" variant="subtle" icon="i-lucide-circle-alert" :description="error" role="alert" :actions="[{ label: t('automation.retry'), onClick: () => { void load(); } }]" />
      <div v-if="loading && !rules.length" class="space-y-2"><USkeleton v-for="n in 4" :key="n" class="h-20 w-full" /></div>
      <div v-else-if="tab === 'company' && !companyRows.length && !error" class="rounded-xl border border-dashed border-default p-10 text-center">
        <UIcon name="i-lucide-zap" class="size-8 text-primary" />
        <p class="mt-2 font-medium">{{ t('automation.emptyTitle') }}</p>
        <p class="mt-1 text-sm text-muted">{{ t('automation.emptyText') }}</p>
        <UButton class="mt-4" :label="t('automation.newRule')" icon="i-lucide-plus" to="/studio/automation/new" />
      </div>
      <p v-else-if="!listed.length && !error" class="py-8 text-center text-sm text-muted">{{ t('automation.noMatch') }}</p>
      <ul v-else-if="listed.length" class="divide-y divide-default overflow-hidden rounded-xl border border-default bg-default">
        <li v-for="row in listed" :key="row.rule.id" class="flex flex-wrap items-center gap-x-4 gap-y-2 p-4 md:flex-nowrap" :data-rule="row.rule.key">
          <span class="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary"><UIcon :name="row.icon" class="size-5" /></span>
          <div class="min-w-0 flex-1">
            <template v-if="row.rule.kind === 'company'">
              <NuxtLink :to="`/studio/automation/${row.rule.id}`" class="hover:underline"><AutomationSentence :parts="row.parts" /></NuxtLink>
              <p class="text-xs text-muted">{{ row.name }}<template v-if="row.rule.customised"> · {{ t('automation.customised') }}</template></p>
            </template>
            <template v-else>
              <p class="font-medium">{{ row.name }}</p>
              <p class="text-xs text-muted">{{ plain(row.parts) }}</p>
            </template>
          </div>
          <div class="flex w-full items-center justify-end gap-2 md:w-auto">
            <p class="mr-auto flex items-center gap-1.5 text-xs md:mr-2" :class="statusOf(row).tone">
              <UIcon :name="statusOf(row).icon" class="size-4 shrink-0" />{{ statusOf(row).text }}
              <NuxtLink v-if="statusOf(row).link" :to="statusLink(row.rule)" class="text-primary hover:underline">· {{ statusOf(row).link }}</NuxtLink>
            </p>
            <USwitch :model-value="row.rule.active" :disabled="busy !== null" :aria-label="t('automation.switchOn', { name: row.name })" @update:model-value="flip(row.rule, $event)" />
            <UDropdownMenu :items="menu(row)"><UButton icon="i-lucide-ellipsis-vertical" color="neutral" variant="ghost" size="sm" :aria-label="t('automation.more', { name: row.name })" /></UDropdownMenu>
          </div>
        </li>
      </ul>
      <div v-if="tab === 'company' && systemRows.length" class="flex gap-3 rounded-xl border border-default bg-elevated/40 p-4">
        <UIcon name="i-lucide-shield-check" class="size-5 shrink-0 text-success" />
        <div class="text-sm"><p class="font-medium">{{ t('automation.systemNoteTitle') }}</p><p class="text-muted">{{ t('automation.systemNoteText') }}</p></div>
      </div>
    </template>

    <UModal :open="!!turningOff" :title="t('automation.offTitle')" @update:open="!$event && (turningOff = null)">
      <template #body>
        <div v-if="turningOff" class="space-y-4">
          <UAlert color="warning" variant="subtle" icon="i-lucide-triangle-alert" :description="t('automation.offText', { name: ruleName(turningOff.key, turningOff.name) })" />
          <UCheckbox v-model="understood" :label="t('automation.offCheck')" />
        </div>
      </template>
      <template #footer>
        <div class="flex w-full justify-end gap-2">
          <UButton :label="t('automation.cancel')" color="neutral" variant="outline" @click="turningOff = null" />
          <UButton :label="t('automation.offAction')" color="error" :disabled="!understood" :loading="busy !== null" @click="turningOff && toggle(turningOff, false, true)" />
        </div>
      </template>
    </UModal>
    <UModal :open="!!removing" :title="t('automation.removeTitle')" @update:open="!$event && (removing = null)">
      <template #body><p v-if="removing" class="text-sm">{{ t('automation.removeText', { name: removing.name }) }}</p></template>
      <template #footer>
        <div class="flex w-full justify-end gap-2">
          <UButton :label="t('automation.cancel')" color="neutral" variant="outline" @click="removing = null" />
          <UButton :label="t('automation.remove')" color="error" :loading="busy !== null" @click="remove" />
        </div>
      </template>
    </UModal>
  </div>
</template>
