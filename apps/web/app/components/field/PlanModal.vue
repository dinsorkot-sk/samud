<script setup lang="ts">
import type { FieldDriver, FieldJob, FieldRouteOption, FieldRoutes, FieldSettings } from '~/utils/field';

/** Chooses documents or existing jobs, puts them in route order and gives them to a driver. */
const props = defineProps<{ drivers: FieldDriver[]; today: string; jobs: FieldJob[] | null; settings: FieldSettings }>();
const emit = defineEmits<{ saved: [] }>();
const open = defineModel<boolean>('open', { required: true });
const { t } = useI18n();
const toast = useToast();
const { get, post, messageOf } = useField();

interface SourceItem { model: string; id: number; name: string; title: string; address: string | null; dueTime: string | null; zone: string | null; sequence: number }
interface Stop { key: string; title: string; sub: string }

const documents = ref<SourceItem[]>([]);
const denied = ref<string[]>([]);
const limited = ref(false);
let run = 0;
const stops = ref<Stop[]>([]);
const driver = ref(0);
const round = ref('');
const vehicle = ref('');
/** 0 = none, MIXED = the chosen jobs differ and keep their own */
const MIXED = -1;
const typeId = ref(0);
const route = ref<FieldRouteOption | null>(null);
/** only what the person changed is sent for jobs that exist already */
const typeTouched = ref(false);
const routeTouched = ref(false);
const date = ref('');
const search = ref('');
const loading = ref(false);
const busy = ref(false);
const error = ref('');

const keyOf = (item: SourceItem) => `${item.model}:${item.id}`;
const stopOf = (item: SourceItem): Stop => ({ key: keyOf(item), title: item.title, sub: [item.name, item.zone, item.dueTime && t('field.dueBy', { time: item.dueTime })].filter(Boolean).join(' · ') });
const chosen = computed(() => new Set(stops.value.map((stop) => stop.key)));
const shown = computed(() => {
  const words = search.value.trim().toLowerCase();
  return documents.value.filter((item) => !chosen.value.has(keyOf(item)) && (!words || `${item.title} ${item.name} ${item.zone ?? ''} ${item.address ?? ''}`.toLowerCase().includes(words)));
});
const people = computed(() => [{ label: t('field.unassigned'), value: 0 }, ...props.drivers.filter((person) => person.active).map((person) => ({ label: person.name, value: person.id }))]);

const types = computed(() => {
  const list = [...(props.settings.vehicleTypes ?? [])];
  // jobs may keep an archived type, but it cannot be given to another job
  const kept = props.jobs?.[0]?.vehicleType;
  if (kept && !list.some((item) => item.id === kept.id) && props.jobs!.every((job) => job.vehicleType?.id === kept.id)) list.push(kept);
  return list;
});
const typeItems = computed(() => [
  ...(typeId.value === MIXED ? [{ label: t('field.typeMixed'), value: MIXED }] : []), { label: t('field.typeNone'), value: 0 },
  ...types.value.map((type) => ({ label: type.name, value: type.id, icon: VEHICLE_ICONS[type.kind] })),
]);
const type = computed(() => types.value.find((item) => item.id === typeId.value) ?? null);
const tooMany = computed(() => (type.value?.maxStops && stops.value.length > type.value.maxStops ? type.value.maxStops : 0));
function pickType(id: number): void {
  typeId.value = id;
  typeTouched.value = true;
  route.value = null;
  routeTouched.value = true;
}
const sourceItems = () => stops.value.map(({ key }) => ({ model: key.slice(0, key.lastIndexOf(':')), id: Number(key.slice(key.lastIndexOf(':') + 1)) }));
const routeVaried = computed(() => !routeTouched.value && new Set((props.jobs ?? []).map((job) => job.routeOption ?? null)).size > 1);
const routeSubject = computed(() => [open.value, typeId.value, ...stops.value.map((stop) => stop.key)].join('|'));
const findRoutes = () => post<FieldRoutes>('routes', { vehicleTypeId: typeId.value, ...(props.jobs ? { ids: stops.value.map((stop) => Number(stop.key)) } : { items: sourceItems() }) });

