<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui';
import { ApiError } from '~/composables/useApi';

definePageMeta({
  layout: 'app',
  middleware: ['auth', 'admin', 'company-context'],
});

useSeoMeta({
  title: 'Report Designer — Studio — SAMUD ERP',
});

type PaperSize = 'A3' | 'A4' | 'A5' | 'Letter' | 'Legal';

interface PdfMargins {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

interface PaperFormatConfig {
  size?: PaperSize;
  landscape?: boolean;
  marginsMm?: Partial<PdfMargins>;
  headerHtml?: string;
  footerHtml?: string;
}

interface ReportRecord {
  id: number;
  name: string;
  model_name: string;
  body_html: string;
  header_html?: string | null;
  footer_html?: string | null;
  paper_format?: PaperFormatConfig | null;
  active?: boolean;
  /** set: the report can be arranged by drag and drop */
  design_source?: Record<string, unknown> | null;
  /** set: printing uses this layout instead of the HTML template */
  design?: Record<string, unknown> | null;
}

interface StudioModelSummary {
  name: string;
  description?: string | null;
}

interface FieldInfo {
  type: string;
  string?: string;
  comodel?: string;
  relation?: string;
}

interface SampleRecord {
  id: number;
  display_name?: string;
  name?: string;
}

interface RenderedHtmlItem {
  res_id: number;
  format: 'html';
  contentType: string;
  content: string;
  css?: string;
}

const PAPER_SIZES: Array<{ label: string; value: PaperSize }> = [
  { label: 'A4 (210 × 297 mm)', value: 'A4' },
  { label: 'A5 (148 × 210 mm)', value: 'A5' },
  { label: 'A3 (297 × 420 mm)', value: 'A3' },
  { label: 'Letter (8.5 × 11 in)', value: 'Letter' },
  { label: 'Legal (8.5 × 14 in)', value: 'Legal' },
];

const DEFAULT_TEMPLATE = `<h1>{{ name }}</h1>
<p>Document overview</p>
<table>
  <thead>
    <tr>
      <th>Field</th>
      <th>Value</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td>ID</td>
      <td>{{ id }}</td>
    </tr>
  </tbody>
</table>`;

const { t } = useI18n();
const api = useApi();
const auth = useAuthStore();
const toast = useToast();
const config = useRuntimeConfig();
const { tenant } = useTenantResolver();

// List & models state
const reports = ref<ReportRecord[]>([]);
const models = ref<StudioModelSummary[]>([]);
const listLoading = ref(true);
const listError = ref<string | null>(null);
const searchQuery = ref('');

// Editor state
const editorOpen = ref(false);
const editingId = ref<number | null>(null);
const saving = ref(false);
const saveError = ref<string | null>(null);

const formName = ref('');
const formModel = ref('');
const formActive = ref(true);
const formPaperSize = ref<PaperSize>('A4');
const formLandscape = ref(false);
const formMargins = ref<PdfMargins>({ top: 16, right: 16, bottom: 16, left: 16 });
const formBodyHtml = ref(DEFAULT_TEMPLATE);
const formHeaderHtml = ref('');
const formFooterHtml = ref('');
const activeTarget = ref<'body' | 'header' | 'footer'>('body');

// Field snippet helper state
const modelFields = ref<Array<{ name: string; label: string; type: string; comodel?: string }>>([]);
const fieldsLoading = ref(false);
const fieldSearch = ref('');

// Preview & Test PDF state
const sampleRecords = ref<SampleRecord[]>([]);
const samplesLoading = ref(false);
const selectedSampleId = ref<number | undefined>(undefined);
const previewLoading = ref(false);
const previewHtml = ref<string | null>(null);
const previewError = ref<string | null>(null);
const pdfLoading = ref(false);

// Delete modal state
const deleteTarget = ref<ReportRecord | null>(null);
const deleteLoading = ref(false);
const deleteError = ref<string | null>(null);

const modelOptions = computed(() =>
  models.value.map((m) => ({
    label: m.description ? `${m.name} (${m.description})` : m.name,
    value: m.name,
  })),
);

const sampleRecordOptions = computed(() =>
  sampleRecords.value.map((r) => ({
    label: `#${r.id} — ${r.display_name || r.name || 'Record'}`,
    value: r.id,
  })),
);

const filteredReports = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  if (!q) return reports.value;
  return reports.value.filter(
    (r) => r.name.toLowerCase().includes(q) || r.model_name.toLowerCase().includes(q),
  );
});

