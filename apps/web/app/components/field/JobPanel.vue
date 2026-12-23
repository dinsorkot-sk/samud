<script setup lang="ts">
import type { FieldJob, FieldPoint, FieldSettings } from '~/utils/field';

const props = defineProps<{ jobId: number | null; settings: FieldSettings }>();
const emit = defineEmits<{ close: []; changed: []; assign: [job: FieldJob] }>();
const { t, locale } = useI18n();
const api = useApi();
const toast = useToast();
const field = useField();
const { get, post, time, messageOf, problemLabel } = field;
// the words of the company come with the page
watchEffect(() => { field.settings.value = props.settings; });

interface Detail { job: FieldJob; recordedBy: string | null; attachments: Array<{ id: number; name: string; mimetype: string }>; checkIn?: FieldPoint | null; trail?: FieldPoint[]; linkExpiresAt?: string | null }
const detail = ref<Detail | null>(null);
const pictures = ref<Array<{ id: number; url: string; name: string }>>([]);
const error = ref('');
const busy = ref(false);
const link = ref('');
const asking = ref<'cancel' | 'done' | 'fail' | null>(null);
const reason = ref('');
let run = 0;

function dropPictures(): void {
  for (const picture of pictures.value) URL.revokeObjectURL(picture.url);
  pictures.value = [];
}

async function load(): Promise<void> {
  const mine = ++run;
  const id = props.jobId;
  if (id === null) return;
  try {
    const answer = await get<Detail>(`jobs/${id}`);
    if (mine !== run) return;
    detail.value = answer;
    error.value = '';
    dropPictures();
    for (const file of answer.attachments.filter((item) => /^image\/(jpeg|png)$/.test(item.mimetype)).slice(0, 6)) {
      try {
        const blob = await api.get<Blob>(`/attachments/${file.id}/download`);
        if (mine !== run) return;
        pictures.value = [...pictures.value, { id: file.id, name: file.name, url: URL.createObjectURL(blob) }];
      } catch { /* the rest of the panel is still useful */ }
    }
  } catch (failure) {
    if (mine === run) error.value = messageOf(failure);
  }
}
watch(() => props.jobId, () => {
  run += 1;
  detail.value = null;
  link.value = '';
  asking.value = null;
  reason.value = '';
  error.value = '';
  dropPictures();
  void load();
}, { immediate: true });
onBeforeUnmount(() => { run += 1; dropPictures(); });

const job = computed(() => detail.value?.job ?? null);
const isOpen = computed(() => job.value?.state === 'waiting' || job.value?.state === 'on_way');
const pins = computed<MapPin[]>(() => {
  const list: MapPin[] = [];
  if (job.value?.destination) list.push({ id: 'stop', ...job.value.destination, kind: 'stop', text: job.value.title, tone: 'primary' });
  const checkIn = detail.value?.checkIn;
  if (checkIn) list.push({ id: 'check-in', lat: checkIn.lat, lng: checkIn.lng, kind: 'vehicle', text: t('field.recordedAt', { time: time(checkIn.at) }), tone: job.value?.locationNote === 'far' ? 'warning' : 'success' });
  return list;
});
const locationText = computed(() => {
  const note = job.value?.locationNote;
  if (!note) return null;
  const text = t(`field.locationNotes.${note}` as TranslationKey);
  return typeof job.value?.distance === 'number' ? `${text} (${formatDistance(job.value.distance, locale.value)})` : text;
});

async function act(path: string, body: Record<string, unknown> = {}): Promise<void> {
  if (busy.value || !job.value) return;
  const id = job.value.id;
  busy.value = true;
  try {
    await post(`jobs/${id}/${path}`, body);
    toast.add({ title: t('field.saved'), color: 'success' });
    emit('changed');
    // another job may be open by now
    if (props.jobId !== id) return;
    asking.value = null;
    link.value = '';
    await load();
  } catch (failure) {
    toast.add({ title: messageOf(failure), color: 'error' });
  } finally {
    busy.value = false;
  }
}

async function createLink(): Promise<void> {
  if (busy.value || !job.value) return;
  const id = job.value.id;
  busy.value = true;
  try {
    const answer = await post<{ token: string; expiresAt: string }>(`jobs/${id}/link`);
    // never show this customer's link under another job
    if (props.jobId !== id) return;
    // the part after # never reaches a server log
    link.value = `${window.location.origin}/track#${answer.token}`;
    if (detail.value) detail.value.linkExpiresAt = answer.expiresAt;
  } catch (failure) {
    toast.add({ title: messageOf(failure), color: 'error' });
  } finally {
    busy.value = false;
  }
}
async function copyLink(): Promise<void> {
  try {
    await navigator.clipboard.writeText(link.value);
    toast.add({ title: t('field.copied'), color: 'success' });
  } catch { toast.add({ title: t('field.copyByHand'), color: 'warning' }); }
}
</script>

