<script setup lang="ts">
import type { FieldJob, FieldPosition, FieldRouteOption, FieldRoutes } from '~/utils/field';

definePageMeta({ layout: 'app', middleware: ['auth', 'company-context'] });

const { t } = useI18n();
const toast = useToast();
const { settings, get, post, loadSettings, jobWord, stateLabel, problemLabel, time, messageOf, activeCompany } = useField();
useSeoMeta({ title: () => `${t('field.myJobs')} — SAMUD ERP` });

interface Notice { needed: boolean; text: string | null; accepted: boolean | null; retentionDays: number }
const jobs = ref<FieldJob[]>([]);
const notice = ref<Notice | null>(null);
const loading = ref(true);
const loadError = ref('');
const askNotice = ref(false);
const busy = ref(false);
const unpicked = ref<Set<number>>(new Set());

const moving = computed(() => jobs.value.filter((job) => job.state === 'on_way'));
const waiting = computed(() => jobs.value.filter((job) => job.state === 'waiting'));
const finished = computed(() => jobs.value.filter((job) => job.state === 'done' || job.state === 'failed'));
const rounds = computed(() => {
  const groups = new Map<string, FieldJob[]>();
  for (const job of waiting.value) {
    const key = job.round ?? '';
    groups.set(key, [...(groups.get(key) ?? []), job]);
  }
  return [...groups].map(([name, list]) => ({ name, jobs: list }));
});
/** the first round is chosen for the driver; later rounds only when they tap them */
const picked = computed(() => waiting.value.filter((job) => (job.round ?? '') === (rounds.value[0]?.name ?? '') ? !unpicked.value.has(job.id) : unpicked.value.has(-job.id)));
const isPicked = (job: FieldJob) => picked.value.includes(job);
function toggle(job: FieldJob): void {
  const key = (job.round ?? '') === (rounds.value[0]?.name ?? '') ? job.id : -job.id;
  const next = new Set(unpicked.value);
  if (!next.delete(key)) next.add(key);
  unpicked.value = next;
}

const sharesLocation = computed(() => Boolean(notice.value?.needed && notice.value.accepted));
const usesCheckIn = computed(() => sharesLocation.value && settings.value?.locationPolicy !== 'off');

let loadRun = 0;
async function load(quiet = false): Promise<void> {
  const run = ++loadRun;
  if (!quiet) loading.value = true;
  try {
    if (!settings.value) await loadSettings();
    const answer = await get<{ jobs: FieldJob[]; notice: Notice }>('my-jobs');
    if (run !== loadRun) return;
    jobs.value = answer.jobs;
    notice.value = answer.notice;
    if (answer.notice.needed && answer.notice.accepted === null) askNotice.value = true;
    loadError.value = '';
  } catch (error) {
    if (run === loadRun) loadError.value = messageOf(error);
  } finally {
    if (run === loadRun) loading.value = false;
  }
}

async function answerNotice(accepted: boolean): Promise<void> {
  const asked = notice.value;
  busy.value = true;
  try {
    await post('notice', { accepted });
    if (asked) asked.accepted = accepted;
    askNotice.value = false;
    // the browser asks its own question once, now that the driver knows why
    if (accepted) void currentPosition();
  } catch (error) {
    toast.add({ title: messageOf(error), color: 'error' });
  } finally {
    busy.value = false;
  }
}

async function depart(): Promise<void> {
  const ids = picked.value.map((job) => job.id);
  if (!ids.length || busy.value) return;
  busy.value = true;
  try {
    const position = sharesLocation.value ? await currentPosition(6000) : null;
    await post('depart', { ids, ...(position ? { position } : {}) });
    unpicked.value = new Set();
    await load(true);
  } catch (error) {
    toast.add({ title: messageOf(error), color: 'error' });
    await load(true);
  } finally {
    busy.value = false;
  }
}