const filteredFields = computed(() => {
  const q = fieldSearch.value.trim().toLowerCase();
  if (!q) return modelFields.value;
  return modelFields.value.filter(
    (f) => f.name.toLowerCase().includes(q) || f.label.toLowerCase().includes(q) || f.type.toLowerCase().includes(q),
  );
});

const reportColumns: TableColumn<ReportRecord>[] = [
  { accessorKey: 'name', header: 'Report Name' },
  { accessorKey: 'model_name', header: 'Model' },
  { id: 'paper', header: 'Paper Format' },
  { id: 'status', header: 'Status' },
  { id: 'actions', header: () => null },
];

function formatPaperSummary(pf?: PaperFormatConfig | null): string {
  const size = pf?.size ?? 'A4';
  const orientation = pf?.landscape ? 'Landscape' : 'Portrait';
  return `${size} · ${orientation}`;
}

async function loadInitial(): Promise<void> {
  listLoading.value = true;
  listError.value = null;
  try {
    const [modelsRes, reportsRes] = await Promise.all([
      api.get<{ models: StudioModelSummary[] }>('/studio/models'),
      api.post<{ records: ReportRecord[] }>('/model/ir.actions.report/search_read', {
        domain: [],
        fields: ['id', 'name', 'model_name', 'body_html', 'header_html', 'footer_html', 'paper_format', 'active', 'design_source', 'design'],
        order: 'name asc, id asc',
      }),
    ]);
    models.value = modelsRes.models ?? [];
    reports.value = reportsRes.records ?? [];
  } catch (err: unknown) {
    listError.value = err instanceof ApiError ? err.message : 'Unable to load report templates.';
  } finally {
    listLoading.value = false;
  }
}

await loadInitial();

