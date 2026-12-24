<script setup lang="ts">
import { showTokens, storeTokens, tokenLabels, type RuleField } from '~/utils/automation';

/** A text with document fields in it: stored as {x_name}, shown as {เลขที่}. */
const props = defineProps<{ fields: RuleField[]; label: string; max: number; long?: boolean; noFields?: boolean }>();
const text = defineModel<string>({ required: true });

const { t } = useI18n();
const box = ref<HTMLElement | null>(null);
const labels = computed(() => (props.noFields ? new Map<string, string>() : tokenLabels(props.fields, t('automation.self'))));
const shown = computed({ get: () => showTokens(text.value, labels.value), set: (value: string) => { text.value = storeTokens(value, labels.value); } });
const search = ref('');
const open = ref(false);
const choices = computed(() => {
  const wanted = search.value.trim().toLowerCase();
  return [...labels.value.entries()].map(([name, label]) => ({ name, label })).filter((item) => !wanted || item.label.toLowerCase().includes(wanted));
});

function insert(label: string): void {
  const input = box.value?.querySelector<HTMLInputElement | HTMLTextAreaElement>('input, textarea');
  const before = shown.value;
  const from = input?.selectionStart ?? before.length;
  const to = input?.selectionEnd ?? from;
  shown.value = `${before.slice(0, from)}{${label}}${before.slice(to)}`;
  open.value = false;
  search.value = '';
  const caret = from + label.length + 2;
  void nextTick(() => { input?.focus(); input?.setSelectionRange(caret, caret); });
}
</script>

<template>
  <div ref="box" class="space-y-1.5">
    <UTextarea v-if="long" v-model="shown" :rows="3" autoresize :aria-label="label" class="w-full" />
    <UInput v-else v-model="shown" :aria-label="label" class="w-full" />
    <div v-if="!noFields" class="flex items-center justify-between gap-2">
      <UPopover v-model:open="open">
        <UButton :label="t('automation.insertField')" icon="i-lucide-braces" color="neutral" variant="soft" size="xs" />
        <template #content>
          <div class="w-64 p-2">
            <UInput v-model="search" icon="i-lucide-search" size="sm" :placeholder="t('automation.search')" :aria-label="t('automation.search')" class="w-full" />
            <ul class="mt-2 max-h-60 overflow-y-auto">
              <li v-for="item in choices" :key="item.name">
                <UButton :label="item.label" color="neutral" variant="ghost" size="sm" block class="justify-start text-left" @click="insert(item.label)" />
              </li>
            </ul>
          </div>
        </template>
      </UPopover>
      <span v-if="text.length > max" class="text-xs text-error">{{ text.length }} / {{ max }}</span>
    </div>
  </div>
</template>
