<script setup lang="ts">
import type { FieldBoard, FieldJob } from '~/utils/field';

definePageMeta({ layout: 'app', middleware: ['auth', 'company-context'] });

const { t } = useI18n();
const { settings, get, loadSettings, stateLabel, problemLabel, time, messageOf, activeCompany } = useField();
useSeoMeta({ title: () => `${t('field.monitor')} — SAMUD ERP` });

const REFRESH_MS = 10_000;
const board = ref<FieldBoard | null>(null);
const loading = ref(true);
const error = ref('');
const stale = ref(false);
const date = ref('');
const filter = ref<'all' | 'problems' | 'open' | 'done'>('all');
const driverId = ref<number | null>(null);
const search = ref('');
const picked = ref<Set<number>>(new Set());
const selected = ref<number | null>(null);
const planOpen = ref(false);
const planJobs = ref<FieldJob[] | null>(null);
const blankOpen = ref(false);
const map = ref<{ focus(id: string): void } | null>(null);
let run = 0;
let timer: ReturnType<typeof setTimeout> | null = null;

async function load(quiet = false): Promise<void> {
  const mine = ++run;
  if (timer) clearTimeout(timer);
  if (!quiet) loading.value = true;
  try {
    if (!settings.value) await loadSettings();
    const answer = await get<FieldBoard>('monitor', { date: date.value || undefined });
    if (mine !== run) return;
    board.value = answer;
    error.value = '';
    stale.value = false;
    const open = new Set(answer.jobs.filter((job) => job.state === 'waiting' || job.state === 'on_way').map((job) => job.id));
    if ([...picked.value].some((id) => !open.has(id))) picked.value = new Set([...picked.value].filter((id) => open.has(id)));
  } catch (failure) {
    if (mine !== run) return;
    // a short network loss keeps the last picture on the screen, marked as old
    if (quiet && board.value) stale.value = true;
    else error.value = messageOf(failure);
  } finally {
    if (mine === run) {
      loading.value = false;
      schedule();
    }
  }
}
function schedule(): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => { if (document.visibilityState === 'visible') void load(true); }, REFRESH_MS);
}
const onVisible = () => { if (document.visibilityState === 'visible') void load(true); };
onMounted(() => { void load(); document.addEventListener('visibilitychange', onVisible); });
onBeforeUnmount(() => { run += 1; if (timer) clearTimeout(timer); document.removeEventListener('visibilitychange', onVisible); });
watch(date, () => void load());
watch(activeCompany, () => { settings.value = null; board.value = null; picked.value = new Set(); selected.value = null; driverId.value = null; planOpen.value = false; planJobs.value = null; blankOpen.value = false; void load(); });

const isOpenJob = (job: FieldJob) => job.state === 'waiting' || job.state === 'on_way';
const jobs = computed(() => {
  const words = search.value.trim().toLowerCase();
  return sortForBoard(board.value?.jobs ?? []).filter((job) =>
    (filter.value === 'all' || (filter.value === 'problems' ? job.problems.length > 0 : filter.value === 'open' ? isOpenJob(job) : job.state === 'done'))
    && (driverId.value === null || job.driverId === driverId.value)
    && (!words || `${job.title} ${job.name} ${job.document ?? ''} ${job.driverName ?? ''} ${job.round ?? ''} ${job.address ?? ''}`.toLowerCase().includes(words)));
});
const filters = computed(() => {
  const all = board.value?.jobs ?? [];
  return [
    { value: 'all' as const, label: t('field.filters.all'), count: all.length },
    { value: 'problems' as const, label: t('field.filters.problems'), count: all.filter((job) => job.problems.length).length },
    { value: 'open' as const, label: t('field.filters.open'), count: all.filter(isOpenJob).length },
    { value: 'done' as const, label: stateLabel('done'), count: all.filter((job) => job.state === 'done').length },
  ];
});
const counts = computed(() => board.value ? [
  { key: 'total', label: t('field.total'), value: board.value.counts.total, tone: '' },
  { key: 'done', label: stateLabel('done'), value: board.value.counts.done, tone: 'text-success' },
  { key: 'on_way', label: stateLabel('on_way'), value: board.value.counts.onWay, tone: 'text-info' },
  { key: 'late', label: t('field.problems.late'), value: board.value.counts.late, tone: board.value.counts.late ? 'text-error' : '' },
  { key: 'failed', label: stateLabel('failed'), value: board.value.counts.failed, tone: board.value.counts.failed ? 'text-error' : '' },
] : []);

