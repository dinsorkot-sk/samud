import { ApiError } from '~/composables/useApi';
import {
  compileReportDesign,
  createDefaultDesign,
  getPaperDimensionsMm,
  isValidReportDesign,
  renderSamplePreviewHtml,
  type PaperSize,
  type ReportDesign,
} from '~/utils/reportDesigner';

export type ReportEditorMode = 'design' | 'preview' | 'html';

export interface PdfMargins {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface PaperFormatConfig {
  size?: PaperSize;
  landscape?: boolean;
  marginsMm?: Partial<PdfMargins>;
  headerHtml?: string;
  footerHtml?: string;
}

export interface ReportRecord {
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

export interface StudioModelSummary {
  name: string;
  description?: string | null;
}

export interface FieldInfo {
  type: string;
  string?: string;
  comodel?: string;
  relation?: string;
}

export interface SampleRecord {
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

export const REPORT_PAPER_SIZES: Array<{ label: string; value: PaperSize }> = [
  { label: 'A4 (210 × 297 mm)', value: 'A4' },
  { label: 'A5 (148 × 210 mm)', value: 'A5' },
  { label: 'A3 (297 × 420 mm)', value: 'A3' },
  { label: 'Letter (8.5 × 11 in)', value: 'Letter' },
  { label: 'Legal (8.5 × 14 in)', value: 'Legal' },
];

export const DEFAULT_REPORT_TEMPLATE = `<h1>{{ name }}</h1>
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

export function parseReportEditorMode(raw: unknown): ReportEditorMode | null {
  if (raw === 'design' || raw === 'preview' || raw === 'html') return raw;
  return null;
}

export function useReportEditor() {
  const api = useApi();
  const auth = useAuthStore();
  const toast = useToast();
  const config = useRuntimeConfig();
  const { tenant } = useTenantResolver();

  const models = ref<StudioModelSummary[]>([]);
  const loading = ref(true);
  const loadError = ref<string | null>(null);

  const editingId = ref<number | null>(null);
  const saving = ref(false);
  const saveError = ref<string | null>(null);
  const supportsDesignJson = ref(true);

  const formName = ref('');
  const formModel = ref('');
  const formActive = ref(true);
  const formPaperSize = ref<PaperSize>('A4');
  const formLandscape = ref(false);
  const formMargins = ref<PdfMargins>({ top: 16, right: 16, bottom: 16, left: 16 });
  const formBodyHtml = ref(DEFAULT_REPORT_TEMPLATE);
  const formHeaderHtml = ref('');
  const formFooterHtml = ref('');
  const activeTarget = ref<'body' | 'header' | 'footer'>('body');
  const editorMode = ref<ReportEditorMode>('design');
  const formDesign = ref<ReportDesign>(createDefaultDesign());
  const hasVisualDesign = ref(true);

  const modelFields = ref<Array<{ name: string; label: string; type: string; comodel?: string }>>([]);
  const fieldsLoading = ref(false);
  const fieldSearch = ref('');

  const sampleRecords = ref<SampleRecord[]>([]);
  const samplesLoading = ref(false);
  const selectedSampleId = ref<number | undefined>(undefined);
  const creatingSample = ref(false);
  const previewLoading = ref(false);
  const previewHtml = ref<string | null>(null);
  const previewError = ref<string | null>(null);
  const pdfLoading = ref(false);

  const snapshot = ref('');
  const initialized = ref(false);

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

  const filteredFields = computed(() => {
    const q = fieldSearch.value.trim().toLowerCase();
    if (!q) return modelFields.value;
    return modelFields.value.filter(
      (f) => f.name.toLowerCase().includes(q) || f.label.toLowerCase().includes(q) || f.type.toLowerCase().includes(q),
    );
  });

  function currentSnapshot(): string {
    return JSON.stringify({
      name: formName.value,
      model: formModel.value,
      active: formActive.value,
      paperSize: formPaperSize.value,
      landscape: formLandscape.value,
      margins: formMargins.value,
      body: formBodyHtml.value,
      header: formHeaderHtml.value,
      footer: formFooterHtml.value,
      hasVisualDesign: hasVisualDesign.value,
      design: hasVisualDesign.value ? formDesign.value : null,
    });
  }

  function markClean(): void {
    snapshot.value = currentSnapshot();
  }

  const isDirty = computed(() => initialized.value && currentSnapshot() !== snapshot.value);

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

  async function load(idOrNew: string | number, initialMode?: ReportEditorMode | null): Promise<void> {
    loading.value = true;
    loadError.value = null;
    initialized.value = false;
    saveError.value = null;
    previewHtml.value = null;
    previewError.value = null;

    try {
      const modelsRes = await api.get<{ models: StudioModelSummary[] }>('/studio/models');
      models.value = modelsRes.models ?? [];

      if (idOrNew === 'new') {
        editingId.value = null;
        formName.value = '';
        formModel.value = models.value[0]?.name ?? '';
        formActive.value = true;
        formPaperSize.value = 'A4';
        formLandscape.value = false;
        formMargins.value = { top: 16, right: 16, bottom: 16, left: 16 };
        formBodyHtml.value = DEFAULT_REPORT_TEMPLATE;
        formHeaderHtml.value = '';
        formFooterHtml.value = '';
        hasVisualDesign.value = true;
        editorMode.value = initialMode ?? 'design';
        activeTarget.value = 'body';
        if (formModel.value) {
          await loadModelContext(formModel.value);
        }
        formDesign.value = createDefaultDesign(modelFields.value);
        syncHtmlFromDesign();
        markClean();
        initialized.value = true;
        if (editorMode.value === 'preview') {
          void handlePreviewHtml();
        }
        return;
      }

      const numericId = Number(idOrNew);
      if (!Number.isSafeInteger(numericId) || numericId <= 0) {
        loadError.value = 'Invalid report ID.';
        return;
      }

      const baseFields = ['id', 'name', 'model_name', 'body_html', 'header_html', 'footer_html', 'paper_format', 'active'];
      const fetchOne = (includeDesignJson: boolean) =>
        api.post<{ records: ReportRecord[] }>('/model/ir.actions.report/search_read', {
          domain: [['id', '=', numericId]],
          fields: includeDesignJson ? [...baseFields, 'design_json'] : baseFields,
          limit: 1,
        });

      const res = await fetchOne(supportsDesignJson.value).catch((err: unknown) => {
        if (supportsDesignJson.value && err instanceof ApiError && /design_json/i.test(err.message)) {
          supportsDesignJson.value = false;
          return fetchOne(false);
        }
        throw err;
      });

      const report = res.records?.[0];
      if (!report) {
        loadError.value = `Report template #${numericId} was not found.`;
        return;
      }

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
        editorMode.value = initialMode ?? 'design';
      } else {
        formDesign.value = createDefaultDesign();
        hasVisualDesign.value = false;
        editorMode.value = initialMode ?? 'html';
      }
      activeTarget.value = 'body';
      await loadModelContext(report.model_name);
      markClean();
      initialized.value = true;
      if (editorMode.value === 'preview') {
        void handlePreviewHtml();
      }
    } catch (err: unknown) {
      loadError.value = err instanceof ApiError ? err.message : 'Unable to load report template.';
    } finally {
      loading.value = false;
    }
  }

  watch(formModel, (next, prev) => {
    if (initialized.value && next && next !== prev) {
      previewHtml.value = null;
      previewError.value = null;
      void loadModelContext(next);
    }
  });

  function convertLegacyToVisual(): void {
    formDesign.value = createDefaultDesign(modelFields.value);
    hasVisualDesign.value = true;
    syncHtmlFromDesign();
    editorMode.value = 'design';
  }

  function switchEditorMode(mode: ReportEditorMode): void {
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

  async function save(silent = false): Promise<{ id: number | null; created: boolean }> {
    saveError.value = null;
    if (!formName.value.trim()) {
      saveError.value = 'Report name is required.';
      return { id: null, created: false };
    }
    if (!formModel.value) {
      saveError.value = 'Target model is required.';
      return { id: null, created: false };
    }
    if (!formBodyHtml.value.trim()) {
      saveError.value = 'HTML template body is required.';
      return { id: null, created: false };
    }

    saving.value = true;
    try {
      const values = buildSaveValues();
      if (editingId.value === null) {
        const res = await api.post<{ ids: number[] }>('/model/ir.actions.report/create', { values });
        const createdId = res.ids[0] ?? null;
        editingId.value = createdId;
        markClean();
        if (!silent) {
          toast.add({ title: 'Report template created', color: 'success' });
        }
        return { id: createdId, created: true };
      } else {
        await api.post('/model/ir.actions.report/write', {
          ids: [editingId.value],
          values,
        });
        markClean();
        if (!silent) {
          toast.add({ title: 'Report template saved', color: 'success' });
        }
        return { id: editingId.value, created: false };
      }
    } catch (err: unknown) {
      saveError.value = err instanceof ApiError ? err.message : 'Unable to save report template.';
      return { id: null, created: false };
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
    const { id: reportId } = await save(true);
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
      const fieldsRes = await api.post<{
        fields: Record<string, FieldInfo & { required?: boolean; selection?: Array<[string, string]> | string[]; readonly?: boolean }>;
      }>(`/model/${encodeURIComponent(formModel.value)}/fields_get`, {});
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
    const { id: reportId } = await save(true);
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

  return {
    models,
    loading,
    loadError,
    editingId,
    saving,
    saveError,
    supportsDesignJson,
    formName,
    formModel,
    formActive,
    formPaperSize,
    formLandscape,
    formMargins,
    formBodyHtml,
    formHeaderHtml,
    formFooterHtml,
    activeTarget,
    editorMode,
    formDesign,
    hasVisualDesign,
    modelFields,
    fieldsLoading,
    fieldSearch,
    sampleRecords,
    samplesLoading,
    selectedSampleId,
    creatingSample,
    previewLoading,
    previewHtml,
    previewError,
    pdfLoading,
    modelOptions,
    sampleRecordOptions,
    filteredFields,
    isDirty,
    load,
    save,
    syncHtmlFromDesign,
    convertLegacyToVisual,
    switchEditorMode,
    insertSnippet,
    snippetForField,
    handlePreviewHtml,
    createSampleRecord,
    handleDownloadTestPdf,
  };
}
