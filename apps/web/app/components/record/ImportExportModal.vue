<script setup lang="ts">
import type { FieldMeta } from '~/components/record/FieldInput.vue';

interface ImportErrorItem {
  row?: number;
  field?: string;
  message: string;
}

interface ImportResult {
  ok: boolean;
  dryRun: boolean;
  ids: number[];
  created: number;
  updated: number;
  errors: ImportErrorItem[];
}

interface ImportPreviewField {
  name: string;
  string: string;
  type: string;
  required: boolean;
}

interface ImportPreviewResponse {
  headers: string[];
  sampleRows: Array<Array<string | number | boolean | null>>;
  totalRows: number;
  suggestedMapping: Record<string, string>;
  fields: ImportPreviewField[];
}

interface ExportTemplateItem {
  id: number;
  name: string;
  fields: string[];
}

const props = defineProps<{
  open: boolean;
  mode: 'import' | 'export';
  modelName: string;
  fieldsMeta: Record<string, FieldMeta>;
  listFields: string[];
  domain: unknown[];
}>();

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void;
  (e: 'imported'): void;
}>();

const api = useApi();
const toast = useToast();

const isOpen = computed({
  get: () => props.open,
  set: (val: boolean) => emit('update:open', val),
});

// ---- Import state ----
const importFile = ref<File | null>(null);
const previewLoading = ref(false);
const previewData = ref<ImportPreviewResponse | null>(null);
const columnMapping = ref<Record<string, string>>({});
const importLoading = ref(false);
const importResult = ref<ImportResult | null>(null);
const importError = ref<string | null>(null);

// ---- Export state ----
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
    { name: 'id', label: 'External ID (id)', type: 'char' },
  ];
  for (const [name, meta] of Object.entries(props.fieldsMeta)) {
    if (name === 'id') continue;
    entries.push({
      name,
      label: meta.string ? `${meta.string} (${name})` : name,
      type: meta.type || 'char',
    });
  }
  const q = fieldSearch.value.trim().toLowerCase();
  if (!q) return entries;
  return entries.filter(
    (f) => f.name.toLowerCase().includes(q) || f.label.toLowerCase().includes(q),
  );
});

const importTargetOptions = computed(() => {
  const fields = previewData.value?.fields ?? [];
  const opts = [
    { label: '— Skip column —', value: '__skip__' },
    { label: 'External ID (id)', value: 'id' },
  ];
  for (const f of fields) {
    opts.push({
      label: `${f.string} (${f.name})${f.required ? ' *' : ''}`,
      value: f.name,
    });
  }
  return opts;
});

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const base64 = result.includes(',') ? result.split(',')[1] || '' : result;
      resolve(base64);
    };
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });
}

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

function resetImportState(): void {
  importFile.value = null;
  previewData.value = null;
  columnMapping.value = {};
  importResult.value = null;
  importError.value = null;
}

watch(
  () => [props.open, props.mode, props.modelName] as const,
  ([open, mode]) => {
    if (!open) return;
    if (mode === 'export') {
      exportError.value = null;
      fieldSearch.value = '';
      selectedTemplateId.value = null;
      selectedFields.value = props.listFields.length > 0 ? [...props.listFields] : ['id'];
      void loadTemplates();
    } else {
      resetImportState();
    }
  },
);

async function onImportFileChange(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0] ?? null;
  importFile.value = file;
  importResult.value = null;
  importError.value = null;
  previewData.value = null;
  columnMapping.value = {};
  if (!file || !props.modelName) return;

  previewLoading.value = true;
  try {
    const isCsv = file.name.toLowerCase().endsWith('.csv');
    const payload = isCsv
      ? { csv: await file.text() }
      : { xlsx: await readFileAsBase64(file) };
    const res = await api.post<ImportPreviewResponse>(
      `/model/${props.modelName}/import/preview`,
      payload,
    );
    previewData.value = res;
    const mapping: Record<string, string> = {};
    for (const h of res.headers) {
      mapping[h] = res.suggestedMapping[h] || '__skip__';
    }
    columnMapping.value = mapping;
  } catch (err: unknown) {
    importError.value = err instanceof Error ? err.message : 'Unable to preview file.';
  } finally {
    previewLoading.value = false;
  }
}