watch(open, async (isOpen) => {
  const mine = ++run;
  if (!isOpen) return;
  error.value = '';
  search.value = '';
  documents.value = [];
  denied.value = [];
  limited.value = false;
  const jobs = props.jobs;
  stops.value = (jobs ?? []).map((job) => ({ key: String(job.id), title: job.title, sub: [job.document ?? job.name, job.driverName].filter(Boolean).join(' · ') }));
  const same = <T,>(pick: (job: FieldJob) => T): T | null => (jobs?.length && jobs.every((job) => pick(job) === pick(jobs[0]!)) ? pick(jobs[0]!) : null);
  driver.value = same((job) => job.driverId) ?? 0;
  if (!props.drivers.some((person) => person.active && person.id === driver.value)) driver.value = 0;
  round.value = same((job) => job.round) ?? '';
  vehicle.value = same((job) => job.vehicle) ?? '';
  const first = props.settings.vehicleTypes?.find((item) => item.first);
  typeId.value = jobs ? same((job) => job.vehicleType?.id ?? 0) ?? MIXED : first?.id ?? 0;
  route.value = same((job) => job.routeOption ?? null);
  typeTouched.value = routeTouched.value = !jobs;
  // jobs of different days keep their own day unless a new one is chosen
  date.value = jobs ? same((job) => job.date) ?? '' : props.today;
  if (jobs) return;
  loading.value = true;
  try {
    const answer = await get<{ documents: SourceItem[]; denied: string[]; limited: boolean }>('planning');
    if (mine !== run) return;
    documents.value = answer.documents.sort((a, b) => (a.zone ?? '').localeCompare(b.zone ?? '', 'th') || a.sequence - b.sequence || a.id - b.id);
    denied.value = answer.denied;
    limited.value = answer.limited;
  } catch (failure) {
    if (mine === run) error.value = messageOf(failure);
  } finally {
    if (mine === run) loading.value = false;
  }
});

function move(index: number, by: number): void {
  const next = [...stops.value];
  const [stop] = next.splice(index, 1);
  next.splice(index + by, 0, stop!);
  stops.value = next;
}

