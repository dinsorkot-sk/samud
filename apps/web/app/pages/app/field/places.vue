<script setup lang="ts">
definePageMeta({ layout: 'app', middleware: ['auth', 'company-context'] });

const { t } = useI18n();
const toast = useToast();
const { settings, get, post, loadSettings, messageOf, activeCompany } = useField();
useSeoMeta({ title: () => `${t('field.places')} — SAMUD ERP` });

interface Place { id: number; name: string; lat: number; lng: number; accuracy: number | null; state: 'proposed' | 'confirmed' | 'rejected' }
const places = ref<Place[]>([]);
const loading = ref(true);
const error = ref('');
const busy = ref(false);
const selected = ref<number | null>(null);
const at = ref<{ lat: number; lng: number } | null>(null);
const typed = ref('');
const search = ref('');

const current = computed(() => places.value.find((place) => place.id === selected.value) ?? null);
const rows = computed(() => {
  const order = { proposed: 0, confirmed: 1, rejected: 2 };
  const words = search.value.trim().toLowerCase();
  return places.value.filter((place) => !words || place.name.toLowerCase().includes(words)).sort((a, b) => order[a.state] - order[b.state] || a.name.localeCompare(b.name, 'th'));
});
const pins = computed<MapPin[]>(() => (current.value && at.value ? [{ id: `place-${current.value.id}`, ...at.value, kind: 'place', text: current.value.name, tone: 'primary' }] : []));

let run = 0;
async function load(): Promise<void> {
  const mine = ++run;
  loading.value = true;
  try {
    if (!settings.value) await loadSettings();
    const answer = await get<{ places: Place[] }>('places');
    if (mine !== run) return;
    places.value = answer.places;
    error.value = '';
    if (!current.value) choose(rows.value[0] ?? null);
  } catch (failure) {
    if (mine === run) error.value = messageOf(failure);
  } finally {
    if (mine === run) loading.value = false;
  }
}
function setPoint(next: { lat: number; lng: number }): void {
  at.value = { lat: Number(next.lat.toFixed(6)), lng: Number(next.lng.toFixed(6)) };
  typed.value = `${at.value.lat}, ${at.value.lng}`;
}
function choose(place: Place | null): void {
  selected.value = place?.id ?? null;
  if (place) setPoint(place);
}
function applyTyped(): void {
  const next = parseLatLng(typed.value);
  if (next) setPoint(next);
}
async function decide(accept: boolean): Promise<void> {
  if (!current.value || !at.value || busy.value) return;
  if (accept && !parseLatLng(typed.value)) { toast.add({ title: t('field.placeInvalid'), color: 'error' }); return; }
  applyTyped();
  busy.value = true;
  try {
    await post(`places/${current.value.id}`, { accept, ...(accept ? at.value : {}) });
    toast.add({ title: t('field.saved'), color: 'success' });
    selected.value = null;
    await load();
  } catch (failure) {
    toast.add({ title: messageOf(failure), color: 'error' });
  } finally {
    busy.value = false;
  }
}
onMounted(load);
watch(activeCompany, () => { settings.value = null; places.value = []; selected.value = null; at.value = null; typed.value = ''; void load(); });
</script>

<template>
  <div class="space-y-4">
    <div>
      <h1 class="text-2xl font-semibold tracking-tight">{{ t('field.places') }}</h1>
      <p class="text-sm text-muted">{{ t('field.placesHint') }}</p>
    </div>
    <UAlert v-if="error" color="error" variant="soft" :title="error" />
    <UEmpty v-else-if="!loading && !places.length" icon="i-lucide-map-pin" :title="t('field.noPlaces')" :description="t('field.noPlacesHint')" />
    <div v-else class="grid gap-4 lg:grid-cols-[22rem_minmax(0,1fr)]">
      <div class="space-y-2">
        <UInput v-model="search" icon="i-lucide-search" class="w-full" :placeholder="t('field.search')" />
        <ul class="max-h-[60vh] divide-y divide-default overflow-y-auto rounded-lg border border-default" data-testid="field-places">
          <li v-for="place in rows" :key="place.id">
            <button type="button" class="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left" :class="selected === place.id ? 'bg-primary/10' : 'hover:bg-elevated'" :aria-pressed="selected === place.id" @click="choose(place)">
              <span class="min-w-0 truncate font-medium">{{ place.name }}</span>
              <UBadge variant="soft" :color="place.state === 'proposed' ? 'warning' : place.state === 'confirmed' ? 'success' : 'neutral'">{{ t(`field.placeStates.${place.state}`) }}</UBadge>
            </button>
          </li>
        </ul>
      </div>
      <div v-if="current && settings?.tileUrl" class="space-y-3">
        <div class="h-96"><FieldMap :pins="pins" :tile-url="settings.tileUrl" :tile-attribution="settings.tileAttribution" :draggable="`place-${current.id}`" @moved="(_id, next) => setPoint(next)" /></div>
        <p class="text-sm text-muted">{{ t('field.dragHint') }}<template v-if="current.accuracy !== null"> {{ t('field.accuracy', { meters: current.accuracy }) }}</template></p>
        <div class="flex flex-wrap items-end gap-2">
          <UFormField :label="t('field.coordinates')" class="min-w-56 flex-1"><UInput v-model="typed" class="w-full" @change="applyTyped" /></UFormField>
          <UButton :loading="busy" icon="i-lucide-check" :label="current.state === 'confirmed' ? t('field.save') : t('field.confirmPlace')" @click="decide(true)" />
          <UButton v-if="current.state !== 'rejected'" color="error" variant="ghost" :disabled="busy" :label="t('field.rejectPlace')" @click="decide(false)" />
        </div>
      </div>
    </div>
  </div>
</template>