async function loadModelContext(model: string): Promise<void> {
  if (!model) {
    modelFields.value = [];
    sampleRecords.value = [];
    selectedSampleId.value = undefined;
    return;
  }
  fieldsLoading.value = true;
  samplesLoading.value = true;
  try {
    const [fieldsRes, samplesRes] = await Promise.all([
      api.post<{ fields: Record<string, FieldInfo> }>(`/model/${encodeURIComponent(model)}/fields_get`, {}),
      api.post<{ records: SampleRecord[] }>(`/model/${encodeURIComponent(model)}/search_read`, {
        domain: [],
        fields: ['id', 'display_name'],
        limit: 20,
        order: 'id desc',
      }).catch(() => ({ records: [] as SampleRecord[] })),
    ]);

    modelFields.value = Object.entries(fieldsRes.fields ?? {})
      .map(([name, info]) => ({
        name,
        label: info.string || name,
        type: info.type,
        comodel: info.comodel || info.relation,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    sampleRecords.value = samplesRes.records ?? [];
    selectedSampleId.value = sampleRecords.value[0]?.id;
  } catch {
    modelFields.value = [];
    sampleRecords.value = [];
    selectedSampleId.value = undefined;
  } finally {
    fieldsLoading.value = false;
    samplesLoading.value = false;
  }
}

watch(formModel, (next) => {
  if (editorOpen.value && next) {
    previewHtml.value = null;
    previewError.value = null;
    void loadModelContext(next);
  }
});

function openCreateEditor(): void {
  editingId.value = null;
  formName.value = '';
  formModel.value = models.value[0]?.name ?? '';
  formActive.value = true;
  formPaperSize.value = 'A4';
  formLandscape.value = false;
  formMargins.value = { top: 16, right: 16, bottom: 16, left: 16 };
  formBodyHtml.value = DEFAULT_TEMPLATE;
  formHeaderHtml.value = '';
  formFooterHtml.value = '';
  activeTarget.value = 'body';
  saveError.value = null;
  previewHtml.value = null;
  previewError.value = null;
  editorOpen.value = true;
  if (formModel.value) {
    void loadModelContext(formModel.value);
  }
}

function openEditEditor(report: ReportRecord): void {
  editingId.value = report.id;
  formName.value = report.name;
  formModel.value = report.model_name;
  formActive.value = report.active !== false;
  const pf = report.paper_format ?? {};
  formPaperSize.value = pf.size ?? 'A4';
  formLandscape.value = Boolean(pf.landscape);
  formMargins.value = {
    top: pf.marginsMm?.top ?? 16,
    right: pf.marginsMm?.right ?? 16,
    bottom: pf.marginsMm?.bottom ?? 16,
    left: pf.marginsMm?.left ?? 16,
  };
  formBodyHtml.value = report.body_html ?? '';
  formHeaderHtml.value = report.header_html ?? pf.headerHtml ?? '';
  formFooterHtml.value = report.footer_html ?? pf.footerHtml ?? '';
  activeTarget.value = 'body';
  saveError.value = null;
  previewHtml.value = null;
  previewError.value = null;
  editorOpen.value = true;
  void loadModelContext(report.model_name);
}

function closeEditor(): void {
  editorOpen.value = false;
  saveError.value = null;
  previewHtml.value = null;
  previewError.value = null;
}

function clampMargin(val: number): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return 16;
  return Math.max(0, Math.min(40, Math.round(n)));
}

function buildSaveValues(): Record<string, unknown> {
  return {
    name: formName.value.trim(),
    model_name: formModel.value,
    body_html: formBodyHtml.value,
    header_html: formHeaderHtml.value.trim() || false,
    footer_html: formFooterHtml.value.trim() || false,
    active: formActive.value,
    paper_format: {
      size: formPaperSize.value,
      landscape: formLandscape.value,
      marginsMm: {
        top: clampMargin(formMargins.value.top),
        right: clampMargin(formMargins.value.right),
        bottom: clampMargin(formMargins.value.bottom),
        left: clampMargin(formMargins.value.left),
      },
    },
  };
}

async function saveReport(silent = false): Promise<number | null> {
  saveError.value = null;
  if (!formName.value.trim()) {
    saveError.value = 'Report name is required.';
    return null;
  }
  if (!formModel.value) {
    saveError.value = 'Target model is required.';
    return null;
  }
  if (!formBodyHtml.value.trim()) {
    saveError.value = 'HTML template body is required.';
    return null;
  }

  saving.value = true;
  try {
    const values = buildSaveValues();
    if (editingId.value === null) {
      const res = await api.post<{ ids: number[] }>('/model/ir.actions.report/create', { values });
      const createdId = res.ids[0] ?? null;
      editingId.value = createdId;
      if (!silent) {
        toast.add({ title: 'Report template created', color: 'success' });
      }
      await loadInitial();
      return createdId;
    } else {
      await api.post('/model/ir.actions.report/write', {
        ids: [editingId.value],
        values,
      });
      if (!silent) {
        toast.add({ title: 'Report template saved', color: 'success' });
      }
      await loadInitial();
      return editingId.value;
    }
  } catch (err: unknown) {
    saveError.value = err instanceof ApiError ? err.message : 'Unable to save report template.';
    return null;
  } finally {
    saving.value = false;
  }
}

function insertSnippet(snippet: string): void {
  if (activeTarget.value === 'header') {
    formHeaderHtml.value = formHeaderHtml.value ? `${formHeaderHtml.value}${snippet}` : snippet;
  } else if (activeTarget.value === 'footer') {
    formFooterHtml.value = formFooterHtml.value ? `${formFooterHtml.value}${snippet}` : snippet;
  } else {
    formBodyHtml.value = formBodyHtml.value ? `${formBodyHtml.value}${snippet}` : snippet;
  }
}

function snippetForField(field: { name: string; type: string }): string {
  if (field.type === 'one2many' || field.type === 'many2many') {
    return `\n{% for line in ${field.name} %}\n  <tr><td>{{ line.name }}</td></tr>\n{% endfor %}\n`;
  }
  if (field.type === 'many2one') {
    return `{{ ${field.name}.name }}`;
  }
  if (field.type === 'date') {
    return `{{ ${field.name} | date }}`;
  }
  if (field.type === 'datetime') {
    return `{{ ${field.name} | datetime }}`;
  }
  return `{{ ${field.name} }}`;
}

function buildPreviewDocument(bodyHtml: string, css?: string): string {
  // an arranged layout brings its own look, and has no separate header and footer
  if (css) return `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:16px;background:#fff}${css}</style></head><body>${bodyHtml}</body></html>`;
  const headerBlock = formHeaderHtml.value.trim()
    ? `<header style="font-size:11px;color:#475569;border-bottom:1px solid #e2e8f0;padding-bottom:6px;margin-bottom:12px;">${formHeaderHtml.value}</header>`
    : '';
  const footerBlock = formFooterHtml.value.trim()
    ? `<footer style="font-size:11px;color:#475569;border-top:1px solid #e2e8f0;padding-top:6px;margin-top:16px;">${formFooterHtml.value}</footer>`
    : '';
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    body{font-family:'IBM Plex Sans Thai',Arial,sans-serif;line-height:1.5;margin:16px;color:#0f172a;background:#fff}
    table{border-collapse:collapse;width:100%;margin:8px 0}
    th,td{border:1px solid #cbd5e1;padding:6px 8px;text-align:left;vertical-align:top}
    th{background:#f8fafc}
  </style></head><body>${headerBlock}${bodyHtml}${footerBlock}</body></html>`;
}

async function handlePreviewHtml(): Promise<void> {
  previewError.value = null;
  if (!selectedSampleId.value) {
    previewError.value = 'Select a sample record to render a preview.';
    return;
  }
  const reportId = await saveReport(true);
  if (!reportId) return;

  previewLoading.value = true;
  try {
    const res = await api.post<{ result: RenderedHtmlItem[] }>('/model/ir.actions.report/call/render_html', {
      ids: [reportId],
      args: [[selectedSampleId.value]],
    });
    const rendered = res.result?.[0];
    if (!rendered) {
      previewError.value = 'No preview output returned.';
      return;
    }
    previewHtml.value = buildPreviewDocument(rendered.content, rendered.css);
  } catch (err: unknown) {
    previewError.value = err instanceof ApiError ? err.message : 'Unable to render HTML preview.';
  } finally {
    previewLoading.value = false;
  }
}

async function handleDownloadTestPdf(): Promise<void> {
  previewError.value = null;
  if (!selectedSampleId.value) {
    previewError.value = 'Select a sample record to generate a test PDF.';
    return;
  }
  const reportId = await saveReport(true);
  if (!reportId) return;

  pdfLoading.value = true;
  try {
    const baseURL = String(config.public.apiBase || '/api');
    const headers: Record<string, string> = {};
    if (auth.token.value) headers.Authorization = `Bearer ${auth.token.value}`;
    if (tenant.value) headers['x-samud-tenant'] = tenant.value;

    const blob = await $fetch<Blob>(`/reports/${reportId}/pdf`, {
      baseURL,
      method: 'POST',
      headers,
      body: { recordId: selectedSampleId.value },
      responseType: 'blob',
    });

    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `test-report-${reportId}-${selectedSampleId.value}.pdf`;
    link.click();
    URL.revokeObjectURL(url);
    toast.add({ title: 'Test PDF downloaded', color: 'success' });
  } catch (err: unknown) {
    previewError.value = t((err as { status?: number }).status === 503 ? 'reportDesign.busy' : 'screen.pdfFailed');
  } finally {
    pdfLoading.value = false;
  }
}

async function confirmDelete(): Promise<void> {
  if (!deleteTarget.value) return;
  deleteLoading.value = true;
  deleteError.value = null;
  try {
    await api.post('/model/ir.actions.report/unlink', {
      ids: [deleteTarget.value.id],
    });
    const deletedName = deleteTarget.value.name;
    if (editingId.value === deleteTarget.value.id) {
      closeEditor();
    }
    deleteTarget.value = null;
    toast.add({ title: 'Report deleted', description: `${deletedName} was removed.`, color: 'success' });
    await loadInitial();
  } catch (err: unknown) {
    deleteError.value = err instanceof ApiError ? err.message : 'Unable to delete report template.';
  } finally {
    deleteLoading.value = false;
  }
}
</script>

<template>
  <div class="flex flex-col gap-6 p-6 max-w-7xl mx-auto w-full">
    <!-- Header -->
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h1 class="text-2xl font-semibold tracking-tight">
          Report &amp; Print Designer
        </h1>
        <p class="text-sm text-muted">
          Create and customize HTML/PDF print templates for any model with embedded Thai &amp; Latin fonts.
        </p>
      </div>
      <div class="flex items-center gap-2">
        <UButton
          v-if="editorOpen"
          label="Back to Templates"
          icon="i-lucide-arrow-left"
          color="neutral"
          variant="outline"
          size="sm"
          @click="closeEditor"
        />
        <UButton
          v-if="!editorOpen"
          label="New Report Template"
          icon="i-lucide-plus"
          color="primary"
          size="sm"
          data-testid="new-report-btn"
          @click="openCreateEditor"
        />
      </div>
    </div>

    <!-- List View -->
    <template v-if="!editorOpen">
      <UAlert
        v-if="listError"
        color="error"
        variant="subtle"
        icon="i-lucide-alert-circle"
        title="Unable to load reports"
        :description="listError"
      >
        <template #actions>
          <UButton label="Retry" size="xs" color="error" variant="outline" @click="loadInitial" />
        </template>
      </UAlert>

      <UCard>
        <template #header>
          <div class="flex flex-wrap items-center justify-between gap-3">
            <UInput
              v-model="searchQuery"
              icon="i-lucide-search"
              placeholder="Search report name or model..."
              class="w-full sm:w-72"
              aria-label="Search report templates"
            />
            <span class="text-xs text-muted">
              {{ filteredReports.length }} template{{ filteredReports.length === 1 ? '' : 's' }}
            </span>
          </div>
        </template>

        <div v-if="listLoading" class="py-12 text-center text-sm text-muted">
          Loading report templates...
        </div>

        <UEmpty
          v-else-if="filteredReports.length === 0"
          icon="i-lucide-file-text"
          title="No report templates yet"
          description="Create your first HTML/PDF report template to enable printing on record forms."
        >
          <template #actions>
            <UButton
              label="New Report Template"
              icon="i-lucide-plus"
              color="primary"
              @click="openCreateEditor"
            />
          </template>
        </UEmpty>

        <UTable v-else :data="filteredReports" :columns="reportColumns">
          <template #name-cell="{ row }">
            <button
              type="button"
              class="font-medium text-left hover:underline text-primary cursor-pointer"
              @click="openEditEditor(row.original)"
            >
              {{ row.original.name }}
            </button>
          </template>

          <template #model_name-cell="{ row }">
            <code class="text-xs px-1.5 py-0.5 rounded bg-elevated">{{ row.original.model_name }}</code>
          </template>

          <template #paper-cell="{ row }">
            <UBadge :label="formatPaperSummary(row.original.paper_format)" color="neutral" variant="subtle" size="sm" />
          </template>

          <template #status-cell="{ row }">
            <UBadge
              :label="row.original.active === false ? 'Inactive' : 'Active'"
              :color="row.original.active === false ? 'neutral' : 'success'"
              variant="subtle"
              size="sm"
            />
          </template>

          <template #actions-cell="{ row }">
            <div class="flex items-center justify-end gap-1">
              <UButton
                v-if="row.original.design_source"
                :label="t('reportDesign.open')"
                icon="i-lucide-layout-template"
                size="xs"
                :to="`/studio/report-design/${row.original.id}`"
                data-testid="design-report-btn"
              />
              <UButton
                label="Edit"
                icon="i-lucide-pencil"
                size="xs"
                color="neutral"
                variant="ghost"
                @click="openEditEditor(row.original)"
              />
              <UButton
                icon="i-lucide-trash-2"
                size="xs"
                color="error"
                variant="ghost"
                :aria-label="`Delete ${row.original.name}`"
                @click="deleteTarget = row.original"
              />
            </div>
          </template>
        </UTable>
      </UCard>
    </template>

    <!-- Editor View -->
    <template v-else>
      <UAlert
        v-if="saveError"
        color="error"
        variant="subtle"
        icon="i-lucide-alert-triangle"
        title="Validation error"
        :description="saveError"
      />
      <UAlert
        v-if="reports.find((report) => report.id === editingId)?.design_source"
        color="warning"
        variant="subtle"
        icon="i-lucide-layout-template"
        :title="t('reportDesign.codeUnused')"
        :description="t('reportDesign.codeUnusedNote')"
      />

      <div class="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <!-- Main Editor Column -->
        <div class="lg:col-span-2 flex flex-col gap-5">
          <UCard>
            <template #header>
              <div class="flex items-center justify-between gap-2">
                <h2 class="text-base font-semibold">
                  {{ editingId === null ? 'New Report Template' : `Edit Report #${editingId}` }}
                </h2>
                <div class="flex items-center gap-2">
                  <USwitch v-model="formActive" label="Active" />
                  <UButton
                    label="Save Template"
                    icon="i-lucide-save"
                    color="primary"
                    size="sm"
                    :loading="saving"
                    data-testid="save-report-btn"
                    @click="saveReport(false)"
                  />
                </div>
              </div>
            </template>

            <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <UFormField label="Report Name" required>
                <UInput
                  v-model="formName"
                  placeholder="e.g. Tax Invoice / ใบกำกับภาษี"
                  class="w-full"
                />
              </UFormField>

              <UFormField label="Target Model" required>
                <USelect
                  v-model="formModel"
                  :items="modelOptions"
                  value-key="value"
                  label-key="label"
                  placeholder="Select model"
                  class="w-full"
                />
              </UFormField>
            </div>

            <!-- Paper Format -->
            <div class="mt-5 pt-4 border-t border-default">
              <h3 class="text-sm font-medium mb-3">
                Paper Format &amp; Margins (mm)
              </h3>
              <div class="grid grid-cols-2 sm:grid-cols-6 gap-3 items-end">
                <UFormField label="Paper Size" class="col-span-2">
                  <USelect
                    v-model="formPaperSize"
                    :items="PAPER_SIZES"
                    value-key="value"
                    label-key="label"
                    class="w-full"
                  />
                </UFormField>

                <UFormField label="Top">
                  <UInput v-model.number="formMargins.top" type="number" min="0" max="40" class="w-full" />
                </UFormField>
                <UFormField label="Right">
                  <UInput v-model.number="formMargins.right" type="number" min="0" max="40" class="w-full" />
                </UFormField>
                <UFormField label="Bottom">
                  <UInput v-model.number="formMargins.bottom" type="number" min="0" max="40" class="w-full" />
                </UFormField>
                <UFormField label="Left">
                  <UInput v-model.number="formMargins.left" type="number" min="0" max="40" class="w-full" />
                </UFormField>
              </div>
              <div class="mt-3">
                <USwitch v-model="formLandscape" label="Landscape orientation" />
              </div>
            </div>

            <!-- Template Body -->
            <div class="mt-5 pt-4 border-t border-default flex flex-col gap-4">
              <UFormField
                label="HTML Template Body"
                description="Supports {{ field }}, {{ amount | money(currency_id) }}, {{ date | date }}, {% if %}, and {% for %}."
                required
              >
                <UTextarea
                  v-model="formBodyHtml"
                  :rows="12"
                  class="w-full font-mono text-xs"
                  placeholder="<h1>{{ name }}</h1>"
                  @focus="activeTarget = 'body'"
                />
              </UFormField>

              <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
                <UFormField
                  label="Header HTML (Optional)"
                  description="Displayed at the top of every PDF page."
                >
                  <UTextarea
                    v-model="formHeaderHtml"
                    :rows="3"
                    class="w-full font-mono text-xs"
                    placeholder="<div>{{ name }}</div>"
                    @focus="activeTarget = 'header'"
                  />
                </UFormField>

                <UFormField
                  label="Footer HTML (Optional)"
                  description="Use <span class=&quot;pageNumber&quot;></span> and <span class=&quot;totalPages&quot;></span> for page numbers."
                >
                  <UTextarea
                    v-model="formFooterHtml"
                    :rows="3"
                    class="w-full font-mono text-xs"
                    placeholder="<div>Page <span class=&quot;pageNumber&quot;></span> / <span class=&quot;totalPages&quot;></span></div>"
                    @focus="activeTarget = 'footer'"
                  />
                </UFormField>
              </div>
            </div>
          </UCard>

          <!-- Preview & Test PDF Card -->
          <UCard>
            <template #header>
              <div class="flex flex-wrap items-center justify-between gap-3">
                <h2 class="text-base font-semibold">
                  Live Preview &amp; Test PDF
                </h2>
                <div class="flex flex-wrap items-center gap-2">
                  <USelect
                    v-model="selectedSampleId"
                    :items="sampleRecordOptions"
                    value-key="value"
                    label-key="label"
                    :loading="samplesLoading"
                    placeholder="Select sample record"
                    class="w-56"
                    size="sm"
                  />
                  <UButton
                    label="Preview HTML"
                    icon="i-lucide-eye"
                    color="neutral"
                    variant="outline"
                    size="sm"
                    :loading="previewLoading"
                    :disabled="!selectedSampleId"
                    data-testid="preview-html-btn"
                    @click="handlePreviewHtml"
                  />
                  <UButton
                    label="Download Test PDF"
                    icon="i-lucide-file-down"
                    color="primary"
                    variant="subtle"
                    size="sm"
                    :loading="pdfLoading"
                    :disabled="!selectedSampleId"
                    data-testid="download-test-pdf-btn"
                    @click="handleDownloadTestPdf"
                  />
                </div>
              </div>
            </template>

            <UAlert
              v-if="previewError"
              color="error"
              variant="subtle"
              icon="i-lucide-alert-circle"
              :description="previewError"
              class="mb-3"
            />

            <div v-if="sampleRecords.length === 0 && !samplesLoading" class="py-6 text-center text-sm text-muted">
              No records exist for <code>{{ formModel }}</code> yet. Create a record first to preview this template.
            </div>

            <iframe
              v-else-if="previewHtml"
              :srcdoc="previewHtml"
              sandbox=""
              title="Rendered report HTML preview"
              class="w-full h-96 rounded border border-default bg-white"
            />

            <div v-else class="py-8 text-center text-sm text-muted">
              Select a sample record and click <strong>Preview HTML</strong> to inspect the rendered output.
            </div>
          </UCard>
        </div>

        <!-- Field & Snippet Helper Sidebar -->
        <div class="flex flex-col gap-4">
          <UCard>
            <template #header>
              <div class="flex items-center justify-between">
                <h2 class="text-sm font-semibold">
                  Snippets &amp; Model Fields
                </h2>
                <UBadge
                  :label="`Insert into: ${activeTarget}`"
                  color="primary"
                  variant="subtle"
                  size="xs"
                />
              </div>
            </template>

            <div class="flex flex-col gap-3">
              <div class="flex flex-wrap gap-1.5">
                <UButton
                  label="Page X / Y"
                  size="xs"
                  color="neutral"
                  variant="outline"
                  @click="insertSnippet('<span>Page <span class=&quot;pageNumber&quot;></span> / <span class=&quot;totalPages&quot;></span></span>')"
                />
                <UButton
                  label="{% if %}"
                  size="xs"
                  color="neutral"
                  variant="outline"
                  @click="insertSnippet('{% if true %}\n  <p>Condition met</p>\n{% endif %}')"
                />
                <UButton
                  label="Table"
                  size="xs"
                  color="neutral"
                  variant="outline"
                  @click="insertSnippet('<table><thead><tr><th>Item</th><th>Amount</th></tr></thead><tbody><tr><td></td><td></td></tr></tbody></table>')"
                />
              </div>

              <UInput
                v-model="fieldSearch"
                icon="i-lucide-search"
                placeholder="Filter model fields..."
                size="sm"
                aria-label="Filter model fields"
              />

              <div v-if="fieldsLoading" class="py-4 text-center text-xs text-muted">
                Loading fields...
              </div>

              <div v-else-if="filteredFields.length === 0" class="py-4 text-center text-xs text-muted">
                No matching fields.
              </div>

              <div v-else class="max-h-[32rem] overflow-y-auto divide-y divide-default border border-default rounded">
                <button
                  v-for="field in filteredFields"
                  :key="field.name"
                  type="button"
                  class="w-full text-left px-2.5 py-2 hover:bg-elevated flex items-center justify-between gap-2 transition-colors cursor-pointer"
                  @click="insertSnippet(snippetForField(field))"
                >
                  <div class="min-w-0">
                    <div class="text-xs font-mono truncate">
                      {{ field.name }}
                    </div>
                    <div class="text-[11px] text-muted truncate">
                      {{ field.label }}
                    </div>
                  </div>
                  <UBadge :label="field.type" color="neutral" variant="subtle" size="xs" />
                </button>
              </div>
            </div>
          </UCard>
        </div>
      </div>
    </template>

    <!-- Delete Confirmation Modal -->
    <UModal :open="deleteTarget !== null" @update:open="(v) => { if (!v) { deleteTarget = null; deleteError = null; } }">
      <template #content>
        <UCard>
          <template #header>
            <h3 class="text-base font-semibold">
              Delete Report Template
            </h3>
          </template>
          <p class="text-sm">
            Delete <strong>{{ deleteTarget?.name }}</strong>? Users will no longer be able to print this template from record forms.
          </p>
          <UAlert
            v-if="deleteError"
            color="error"
            variant="subtle"
            :description="deleteError"
            class="mt-3"
          />
          <template #footer>
            <div class="flex justify-end gap-2">
              <UButton label="Cancel" color="neutral" variant="outline" @click="deleteTarget = null" />
              <UButton label="Delete" color="error" :loading="deleteLoading" @click="confirmDelete" />
            </div>
          </template>
        </UCard>
      </template>
    </UModal>
  </div>
</template>