// ---------------------------------------------------------------- route
const routeJob = ref<FieldJob | null>(null);
const routeOpen = ref(false);
const route = ref<FieldRouteOption | null>(null);
function openRoute(job: FieldJob): void {
  routeJob.value = job;
  route.value = job.routeOption ?? null;
  routeOpen.value = true;
}
async function findRoutes(): Promise<FieldRoutes> {
  const id = routeJob.value!.id;
  const at = sharesLocation.value ? await currentPosition(6000) : null;
  return post<FieldRoutes>(`jobs/${id}/routes`, at ? { position: at } : {});
}
async function saveRoute(): Promise<void> {
  if (!routeJob.value || busy.value) return;
  busy.value = true;
  try {
    await post(`jobs/${routeJob.value.id}/route`, { routeOption: route.value });
    routeOpen.value = false;
    toast.add({ title: t('field.saved'), color: 'success' });
    await load(true);
  } catch (error) {
    toast.add({ title: messageOf(error), color: 'error' });
  } finally {
    busy.value = false;
  }
}

// ---------------------------------------------------------------- live position
const live = useLivePosition({
  trip: () => (sharesLocation.value && settings.value?.liveEnabled && moving.value.length ? moving.value.map((job) => job.id).sort((a, b) => a - b).join() : null),
  seconds: () => settings.value?.liveSeconds ?? 30,
  send: async (position) => {
    const { active } = await post<{ active: boolean }>('position', { position });
    // the office ended or moved the trip, or changed the settings: show it now
    if (!active) void loadSettings().catch(() => undefined).then(() => load(true));
    return active;
  },
});
const liveText = computed(() => {
  switch (live.status.value) {
    case 'on': return t('field.liveOn', { time: time(live.sentAt.value) });
    case 'denied': return t('field.liveDenied');
    case 'unavailable': return t('field.liveUnavailable');
    case 'offline': return t('field.liveOffline');
    default: return t('field.liveStarting');
  }
});

// ---------------------------------------------------------------- result of a job
const target = ref<FieldJob | null>(null);
const mode = ref<'done' | 'fail'>('done');
const open = ref(false);
const photo = ref<string | null>(null);
const photoBusy = ref(false);
const signature = ref<string | null>(null);
const receiver = ref('');
const reason = ref('');
const noLocationReason = ref('');
const position = ref<FieldPosition | null>(null);
const locating = ref(false);
const formError = ref('');
let positionRun = 0;
let photoRun = 0;

const needsPhoto = computed(() => settings.value?.proof === 'photo' || settings.value?.proof === 'both');
const needsSignature = computed(() => settings.value?.proof === 'signature' || settings.value?.proof === 'both');
const needsReason = computed(() => mode.value === 'done' && usesCheckIn.value && settings.value?.locationPolicy === 'reason' && !locating.value && !position.value);
const waitsForPosition = computed(() => mode.value === 'done' && settings.value?.locationPolicy === 'reason' && locating.value);
const ready = computed(() => !photoBusy.value && !waitsForPosition.value && (mode.value === 'fail'
  ? Boolean(reason.value.trim())
  : (!needsPhoto.value || photo.value) && (!needsSignature.value || signature.value) && (!needsReason.value || noLocationReason.value.trim())));
const reasons = computed(() => [t('field.reasons.closed'), t('field.reasons.absent'), t('field.reasons.refused'), t('field.reasons.notFound'), t('field.reasons.vehicle')]);

async function locate(): Promise<void> {
  const run = ++positionRun;
  position.value = null;
  if (!usesCheckIn.value) return;
  locating.value = true;
  const at = await currentPosition();
  if (run !== positionRun) return;
  position.value = at;
  locating.value = false;
}

function begin(job: FieldJob, next: 'done' | 'fail'): void {
  target.value = job;
  mode.value = next;
  photo.value = null;
  // a photo still being prepared for the previous form must not land in this one
  photoRun += 1;
  photoBusy.value = false;
  signature.value = null;
  receiver.value = '';
  reason.value = '';
  noLocationReason.value = '';
  formError.value = '';
  open.value = true;
  void locate();
}

async function pickPhoto(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  const run = ++photoRun;
  photoBusy.value = true;
  formError.value = '';
  try {
    const picture = await shrinkPhoto(file);
    if (run === photoRun) photo.value = picture;
  } catch {
    if (run === photoRun) formError.value = t('field.photoUnreadable');
  } finally {
    if (run === photoRun) photoBusy.value = false;
  }
}