async function runImport(dryRun: boolean): Promise<void> {
  if (!props.modelName || !importFile.value) return;
  importLoading.value = true;
  importError.value = null;
  try {
    const file = importFile.value;
    const isCsv = file.name.toLowerCase().endsWith('.csv');
    const basePayload = isCsv
      ? { csv: await file.text(), dryRun }
      : { xlsx: await readFileAsBase64(file), dryRun };

    const hasPreview = Boolean(previewData.value && previewData.value.headers.length > 0);
    const payload = hasPreview
      ? { ...basePayload, columnMap: { ...columnMapping.value } }
      : basePayload;

    const res = await api.post<ImportResult>(`/model/${props.modelName}/import`, payload);
    importResult.value = res;
    if (!dryRun && res.ok) {
      toast.add({
        title: 'Import completed',
        description: `Created ${res.created}, updated ${res.updated}.`,
        color: 'success',
      });
      resetImportState();
      emit('update:open', false);
      emit('imported');
    }
  } catch (err: unknown) {
    importError.value = err instanceof Error ? err.message : 'Import failed.';
  } finally {
    importLoading.value = false;
  }
}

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
    toast.add({ title: 'Export template saved', color: 'success' });
  } catch (err: unknown) {
    exportError.value = err instanceof Error ? err.message : 'Unable to save template.';
  } finally {
    savingTemplate.value = false;
  }
}

async function handleDeleteTemplate(id: number): Promise<void> {
  try {
    await api.post(`/export_templates/${id}/delete`, {});
    if (selectedTemplateId.value === id) selectedTemplateId.value = null;
    await loadTemplates();
    toast.add({ title: 'Export template deleted', color: 'success' });
  } catch (err: unknown) {
    exportError.value = err instanceof Error ? err.message : 'Unable to delete template.';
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
    toast.add({ title: 'Export downloaded', color: 'success' });
    emit('update:open', false);
  } catch (err: unknown) {
    exportError.value = err instanceof Error ? err.message : 'Unable to export records.';
  } finally {
    exportLoading.value = false;
  }
}

function sampleValuesForColumn(colIdx: number): string {
  const rows = previewData.value?.sampleRows ?? [];
  const vals = rows
    .slice(0, 3)
    .map((r) => (r[colIdx] === null || r[colIdx] === undefined || r[colIdx] === '' ? '—' : String(r[colIdx])));
  return vals.join(', ');
}
</script>