<template>
  <USlideover :open="jobId !== null" :title="job?.title ?? field.jobWord.value" :description="job ? [job.name, job.document].filter(Boolean).join(' · ') : t('field.loading')" @update:open="(value: boolean) => { if (!value) emit('close'); }">
    <template #body>
      <UAlert v-if="error" color="error" variant="soft" :title="error" />
      <div v-if="job" class="space-y-5" data-testid="field-detail">
        <div class="flex flex-wrap gap-1.5">
          <UBadge :color="FIELD_TONES[job.state]" variant="soft">{{ field.stateLabel(job.state) }}</UBadge>
          <UBadge v-for="problem in job.problems" :key="problem" :color="problem === 'failed' || problem === 'late' ? 'error' : 'warning'" variant="soft">{{ problemLabel(problem) }}</UBadge>
        </div>
        <dl class="grid grid-cols-[8rem_1fr] gap-x-3 gap-y-1.5 text-sm">
          <template v-for="row in [
            [t('field.driver'), job.driverName ?? t('field.unassigned')], [t('field.round'), job.round], [t('field.vehicleType'), job.vehicleType?.name], [t('field.vehicle'), job.vehicle], [t('field.route'), job.routeOption ? t(`field.routeOptions.${job.routeOption}`) : null], [t('field.address'), job.address], [t('field.phone'), job.phone],
            [t('field.dueTime'), time(job.dueAt)], [t('field.departedAt'), time(job.departedAt)], [t('field.finishedAt'), time(job.finishedAt)], [t('field.recordedBy'), detail?.recordedBy],
            [t('field.receiver'), job.receiver], [t('field.reason'), job.failReason], [t('field.checkIn'), locationText], [t('field.whyNoLocation'), job.noLocationReason], [t('field.note'), job.note],
          ].filter((item) => item[1])" :key="row[0]!">
            <dt class="text-muted">{{ row[0] }}</dt><dd class="whitespace-pre-line break-words">{{ row[1] }}</dd>
          </template>
        </dl>

        <div v-if="pictures.length" class="grid grid-cols-2 gap-2">
          <a v-for="picture in pictures" :key="picture.id" :href="picture.url" target="_blank" rel="noopener"><img :src="picture.url" :alt="picture.name.startsWith('signature') ? t('field.signature') : t('field.photo')" class="max-h-48 w-full rounded-lg bg-white object-contain"></a>
        </div>

        <div v-if="settings.can.map && settings.tileUrl && (pins.length || detail?.trail?.length)" class="h-64">
          <FieldMap :pins="pins" :trail="detail?.trail" :tile-url="settings.tileUrl" :tile-attribution="settings.tileAttribution" />
        </div>

        <template v-if="settings.can.dispatch">
          <section v-if="isOpen" class="space-y-2 rounded-lg border border-default p-3">
            <h3 class="text-sm font-medium">{{ t('field.customerLink') }}</h3>
            <p class="text-sm text-muted">{{ detail?.linkExpiresAt ? t('field.linkActive', { date: new Date(detail.linkExpiresAt).toLocaleString(locale === 'th' ? 'th-TH' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short' }) }) : t('field.linkHelp') }}</p>
            <div v-if="link" class="flex gap-2">
              <UInput :model-value="link" readonly class="min-w-0 flex-1" :aria-label="t('field.customerLink')" data-testid="field-link" @focus="($event.target as HTMLInputElement).select()" />
              <UButton icon="i-lucide-copy" color="neutral" variant="outline" :label="t('field.copy')" @click="copyLink" />
            </div>
            <div class="flex flex-wrap gap-2">
              <UButton size="sm" variant="soft" icon="i-lucide-link" :loading="busy" :label="detail?.linkExpiresAt ? t('field.linkRenew') : t('field.linkCreate')" @click="createLink" />
              <UButton v-if="detail?.linkExpiresAt" size="sm" color="error" variant="ghost" :disabled="busy" :label="t('field.linkRevoke')" @click="act('link/revoke')" />
            </div>
          </section>

          <section class="space-y-2">
            <div v-if="!asking" class="flex flex-wrap gap-2">
              <UButton v-if="isOpen" color="neutral" variant="outline" icon="i-lucide-user-round-cog" :label="t('field.reassign')" @click="emit('assign', job)" />
              <UButton v-if="job.state === 'on_way'" color="neutral" variant="outline" :label="t('field.recordDone')" @click="asking = 'done'" />
              <UButton v-if="job.state === 'on_way'" color="neutral" variant="outline" :label="t('field.recordFailed')" @click="asking = 'fail'" />
              <UButton v-if="isOpen" color="error" variant="ghost" :label="t('field.cancelJob')" @click="asking = 'cancel'" />
              <UButton v-if="job.state === 'failed'" icon="i-lucide-rotate-ccw" :loading="busy" :label="t('field.retry')" @click="act('retry')" />
            </div>
            <div v-else class="space-y-2 rounded-lg border border-default p-3">
              <p class="text-sm">{{ asking === 'cancel' ? t('field.cancelAsk') : t('field.officeAsk') }}</p>
              <UInput v-if="asking === 'fail'" v-model="reason" class="w-full" maxlength="300" :placeholder="t('field.reason')" />
              <div class="flex gap-2">
                <UButton :color="asking === 'done' ? 'primary' : 'error'" :loading="busy" :disabled="asking === 'fail' && !reason.trim()" :label="t('field.confirm')" @click="act(asking, asking === 'fail' ? { reason: reason.trim() } : {})" />
                <UButton color="neutral" variant="ghost" :label="t('field.back')" @click="asking = null" />
              </div>
            </div>
          </section>
        </template>
      </div>
    </template>
  </USlideover>
</template>