const pins = computed<MapPin[]>(() => {
  if (!settings.value?.can.map || !board.value) return [];
  const list: MapPin[] = [];
  for (const job of board.value.jobs) {
    if (!job.destination || job.state === 'cancelled' || (driverId.value !== null && job.driverId !== driverId.value)) continue;
    const bad = job.problems.some((problem) => problem === 'late' || problem === 'failed');
    list.push({ id: `job-${job.id}`, ...job.destination, kind: 'stop', text: job.title, tone: bad ? 'error' : job.state === 'done' ? 'success' : job.state === 'on_way' ? 'primary' : 'neutral' });
  }
  for (const driver of board.value.drivers) {
    if (!driver.last || (driverId.value !== null && driver.id !== driverId.value)) continue;
    list.push({ id: `driver-${driver.id}`, lat: driver.last.lat, lng: driver.last.lng, kind: 'vehicle', text: `${driver.name} ${time(driver.last.at)}`, tone: driver.silent ? 'warning' : driver.moving ? 'primary' : 'neutral' });
  }
  return list;
});

function onPin(id: string): void {
  const [kind, number] = id.split('-');
  if (kind === 'job') selected.value = Number(number);
  else pickDriver(Number(number));
}
function pickDriver(id: number): void {
  driverId.value = driverId.value === id ? null : id;
  if (driverId.value !== null) void nextTick(() => map.value?.focus(`driver-${id}`));
}
function togglePick(id: number): void {
  const next = new Set(picked.value);
  if (!next.delete(id)) next.add(id);
  picked.value = next;
}
function assign(list: FieldJob[]): void {
  planJobs.value = [...list].sort((a, b) => (a.round ?? '').localeCompare(b.round ?? '', 'th') || a.sequence - b.sequence || a.id - b.id);
  planOpen.value = true;
}
function plan(): void { planJobs.value = null; planOpen.value = true; }
function saved(): void { picked.value = new Set(); selected.value = null; void load(true); }
</script>