<template>
  <UModal
    v-model:open="isOpen"
    :title="mode === 'import' ? 'Import Records' : 'Export Records'"
    :description="
      mode === 'import'
        ? 'Upload an XLSX or CSV file, map columns to fields, and run a validation check before importing.'
        : 'Select fields, apply or save an export template, and download as CSV or Excel (.xlsx).'
    "
    :ui="{ content: 'sm:max-w-2xl' }"
  >
    <template #body>
      <!-- IMPORT MODE -->
      <div v-if="mode === 'import'" class="flex flex-col gap-4">
        <UFormField label="Spreadsheet (.xlsx or .csv)">
          <input
            type="file"
            accept=".xlsx,.csv"
            class="block w-full text-sm file:mr-3 file:py-1.5 file:px-3 file:rounded-md file:border file:border-default file:text-xs file:font-medium"
            @change="onImportFileChange"
          >
        </UFormField>

        <div v-if="previewLoading" class="text-xs text-muted">
          Analyzing columns and sample rows…
        </div>

        <div v-if="previewData && previewData.headers.length > 0" class="flex flex-col gap-2">
          <div class="flex items-center justify-between">
            <span class="text-xs font-medium">
              Column Mapping ({{ previewData.totalRows }} row{{ previewData.totalRows === 1 ? '' : 's' }} detected)
            </span>
          </div>

          <div class="max-h-56 overflow-y-auto rounded-md border border-default">
            <table class="w-full text-left text-xs">
              <thead class="bg-elevated/50 border-b border-default">
                <tr>
                  <th class="px-3 py-2 font-medium">Source Column</th>
                  <th class="px-3 py-2 font-medium">Sample Values</th>
                  <th class="px-3 py-2 font-medium">Target Field</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-default">
                <tr v-for="(header, idx) in previewData.headers" :key="`${header}-${idx}`">
                  <td class="px-3 py-2 font-mono">{{ header }}</td>
                  <td class="px-3 py-2 text-muted max-w-[180px] truncate">
                    {{ sampleValuesForColumn(idx) }}
                  </td>
                  <td class="px-3 py-2">
                    <select
                      v-model="columnMapping[header]"
                      class="w-full rounded-md border border-default bg-default px-2 py-1 text-xs"
                    >
                      <option
                        v-for="opt in importTargetOptions"
                        :key="opt.value"
                        :value="opt.value"
                      >
                        {{ opt.label }}
                      </option>
                    </select>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <UAlert
          v-if="importError"
          color="error"
          variant="subtle"
          icon="i-lucide-alert-circle"
          :description="importError"
        />

        <UAlert
          v-if="importResult"
          :color="importResult.ok ? 'success' : 'warning'"
          variant="subtle"
          :title="importResult.dryRun ? 'Validation Preview' : 'Import Summary'"
          :description="`Created: ${importResult.created} · Updated: ${importResult.updated} · Errors: ${importResult.errors.length}`"
        />

        <ul v-if="importResult?.errors?.length" class="text-xs text-error space-y-1 max-h-40 overflow-y-auto">
          <li v-for="(err, idx) in importResult.errors" :key="idx">
            {{ err.row ? `Row ${err.row}: ` : '' }}{{ err.field ? `[${err.field}] ` : '' }}{{ err.message }}
          </li>
        </ul>
      </div>

      <!-- EXPORT MODE -->
      <div v-else class="flex flex-col gap-4">
        <UAlert
          v-if="exportError"
          color="error"
          variant="subtle"
          icon="i-lucide-alert-circle"
          :description="exportError"
        />

        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <UFormField label="Export Format">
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

          <UFormField label="Saved Templates">
            <div class="flex items-center gap-2">
              <select
                :value="selectedTemplateId ?? ''"
                class="w-full rounded-md border border-default bg-default px-2.5 py-1.5 text-sm"
                :disabled="templatesLoading"
                @change="(e: Event) => applyTemplate(Number((e.target as HTMLSelectElement).value) || null)"
              >
                <option value="">— Select template —</option>
                <option v-for="tpl in templates" :key="tpl.id" :value="tpl.id">
                  {{ tpl.name }} ({{ tpl.fields.length }} fields)
                </option>
              </select>
              <UButton
                v-if="selectedTemplateId"
                icon="i-lucide-trash-2"
                color="error"
                variant="ghost"
                size="sm"
                aria-label="Delete template"
                @click="handleDeleteTemplate(selectedTemplateId)"
              />
            </div>
          </UFormField>
        </div>

        <div class="flex flex-col gap-2">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="text-xs font-medium">
              Fields to Export ({{ selectedFields.length }} selected)
            </span>
            <div class="flex items-center gap-1">
              <UButton
                label="List Default"
                size="xs"
                color="neutral"
                variant="ghost"
                @click="selectedFields = [...listFields]"
              />
              <UButton
                label="Select All"
                size="xs"
                color="neutral"
                variant="ghost"
                @click="selectedFields = availableExportFields.map((f) => f.name)"
              />
              <UButton
                label="Clear"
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
            placeholder="Filter fields…"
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
          <UFormField label="Save Current Selection as Template" class="flex-1">
            <UInput
              v-model="newTemplateName"
              placeholder="e.g. Monthly Audit Columns"
              size="sm"
              class="w-full"
            />
          </UFormField>
          <UButton
            label="Save Template"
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
      <div v-if="mode === 'import'" class="flex justify-end gap-2 w-full">
        <UButton label="Cancel" color="neutral" variant="ghost" @click="isOpen = false" />
        <UButton
          label="Test (Dry Run)"
          color="neutral"
          variant="outline"
          :loading="importLoading"
          :disabled="!importFile || previewLoading"
          @click="runImport(true)"
        />
        <UButton
          label="Import"
          color="primary"
          :loading="importLoading"
          :disabled="!importFile || previewLoading"
          @click="runImport(false)"
        />
      </div>

      <div v-else class="flex justify-end gap-2 w-full">
        <UButton label="Cancel" color="neutral" variant="ghost" @click="isOpen = false" />
        <UButton
          :label="exportFormat === 'xlsx' ? 'Download XLSX' : 'Download CSV'"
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
