<script setup lang="ts">
import type { FieldMeta } from '~/components/record/FieldInput.vue';
import { transferErrorText } from '~/utils/importFile';

interface ExportTemplateItem {
  id: number;
  name: string;
  fields: string[];
}

const props = defineProps<{
  open: boolean;
  modelName: string;
  fieldsMeta: Record<string, FieldMeta>;
  listFields: string[];
  domain: unknown[];
}>();

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void;
}>();

const api = useApi();
const toast = useToast();
const { t, locale } = useI18n();

const isOpen = computed({
  get: () => props.open,
  set: (val: boolean) => emit('update:open', val),
});

const exportFormat = ref<'csv' | 'xlsx'>('xlsx');
const selectedFields = ref<string[]>([]);
const fieldSearch = ref('');
const exportLoading = ref(false);
const exportError = ref<string | null>(null);

const templates = ref<ExportTemplateItem[]>([]);
const templatesLoading = ref(false);
const selectedTemplateId = ref<number | null>(null);
const newTemplateName = ref('');
const savingTemplate = ref(false);

const availableExportFields = computed(() => {
  const entries: Array<{ name: string; label: string; type: string }> = [
    { name: 'id', label: t('transfer.externalId'), type: 'char' },
  ];
  for (const [name, meta] of Object.entries(props.fieldsMeta)) {
    if (name === 'id') continue;
    entries.push({
      name,
      label: meta.string || name,
      type: meta.type || 'char',
    });
  }
  const q = fieldSearch.value.trim().toLowerCase();
  if (!q) return entries;
  return entries.filter(
    (f) => f.name.toLowerCase().includes(q) || f.label.toLowerCase().includes(q),
  );
});

const failure = (err: unknown, fallback: string): string =>
  err instanceof Error && err.message ? transferErrorText(err.message, locale.value) : fallback;

async function loadTemplates(): Promise<void> {
  if (!props.modelName) return;
  templatesLoading.value = true;
  try {
    const res = await api.post<{ templates: ExportTemplateItem[] }>(
      `/model/${props.modelName}/export_templates/list`,
      {},
    );
    templates.value = res.templates ?? [];
  } catch {
    templates.value = [];
  } finally {
    templatesLoading.value = false;
  }
}

watch(
  () => [props.open, props.modelName] as const,
  ([open]) => {
    if (!open) return;
    exportError.value = null;
    fieldSearch.value = '';
    selectedTemplateId.value = null;
    selectedFields.value = props.listFields.length > 0 ? [...props.listFields] : ['id'];
    void loadTemplates();
  },
  { immediate: true },
);

function toggleExportField(fieldName: string, checked: boolean): void {
  if (checked) {
    if (!selectedFields.value.includes(fieldName)) {
      selectedFields.value = [...selectedFields.value, fieldName];
    }
  } else {
    selectedFields.value = selectedFields.value.filter((f) => f !== fieldName);
  }
}

function applyTemplate(templateId: number | null): void {
  selectedTemplateId.value = templateId;
  if (!templateId) return;
  const tpl = templates.value.find((t) => t.id === templateId);
  if (tpl) {
    selectedFields.value = [...tpl.fields];
  }
}

async function handleSaveTemplate(): Promise<void> {
  if (!props.modelName || !newTemplateName.value.trim() || selectedFields.value.length === 0) return;
  savingTemplate.value = true;
  exportError.value = null;
  try {
    const res = await api.post<{ id: number }>(
      `/model/${props.modelName}/export_templates/create`,
      {
        name: newTemplateName.value.trim(),
        fields: selectedFields.value,
      },
    );
    newTemplateName.value = '';
    await loadTemplates();
    selectedTemplateId.value = res.id;
    toast.add({ title: t('transfer.templateSaved'), color: 'success' });
  } catch (err: unknown) {
    exportError.value = failure(err, t('transfer.templateFailed'));
  } finally {
    savingTemplate.value = false;
  }
}

async function handleDeleteTemplate(id: number): Promise<void> {
  try {
    await api.post(`/export_templates/${id}/delete`, {});
    if (selectedTemplateId.value === id) selectedTemplateId.value = null;
    await loadTemplates();
    toast.add({ title: t('transfer.templateDeleted'), color: 'success' });
  } catch (err: unknown) {
    exportError.value = failure(err, t('transfer.templateDeleteFailed'));
  }
}

