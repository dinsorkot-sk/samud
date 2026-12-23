<script setup lang="ts">
import type { FieldState, FieldVehicleType } from '~/utils/field';

definePageMeta({ layout: false });

interface PublicJob {
  company: string; title: string; document: string; state: FieldState; labels: Record<'job' | 'waiting' | 'on_way' | 'done' | 'failed', string | null>;
  vehicle: string | null; vehicleType?: Pick<FieldVehicleType, 'name' | 'kind'> | null; dueAt: string | null; departedAt: string | null; finishedAt: string | null; stopsAhead: number | null;
  position: { lat: number; lng: number; at: string } | null; destination: { lat: number; lng: number } | null; now: string; tileUrl?: string; tileAttribution?: string;
}

const { t, locale } = useI18n();
const config = useRuntimeConfig();
// the customer has not chosen a language: Thai unless they did
const chosen = useCookie<string | null>('samud_locale');
if (!chosen.value) locale.value = 'th';
useSeoMeta({ title: () => t('field.trackTitle'), robots: 'noindex, nofollow' });

const REFRESH_MS = 15_000;
const job = ref<PublicJob | null>(null);
const gone = ref(false);
const stale = ref(false);
let token = '';
let run = 0;
let timer: ReturnType<typeof setTimeout> | null = null;

async function load(): Promise<void> {
  const mine = ++run;
  if (timer) clearTimeout(timer);
  try {
    const answer = await $fetch<PublicJob>('/field/public/read', { baseURL: String(config.public.apiBase || '/api'), method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: {} });
    if (mine !== run) return;
    job.value = answer;
    stale.value = false;
    gone.value = false;
  } catch (failure) {
    if (mine !== run) return;
    const status = (failure as { statusCode?: number }).statusCode;
    if (status === 404) { job.value = null; gone.value = true; return; }
    stale.value = true;
  }
  if (job.value?.state !== 'done' && job.value?.state !== 'failed') timer = setTimeout(() => { if (document.visibilityState === 'visible') void load(); }, REFRESH_MS);
}
function begin(): void {
  token = window.location.hash.slice(1);
  job.value = null;
  if (/^nxf1\.[a-z0-9_-]+\.[\w-]{43}$/.test(token)) void load();
  else gone.value = true;
}
const onVisible = () => { if (document.visibilityState === 'visible' && token && !gone.value) void load(); };
onMounted(() => { begin(); window.addEventListener('hashchange', begin); document.addEventListener('visibilitychange', onVisible); });
onBeforeUnmount(() => { run += 1; if (timer) clearTimeout(timer); window.removeEventListener('hashchange', begin); document.removeEventListener('visibilitychange', onVisible); });

const time = (iso: string | null | undefined) => clockTime(iso, locale.value);
const label = computed(() => (job.value && job.value.state !== 'cancelled' ? job.value.labels[job.value.state] ?? t(`field.states.${job.value.state}`) : ''));
const line = computed(() => {
  const value = job.value;
  if (!value) return '';
  if (value.state === 'waiting') return value.dueAt ? t('field.track.waitingDue', { time: time(value.dueAt) }) : t('field.track.waiting');
  if (value.state === 'done' || value.state === 'failed') return t('field.track.finished', { time: time(value.finishedAt) });
  return value.stopsAhead ? t('field.track.ahead', { count: value.stopsAhead }) : t('field.track.next');
});
const pins = computed<MapPin[]>(() => {
  const list: MapPin[] = [];
  if (job.value?.destination) list.push({ id: 'stop', ...job.value.destination, kind: 'stop', text: job.value.title, tone: 'success' });
  if (job.value?.position) list.push({ id: 'vehicle', lat: job.value.position.lat, lng: job.value.position.lng, kind: 'vehicle', text: time(job.value.position.at), tone: 'primary' });
  return list;
});
const old = computed(() => Boolean(job.value?.position && Date.parse(job.value.now) - Date.parse(job.value.position.at) > 5 * 60_000));
</script>

<template>
  <main class="mx-auto flex min-h-screen max-w-xl flex-col gap-5 px-4 py-6" data-testid="field-track">
    <div v-if="gone" class="m-auto space-y-2 text-center">
      <UIcon name="i-lucide-link-2-off" class="size-10 text-muted" />
      <h1 class="text-xl font-semibold">{{ t('field.track.goneTitle') }}</h1>
      <p class="text-muted">{{ t('field.track.goneText') }}</p>
    </div>
    <template v-else-if="job">
      <header>
        <p class="text-sm text-muted">{{ job.company }}</p>
        <h1 class="text-3xl font-semibold tracking-tight">{{ label }}</h1>
        <p class="mt-1 text-lg">{{ line }}</p>
      </header>
      <UAlert v-if="stale" color="warning" variant="soft" :title="t('field.stale', { time: time(job.now) })" />
      <div v-if="job.position && job.tileUrl" class="space-y-1">
        <div class="h-80"><FieldMap :pins="pins" :tile-url="job.tileUrl" :tile-attribution="job.tileAttribution" /></div>
        <p class="text-sm" :class="old ? 'text-warning' : 'text-muted'">{{ t('field.track.positionAt', { time: time(job.position.at) }) }}</p>
      </div>
      <p v-else-if="job.state === 'on_way'" class="text-sm text-muted">{{ t('field.track.noMap') }}</p>
      <dl class="grid grid-cols-[7rem_1fr] gap-y-2 border-t border-default pt-4 text-sm">
        <dt class="text-muted">{{ t('field.destination') }}</dt><dd>{{ job.title }}</dd>
        <dt class="text-muted">{{ t('field.documentNo') }}</dt><dd>{{ job.document }}</dd>
        <template v-if="job.vehicle || job.vehicleType"><dt class="text-muted">{{ t('field.vehicle') }}</dt><dd class="flex items-center gap-1.5"><UIcon v-if="job.vehicleType" :name="VEHICLE_ICONS[job.vehicleType.kind]" class="size-4" />{{ [job.vehicleType?.name, job.vehicle].filter(Boolean).join(' · ') }}</dd></template>
        <template v-if="job.departedAt"><dt class="text-muted">{{ t('field.departedAt') }}</dt><dd>{{ time(job.departedAt) }}</dd></template>
      </dl>
    </template>
    <p v-else class="m-auto text-muted">{{ stale ? t('field.track.offline') : t('field.loading') }}</p>
  </main>
</template>
