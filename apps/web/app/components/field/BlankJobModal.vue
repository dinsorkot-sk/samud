<script setup lang="ts">
import type { FieldDriver, FieldSettings } from '~/utils/field';

const props = defineProps<{ drivers: FieldDriver[]; today: string; settings: FieldSettings }>();
const emit = defineEmits<{ saved: [] }>();
const open = defineModel<boolean>('open', { required: true });
const { t } = useI18n();
const toast = useToast();
const { post, messageOf } = useField();

const empty = () => ({ title: '', address: '', phone: '', place: '', date: props.today, dueTime: '', driver: 0, round: '', type: props.settings.vehicleTypes?.find((item) => item.first)?.id ?? 0, vehicle: '', note: '' });
const form = reactive(empty());
const busy = ref(false);
const error = ref('');
const people = computed(() => [{ label: t('field.unassigned'), value: 0 }, ...props.drivers.filter((person) => person.active).map((person) => ({ label: person.name, value: person.id }))]);
const types = computed(() => [{ label: t('field.typeNone'), value: 0 }, ...(props.settings.vehicleTypes ?? []).map((item) => ({ label: item.name, value: item.id, icon: VEHICLE_ICONS[item.kind] }))]);
watch(open, (isOpen) => { if (isOpen) { Object.assign(form, empty()); error.value = ''; sent = { body: '', key: '' }; } });

/** The same form sent twice makes one job; a changed form is a new request. */
let sent = { body: '', key: '' };
function requestKey(body: string): string {
  if (sent.body !== body) sent = { body, key: Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('') };
  return sent.key;
}

async function save(): Promise<void> {
  if (!form.title.trim() || busy.value) return;
  const place = form.place.trim();
  const at = parseLatLng(place);
  if (place && !at && !/^https?:\/\//i.test(place)) { error.value = t('field.placeInvalid'); return; }
  busy.value = true;
  error.value = '';
  const words = Object.fromEntries((['address', 'phone', 'date', 'dueTime', 'round', 'vehicle', 'note'] as const).map((key) => [key, form[key].trim()]).filter(([, value]) => value));
  try {
    const body = { title: form.title.trim(), ...words, ...(at ?? (place ? { locationUrl: place } : {})), ...(form.driver ? { driverId: form.driver } : {}), ...(form.type ? { vehicleTypeId: form.type } : {}) };
    await post('jobs', { ...body, requestKey: requestKey(JSON.stringify(body)) });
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
  <UModal v-model:open="open" :title="t('field.blankTitle')" :description="t('field.blankSub')">
    <template #body>
      <form id="field-blank" class="grid gap-3 sm:grid-cols-2" @submit.prevent="save">
        <UAlert v-if="error" color="error" variant="soft" :title="error" class="sm:col-span-2" />
        <UFormField :label="t('field.jobTitle')" required class="sm:col-span-2"><UInput v-model="form.title" class="w-full" maxlength="200" autofocus /></UFormField>
        <UFormField :label="t('field.address')" class="sm:col-span-2"><UInput v-model="form.address" class="w-full" maxlength="500" /></UFormField>
        <UFormField :label="t('field.placeLink')" :help="t('field.placeHelp')" class="sm:col-span-2"><UInput v-model="form.place" class="w-full" maxlength="2000" /></UFormField>
        <UFormField :label="t('field.phone')"><UInput v-model="form.phone" type="tel" class="w-full" maxlength="120" /></UFormField>
        <UFormField :label="t('field.driver')"><USelect v-model="form.driver" :items="people" class="w-full" /></UFormField>
        <UFormField :label="t('field.date')"><UInput v-model="form.date" type="date" class="w-full" required /></UFormField>
        <UFormField :label="t('field.dueTime')"><UInput v-model="form.dueTime" type="time" class="w-full" /></UFormField>
        <UFormField :label="t('field.round')"><UInput v-model="form.round" class="w-full" maxlength="120" :placeholder="t('field.roundExample')" /></UFormField>
        <UFormField v-if="types.length > 1" :label="t('field.vehicleType')"><USelect v-model="form.type" :items="types" class="w-full" /></UFormField>
        <UFormField :label="t('field.vehicle')"><UInput v-model="form.vehicle" class="w-full" maxlength="120" /></UFormField>
        <UFormField :label="t('field.note')" class="sm:col-span-2"><UTextarea v-model="form.note" class="w-full" :rows="2" :maxlength="1000" /></UFormField>
      </form>
    </template>
    <template #footer>
      <div class="flex w-full justify-end gap-2">
        <UButton color="neutral" variant="ghost" :label="t('field.close')" @click="open = false" />
        <UButton type="submit" form="field-blank" :loading="busy" :disabled="!form.title.trim() || busy" :label="t('field.create')" />
      </div>
    </template>
  </UModal>
</template>
