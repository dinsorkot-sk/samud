<script setup lang="ts">
import type { HistoryRun } from '~/utils/automation';
import { localizeMessage } from '~/utils/localizeMessage';

const props = defineProps<{ rule?: string; ruleLabel?: string }>();
const emit = defineEmits<{ clear: [] }>();
const { t, locale, get, messageOf, documentLabel, ruleName, isGuard, moment, activeCompany } = useAutomation();

const runs = ref<HistoryRun[]>([]);
const models = ref<Record<string, string>>({});
const next = ref<string | null>(null);
const status = ref<'all' | 'ok' | 'failed'>('all');
const loading = ref(true);
const error = ref('');
let run = 0;

async function load(more = false): Promise<void> {
  const mine = ++run;
  loading.value = true;
  error.value = '';
  if (!more) { runs.value = []; next.value = null; }
  try {
    const answer = await get<{ runs: HistoryRun[]; models: Record<string, string>; next: string | null }>('automation/history', {
      rule: props.rule, status: status.value === 'all' ? undefined : status.value, before: more ? next.value ?? undefined : undefined,
    });
    if (mine !== run) return;
    runs.value = more ? [...runs.value, ...answer.runs] : answer.runs;
    models.value = { ...models.value, ...answer.models };
    next.value = answer.next;
  } catch (cause) {
    if (mine === run) error.value = messageOf(cause);
  } finally {
    if (mine === run) loading.value = false;
  }
}
watch([status, () => props.rule, activeCompany], () => load());
onMounted(() => load());
onBeforeUnmount(() => { run++; });

const filters = computed(() => [{ value: 'all' as const, label: t('automation.historyAll') }, { value: 'ok' as const, label: t('automation.historyOk') }, { value: 'failed' as const, label: t('automation.historyFailed') }]);
const stopped = (item: HistoryRun): boolean => !item.ok && isGuard({ key: item.key, kind: item.system ? 'system' : 'company' });
const badge = (item: HistoryRun) => (item.ok ? { label: t('automation.worked'), color: 'success' as const } : stopped(item) ? { label: t('automation.stoppedBadge'), color: 'warning' as const } : { label: t('automation.notWorked'), color: 'error' as const });
const nameOf = (item: HistoryRun): string => ruleName(item.key, item.rule?.name ?? t('automation.removedRule'));
</script>

<template>
  <div class="space-y-3">
    <div class="flex flex-wrap items-center gap-2">
      <UButton
        v-for="item in filters" :key="item.value" :label="item.label" size="sm" :color="status === item.value ? 'primary' : 'neutral'" :variant="status === item.value ? 'soft' : 'outline'"
        :aria-pressed="status === item.value" class="rounded-full" @click="status = item.value"
      />
      <span v-if="rule" class="flex items-center gap-1 text-sm text-muted">
        {{ t('automation.historyOf', { name: ruleLabel ?? rule }) }}
        <UButton :label="t('automation.showAllRules')" variant="link" size="sm" @click="emit('clear')" />
      </span>
    </div>
    <UAlert v-if="error" color="error" variant="subtle" icon="i-lucide-circle-alert" :description="error" role="alert" :actions="[{ label: t('automation.retry'), onClick: () => { void load(); } }]" />
    <div v-if="loading && !runs.length" class="space-y-2"><USkeleton v-for="n in 4" :key="n" class="h-16 w-full" /></div>
    <div v-else-if="!runs.length && !error" class="rounded-xl border border-dashed border-default p-10 text-center">
      <p class="font-medium">{{ t('automation.historyEmpty') }}</p>
      <p class="mt-1 text-sm text-muted">{{ t('automation.historyEmptyText') }}</p>
    </div>
    <ul v-else-if="runs.length" class="divide-y divide-default overflow-hidden rounded-xl border border-default bg-default">
      <li v-for="item in runs" :key="item.id" class="flex flex-wrap items-start gap-x-4 gap-y-1 p-3.5 sm:flex-nowrap">
        <span class="w-36 shrink-0 text-sm text-muted">{{ moment(item.at) }}</span>
        <div class="min-w-0 flex-1 text-sm">
          <NuxtLink v-if="item.rule" :to="`/studio/automation/${item.rule.id}`" class="font-medium hover:underline">{{ nameOf(item) }}</NuxtLink>
          <span v-else class="font-medium">{{ nameOf(item) }}</span>
          <p v-if="item.model" class="text-muted">
            {{ documentLabel(item.model, models[item.model]) }}
            <template v-for="(record, index) in item.records" :key="record.id">
              <NuxtLink v-if="item.action && record.name" :to="`/app/${item.action}/${record.id}`" class="text-primary hover:underline">{{ record.name }}</NuxtLink><span v-else>{{ record.name ?? `#${record.id}` }}</span><span v-if="index < item.records.length - 1">, </span>
            </template>
            <span v-if="item.count > item.records.length && item.records.length"> {{ t('automation.moreRecords', { count: item.count - item.records.length }) }}</span>
            <span v-if="item.user"> · {{ t('automation.byUser', { name: item.user }) }}</span>
          </p>
          <p v-if="item.error" class="break-words" :class="stopped(item) ? 'text-warning' : 'text-error'">{{ localizeMessage(item.error, locale) }}</p>
        </div>
        <div class="flex shrink-0 items-center gap-2">
          <span v-if="item.times > 1" class="text-xs text-muted">{{ t('automation.times', { count: item.times }) }}</span>
          <UBadge v-bind="badge(item)" variant="subtle" />
        </div>
      </li>
    </ul>
    <div v-if="next" class="text-center"><UButton :label="t('automation.loadMore')" color="neutral" variant="outline" :loading="loading" @click="load(true)" /></div>
  </div>
</template>
