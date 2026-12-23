<script setup lang="ts">
import type { OverviewCard } from '~/utils/viewCards';

const props = defineProps<{ cards: OverviewCard[] }>();

const NuxtLink = resolveComponent('NuxtLink');
const api = useApi();
const { t } = useI18n();
const { metaLabel } = useMetaLabel();
const { formatMoney, formatNumber } = useFormatters();

interface CardResult { card: OverviewCard; value: number | null; link: ReturnType<typeof overviewLink> }

const results = ref<CardResult[]>([]);
const loading = ref(true);
let run = 0;

async function valueOf(card: OverviewCard, now: Date): Promise<number> {
  const domain = overviewDomain(card, now);
  const scope = card.includeArchived ? { context: { activeTest: false } } : {};
  if (!card.sum) return (await api.post<{ count: number }>(`/model/${card.model}/search_count`, { domain, ...scope })).count;
  const res = await api.post<{ groups: Array<Record<string, unknown>> }>(`/model/${card.model}/read_group`, {
    domain, groupBy: [], aggregates: [{ field: card.sum, op: 'sum' }], ...scope,
  });
  return Number(res.groups[0]?.[`${card.sum}_sum`] ?? 0);
}

async function load(): Promise<void> {
  const current = ++run;
  loading.value = true;
  const now = new Date();
  const settled = await Promise.all(props.cards.map(async (card): Promise<CardResult | null> => {
    try {
      return { card, value: await valueOf(card, now), link: overviewLink(card, now) };
    } catch (err: unknown) {
      // a number the user may not read is left out; any other failure is shown as missing, never as zero
      return isPermissionDeniedError(err) ? null : { card, value: null, link: overviewLink(card, now) };
    }
  }));
  if (current !== run) return;
  results.value = settled.filter((r): r is CardResult => r !== null);
  loading.value = false;
}

watch(() => props.cards, () => { void load(); }, { immediate: true });
const failed = computed(() => results.value.some((r) => r.value === null));
</script>

<template>
  <div class="flex flex-col gap-4">
    <UAlert v-if="failed" color="warning" variant="subtle" icon="i-lucide-alert-circle" :description="t('overview.partial')">
      <template #actions>
        <UButton :label="t('staff.retry')" color="warning" variant="outline" size="xs" :loading="loading" @click="load" />
      </template>
    </UAlert>

    <div v-if="loading && results.length === 0" class="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
      <USkeleton v-for="card in cards" :key="card.label" class="h-24" />
    </div>
    <UEmpty v-else-if="results.length === 0" icon="i-lucide-layout-dashboard" :title="t('overview.empty')" />
    <div v-else class="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3" data-testid="overview-cards">
      <component
        :is="link ? NuxtLink : 'div'"
        v-for="{ card, value, link } in results"
        :key="card.label"
        v-bind="link ? { to: link } : {}"
        class="flex min-h-24 items-center justify-between gap-3 rounded-lg border border-default bg-default p-4"
        :class="card.action ? 'hover:bg-elevated/50 focus-visible:outline-2 focus-visible:outline-primary' : ''"
      >
        <span class="flex flex-col gap-1">
          <span class="text-sm text-muted">{{ metaLabel(card.label) }}</span>
          <span class="text-2xl font-semibold tabular-nums">
            {{ value === null ? '-' : card.sum ? formatMoney(value) : formatNumber(value, 0) }}
          </span>
        </span>
        <UIcon v-if="card.action" name="i-lucide-chevron-right" class="size-5 shrink-0 text-muted" />
      </component>
    </div>
  </div>
</template>