async function submit(): Promise<void> {
  const job = target.value;
  if (!job || !ready.value || busy.value) return;
  busy.value = true;
  formError.value = '';
  try {
    const at = position.value ? { position: position.value } : {};
    const picture = photo.value ? { photo: photo.value } : {};
    if (mode.value === 'fail') {
      await post(`jobs/${job.id}/fail`, { reason: reason.value.trim(), ...at, ...picture });
    } else {
      await post(`jobs/${job.id}/done`, {
        ...at, ...picture,
        ...(signature.value ? { signature: signature.value } : {}),
        ...(receiver.value.trim() ? { receiver: receiver.value.trim() } : {}),
        ...(noLocationReason.value.trim() && !position.value ? { noLocationReason: noLocationReason.value.trim() } : {}),
      });
    }
    open.value = false;
    toast.add({ title: t('field.saved'), color: 'success' });
    await load(true);
  } catch (error) {
    // the picture stays in the form: the driver only presses again when the signal is back
    formError.value = error instanceof ApiError && error.status < 500 ? messageOf(error) : t('field.notSent');
  } finally {
    busy.value = false;
  }
}

let timer: ReturnType<typeof setInterval> | null = null;
const refresh = () => { if (document.visibilityState === 'visible' && !open.value && !routeOpen.value && !busy.value) void load(true); };
onMounted(() => {
  void load();
  timer = setInterval(refresh, 60_000);
  document.addEventListener('visibilitychange', refresh);
});
onBeforeUnmount(() => {
  if (timer) clearInterval(timer);
  document.removeEventListener('visibilitychange', refresh);
});
watch(activeCompany, () => {
  settings.value = null;
  jobs.value = [];
  notice.value = null;
  askNotice.value = false;
  unpicked.value = new Set();
  open.value = false;
  routeOpen.value = false;
  target.value = null;
  positionRun += 1;
  locating.value = false;
  void load();
});
</script>

