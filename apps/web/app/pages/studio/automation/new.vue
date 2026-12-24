<script setup lang="ts">
import type { RuleTemplate } from '~/utils/automation';

definePageMeta({ layout: 'app', middleware: ['auth', 'admin', 'company-context'] });

const { t, locale, get, messageOf, activeCompany } = useAutomation();
useSeoMeta({ title: () => `${t('automation.newRule')} — SAMUD ERP` });

const AREAS = ['sales', 'finance', 'stock', 'delivery', 'customer', 'general'] as const;
type Area = typeof AREAS[number];
const templates = ref<RuleTemplate[]>([]);
const area = ref<Area | 'all'>('all');
const search = ref('');
const loading = ref(true);
const error = ref('');
let run = 0;

async function load(): Promise<void> {
  const mine = ++run;
  loading.value = true;
  error.value = '';
  try {
    const answer = await get<{ templates: RuleTemplate[] }>('automation/templates', { lang: locale.value });
    if (mine === run) templates.value = answer.templates;
  } catch (cause) {
    if (mine === run) error.value = messageOf(cause);
  } finally {
    if (mine === run) loading.value = false;
  }
}
onMounted(load);
watch([locale, activeCompany], load);

const areas = computed(() => ['all' as const, ...AREAS.filter((item) => templates.value.some((template) => template.area === item))]);
const listed = computed(() => {
  const wanted = search.value.trim().toLowerCase();
  return templates.value.filter((item) => (area.value === 'all' || item.area === area.value) && (!wanted || `${item.title} ${item.about}`.toLowerCase().includes(wanted)));
});
</script>

<template>
  <div class="mx-auto flex w-full max-w-5xl flex-col gap-5 p-4 sm:p-6">
    <UBreadcrumb :items="[{ label: t('automation.title'), to: '/studio/automation' }, { label: t('automation.newRule') }]" />
    <h1 class="text-2xl font-semibold tracking-tight">{{ t('automation.createTitle') }}</h1>
    <div class="flex flex-wrap gap-2">
      <UInput v-model="search" icon="i-lucide-search" size="lg" :placeholder="t('automation.createSearch')" :aria-label="t('automation.search')" class="min-w-60 flex-1" />
      <UButton :label="t('automation.fromBlank')" icon="i-lucide-plus" size="lg" color="neutral" variant="outline" to="/studio/automation/draft" />
    </div>
    <div class="flex flex-wrap gap-2">
      <UButton
        v-for="item in areas" :key="item" :label="t(`automation.areas.${item}`)" size="sm" class="rounded-full" :color="area === item ? 'primary' : 'neutral'" :variant="area === item ? 'soft' : 'outline'"
        :aria-pressed="area === item" @click="area = item"
      />
    </div>
    <UAlert v-if="error" color="error" variant="subtle" icon="i-lucide-circle-alert" :description="error" role="alert" :actions="[{ label: t('automation.retry'), onClick: () => { void load(); } }]" />
    <div v-if="loading && !templates.length" class="grid gap-3 sm:grid-cols-2 lg:grid-cols-3"><USkeleton v-for="n in 6" :key="n" class="h-36" /></div>
    <div v-else class="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      <NuxtLink
        v-for="item in listed" :key="item.id" :to="`/studio/automation/draft?template=${item.id}`"
        class="rounded-xl border border-default bg-default p-4 transition-colors hover:border-primary focus-visible:outline-2 focus-visible:outline-primary"
      >
        <span class="flex size-9 items-center justify-center rounded-lg bg-primary/10 text-primary"><UIcon :name="item.icon" class="size-5" /></span>
        <p class="mt-3 font-medium">{{ item.title }}</p>
        <p class="mt-1 text-sm text-muted">{{ item.about }}</p>
      </NuxtLink>
    </div>
    <p v-if="!loading && !error && !listed.length" class="py-6 text-center text-sm text-muted">{{ t('automation.noMatch') }}</p>
    <p class="text-xs text-muted">{{ t('automation.templateNote') }}</p>
  </div>
</template>