async function save(): Promise<void> {
  if (!stops.value.length || busy.value) return;
  busy.value = true;
  error.value = '';
  const plan = {
    driverId: driver.value || null, round: round.value.trim() || null, vehicle: vehicle.value.trim() || null, ...(date.value ? { date: date.value } : {}),
    ...(types.value.length && typeTouched.value && typeId.value !== MIXED ? { vehicleTypeId: typeId.value || null } : {}),
    ...(types.value.length && routeTouched.value ? { routeOption: route.value } : {}),
  };
  try {
    if (props.jobs) await post('assign', { ids: stops.value.map((stop) => Number(stop.key)), ...plan });
    else await post('jobs/from-source', { items: sourceItems(), ...plan });
    toast.add({ title: t('field.saved'), color: 'success' });
    open.value = false;
    emit('saved');
  } catch (failure) {
    error.value = messageOf(failure);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <UModal v-model:open="open" :title="jobs ? t('field.assignTitle') : t('field.planTitle')" :description="t('field.planSub')" :ui="{ content: 'max-w-3xl' }">
    <template #body>
      <div class="space-y-4">
        <UAlert v-if="error" color="error" variant="soft" :title="error" />
        <div class="grid gap-3 sm:grid-cols-2">
          <UFormField :label="t('field.driver')"><USelect v-model="driver" :items="people" class="w-full" data-testid="field-driver" /></UFormField>
          <UFormField :label="t('field.round')"><UInput v-model="round" class="w-full" maxlength="120" :placeholder="t('field.roundExample')" /></UFormField>
          <UFormField :label="t('field.date')"><UInput v-model="date" type="date" class="w-full" required /></UFormField>
          <UFormField v-if="types.length" :label="t('field.vehicleType')"><USelect :model-value="typeId" :items="typeItems" :icon="type ? VEHICLE_ICONS[type.kind] : undefined" class="w-full" data-testid="field-vehicle-type" @update:model-value="pickType(Number($event))" /></UFormField>
          <UFormField :label="t('field.vehicle')"><UInput v-model="vehicle" class="w-full" maxlength="120" /></UFormField>
        </div>

        <div class="grid gap-4" :class="!jobs && 'md:grid-cols-2'">
          <section v-if="!jobs" class="min-w-0 space-y-2">
            <div class="flex items-center justify-between gap-2">
              <h3 class="text-sm font-medium">{{ t('field.readyDocuments') }} ({{ shown.length }})</h3>
              <UButton v-if="shown.length" size="xs" variant="link" :label="t('field.addAll')" @click="stops = [...stops, ...shown.map(stopOf)]" />
            </div>
            <UInput v-model="search" icon="i-lucide-search" class="w-full" :placeholder="t('field.search')" />
            <p v-if="loading" class="text-sm text-muted">{{ t('field.loading') }}</p>
            <p v-else-if="!documents.length" class="text-sm text-muted">{{ denied.length ? t('field.documentsDenied') : t('field.noDocuments') }}</p>
            <p v-if="limited" class="text-sm text-warning">{{ t('field.documentsLimited') }}</p>
            <div class="max-h-72 space-y-1 overflow-y-auto" data-testid="field-documents">
              <button v-for="item in shown" :key="keyOf(item)" type="button" class="flex w-full items-center gap-2 rounded-lg border border-default px-3 py-2 text-left hover:bg-elevated" @click="stops = [...stops, stopOf(item)]">
                <UIcon name="i-lucide-plus" class="size-4 shrink-0 text-primary" />
                <span class="min-w-0"><span class="block truncate font-medium">{{ item.title }}</span><span class="block truncate text-xs text-muted">{{ stopOf(item).sub }}</span></span>
              </button>
            </div>
          </section>
          <section class="min-w-0 space-y-2">
            <h3 class="text-sm font-medium">{{ t('field.stopOrder') }} ({{ stops.length }})</h3>
            <p v-if="!stops.length" class="text-sm text-muted">{{ t('field.pickDocuments') }}</p>
            <ol class="max-h-80 space-y-1 overflow-y-auto" data-testid="field-stops">
              <li v-for="(stop, index) in stops" :key="stop.key" class="flex items-center gap-2 rounded-lg border border-default px-3 py-1.5">
                <span class="w-5 shrink-0 text-right text-sm tabular-nums text-muted">{{ index + 1 }}</span>
                <span class="min-w-0 flex-1"><span class="block truncate font-medium">{{ stop.title }}</span><span class="block truncate text-xs text-muted">{{ stop.sub }}</span></span>
                <UButton icon="i-lucide-arrow-up" size="xs" color="neutral" variant="ghost" :disabled="index === 0" :aria-label="t('field.up', { title: stop.title })" @click="move(index, -1)" />
                <UButton icon="i-lucide-arrow-down" size="xs" color="neutral" variant="ghost" :disabled="index === stops.length - 1" :aria-label="t('field.down', { title: stop.title })" @click="move(index, 1)" />
                <UButton v-if="!jobs" icon="i-lucide-x" size="xs" color="neutral" variant="ghost" :aria-label="t('field.remove', { title: stop.title })" @click="stops = stops.filter((other) => other.key !== stop.key)" />
              </li>
            </ol>
            <p v-if="tooMany" class="text-sm text-warning" role="status">{{ t('field.tooManyStops', { type: type!.name, max: tooMany }) }}</p>
          </section>
        </div>
        <FieldRoutePicker
          v-if="stops.length && type && (settings.routes || route || routeVaried)" :varied="routeVaried" :available="Boolean(settings.routes)" :model-value="route" :request="findRoutes" :subject="routeSubject" :avoids="type" :start="settings.start"
          @update:model-value="route = $event; routeTouched = true"
        />
        <p v-else-if="settings.routes && stops.length" class="text-sm text-muted">{{ t('field.routeNeedsType') }}</p>
      </div>
    </template>
    <template #footer>
      <div class="flex w-full justify-end gap-2">
        <UButton color="neutral" variant="ghost" :label="t('field.close')" @click="open = false" />
        <UButton :loading="busy" :disabled="!stops.length || busy" :label="jobs ? t('field.assign') : t('field.createJobs', { count: stops.length })" @click="save" />
      </div>
    </template>
  </UModal>
</template>