<template>
  <div class="mx-auto max-w-xl space-y-5 pb-28">
    <div class="flex items-center justify-between gap-3">
      <h1 class="text-2xl font-semibold tracking-tight">{{ t('field.myJobs') }}</h1>
      <UButton icon="i-lucide-refresh-cw" color="neutral" variant="ghost" size="lg" :loading="loading" :aria-label="t('field.refresh')" @click="load()" />
    </div>

    <UAlert v-if="loadError" color="error" variant="soft" icon="i-lucide-circle-alert" :title="loadError" />

    <div v-if="moving.length && sharesLocation && settings?.liveEnabled" class="flex items-start gap-2 rounded-lg border border-default bg-elevated/50 px-3 py-2 text-sm" role="status" data-testid="field-live">
      <UIcon name="i-lucide-radio" class="mt-0.5 size-4 shrink-0" :class="live.status.value === 'on' ? 'text-success' : 'text-warning'" />
      <span>{{ liveText }}</span>
    </div>

    <UEmpty v-if="!loading && !loadError && !jobs.length" icon="i-lucide-circle-check" :title="t('field.noJobs')" :description="t('field.noJobsHint')" />

    <section v-if="moving.length" class="space-y-3" data-testid="field-moving">
      <h2 class="font-medium">{{ stateLabel('on_way') }} ({{ moving.length }})</h2>
      <article v-for="job in moving" :key="job.id" class="space-y-3 rounded-lg border border-primary/40 p-4">
        <div>
          <p class="text-lg font-semibold">{{ job.title }}</p>
          <p v-if="job.address" class="text-sm text-muted">{{ job.address }}</p>
          <p v-if="job.dueAt" class="text-sm">{{ t('field.dueBy', { time: time(job.dueAt) }) }}</p>
          <p v-if="job.vehicleType" class="flex items-center gap-1.5 text-sm"><UIcon :name="VEHICLE_ICONS[job.vehicleType.kind]" class="size-4" />{{ [job.vehicleType.name, job.vehicle, job.routeOption && t(`field.routeOptions.${job.routeOption}`)].filter(Boolean).join(' · ') }}</p>
          <p v-if="job.note" class="mt-1 whitespace-pre-line text-sm">{{ job.note }}</p>
          <UBadge v-for="problem in job.problems" :key="problem" color="warning" variant="soft" class="mt-1 mr-1">{{ problemLabel(problem) }}</UBadge>
        </div>
        <div class="flex gap-2">
          <UButton v-if="navigationUrl(job)" :to="navigationUrl(job)!" target="_blank" rel="noopener noreferrer" icon="i-lucide-navigation" color="neutral" variant="outline" size="xl" class="flex-1 justify-center" :label="t('field.navigate')" />
          <UButton v-if="job.phone" :to="`tel:${job.phone.replace(/[^\d+]/g, '')}`" external icon="i-lucide-phone" color="neutral" variant="outline" size="xl" class="flex-1 justify-center" :label="t('field.call')" />
        </div>
        <UButton v-if="settings?.driverRoutes && job.destination && settings.vehicleTypes?.length" block size="lg" icon="i-lucide-route" color="neutral" variant="soft" :label="t('field.routeChoose')" @click="openRoute(job)" />
        <UButton block size="xl" icon="i-lucide-circle-check" :label="stateLabel('done')" @click="begin(job, 'done')" />
        <UButton block size="lg" color="error" variant="ghost" :label="stateLabel('failed')" @click="begin(job, 'fail')" />
      </article>
    </section>

    <section v-for="round in rounds" :key="round.name" class="space-y-2" data-testid="field-waiting">
      <h2 class="font-medium">{{ round.name ? t('field.roundNamed', { name: round.name }) : stateLabel('waiting') }} ({{ round.jobs.length }})</h2>
      <label v-for="job in round.jobs" :key="job.id" class="flex min-h-14 cursor-pointer items-start gap-3 rounded-lg border border-default p-3">
        <UCheckbox size="xl" :model-value="isPicked(job)" :aria-label="job.title" class="mt-0.5" @update:model-value="toggle(job)" />
        <span class="min-w-0 flex-1">
          <span class="block font-medium">{{ job.title }}</span>
          <span v-if="job.address" class="block text-sm text-muted">{{ job.address }}</span>
          <span v-if="job.dueAt" class="block text-sm">{{ t('field.dueBy', { time: time(job.dueAt) }) }}</span>
        </span>
      </label>
    </section>

    <section v-if="finished.length" class="space-y-1" data-testid="field-finished">
      <h2 class="font-medium">{{ t('field.finishedToday') }} ({{ finished.length }})</h2>
      <div v-for="job in finished" :key="job.id" class="flex items-center justify-between gap-3 border-b border-default py-2 text-sm">
        <span class="min-w-0 truncate">{{ job.title }}</span>
        <span class="flex shrink-0 items-center gap-2"><UBadge :color="FIELD_TONES[job.state]" variant="soft">{{ stateLabel(job.state) }}</UBadge>{{ time(job.finishedAt) }}</span>
      </div>
    </section>

    <button v-if="notice?.needed && notice.accepted !== null" type="button" class="text-sm text-muted underline" @click="askNotice = true">
      {{ notice.accepted ? t('field.noticeOn') : t('field.noticeOff') }}
    </button>

    <div v-if="waiting.length" class="fixed inset-x-0 bottom-0 z-20 border-t border-default bg-default/95 p-3 backdrop-blur">
      <UButton class="mx-auto flex max-w-xl justify-center" block size="xl" icon="i-lucide-truck" :loading="busy && !open" :disabled="!picked.length || busy" :label="t('field.depart', { count: picked.length })" @click="depart" />
    </div>

    <UModal v-model:open="askNotice" :title="t('field.noticeTitle')" :description="t('field.noticeSub')" :dismissible="notice?.accepted !== null" :close="notice?.accepted !== null">
      <template #body>
        <div class="space-y-3 text-sm">
          <p class="whitespace-pre-line">{{ notice?.text || t('field.noticeText') }}</p>
          <p>{{ t('field.noticeKeep', { days: notice?.retentionDays ?? 90 }) }}</p>
          <p v-if="settings?.driverRoutes">{{ t('field.noticeRoutes') }}</p>
        </div>
      </template>
      <template #footer>
        <div class="flex w-full flex-col gap-2 sm:flex-row-reverse">
          <UButton size="lg" class="justify-center" :loading="busy" :label="t('field.agree')" @click="answerNotice(true)" />
          <UButton size="lg" class="justify-center" color="neutral" variant="outline" :disabled="busy" :label="t('field.disagree')" @click="answerNotice(false)" />
        </div>
      </template>
    </UModal>

    <UModal v-model:open="routeOpen" :title="t('field.routeChoose')" :description="routeJob?.title ?? jobWord">
      <template #body>
        <FieldRoutePicker v-if="routeJob" v-model="route" :request="findRoutes" :subject="`${routeJob.id}|${routeOpen}`" :own="sharesLocation" :avoids="routeJob.vehicleType" />
      </template>
      <template #footer>
        <UButton size="xl" block :loading="busy" :disabled="busy || (!route && !routeJob?.routeOption)" :label="route ? t('field.routeUse') : t('field.save')" @click="saveRoute" />
      </template>
    </UModal>

    <UModal v-model:open="open" :title="mode === 'done' ? stateLabel('done') : stateLabel('failed')" :description="target?.title ?? jobWord" :dismissible="false">
      <template #body>
        <form id="field-result" class="space-y-4" @submit.prevent="submit">
          <div v-if="mode === 'fail'" class="space-y-2">
            <div class="flex flex-wrap gap-2">
              <UButton v-for="option in reasons" :key="option" type="button" size="lg" :color="reason === option ? 'primary' : 'neutral'" :variant="reason === option ? 'solid' : 'outline'" :label="option" @click="reason = option" />
            </div>
            <UFormField :label="t('field.reason')" required><UInput v-model="reason" size="xl" class="w-full" maxlength="300" /></UFormField>
          </div>

          <div>
            <p class="mb-1 text-sm font-medium">{{ t('field.photo') }} <span v-if="mode === 'fail' || !needsPhoto" class="text-muted">({{ t('field.optional') }})</span></p>
            <img v-if="photo" :src="`data:image/jpeg;base64,${photo}`" :alt="t('field.photo')" class="mb-2 max-h-48 rounded-lg">
            <label class="flex min-h-12 cursor-pointer items-center justify-center gap-2 rounded-lg border border-dashed border-accented px-4 py-3 font-medium focus-within:ring-2 focus-within:ring-primary">
              <UIcon :name="photoBusy ? 'i-lucide-loader-circle' : 'i-lucide-camera'" class="size-5" :class="photoBusy && 'animate-spin'" />
              {{ photo ? t('field.retake') : t('field.takePhoto') }}
              <input type="file" accept="image/*" capture="environment" class="sr-only" data-testid="field-photo" @change="pickPhoto">
            </label>
          </div>

          <template v-if="mode === 'done'">
            <UFormField :label="`${t('field.receiver')} (${t('field.optional')})`"><UInput v-model="receiver" size="xl" class="w-full" maxlength="120" /></UFormField>
            <div v-if="needsSignature">
              <p class="mb-1 text-sm font-medium">{{ t('field.signature') }}</p>
              <FieldSignaturePad v-model="signature" />
            </div>
          </template>

          <p v-if="usesCheckIn" class="flex items-center gap-2 text-sm" role="status" data-testid="field-position">
            <UIcon :name="locating ? 'i-lucide-loader-circle' : position ? 'i-lucide-map-pin' : 'i-lucide-map-pin-off'" class="size-4 shrink-0" :class="[locating && 'animate-spin', position ? 'text-success' : 'text-warning']" />
            <span>{{ locating ? t('field.locating') : position ? t('field.located', { meters: Math.round(position.accuracy ?? 0) }) : t('field.notLocated') }}</span>
            <UButton v-if="!locating && !position" type="button" size="xs" variant="link" :label="t('field.tryAgain')" @click="locate" />
          </p>
          <UFormField v-if="needsReason" :label="t('field.whyNoLocation')" required><UInput v-model="noLocationReason" size="xl" class="w-full" maxlength="300" /></UFormField>

          <UAlert v-if="formError" color="error" variant="soft" :title="formError" />
        </form>
      </template>
      <template #footer>
        <UButton type="submit" form="field-result" size="xl" block :color="mode === 'fail' ? 'error' : 'primary'" :loading="busy" :disabled="!ready || busy" :label="t('field.confirm')" />
      </template>
    </UModal>
  </div>
</template>
