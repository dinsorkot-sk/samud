<script setup lang="ts">
interface Item { id: number; name: string }
const props = defineProps<{ model: string; label: string; name?: string; disabled?: boolean }>();
const value = defineModel<number | undefined>({ required: true });
const emit = defineEmits<{ picked: [item: Item] }>();

const { t, get, messageOf } = useAutomation();
const items = ref<Item[]>([]);
const loading = ref(false);
const error = ref('');
const search = ref('');
let run = 0;
let timer: ReturnType<typeof setTimeout> | null = null;

async function load(): Promise<void> {
  const mine = ++run;
  loading.value = true;
  error.value = '';
  try {
    const { records } = await get<{ records: Item[] }>(`automation/records/${props.model}`, { q: search.value.trim() || undefined });
    if (mine === run) items.value = records;
  } catch (cause) {
    if (mine === run) error.value = messageOf(cause);
  } finally {
    if (mine === run) loading.value = false;
  }
}
watch(search, () => {
  if (timer) clearTimeout(timer);
  timer = setTimeout(load, 250);
});
watch(() => props.model, () => { items.value = []; run++; });
onBeforeUnmount(() => { run++; if (timer) clearTimeout(timer); });

/** The chosen record stays readable when the search no longer lists it. */
const options = computed<Item[]>(() => {
  const id = value.value;
  return id && !items.value.some((item) => item.id === id) && !search.value ? [{ id, name: props.name ?? `#${id}` }, ...items.value] : items.value;
});
function pick(id: number | undefined): void {
  const item = options.value.find((entry) => entry.id === id);
  if (item) emit('picked', item);
  value.value = id;
}
</script>

<template>
  <div class="min-w-0">
    <USelectMenu
      v-model:search-term="search"
      :model-value="value"
      :items="options"
      value-key="id"
      label-key="name"
      ignore-filter
      :loading="loading"
      :disabled="disabled"
      :placeholder="t('automation.pick')"
      :search-input="{ placeholder: t('automation.search') }"
      :aria-label="label"
      class="w-full"
      @update:model-value="pick($event as number | undefined)"
      @update:open="$event && load()"
    />
    <p v-if="error" role="alert" class="mt-1 text-xs text-error">{{ error }}</p>
  </div>
</template>
