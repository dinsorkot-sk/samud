<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui';
import { ApiError } from '~/composables/useApi';
import {
  compileReportDesign,
  createDefaultDesign,
  createPresetDesign,
  getPaperDimensionsMm,
  isValidReportDesign,
  renderSamplePreviewHtml,
  type ReportDesign,
} from '~/utils/reportDesigner';

definePageMeta({
  layout: 'app',
  middleware: ['auth', 'admin', 'company-context'],
});

useSeoMeta({
  title: 'Report Designer — Studio — Nexa ERP',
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
  design_json?: ReportDesign | null;
  active?: boolean;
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
const editorMode = ref<'design' | 'preview' | 'html'>('design');
const formDesign = ref<ReportDesign>(createDefaultDesign());
const hasVisualDesign = ref(true);
const supportsDesignJson = ref(true);
const convertingAll = ref(false);

const legacyReports = computed(() =>
  reports.value.filter((r) => !isValidReportDesign(r.design_json)),
);

async function convertAllLegacyToVisual(): Promise<void> {
  if (!legacyReports.value.length) return;
  if (!supportsDesignJson.value) {
    toast.add({
      title: 'API restart required',
      description: 'Restart apps/api once to enable the design_json field before converting.',
      color: 'warning',
    });
    return;
  }

  convertingAll.value = true;
  let converted = 0;
  try {
    for (const report of legacyReports.value) {
      const fieldsRes = await api.post<{ fields: Record<string, FieldInfo> }>(
        `/model/${encodeURIComponent(report.model_name)}/fields_get`,
        {},
      ).catch(() => ({ fields: {} as Record<string, FieldInfo> }));

      const fields = Object.entries(fieldsRes.fields ?? {}).map(([name, info]) => ({
        name,
        label: info.string || name,
        type: info.type,
        comodel: info.comodel || info.relation,
      }));

      const key = `${report.name} ${report.model_name}`.toLowerCase();
      let design: ReportDesign;
      if (/invoice|tax|credit|debit|ใบกำกับ|ใบแจ้งหนี้|ใบลดหนี้|ใบเพิ่มหนี้/.test(key)) {
        design = createPresetDesign('tax_invoice_th', fields);
      } else if (/quotation|sale|ใบเสนอราคา/.test(key)) {
        design = createPresetDesign('quotation_th', fields);
      } else if (/receipt|pos|ใบเสร็จ/.test(key)) {
        design = createPresetDesign('receipt_th', fields);
      } else {
        design = createDefaultDesign(fields);
      }

      const compiled = compileReportDesign(design);
      await api.post('/model/ir.actions.report/write', {
        ids: [report.id],
        values: {
          design_json: design,
          body_html: compiled.bodyHtml,
          header_html: compiled.headerHtml.trim() || false,
          footer_html: compiled.footerHtml.trim() || false,
        },
      });
      converted += 1;
    }

    await loadInitial();
    toast.add({
      title: `Converted ${converted} report${converted === 1 ? '' : 's'} to Visual Designer`,
      color: 'success',
    });
  } catch (err: unknown) {
    toast.add({
      title: 'Conversion failed',
      description: err instanceof ApiError ? err.message : 'Unable to convert all reports.',
      color: 'error',
    });
  } finally {
    convertingAll.value = false;
  }
}

// Field snippet helper state
const modelFields = ref<Array<{ name: string; label: string; type: string; comodel?: string }>>([]);
const fieldsLoading = ref(false);
const fieldSearch = ref('');

// Preview & Test PDF state
const sampleRecords = ref<SampleRecord[]>([]);
const samplesLoading = ref(false);
const selectedSampleId = ref<number | undefined>(undefined);
const creatingSample = ref(false);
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
    const baseFields = ['id', 'name', 'model_name', 'body_html', 'header_html', 'footer_html', 'paper_format', 'active'];
    const fetchReports = (includeDesignJson: boolean) =>
      api.post<{ records: ReportRecord[] }>('/model/ir.actions.report/search_read', {
        domain: [],
        fields: includeDesignJson ? [...baseFields, 'design_json'] : baseFields,
        order: 'name asc, id asc',
      });

    const [modelsRes, reportsRes] = await Promise.all([
      api.get<{ models: StudioModelSummary[] }>('/studio/models'),
      fetchReports(supportsDesignJson.value).catch((err: unknown) => {
        if (supportsDesignJson.value && err instanceof ApiError && /design_json/i.test(err.message)) {
          supportsDesignJson.value = false;
          return fetchReports(false);
        }
        throw err;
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

async function openCreateEditor(): Promise<void> {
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
  hasVisualDesign.value = true;
  editorMode.value = 'design';
  activeTarget.value = 'body';
  saveError.value = null;
  previewHtml.value = null;
  previewError.value = null;
  editorOpen.value = true;
  if (formModel.value) {
    await loadModelContext(formModel.value);
  }
  formDesign.value = createDefaultDesign(modelFields.value);
  syncHtmlFromDesign();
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
  if (isValidReportDesign(report.design_json)) {
    formDesign.value = report.design_json;
    hasVisualDesign.value = true;
    editorMode.value = 'design';
  } else {
    formDesign.value = createDefaultDesign();
    hasVisualDesign.value = false;
    editorMode.value = 'html';
  }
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

function syncHtmlFromDesign(): void {
  const dims = getPaperDimensionsMm(formPaperSize.value, formLandscape.value);
  const pageMinHeightMm = Math.max(100, dims.heightMm - formMargins.value.top - formMargins.value.bottom - 10);
  const compiled = compileReportDesign(formDesign.value, pageMinHeightMm);
  formBodyHtml.value = compiled.bodyHtml;
  formHeaderHtml.value = compiled.headerHtml;
  formFooterHtml.value = compiled.footerHtml;
}

function convertLegacyToVisual(): void {
  formDesign.value = createDefaultDesign(modelFields.value);
  hasVisualDesign.value = true;
  syncHtmlFromDesign();
  editorMode.value = 'design';
}

function switchEditorMode(mode: 'design' | 'preview' | 'html'): void {
  if (editorMode.value === 'design' && hasVisualDesign.value) {
    syncHtmlFromDesign();
  }
  editorMode.value = mode;
  if (mode === 'preview') {
    void handlePreviewHtml();
  }
}

function buildSaveValues(): Record<string, unknown> {
  if (hasVisualDesign.value && editorMode.value === 'design') {
    syncHtmlFromDesign();
  }
  return {
    name: formName.value.trim(),
    model_name: formModel.value,
    body_html: formBodyHtml.value,
    header_html: formHeaderHtml.value.trim() || false,
    footer_html: formFooterHtml.value.trim() || false,
    ...(supportsDesignJson.value ? { design_json: hasVisualDesign.value ? formDesign.value : false } : {}),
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

function buildPreviewDocument(bodyHtml: string, mockSample = false): string {
  const reportFont = (formDesign.value?.fontFamily || 'Sarabun').replace(/[^a-zA-Z0-9\s-]/g, '');
  const headerRaw = mockSample ? renderSamplePreviewHtml(formHeaderHtml.value) : formHeaderHtml.value;
  const footerRaw = mockSample ? renderSamplePreviewHtml(formFooterHtml.value) : formFooterHtml.value;
  const headerBlock = headerRaw.trim()
    ? `<header style="font-size:11px;color:#475569;border-bottom:1px solid #e2e8f0;padding-bottom:6px;margin-bottom:12px;">${headerRaw}</header>`
    : '';
  const footerBlock = footerRaw.trim()
    ? `<footer style="font-size:11px;color:#475569;border-top:1px solid #e2e8f0;padding-top:6px;margin-top:16px;">${footerRaw}</footer>`
    : '';
  return `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Kanit:ital,wght@0,400;0,700;1,400&family=Noto+Sans+Thai:wght@400;700&family=Prompt:ital,wght@0,400;0,700;1,400&family=Sarabun:ital,wght@0,400;0,700;1,400&display=swap"><style>
    body{font-family:'${reportFont}','Sarabun',Arial,sans-serif;line-height:1.5;margin:16px;color:#0f172a;background:#fff}
    table{border-collapse:collapse;width:100%;margin:8px 0}
    th,td{border:1px solid #cbd5e1;padding:6px 8px;text-align:left;vertical-align:top}
    th{background:#f8fafc}
  </style></head><body>${headerBlock}${bodyHtml}${footerBlock}</body></html>`;
}

function resolveSampleId(): number | undefined {
  const raw = selectedSampleId.value as unknown;
  const val = typeof raw === 'object' && raw !== null ? (raw as { value?: unknown }).value : raw;
  const num = Number(val);
  return Number.isSafeInteger(num) && num > 0 ? num : undefined;
}

async function handlePreviewHtml(): Promise<void> {
  previewError.value = null;
  const recId = resolveSampleId();
  if (!recId) {
    previewHtml.value = buildPreviewDocument(renderSamplePreviewHtml(formBodyHtml.value), true);
    return;
  }
  const reportId = await saveReport(true);
  if (!reportId) return;

  previewLoading.value = true;
  try {
    const res = await api.post<{ result: RenderedHtmlItem[] }>('/model/ir.actions.report/call/render_html', {
      ids: [reportId],
      args: [[recId]],
    });
    const rendered = res.result?.[0];
    if (!rendered) {
      previewError.value = 'No preview output returned.';
      return;
    }
    previewHtml.value = buildPreviewDocument(rendered.content);
  } catch (err: unknown) {
    previewError.value = err instanceof ApiError ? err.message : 'Unable to render HTML preview.';
  } finally {
    previewLoading.value = false;
  }
}

async function createSampleRecord(): Promise<void> {
  if (!formModel.value) {
    toast.add({ title: 'Select a target model first', color: 'warning' });
    return;
  }
  creatingSample.value = true;
  try {
    const fieldsRes = await api.post<{ fields: Record<string, FieldInfo & { required?: boolean; selection?: Array<[string, string]> | string[]; readonly?: boolean }> }>(
      `/model/${encodeURIComponent(formModel.value)}/fields_get`,
      {},
    );
    const defs = fieldsRes.fields ?? {};
    const values: Record<string, unknown> = {};
    const suffix = Date.now().toString().slice(-4);

    if (defs.name && !defs.name.readonly) values.name = `SAMPLE-${suffix}`;

    for (const [name, info] of Object.entries(defs)) {
      if (!info.required || info.readonly || name in values || name === 'id') continue;
      if (info.type === 'char' || info.type === 'text') {
        values[name] = `SAMPLE-${suffix}`;
      } else if (info.type === 'integer' || info.type === 'float' || info.type === 'monetary') {
        values[name] = 1000;
      } else if (info.type === 'boolean') {
        values[name] = true;
      } else if (info.type === 'date') {
        values[name] = new Date().toISOString().slice(0, 10);
      } else if (info.type === 'datetime') {
        values[name] = new Date().toISOString();
      } else if (info.type === 'selection' && Array.isArray(info.selection) && info.selection.length > 0) {
        const first = info.selection[0];
        values[name] = Array.isArray(first) ? first[0] : first;
      } else if (info.type === 'many2one') {
        const target = info.comodel || info.relation;
        if (target) {
          const found = await api.post<{ records: Array<{ id: number }> }>(
            `/model/${encodeURIComponent(target)}/search_read`,
            { domain: [], fields: ['id'], limit: 1 },
          ).catch(() => ({ records: [] }));
          if (found.records?.[0]?.id) values[name] = found.records[0].id;
        }
      }
    }

    let res: { ids: number[] } | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        res = await api.post<{ ids: number[] }>(`/model/${encodeURIComponent(formModel.value)}/create`, { values });
        break;
      } catch (err: unknown) {
        const msg = err instanceof ApiError ? err.message : '';
        const m = /field '([a-zA-Z0-9_]+)' is maintained by the engine/.exec(msg);
        if (m && m[1] && m[1] in values && attempt < 2) {
          delete values[m[1]];
          continue;
        }
        throw err;
      }
    }
    const createdId = res?.ids?.[0];
    await loadModelContext(formModel.value);
    if (createdId) {
      selectedSampleId.value = createdId;
      toast.add({ title: `Sample record #${createdId} created`, color: 'success' });
      if (editorMode.value === 'preview') {
        await handlePreviewHtml();
      }
    }
  } catch (err: unknown) {
    toast.add({
      title: 'Could not create sample record',
      description: err instanceof ApiError ? err.message : 'Check required fields or permissions on this model.',
      color: 'error',
    });
  } finally {
    creatingSample.value = false;
  }
}

async function handleDownloadTestPdf(): Promise<void> {
  previewError.value = null;
  const recId = resolveSampleId();
  if (!recId) {
    const msg = 'Select a sample record in the toolbar to generate a test PDF.';
    previewError.value = msg;
    toast.add({ title: 'Sample record required', description: msg, color: 'warning' });
    return;
  }
  const reportId = await saveReport(true);
  if (!reportId) return;

  pdfLoading.value = true;
  try {
    const baseURL = String(config.public.apiBase || '/api');
    const headers: Record<string, string> = {};
    if (auth.token.value) headers.Authorization = `Bearer ${auth.token.value}`;
    if (tenant.value) headers['x-nexa-tenant'] = tenant.value;

    const blob = await $fetch<Blob>(`/reports/${reportId}/pdf`, {
      baseURL,
      method: 'POST',
      headers,
      body: { recordId: recId },
      responseType: 'blob',
    });

    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `test-report-${reportId}-${recId}.pdf`;
    link.click();
    URL.revokeObjectURL(url);
    toast.add({ title: 'Test PDF downloaded', color: 'success' });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Unable to generate test PDF.';
    previewError.value = msg;
    toast.add({ title: 'Test PDF failed', description: msg, color: 'error' });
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
  <div
    class="flex flex-col w-full"
    :class="editorOpen && editorMode === 'design' ? 'gap-2 p-2 max-w-none' : 'gap-6 p-6 max-w-7xl mx-auto'"
  >
    <!-- Header (hidden inside editor since unified top bar is shown) -->
    <div v-if="!editorOpen" class="flex flex-wrap items-center justify-between gap-3">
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
            <div class="flex items-center gap-3">
              <UButton
                v-if="legacyReports.length > 0"
                :label="`Convert All to Visual (${legacyReports.length})`"
                icon="i-lucide-sparkles"
                color="primary"
                variant="soft"
                size="xs"
                :loading="convertingAll"
                @click="convertAllLegacyToVisual"
              />
              <span class="text-xs text-muted">
                {{ filteredReports.length }} template{{ filteredReports.length === 1 ? '' : 's' }}
              </span>
            </div>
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
            <div class="flex items-center gap-2">
              <button
                type="button"
                class="font-medium text-left hover:underline text-primary cursor-pointer"
                @click="openEditEditor(row.original)"
              >
                {{ row.original.name }}
              </button>
              <UBadge
                :label="isValidReportDesign(row.original.design_json) ? 'Visual' : 'HTML'"
                :color="isValidReportDesign(row.original.design_json) ? 'primary' : 'neutral'"
                variant="subtle"
                size="xs"
              />
            </div>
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

      <!-- Unified Single Top Bar -->
      <div class="flex flex-wrap items-center justify-between gap-2 px-1">
        <div class="flex items-center gap-2 min-w-0">
          <UButton
            label="Back"
            icon="i-lucide-arrow-left"
            color="neutral"
            variant="ghost"
            size="xs"
            @click="closeEditor"
          />
          <UInput
            v-model="formName"
            placeholder="Report name (e.g. Tax Invoice)"
            size="xs"
            class="w-56"
          />
          <USelect
            v-model="formModel"
            :items="modelOptions"
            value-key="value"
            label-key="label"
            placeholder="Select model"
            size="xs"
            class="w-48"
          />
        </div>

        <div class="inline-flex rounded-md border border-default overflow-hidden">
          <button
            type="button"
            class="px-3 py-1 text-xs font-medium transition-colors"
            :class="editorMode === 'design' ? 'bg-primary text-white' : 'hover:bg-elevated'"
            @click="switchEditorMode('design')"
          >
            Design
          </button>
          <button
            type="button"
            class="px-3 py-1 text-xs font-medium transition-colors"
            :class="editorMode === 'preview' ? 'bg-primary text-white' : 'hover:bg-elevated'"
            @click="switchEditorMode('preview')"
          >
            Preview
          </button>
          <button
            type="button"
            class="px-3 py-1 text-xs font-medium transition-colors"
            :class="editorMode === 'html' ? 'bg-primary text-white' : 'hover:bg-elevated'"
            @click="switchEditorMode('html')"
          >
            HTML
          </button>
        </div>

        <div class="flex items-center gap-2">
          <USwitch v-model="formActive" label="Active" size="xs" />
          <UButton
            label="Test PDF"
            icon="i-lucide-file-down"
            color="neutral"
            variant="outline"
            size="xs"
            :loading="pdfLoading"
            @click="handleDownloadTestPdf"
          />
          <UButton
            label="Save"
            icon="i-lucide-save"
            color="primary"
            size="xs"
            :loading="saving"
            @click="saveReport(false)"
          />
        </div>
      </div>

      <div
        v-if="editorMode === 'design' && !hasVisualDesign"
        class="flex flex-col items-center justify-center gap-3 p-12 rounded-lg border border-default bg-default text-center"
      >
        <UIcon name="i-lucide-layout-template" class="w-10 h-10 text-muted" />
        <h3 class="text-base font-semibold">This is a legacy HTML report</h3>
        <p class="text-sm text-muted max-w-md">
          Your existing HTML template is preserved untouched. You can keep editing it in <strong>HTML</strong> mode,
          or convert it to start using the drag-and-drop Visual Designer (bound to this model's real fields).
        </p>
        <div class="flex items-center gap-2">
          <UButton label="Open HTML Editor" variant="outline" color="neutral" size="sm" @click="switchEditorMode('html')" />
          <UButton label="Convert to Visual Designer" color="primary" size="sm" @click="convertLegacyToVisual" />
        </div>
      </div>

      <StudioReportBandedDesigner
        v-else-if="editorMode === 'design'"
        v-model="formDesign"
        :paper-size="formPaperSize"
        :landscape="formLandscape"
        :margins="formMargins"
        :model-fields="modelFields"
        :sample-records="sampleRecords"
        :selected-sample-id="selectedSampleId"
        :saving="saving"
        :creating-sample="creatingSample"
        :preview-loading="previewLoading"
        :pdf-loading="pdfLoading"
        @update:paper-size="formPaperSize = $event"
        @update:landscape="formLandscape = $event"
        @update:margins="formMargins = $event"
        @update:selected-sample-id="selectedSampleId = $event"
        @create-sample="createSampleRecord"
        @save="saveReport(false)"
        @preview="switchEditorMode('preview')"
        @test-pdf="handleDownloadTestPdf"
        @switch-mode="switchEditorMode"
      />

      <!-- Dedicated Live Preview Mode -->
      <div v-else-if="editorMode === 'preview'" class="flex flex-col gap-4">
        <div class="flex flex-wrap items-center justify-between gap-3 p-3 rounded-lg border border-default bg-default">
          <div class="flex items-center gap-2">
            <USelect
              v-model="selectedSampleId"
              :items="sampleRecordOptions"
              value-key="value"
              label-key="label"
              placeholder="Select sample record..."
              size="sm"
              class="w-64"
            />
            <UButton
              label="New Sample"
              icon="i-lucide-plus"
              color="neutral"
              variant="outline"
              size="sm"
              :loading="creatingSample"
              @click="createSampleRecord"
            />
            <UButton
              label="Refresh Preview"
              icon="i-lucide-refresh-cw"
              color="primary"
              size="sm"
              :loading="previewLoading"
              @click="handlePreviewHtml"
            />
          </div>
          <UButton
            label="Test PDF"
            icon="i-lucide-file-down"
            color="neutral"
            variant="outline"
            size="sm"
            :loading="pdfLoading"
            @click="handleDownloadTestPdf"
          />
        </div>

        <UAlert
          v-if="!selectedSampleId && !previewError"
          color="neutral"
          variant="subtle"
          icon="i-lucide-info"
          title="Layout preview (no sample record selected)"
          description="Showing the compiled template layout. Select a sample record above to populate real data."
        />

        <UAlert
          v-if="previewError"
          color="error"
          variant="subtle"
          icon="i-lucide-alert-circle"
          title="Preview error"
          :description="previewError"
        />

        <div class="flex justify-center p-6 rounded-lg border border-default bg-gray-100 dark:bg-gray-950 min-h-[640px]">
          <div v-if="previewLoading" class="self-center text-sm text-muted">
            Rendering live preview...
          </div>
          <iframe
            v-else-if="previewHtml"
            :srcdoc="previewHtml"
            sandbox=""
            title="Report live preview"
            class="w-full max-w-[210mm] min-h-[297mm] bg-white shadow-md rounded border border-gray-300"
          />
          <div v-else class="self-center text-sm text-muted text-center space-y-2">
            <p>Select a sample record above and click <strong>Refresh Preview</strong> to render real data.</p>
          </div>
        </div>
      </div>

      <!-- HTML Code Editor Mode -->
      <div v-else class="grid grid-cols-1 lg:grid-cols-3 gap-6">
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
