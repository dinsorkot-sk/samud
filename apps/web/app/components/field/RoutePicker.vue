<script setup lang="ts">
import type { FieldRouteOption, FieldRoutes, FieldSettings, FieldVehicleType } from '~/utils/field';

/** Shows the ways to drive a trip on a map and lets a person choose one. Nothing is asked before the button is pressed. */
const props = withDefaults(defineProps<{
  request: () => Promise<FieldRoutes>;
  /** what the routes were worked out for: when it changes, the old answer is no longer true */
  subject: string;
  avoids?: Pick<FieldVehicleType, 'avoidTolls' | 'avoidHighways'> | null;
  disabled?: boolean;
  /** state of the company's start point, for a planned trip */
  start?: FieldSettings['start'];
  /** the button also sends where this person is now */
  own?: boolean;
  /** false: the service is off, and only the saved choice is shown */
  available?: boolean;
  /** the jobs have different choices, which stay until a person picks one */
  varied?: boolean;
}>(), { avoids: null, start: undefined, available: true });
const chosen = defineModel<FieldRouteOption | null>({ required: true });
const { t, locale } = useI18n();
const { messageOf } = useField();

const group = useId();
const answer = ref<FieldRoutes | null>(null);
const loading = ref(false);
const error = ref('');
let run = 0;
watch(() => props.subject, () => { run += 1; answer.value = null; error.value = ''; loading.value = false; });
onBeforeUnmount(() => { run += 1; });

async function show(): Promise<void> {
  const mine = ++run;
  loading.value = true;
  error.value = '';
  try {
    const found = await props.request();
    if (mine !== run) return;
    answer.value = found;
    // a choice that was made before is never replaced by just looking
    if (found.options.length && !chosen.value && !props.varied) chosen.value = found.options[0]!.key;
  } catch (failure) {
    if (mine === run) error.value = messageOf(failure);
  } finally {
    if (mine === run) loading.value = false;
  }
}

const lines = computed(() => (answer.value?.options ?? []).map((option) => ({ id: option.key, points: option.path, active: option.key === chosen.value })));
const pins = computed<MapPin[]>(() => [
  ...(answer.value?.start ? [{ id: 'start', ...answer.value.start, kind: 'place' as const, text: t('field.routeStart'), tone: 'success' as const }] : []),
  ...(answer.value?.stops ?? []).map((stop, index) => ({ id: `stop-${index}`, lat: stop.lat, lng: stop.lng, kind: 'stop' as const, text: `${index + 1}. ${stop.title}`, tone: 'primary' as const })),
]);
type Option = FieldRoutes['options'][number];
const roads = (option: Option): string => [option.toll ? t('field.hasToll') : option.toll === false && t('field.freeOfToll'), option.highway && t('field.hasHighway')].filter(Boolean).join(' · ');
/** roads the vehicle should not use, but that this route needs */
const broken = (option: Option): string => [option.toll && props.avoids?.avoidTolls && t('field.hasToll'), option.highway && props.avoids?.avoidHighways && t('field.hasHighway')].filter(Boolean).join(' · ');
const absent = computed(() => Boolean(answer.value?.options.length && chosen.value && !answer.value.options.some((option) => option.key === chosen.value)));
</script>

<template>
  <section class="space-y-3" data-testid="field-routes">
    <p v-if="chosen" class="flex items-center gap-2 text-sm"><span>{{ t('field.routeChosen', { name: t(`field.routeOptions.${chosen}`) }) }}</span><UButton size="xs" color="neutral" variant="link" :label="t('field.routeClear')" @click="chosen = null" /></p>
    <p v-else-if="varied" class="text-sm text-muted">{{ t('field.routeVaried') }}</p>
    <div v-if="available" class="flex flex-wrap items-center gap-x-3 gap-y-1">
      <UButton color="neutral" variant="outline" icon="i-lucide-route" :loading="loading" :disabled="disabled || loading" :label="answer ? t('field.routeAgain') : t('field.routeShow')" @click="show" />
      <p class="min-w-48 flex-1 text-xs text-muted">{{ own ? t('field.noticeRoutes') : t('field.routePrivacy') }}</p>
    </div>
    <p class="sr-only" role="status">{{ answer ? t('field.routeFound', { count: answer.options.length }) : '' }}</p>
    <UAlert v-if="error" color="warning" variant="soft" :title="error" />
    <template v-if="answer">
      <p v-if="!answer.options.length" class="text-sm text-muted">{{ t('field.routeNeedsPoints') }}</p>
      <p v-if="start === 'unreadable'" class="text-sm text-warning">{{ t('field.routeBadStart') }}</p>
      <p v-else-if="start === 'none'" class="text-sm text-muted">{{ t('field.routeNoStart') }}</p>
      <p v-if="answer.options.length && answer.vehicleType" class="flex items-center gap-1.5 text-sm"><UIcon :name="VEHICLE_ICONS[answer.vehicleType.kind]" class="size-4" />{{ t('field.routeFor', { type: answer.vehicleType.name }) }}</p>
      <p v-if="answer.incomplete" class="text-sm text-warning">{{ t('field.routeIncomplete') }}</p>
      <p v-if="absent" class="text-sm text-warning">{{ t('field.routeAbsent') }}</p>
      <p v-if="answer.missing.length" class="text-sm text-warning">{{ t('field.routeMissing', { names: answer.missing.join(', ') }) }}</p>
      <div v-if="answer.options.length" class="space-y-2" role="radiogroup" :aria-label="t('field.routeChoose')">
        <label
          v-for="option in answer.options" :key="option.key" class="flex min-h-12 cursor-pointer items-center gap-3 rounded-lg border px-3 py-2 has-focus-visible:ring-2 has-focus-visible:ring-primary"
          :class="chosen === option.key ? 'border-primary bg-primary/10' : 'border-default hover:bg-elevated'"
        >
          <input v-model="chosen" type="radio" :name="group" :value="option.key" class="size-4 shrink-0 accent-primary">
          <span class="min-w-0 flex-1">
            <span class="block font-medium">{{ t(`field.routeOptions.${option.key}`) }}</span>
            <span class="block text-xs" :class="broken(option) ? 'text-warning' : 'text-muted'">{{ broken(option) ? t('field.routeBreaks', { roads: broken(option) }) : roads(option) }}</span>
          </span>
          <span class="shrink-0 text-right text-sm tabular-nums"><span class="block font-medium">{{ formatDuration(option.seconds, locale) }}</span><span class="block text-muted">{{ formatDistance(option.meters, locale) }}</span></span>
        </label>
      </div>
      <div v-if="answer.options.length && answer.tileUrl" class="h-72">
        <FieldMap :pins="pins" :lines="lines" :tile-url="answer.tileUrl" :tile-attribution="answer.tileAttribution" />
      </div>
      <p v-if="answer.options.length" class="text-xs text-muted">{{ t('field.routeNote') }}</p>
    </template>
  </section>
</template>