function base64ToBlob(base64: string, mimeType: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

async function handleDownloadExport(): Promise<void> {
  if (!props.modelName || selectedFields.value.length === 0) return;
  exportLoading.value = true;
  exportError.value = null;
  try {
    const res = await api.post<{ csv?: string; xlsx?: string; filename?: string }>(
      `/model/${props.modelName}/export`,
      {
        fields: selectedFields.value,
        domain: props.domain,
        format: exportFormat.value,
      },
    );
    const safeModel = props.modelName.replace(/\./g, '_');
    let blob: Blob;
    let filename: string;
    if (exportFormat.value === 'xlsx' && res.xlsx) {
      blob = base64ToBlob(
        res.xlsx,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
      filename = res.filename || `${safeModel}_export.xlsx`;
    } else {
      blob = new Blob([res.csv ?? ''], { type: 'text/csv;charset=utf-8;' });
      filename = `${safeModel}_export.csv`;
    }
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    URL.revokeObjectURL(url);
    toast.add({ title: t('transfer.downloaded'), color: 'success' });
    emit('update:open', false);
  } catch (err: unknown) {
    exportError.value = failure(err, t('transfer.exportFailed'));
  } finally {
    exportLoading.value = false;
  }
}
</script>

<template>
  <UModal
    v-model:open="isOpen"
    :title="t('transfer.exportTitle')"
    :description="t('transfer.exportDesc')"
    :ui="{ content: 'sm:max-w-2xl' }"
  >
    <template #body>
      <div class="flex flex-col gap-4">
        <UAlert
          v-if="exportError"
          color="error"
          variant="subtle"
          icon="i-lucide-alert-circle"
          :description="exportError"
        />

        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <UFormField :label="t('transfer.format')">
            <div class="flex items-center gap-2">
              <UButton
                label="Excel (.xlsx)"
                icon="i-lucide-file-spreadsheet"
                size="sm"
                :color="exportFormat === 'xlsx' ? 'primary' : 'neutral'"
                :variant="exportFormat === 'xlsx' ? 'solid' : 'outline'"
                @click="exportFormat = 'xlsx'"
              />
              <UButton
                label="CSV (.csv)"
                icon="i-lucide-file-text"
                size="sm"
                :color="exportFormat === 'csv' ? 'primary' : 'neutral'"
                :variant="exportFormat === 'csv' ? 'solid' : 'outline'"
                @click="exportFormat = 'csv'"
              />
            </div>
          </UFormField>

          <UFormField :label="t('transfer.templates')">
            <div class="flex items-center gap-2">
              <select
                :value="selectedTemplateId ?? ''"
                class="w-full rounded-md border border-default bg-default px-2.5 py-1.5 text-sm"
                :disabled="templatesLoading"
                @change="(e: Event) => applyTemplate(Number((e.target as HTMLSelectElement).value) || null)"
              >
                <option value="">{{ t('transfer.pickTemplate') }}</option>
                <option v-for="tpl in templates" :key="tpl.id" :value="tpl.id">
                  {{ t('transfer.templateOption', { name: tpl.name, count: tpl.fields.length }) }}
                </option>
              </select>
              <UButton
                v-if="selectedTemplateId"
                icon="i-lucide-trash-2"
                color="error"
                variant="ghost"
                size="sm"
                :aria-label="t('transfer.deleteTemplate')"
                @click="handleDeleteTemplate(selectedTemplateId)"
              />
            </div>
          </UFormField>
        </div>

        <div class="flex flex-col gap-2">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="text-xs font-medium">
              {{ t('transfer.fields', { count: selectedFields.length }) }}
            </span>
            <div class="flex items-center gap-1">
              <UButton
                :label="t('transfer.listDefault')"
                size="xs"
                color="neutral"
                variant="ghost"
                @click="selectedFields = [...listFields]"
              />
              <UButton
                :label="t('transfer.selectAll')"
                size="xs"
                color="neutral"
                variant="ghost"
                @click="selectedFields = availableExportFields.map((f) => f.name)"
              />
              <UButton
                :label="t('common.clear')"
                size="xs"
                color="neutral"
                variant="ghost"
                @click="selectedFields = []"
              />
            </div>
          </div>

          <UInput
            v-model="fieldSearch"
            icon="i-lucide-search"
            :placeholder="t('transfer.filterFields')"
            size="sm"
          />

          <div class="max-h-52 overflow-y-auto rounded-md border border-default p-2 grid grid-cols-1 sm:grid-cols-2 gap-1.5">
            <label
              v-for="field in availableExportFields"
              :key="field.name"
              class="flex items-center gap-2 text-xs px-2 py-1 rounded hover:bg-elevated/50 cursor-pointer"
            >
              <input
                type="checkbox"
                :checked="selectedFields.includes(field.name)"
                @change="(e: Event) => toggleExportField(field.name, (e.target as HTMLInputElement).checked)"
              >
              <span class="truncate">{{ field.label }}</span>
            </label>
          </div>
        </div>

        <div class="flex items-end gap-2 pt-1 border-t border-default">
          <UFormField :label="t('transfer.saveAs')" class="flex-1">
            <UInput
              v-model="newTemplateName"
              :placeholder="t('transfer.saveAsHint')"
              size="sm"
              class="w-full"
            />
          </UFormField>
          <UButton
            :label="t('transfer.saveTemplate')"
            color="neutral"
            variant="outline"
            size="sm"
            :loading="savingTemplate"
            :disabled="!newTemplateName.trim() || selectedFields.length === 0"
            @click="handleSaveTemplate"
          />
        </div>
      </div>
    </template>

    <template #footer>
      <div class="flex justify-end gap-2 w-full">
        <UButton :label="t('common.cancel')" color="neutral" variant="ghost" @click="isOpen = false" />
        <UButton
          :label="t('transfer.download')"
          icon="i-lucide-download"
          color="primary"
          :loading="exportLoading"
          :disabled="selectedFields.length === 0"
          @click="handleDownloadExport"
        />
      </div>
    </template>
  </UModal>
</template>