<template>
  <div class="space-y-4">
    <div class="flex flex-wrap items-center gap-3">
      <h1 class="mr-auto text-2xl font-semibold tracking-tight">{{ t('field.monitor') }}</h1>
      <UInput :model-value="date || board?.today" @update:model-value="date = $event === board?.today ? '' : String($event ?? '')" type="date" :aria-label="t('field.date')" />
      <UButton v-if="date" color="neutral" variant="ghost" :label="t('field.today')" @click="date = ''" />
      <template v-if="settings?.can.dispatch">
        <UButton color="neutral" variant="outline" icon="i-lucide-plus" :label="t('field.blankNew')" @click="blankOpen = true" />
        <UButton icon="i-lucide-route" :label="t('field.planNew')" @click="plan" />
      </template>
    </div>

    <UAlert v-if="error" color="error" variant="soft" icon="i-lucide-circle-alert" :title="error" :actions="[{ label: t('field.tryAgain'), onClick: () => load() }]" />
    <UAlert v-if="stale" color="warning" variant="soft" icon="i-lucide-wifi-off" :title="t('field.stale', { time: time(board?.now) })" />
    <UAlert v-if="board?.limited" color="warning" variant="soft" :title="t('field.limited')" />

    <template v-if="board && settings">
      <dl class="grid grid-cols-3 divide-x divide-default rounded-lg border border-default sm:grid-cols-5" data-testid="field-counts">
        <div v-for="item in counts" :key="item.key" class="px-4 py-3">
          <dt class="truncate text-sm text-muted">{{ item.label }}</dt>
          <dd class="text-2xl font-semibold tabular-nums" :class="item.tone">{{ item.value }}</dd>
        </div>
      </dl>

      <div v-if="board.drivers.length" class="flex gap-2 overflow-x-auto pb-1" data-testid="field-drivers">
        <button
          v-for="driver in board.drivers" :key="driver.id" type="button" class="min-w-40 shrink-0 rounded-lg border px-3 py-2 text-left text-sm"
          :class="driverId === driver.id ? 'border-primary bg-primary/10' : 'border-default hover:bg-elevated'" :aria-pressed="driverId === driver.id" @click="pickDriver(driver.id)"
        >
          <span class="flex items-center gap-1.5 font-medium"><UIcon name="i-lucide-truck" class="size-4" :class="driver.moving ? 'text-info' : 'text-muted'" />{{ driver.name }}</span>
          <span class="block text-muted">{{ t('field.progress', { finished: driver.finished, total: driver.total }) }}</span>
          <span v-if="driver.moving && driver.sharing === false" class="block text-muted">{{ t('field.notSharing') }}</span>
          <span v-else-if="driver.silent" class="block text-warning">{{ driver.last ? t('field.silentSince', { time: time(driver.last.at) }) : t('field.noSignal') }}</span>
          <span v-else-if="driver.last" class="block text-muted">{{ t('field.lastSeen', { time: time(driver.last.at) }) }}</span>
        </button>
      </div>

      <div class="grid gap-4" :class="settings.can.map && 'lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]'">
        <div v-if="settings.can.map && settings.tileUrl" class="h-80 lg:sticky lg:top-4 lg:h-[calc(100vh-10rem)] lg:min-h-96">
          <FieldMap ref="map" :pins="pins" :tile-url="settings.tileUrl" :tile-attribution="settings.tileAttribution" @select="onPin" />
        </div>
        <section class="min-w-0 space-y-3">
          <div class="flex flex-wrap items-center gap-2">
            <UButton v-for="item in filters" :key="item.value" size="sm" :color="filter === item.value ? 'primary' : 'neutral'" :variant="filter === item.value ? 'soft' : 'ghost'" :aria-pressed="filter === item.value" :label="`${item.label} (${item.count})`" @click="filter = item.value" />
            <UInput v-model="search" icon="i-lucide-search" size="sm" class="min-w-40 flex-1" :placeholder="t('field.search')" />
          </div>
          <div v-if="picked.size" class="flex items-center gap-2 rounded-lg bg-primary/10 px-3 py-2 text-sm">
            <span class="mr-auto">{{ t('field.pickedCount', { count: picked.size }) }}</span>
            <UButton size="sm" color="neutral" variant="ghost" :label="t('field.clear')" @click="picked = new Set()" />
            <UButton size="sm" :label="t('field.assign')" @click="assign(board.jobs.filter((job) => picked.has(job.id)))" />
          </div>
          <UEmpty v-if="!jobs.length" icon="i-lucide-map-pin" :title="board.jobs.length ? t('field.noMatch') : t('field.emptyBoard')" :description="!board.jobs.length && settings.can.dispatch ? t('field.emptyBoardHint') : undefined" />
          <ul class="divide-y divide-default rounded-lg border border-default" :class="!jobs.length && 'hidden'" data-testid="field-list">
            <li v-for="job in jobs" :key="job.id" class="flex items-start gap-3 px-3 py-2.5" :class="job.problems.length && job.state !== 'done' && 'bg-error/5'">
              <UCheckbox v-if="settings.can.dispatch && isOpenJob(job)" :model-value="picked.has(job.id)" class="mt-1" :aria-label="t('field.pick', { title: job.title })" @update:model-value="togglePick(job.id)" />
              <button type="button" class="min-w-0 flex-1 text-left" @click="selected = job.id">
                <span class="flex items-start justify-between gap-2">
                  <span class="min-w-0 truncate font-medium">{{ job.title }}</span>
                  <UBadge :color="FIELD_TONES[job.state]" variant="soft" class="shrink-0">{{ stateLabel(job.state) }}</UBadge>
                </span>
                <span class="block truncate text-sm text-muted">{{ [job.driverName ?? t('field.unassigned'), job.vehicleType?.name, job.round, job.document ?? job.name].filter(Boolean).join(' · ') }}</span>
                <span class="block text-sm text-muted">{{ [job.dueAt && t('field.dueBy', { time: time(job.dueAt) }), job.departedAt && t('field.leftAt', { time: time(job.departedAt) }), job.finishedAt && t('field.recordedAt', { time: time(job.finishedAt) })].filter(Boolean).join(' · ') }}</span>
                <span v-if="job.problems.length" class="mt-1 flex flex-wrap gap-1">
                  <UBadge v-for="problem in job.problems" :key="problem" size="sm" :color="problem === 'failed' || problem === 'late' ? 'error' : 'warning'" variant="subtle">{{ problem === 'failed' && job.failReason ? job.failReason : problemLabel(problem) }}</UBadge>
                </span>
              </button>
            </li>
          </ul>
        </section>
      </div>

      <FieldJobPanel :job-id="selected" :settings="settings" @close="selected = null" @changed="load(true)" @assign="(job) => { selected = null; assign([job]); }" />
      <FieldPlanModal v-model:open="planOpen" :settings="settings" :drivers="board.drivers" :today="board.today" :jobs="planJobs" @saved="saved" />
      <FieldBlankJobModal v-model:open="blankOpen" :settings="settings" :drivers="board.drivers" :today="board.today" @saved="saved" />
    </template>
    <p v-else-if="loading" class="text-muted">{{ t('field.loading') }}</p>
  </div>
</template>
