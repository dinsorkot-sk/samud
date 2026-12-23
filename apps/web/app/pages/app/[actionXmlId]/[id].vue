<script setup lang="ts">
import type { FieldMeta } from '~/components/record/FieldInput.vue';
import type { One2ManyCommand } from '~/components/record/One2ManyTable.vue';
import FieldInput from '~/components/record/FieldInput.vue';
import One2ManyTable from '~/components/record/One2ManyTable.vue';
import ChatterPanel from '~/components/record/ChatterPanel.vue';

definePageMeta({
  layout: 'app',
  middleware: ['auth', 'company-context'],
});

interface ViewNode {
  tag: string;
  attrs?: Record<string, unknown>;
  children?: ViewNode[];
}

interface ActionResponse {
  xmlId: string;
  type: string;
  name: string;
  model?: string;
  domain?: unknown[];
  context?: Record<string, unknown>;
  stateField?: string;
  /** what the caller may do with this kind of record; absent when the server does not say */
  access?: { create: boolean; write: boolean; unlink: boolean };
}

interface FormSection {
  id: string;
  title?: string;
  fields: Array<{ name: string; readonly?: boolean; groups?: string[] }>;
}

interface NotebookTab {
  label: string;
  slot: string;
  sections: FormSection[];
}

const route = useRoute();
const api = useApi();
const auth = useAuthStore();
const toast = useToast();
const config = useRuntimeConfig();
const { tenant } = useTenantResolver();
const { formatDate, formatMoney } = useFormatters();
const { t, locale } = useI18n();
const { menuLabel } = useMenuLabel();
const { metaLabel, localizeFields } = useMetaLabel();
const { buttonLabel, confirmText } = useRecordButtons();
const { setArchived } = useArchive();
const { canCancelPostedInvoice, canViewPaymentDetails } = useStaffRole();

const actionXmlId = computed(() => String(route.params.actionXmlId || ''));
const rawId = computed(() => String(route.params.id || ''));
const isNew = computed(() => rawId.value === 'new');
const numericId = computed(() => {
  if (isNew.value) return null;
  const n = Number(rawId.value);
  return Number.isInteger(n) && n > 0 ? n : null;
});

const loading = ref(true);
const saving = ref(false);
const printing = ref(false);
const buttonRunning = ref<string | null>(null);
const loadError = ref<string | null>(null);
const formError = ref<string | null>(null);
const permissionDenied = ref(false);

const actionMeta = ref<ActionResponse | null>(null);
const modelName = computed(() => actionMeta.value?.model || '');
const viewArch = ref<ViewNode | null>(null);
const serverFields = ref<Record<string, FieldMeta>>({});
const fieldsMeta = computed(() => localizeFields(serverFields.value));
const formValues = ref<Record<string, unknown>>({});
const o2mCommands = ref<Record<string, One2ManyCommand[]>>({});
const buttons = ref<ButtonInfo[]>([]);
/** only the steps that are this user's to take on this record now, plus those a business rule stops (with the reason) */
const offeredButtons = computed(() => buttons.value.filter((btn) => isButtonOffered(btn, numericId.value)));
const blockedReasons = computed(() => [...new Set(offeredButtons.value
  .map((btn) => ({ btn, state: recordButtonState(btn, numericId.value) }))
  .filter(({ state }) => !state.enabled && state.message)
  .map(({ btn, state }) => `${buttonLabel(btn)}: ${localizeMessage(state.message!, locale.value)}`))]);
/** the server refuses the save anyway: show the record as a document to read, not as a form that fails on save */
const readOnly = computed(() => {
  const access = actionMeta.value?.access;
  return Boolean(access) && !(isNew.value ? access!.create : access!.write);
});
const screenName = computed(() => (actionMeta.value?.name ? menuLabel(actionMeta.value.name) : ''));
// errors shown under each field; the first one gets the focus
const fieldErrors = ref<Record<string, string>>({});
// server-computed totals of the unsaved form (declared before the immediate loadForm watcher uses them)
const previewValues = ref<Record<string, unknown>>({});
const summaryStale = ref(false);
const o2mTables = new Map<string, { validate: () => boolean }>();
function setO2mTable(name: string, el: unknown): void {
  if (el && typeof (el as { validate?: unknown }).validate === 'function') o2mTables.set(name, el as { validate: () => boolean });
  else o2mTables.delete(name);
}

// Archive: the flag field is only known for a model that opted in (fields_get marks it). It is never part of a save; the
// Archive / Unarchive button is the only way to change it from this page.
const archiveField = computed(() => archiveFieldOf(fieldsMeta.value));
const isArchived = computed(() => !isNew.value && isArchivedRow(formValues.value, archiveField.value));
const archiveConfirmOpen = ref(false);
const archiving = ref(false);
// Archiving reloads the form, so it waits for a save instead of dropping edits that were not saved
const formDirty = ref(false);
const hasUnsavedChanges = computed(
  () => formDirty.value || Object.values(o2mCommands.value).some((cmds) => cmds.length > 0),
);
const archiveButton = computed(() => archiveButtonState({
  archiving: archiving.value,
  saving: saving.value,
  loading: loading.value,
  buttonRunning: buttonRunning.value,
  unsaved: hasUnsavedChanges.value,
}));

// Workflow confirmation modal
const confirmModalOpen = ref(false);
const pendingButton = ref<ButtonInfo | null>(null);

// Accounting Manager: cancel posted invoice via credit note
const cancelPostedModalOpen = ref(false);
const cancelReason = ref('');
const cancelReasonError = ref<string | null>(null);
const cancellingPosted = ref(false);
const showCancelPostedInvoice = computed(() =>
  !isNew.value
  && !loading.value
  && !loadError.value
  && !permissionDenied.value
  && isPostedInvoiceCancellable(modelName.value, formValues.value, auth.me.value?.groups),
);

useSeoMeta({
  title: () => {
    const titlePrefix = isNew.value
      ? t('screen.newTitle', { name: screenName.value })
      : String(formValues.value.display_name || formValues.value.name || `#${numericId.value ?? ''}`);
    return `${titlePrefix} — SAMUD ERP`;
  },
});

function nodeGroups(node: ViewNode): string[] | undefined {
  const g = node.attrs?.groups;
  return Array.isArray(g) ? g.filter((x): x is string => typeof x === 'string') : undefined;
}

function isUserInGroups(groups?: string[]): boolean {
  if (!groups || groups.length === 0) return true;
  const userGroups = auth.me.value?.groups ?? [];
  return groups.some((g) => userGroups.includes(g));
}

function collectAllArchFields(node: ViewNode | null, out: string[] = []): string[] {
  if (!node) return out;
  if (node.tag === 'field' && typeof node.attrs?.name === 'string') {
    if (!out.includes(node.attrs.name)) {
      out.push(node.attrs.name);
    }
  }
  for (const child of node.children ?? []) {
    collectAllArchFields(child, out);
  }
  return out;
}

function collectSectionsFromNode(node: ViewNode, prefix: string): FormSection[] {
  const sections: FormSection[] = [];
  let looseFields: FormSection['fields'] = [];
  let idx = 0;

  const flushLoose = () => {
    if (looseFields.length > 0) {
      sections.push({ id: `${prefix}-loose-${++idx}`, fields: looseFields });
      looseFields = [];
    }
  };

  for (const child of node.children ?? []) {
    if (!isUserInGroups(nodeGroups(child))) continue;

    if (child.tag === 'field' && typeof child.attrs?.name === 'string') {
      looseFields.push({
        name: child.attrs.name,
        readonly: Boolean(child.attrs.readonly),
        groups: nodeGroups(child),
      });
    } else if (child.tag === 'group') {
      flushLoose();
      const title = typeof child.attrs?.string === 'string' ? metaLabel(child.attrs.string) : undefined;
      const groupFields: FormSection['fields'] = [];
      const nestedSections: FormSection[] = [];

      for (const grand of child.children ?? []) {
        if (!isUserInGroups(nodeGroups(grand))) continue;
        if (grand.tag === 'field' && typeof grand.attrs?.name === 'string') {
          groupFields.push({
            name: grand.attrs.name,
            readonly: Boolean(grand.attrs.readonly),
            groups: nodeGroups(grand),
          });
        } else if (grand.tag === 'group') {
          nestedSections.push(...collectSectionsFromNode(grand, `${prefix}-g-${++idx}`));
        }
      }

      if (groupFields.length > 0) {
        sections.push({ id: `${prefix}-group-${++idx}`, title, fields: groupFields });
      }
      sections.push(...nestedSections);
    } else if (child.tag === 'sheet') {
      flushLoose();
      sections.push(...collectSectionsFromNode(child, `${prefix}-sheet-${++idx}`));
    }
  }

  flushLoose();
  return sections;
}

const mainSections = computed<FormSection[]>(() => {
  if (!viewArch.value) return [];
  const rootChildren = viewArch.value.children ?? [];
  const sheet = rootChildren.find((c) => c.tag === 'sheet');
  const container: ViewNode = sheet ?? {
    tag: 'form',
    children: rootChildren.filter((c) => c.tag !== 'header' && c.tag !== 'notebook'),
  };
  const filtered: ViewNode = {
    ...container,
    children: (container.children ?? []).filter((c) => c.tag !== 'notebook' && c.tag !== 'header'),
  };
  return collectSectionsFromNode(filtered, 'main');
});

const notebookTabs = computed<NotebookTab[]>(() => {
  if (!viewArch.value) return [];
  const findNotebook = (node: ViewNode): ViewNode | undefined => {
    if (node.tag === 'notebook') return node;
    for (const child of node.children ?? []) {
      const found = findNotebook(child);
      if (found) return found;
    }
    return undefined;
  };
  const nb = findNotebook(viewArch.value);
  if (!nb) return [];
  return (nb.children ?? [])
    .filter((c) => c.tag === 'page' && isUserInGroups(nodeGroups(c)))
    .map((pageNode, i) => ({
      label: metaLabel(String(pageNode.attrs?.string || `Tab ${i + 1}`)),
      slot: `tab-${i}`,
      sections: collectSectionsFromNode(pageNode, `tab-${i}`),
    }));
});

const statusFieldName = computed(() => {
  const lifecycle = actionMeta.value?.stateField;
  if (lifecycle && fieldsMeta.value[lifecycle]?.type === 'selection') return lifecycle;
  if (fieldsMeta.value.state?.type === 'selection') return 'state';
  if (fieldsMeta.value.status?.type === 'selection') return 'status';
  return null;
});

const statusLabel = computed(() => {
  if (!statusFieldName.value) return null;
  const val = formValues.value[statusFieldName.value];
  if (val === null || val === undefined) return null;
  const sel = fieldsMeta.value[statusFieldName.value]?.selection;
  const found = sel?.find(([k]) => k === String(val));
  return found ? found[1] : String(val);
});

const hasChatter = computed(() => !isNew.value && numericId.value !== null && 'message_ids' in fieldsMeta.value);

/** Report templates (ir.actions.report) of this model; the Print button renders one of them as PDF. */
const printReports = ref<Array<{ id: number; name: string }>>([]);

async function loadPrintReports(): Promise<void> {
  if (isNew.value || !modelName.value) {
    printReports.value = [];
    return;
  }
  try {
    const res = await api.post<{ records: Array<{ id: number; name: string }> }>('/model/ir.actions.report/search_read', {
      domain: [['model_name', '=', modelName.value], ['active', '=', true]],
      fields: ['id', 'name'],
      order: 'name asc, id asc',
    });
    printReports.value = res.records ?? [];
  } catch {
    printReports.value = [];
  }
}

const printMenuItems = computed(() => [
  printReports.value.map((report) => ({
    label: metaLabel(report.name),
    icon: 'i-lucide-file-text',
    onSelect: () => void handlePrintPdf(report.id),
  })),
]);

async function loadButtons(): Promise<void> {
  if (isNew.value || numericId.value === null || !modelName.value) {
    buttons.value = [];
    return;
  }
  try {
    const res = await api.post<{ buttons: ButtonInfo[] }>(`/ui/buttons/${modelName.value}`, {
      ids: [numericId.value],
    });
    buttons.value = res.buttons ?? [];
  } catch {
    buttons.value = [];
  }
}

async function loadForm(): Promise<void> {
  if (!actionXmlId.value) return;
  previewValues.value = {};
  summaryStale.value = false;
  fieldErrors.value = {};
  if (!isNew.value && numericId.value === null) {
    loadError.value = t('screen.recordNotFound');
    loading.value = false;
    return;
  }

  loading.value = true;
  loadError.value = null;
  formError.value = null;
  permissionDenied.value = false;
  o2mCommands.value = {};
  formDirty.value = false;

  try {
    const action = await api.get<ActionResponse>(`/ui/action/${actionXmlId.value}`);
    actionMeta.value = action;
    if (!action.model) {
      loadError.value = `Action '${action.name}' does not target a model.`;
      return;
    }

    const [viewRes, fieldsRes] = await Promise.all([
      api.get<{ arch: ViewNode; fields: Record<string, FieldMeta> }>(`/ui/view/${action.model}/form`),
      api.post<{ fields: Record<string, FieldMeta> }>(`/model/${action.model}/fields_get`, {}),
    ]);

    viewArch.value = viewRes.arch;
    const merged: Record<string, FieldMeta> = { ...fieldsRes.fields, ...viewRes.fields };
    serverFields.value = merged;

    const archFieldNames = collectAllArchFields(viewRes.arch).filter((f) => Boolean(merged[f]));

    if (isNew.value) {
      const defRes = await api.post<{ values: Record<string, unknown> }>(
        `/model/${action.model}/default_get`,
        { fields: archFieldNames },
      );
      const contextDefaults = (
        action.context
        && typeof action.context.defaults === 'object'
        && action.context.defaults !== null
        && !Array.isArray(action.context.defaults)
      )
        ? (action.context.defaults as Record<string, unknown>)
        : {};
      const initial: Record<string, unknown> = {};
      for (const f of archFieldNames) {
        initial[f] = defRes.values?.[f]
          ?? contextDefaults[f]
          ?? (merged[f]?.type === 'boolean' ? false : null);
      }
      formValues.value = initial;
      buttons.value = [];
    } else if (numericId.value !== null) {
      const readFields = readFieldsWithFlag([...new Set([...archFieldNames, 'display_name', 'write_date'])].filter(
        (f) => f === 'display_name' || f === 'write_date' || Boolean(merged[f]),
      ), archiveFieldOf(merged));
      const [readRes] = await Promise.all([
        api.post<{ records: Array<Record<string, unknown>> }>(
          `/model/${action.model}/read`,
          { ids: [numericId.value], fields: readFields },
        ),
        loadButtons(),
        loadPrintReports(),
      ]);
      const rec = readRes.records[0];
      if (!rec) {
        loadError.value = t('screen.recordNotFound');
        return;
      }
      formValues.value = { ...rec };
      // totals the form view does not show as fields (e.g. VAT) still belong in the summary under the lines
      const extra = summaryFieldNames.value.map((f) => f.name).filter((f) => !(f in rec));
      if (extra.length) {
        const totals = await api.post<{ records: Array<Record<string, unknown>> }>(
          `/model/${action.model}/read`, { ids: [numericId.value], fields: extra },
        ).catch(() => null);
        previewValues.value = totals?.records[0] ?? {};
      }
    }
  } catch (err: unknown) {
    if (isPermissionDeniedError(err)) {
      permissionDenied.value = true;
      loadError.value = null;
    } else {
      loadError.value = err instanceof Error ? err.message : t('staff.formLoadErrorTitle');
    }
  } finally {
    loading.value = false;
  }
}

watch([actionXmlId, rawId], () => {
  void loadForm();
}, { immediate: true });

async function handleFieldChange(fieldName: string, nextVal: unknown): Promise<void> {
  formDirty.value = true;
  if (fieldErrors.value[fieldName]) {
    const { [fieldName]: _cleared, ...rest } = fieldErrors.value;
    fieldErrors.value = rest;
  }
  if (Object.keys(o2mCommands.value).length) schedulePreview();
  formValues.value = { ...formValues.value, [fieldName]: nextVal };
  if (!modelName.value) return;

  try {
    const res = await api.post<{ value: Record<string, unknown> }>(
      `/model/${modelName.value}/onchange`,
      { values: buildWritePayload(), field: fieldName },
    );
    if (res.value && Object.keys(res.value).length > 0) {
      formValues.value = { ...formValues.value, ...res.value };
    }
  } catch {
    // Keep user input intact if onchange fails
  }
}

function handleO2mChange(fieldName: string, commands: One2ManyCommand[]): void {
  o2mCommands.value = { ...o2mCommands.value, [fieldName]: commands };
  schedulePreview();
}

// ---- Totals under the lines: the server computes them for the unsaved form (same code as saving, nothing is stored)
const SUMMARY_FIELDS: Array<{ names: string[]; key: 'untaxed' | 'tax' | 'total' }> = [
  { names: ['x_amount_untaxed'], key: 'untaxed' },
  { names: ['x_amount_tax', 'x_amount_vat'], key: 'tax' },
  { names: ['x_amount_total'], key: 'total' },
];
const summaryFieldNames = computed(() => SUMMARY_FIELDS
  .map(({ names, key }) => ({ name: names.find((n) => ['monetary', 'float'].includes(fieldsMeta.value[n]?.type ?? '')), key }))
  .filter((f): f is { name: string; key: 'untaxed' | 'tax' | 'total' } => Boolean(f.name)));
let previewTimer: ReturnType<typeof setTimeout> | null = null;
let previewSeq = 0;

function schedulePreview(): void {
  if (!summaryFieldNames.value.length || !modelName.value) return;
  summaryStale.value = true;
  if (previewTimer) clearTimeout(previewTimer);
  previewTimer = setTimeout(() => { void runPreview(); }, 400);
}

async function runPreview(): Promise<void> {
  const seq = ++previewSeq;
  try {
    const res = await api.post<{ values: Record<string, unknown> }>(`/model/${modelName.value}/preview`, {
      ...(numericId.value !== null && !isNew.value ? { id: numericId.value } : {}),
      values: buildWritePayload(),
      fields: summaryFieldNames.value.map((f) => f.name),
    });
    if (seq !== previewSeq) return;
    previewValues.value = res.values ?? {};
    summaryStale.value = false;
  } catch {
    // incomplete line (no product yet…): keep the last totals, marked as pending
  }
}

onBeforeUnmount(() => { if (previewTimer) clearTimeout(previewTimer); });

const currencyCode = computed(() => {
  const cur = formValues.value.x_currency_id;
  return Array.isArray(cur) && typeof cur[1] === 'string' ? cur[1] : 'THB';
});
const linesSummary = computed(() => summaryFieldNames.value.map(({ name, key }) => {
  const value = name in previewValues.value ? previewValues.value[name] : formValues.value[name];
  return { name, label: t(`lines.${key}`), value: formatMoney(value as number | null, currencyCode.value), strong: key === 'total' };
}));
// totals sit under the first line table of the form
const firstO2mField = computed(() => Object.keys(fieldsMeta.value).length
  ? [...mainSections.value, ...notebookTabs.value.flatMap((tab) => tab.sections)]
    .flatMap((section) => section.fields).find((f) => fieldsMeta.value[f.name]?.type === 'one2many')?.name ?? null
  : null);

/** Required fields first (under each field, focus on the first), then required line cells. */
function validateBeforeSave(): boolean {
  const items = [...mainSections.value, ...notebookTabs.value.flatMap((tab) => tab.sections)].flatMap((section) => section.fields);
  const editable = new Set(items.filter((i) => !i.readonly && i.name !== archiveField.value).map((i) => i.name));
  const missing = missingRequired(items.map((i) => i.name), fieldsMeta.value, formValues.value, (n) => editable.has(n));
  fieldErrors.value = Object.fromEntries(missing.map((n) => [n, t('form.fieldRequired')]));
  if (missing.length) {
    formError.value = t('form.requiredMissing', { fields: missing.map((n) => fieldsMeta.value[n]?.string || n).join(', ') });
    void nextTick(() => focusField(document, `[data-field="${missing[0]}"]`));
    return false;
  }
  for (const table of o2mTables.values()) {
    if (!table.validate()) {
      formError.value = t('form.linesIncomplete');
      return false;
    }
  }
  return true;
}

function buildWritePayload(): Record<string, unknown> {
  return buildFormPayload(fieldsMeta.value, formValues.value, o2mCommands.value, archiveField.value);
}

async function handleSave(): Promise<void> {
  if (!modelName.value) return;
  formError.value = null;
  if (!validateBeforeSave()) return;
  saving.value = true;
  try {
    const values = buildWritePayload();
    if (isNew.value) {
      const res = await api.post<{ ids: number[] }>(`/model/${modelName.value}/create`, { values });
      const createdId = res.ids[0];
      toast.add({ title: t('screen.recordCreated'), color: 'success' });
      if (createdId) {
        await navigateTo(`/app/${actionXmlId.value}/${createdId}`);
      }
    } else if (numericId.value !== null) {
      await api.post(`/model/${modelName.value}/write`, {
        ids: [numericId.value],
        values,
      });
      toast.add({ title: t('screen.recordSaved'), color: 'success' });
      await loadForm();
    }
  } catch (err: unknown) {
    // Preserve all unsaved formValues & o2mCommands on 422 / validation errors
    formError.value = err instanceof Error ? err.message : t('screen.saveFailed');
    const field = err instanceof Error ? fieldFromServerError(err.message, fieldsMeta.value) : null;
    if (field) {
      fieldErrors.value = { ...fieldErrors.value, [field]: localizeMessage(formError.value, locale.value) };
      void nextTick(() => focusField(document, `[data-field="${field}"]`));
    }
  } finally {
    saving.value = false;
  }
}

function onButtonClick(btn: ButtonInfo): void {
  if (recordButtonNeedsConfirm(btn)) {
    pendingButton.value = btn;
    confirmModalOpen.value = true;
    return;
  }
  void executeButton(btn);
}

async function executeButton(btn: ButtonInfo): Promise<void> {
  if (!modelName.value || numericId.value === null) return;
  const key = recordButtonKey(btn);
  const label = buttonLabel(btn);
  buttonRunning.value = key;
  formError.value = null;
  confirmModalOpen.value = false;
  pendingButton.value = null;

  try {
    await api.post(`/model/${modelName.value}/button`, {
      ids: [numericId.value],
      ...(btn.action ? { action: btn.action } : { method: btn.method }),
    });
    toast.add({ title: t('staff.actionCompleted', { action: label }), color: 'success' });
    await loadForm();
  } catch (err: unknown) {
    formError.value = err instanceof Error ? err.message : t('screen.actionFailed');
  } finally {
    buttonRunning.value = null;
  }
}

function openCancelPostedModal(): void {
  cancelReason.value = '';
  cancelReasonError.value = null;
  cancelPostedModalOpen.value = true;
}

async function submitCancelPostedInvoice(): Promise<void> {
  if (!modelName.value || numericId.value === null) return;
  const trimmed = cancelReason.value.trim();
  if (!trimmed) {
    cancelReasonError.value = t('staff.cancelReasonRequired');
    return;
  }
  cancellingPosted.value = true;
  cancelReasonError.value = null;
  formError.value = null;
  try {
    await api.post(`/model/${modelName.value}/write`, {
      ids: [numericId.value],
      values: {
        x_cancel_reason: trimmed,
        x_cancel_requested: true,
      },
    });
    cancelPostedModalOpen.value = false;
    toast.add({ title: t('staff.cancelPostedInvoiceSuccess'), color: 'success' });
    await loadForm();
  } catch (err: unknown) {
    cancelReasonError.value = err instanceof Error ? err.message : t('screen.actionFailed');
  } finally {
    cancellingPosted.value = false;
  }
}

async function runArchive(archived: boolean): Promise<void> {
  if (!modelName.value || numericId.value === null || !archiveField.value) return;
  if (archiveButton.value.disabled) return;
  archiving.value = true;
  formError.value = null;
  archiveConfirmOpen.value = false;
  try {
    await setArchived(modelName.value, archiveField.value, [numericId.value], archived);
    toast.add({ title: t(archived ? 'archive.archivedToast' : 'archive.unarchivedToast'), color: 'success' });
    await loadForm();
  } catch (err: unknown) {
    formError.value = err instanceof Error ? err.message : t('archive.failedTitle');
  } finally {
    archiving.value = false;
  }
}

async function handlePrintPdf(reportId: number): Promise<void> {
  if (isNew.value || numericId.value === null) return;
  printing.value = true;
  formError.value = null;
  try {
    const baseURL = String(config.public.apiBase || '/api');
    const headers: Record<string, string> = {};
    if (auth.token.value) headers.Authorization = `Bearer ${auth.token.value}`;
    if (tenant.value) headers['x-samud-tenant'] = tenant.value;

    // the window action is not a report: render the chosen report template of the model
    const blob = await $fetch<Blob>(`/reports/${reportId}/pdf`, {
      baseURL,
      method: 'POST',
      headers,
      body: { recordId: numericId.value },
      responseType: 'blob',
    });

    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${modelName.value}-${numericId.value}-${reportId}.pdf`;
    link.click();
    URL.revokeObjectURL(url);
  } catch (err: unknown) {
    formError.value = t((err as { status?: number }).status === 503 ? 'reportDesign.busy' : 'screen.pdfFailed');
  } finally {
    printing.value = false;
  }
}
</script>

<template>
  <div class="flex flex-col gap-5 p-3 sm:p-6 max-w-6xl mx-auto w-full">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="flex items-center gap-3">
        <UButton
          :label="t('staff.back')"
          icon="i-lucide-arrow-left"
          color="neutral"
          variant="ghost"
          size="sm"
          :to="`/app/${actionXmlId}`"
        />
        <div>
          <div class="flex items-center gap-2">
            <h1 class="text-xl font-semibold tracking-tight" data-testid="record-title">
              {{
                isNew
                  ? t('screen.newTitle', { name: screenName })
                  : String(formValues.display_name || formValues.name || `#${numericId}`)
              }}
            </h1>
            <UBadge
              v-if="statusLabel"
              data-testid="record-status"
              :label="statusLabel"
              color="primary"
              variant="subtle"
              size="sm"
            />
            <UBadge
              v-if="isArchived"
              :label="t('archive.archivedBadge')"
              color="warning"
              variant="subtle"
              size="sm"
            />
          </div>
          <p v-if="!isNew && formValues.write_date" class="text-xs text-muted">
            {{ t('staff.lastUpdated', { date: formatDate(String(formValues.write_date), 'th-TH') }) }}
          </p>
        </div>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <template v-if="!isNew && !loading && !loadError && !permissionDenied">
          <UButton
            v-for="btn in offeredButtons"
            :key="recordButtonKey(btn)"
            :data-testid="`record-button-${recordButtonKey(btn)}`"
            :label="buttonLabel(btn)"
            size="sm"
            class="max-sm:min-h-11"
            :color="recordButtonStyle(btn).color"
            :variant="recordButtonStyle(btn).variant"
            :disabled="!recordButtonState(btn, numericId).enabled || buttonRunning !== null"
            :title="localizeMessage(recordButtonState(btn, numericId).message ?? '', locale) || undefined"
            :loading="buttonRunning === recordButtonKey(btn)"
            @click="onButtonClick(btn)"
          />

          <UButton
            v-if="showCancelPostedInvoice"
            :label="t('staff.cancelPostedInvoiceBtn')"
            icon="i-lucide-file-x-2"
            color="error"
            variant="outline"
            size="sm"
            :disabled="buttonRunning !== null || saving"
            @click="openCancelPostedModal"
          />

          <UButton
            v-if="archiveField && !readOnly"
            :label="isArchived ? t('archive.unarchive') : t('archive.archive')"
            :icon="isArchived ? 'i-lucide-archive-restore' : 'i-lucide-archive'"
            color="neutral"
            variant="outline"
            size="sm"
            :loading="archiving"
            :disabled="archiveButton.disabled"
            :title="archiveButton.hint ? t(archiveButton.hint) : undefined"
            @click="isArchived ? runArchive(false) : (archiveConfirmOpen = true)"
          />

          <UButton
            v-if="printReports.length === 1"
            data-testid="record-print"
            :label="t('staff.print')"
            :title="metaLabel(printReports[0]!.name)"
            icon="i-lucide-printer"
            color="neutral"
            variant="outline"
            size="sm"
            :loading="printing"
            @click="handlePrintPdf(printReports[0]!.id)"
          />
          <UDropdownMenu v-else-if="printReports.length > 1" :items="printMenuItems">
            <UButton
              data-testid="record-print"
              :label="t('staff.print')"
              icon="i-lucide-printer"
              trailing-icon="i-lucide-chevron-down"
              color="neutral"
              variant="outline"
              size="sm"
              :loading="printing"
            />
          </UDropdownMenu>
        </template>

        <UButton
          v-if="!loading && !loadError && !permissionDenied && !readOnly"
          :label="isNew ? t('staff.create') : t('staff.save')"
          icon="i-lucide-save"
          :color="isNew || hasUnsavedChanges ? 'primary' : 'neutral'"
          :variant="isNew || hasUnsavedChanges ? 'solid' : 'outline'"
          size="sm"
          class="max-sm:min-h-11"
          :loading="saving"
          @click="handleSave"
        />
      </div>
    </div>

    <UEmpty
      v-if="permissionDenied"
      icon="i-lucide-shield-alert"
      :title="t('staff.permissionDeniedTitle')"
      :description="t('staff.permissionDeniedDesc')"
    >
      <template #actions>
        <UButton
          :label="t('staff.backToWorkspace')"
          icon="i-lucide-arrow-left"
          color="primary"
          to="/app"
        />
      </template>
    </UEmpty>

    <UAlert
      v-else-if="loadError"
      color="error"
      variant="subtle"
      icon="i-lucide-alert-circle"
      :title="t('staff.formLoadErrorTitle')"
      :description="loadError"
    >
      <template #actions>
        <UButton
          :label="t('staff.retry')"
          color="error"
          variant="outline"
          size="xs"
          @click="loadForm"
        />
      </template>
    </UAlert>

    <UAlert
      v-if="formError"
      data-testid="record-error"
      color="error"
      variant="subtle"
      icon="i-lucide-alert-triangle"
      :title="t('staff.validationErrorTitle')"
      :description="formError"
    />

    <UAlert
      v-if="!loading && !loadError && !permissionDenied && readOnly"
      data-testid="record-readonly"
      color="neutral"
      variant="subtle"
      icon="i-lucide-eye"
      :description="isNew ? t('screen.createDenied') : t('screen.readOnly')"
    />

    <UAlert
      v-if="!loading && !loadError && !permissionDenied && blockedReasons.length > 0"
      data-testid="record-blocked"
      color="warning"
      variant="subtle"
      icon="i-lucide-circle-alert"
      :title="t('screen.blockedTitle')"
      :description="blockedReasons.join('\n')"
      :ui="{ description: 'whitespace-pre-line' }"
    />

    <UAlert
      v-if="!loading && !loadError && !permissionDenied && modelName === 'x_sale_invoice' && !canViewPaymentDetails"
      color="info"
      variant="subtle"
      icon="i-lucide-info"
      :description="t('staff.paymentStatusOnlyNotice')"
    />

    <UAlert
      v-if="isArchived && !loading && !loadError"
      color="warning"
      variant="subtle"
      icon="i-lucide-archive"
      :title="t('archive.archivedBadge')"
      :description="t('archive.archivedBanner')"
    />

    <UCard v-if="loading">
      <div class="flex items-center justify-center py-12 text-sm text-muted">
        {{ t('staff.loadingForm') }}
      </div>
    </UCard>

    <template v-else-if="!loadError && !permissionDenied">
      <UCard>
        <div class="flex flex-col gap-6">
          <div v-for="section in mainSections" :key="section.id" class="flex flex-col gap-3">
            <h2 v-if="section.title" class="text-sm font-semibold text-muted border-b border-default pb-1">
              {{ section.title }}
            </h2>

            <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
              <template v-for="item in section.fields" :key="item.name">
                <div
                  v-if="fieldsMeta[item.name]?.type === 'one2many'"
                  class="md:col-span-2"
                >
                  <One2ManyTable
                    :field-name="item.name"
                    :comodel="fieldsMeta[item.name]?.comodel || fieldsMeta[item.name]?.relation || ''"
                    :label="fieldsMeta[item.name]?.string || item.name"
                    :record-ids="Array.isArray(formValues[item.name]) ? (formValues[item.name] as number[]) : []"
                    :readonly="Boolean(readOnly || item.readonly || fieldsMeta[item.name]?.readonly)"
                    :ref="(el: unknown) => setO2mTable(item.name, el)"
                    :summary="item.name === firstO2mField ? linesSummary : []"
                    :summary-stale="summaryStale"
                    :parent-model="modelName"
                    @change="handleO2mChange"
                  />
                </div>

                <FieldInput
                  v-else-if="fieldsMeta[item.name]"
                  :field-name="item.name"
                  :field-meta="fieldsMeta[item.name]!"
                  :model-value="formValues[item.name]"
                  :disabled="readOnly || Boolean(item.readonly) || item.name === archiveField || (item.name === 'x_cancel_requested' && !canCancelPostedInvoice)"
                  :error="fieldErrors[item.name]"
                  :node-groups="item.groups"
                  @change="handleFieldChange"
                />
              </template>
            </div>
          </div>

          <UTabs
            v-if="notebookTabs.length > 0"
            :items="notebookTabs"
            class="w-full"
          >
            <template v-for="tab in notebookTabs" :key="tab.slot" #[tab.slot]>
              <div class="flex flex-col gap-4 pt-4">
                <div v-for="section in tab.sections" :key="section.id" class="flex flex-col gap-3">
                  <h3 v-if="section.title" class="text-sm font-semibold text-muted">
                    {{ section.title }}
                  </h3>
                  <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <template v-for="item in section.fields" :key="item.name">
                      <div
                        v-if="fieldsMeta[item.name]?.type === 'one2many'"
                        class="md:col-span-2"
                      >
                        <One2ManyTable
                          :field-name="item.name"
                          :comodel="fieldsMeta[item.name]?.comodel || fieldsMeta[item.name]?.relation || ''"
                          :label="fieldsMeta[item.name]?.string || item.name"
                          :record-ids="Array.isArray(formValues[item.name]) ? (formValues[item.name] as number[]) : []"
                          :readonly="Boolean(readOnly || item.readonly || fieldsMeta[item.name]?.readonly)"
                          :ref="(el: unknown) => setO2mTable(item.name, el)"
                          :summary="item.name === firstO2mField ? linesSummary : []"
                          :summary-stale="summaryStale"
                          :parent-model="modelName"
                          @change="handleO2mChange"
                        />
                      </div>

                      <FieldInput
                        v-else-if="fieldsMeta[item.name]"
                        :field-name="item.name"
                        :field-meta="fieldsMeta[item.name]!"
                        :model-value="formValues[item.name]"
                        :disabled="readOnly || Boolean(item.readonly) || item.name === archiveField"
                        :error="fieldErrors[item.name]"
                        :node-groups="item.groups"
                        @change="handleFieldChange"
                      />
                    </template>
                  </div>
                </div>
              </div>
            </template>
          </UTabs>
        </div>
      </UCard>

      <ChatterPanel
        v-if="hasChatter && numericId !== null"
        :model="modelName"
        :record-id="numericId"
      />
    </template>

    <UModal
      v-model:open="archiveConfirmOpen"
      :title="t('archive.confirmTitle')"
      :description="t('archive.confirmDescription')"
    >
      <template #footer>
        <div class="flex justify-end gap-2 w-full">
          <UButton
            :label="t('common.cancel')"
            color="neutral"
            variant="ghost"
            @click="archiveConfirmOpen = false"
          />
          <UButton
            :label="t('archive.archive')"
            color="warning"
            :loading="archiving"
            @click="runArchive(true)"
          />
        </div>
      </template>
    </UModal>

    <UModal
      v-model:open="confirmModalOpen"
      :title="t('staff.confirmActionTitle', { action: buttonLabel(pendingButton) })"
      :description="confirmText(pendingButton)"
    >
      <template #footer>
        <div class="flex justify-end gap-2 w-full">
          <UButton
            :label="t('common.cancel')"
            color="neutral"
            variant="ghost"
            @click="confirmModalOpen = false"
          />
          <UButton
            data-testid="confirm-action"
            :label="buttonLabel(pendingButton) || t('reconciliation.confirmBtn')"
            :color="pendingButton?.kind === 'danger' ? 'error' : pendingButton?.kind === 'warning' ? 'warning' : 'primary'"
            :loading="buttonRunning !== null"
            @click="pendingButton && executeButton(pendingButton)"
          />
        </div>
      </template>
    </UModal>

    <UModal
      v-model:open="cancelPostedModalOpen"
      :title="t('staff.cancelPostedInvoiceTitle')"
      :description="t('staff.cancelPostedInvoiceDesc')"
    >
      <template #body>
        <div class="flex flex-col gap-3">
          <UAlert
            v-if="cancelReasonError"
            color="error"
            variant="subtle"
            :description="cancelReasonError"
          />
          <UFormField :label="t('staff.cancelReasonLabel')" required>
            <UTextarea
              v-model="cancelReason"
              :placeholder="t('staff.cancelReasonPlaceholder')"
              :rows="3"
              class="w-full"
            />
          </UFormField>
        </div>
      </template>
      <template #footer>
        <div class="flex justify-end gap-2 w-full">
          <UButton
            :label="t('common.cancel')"
            color="neutral"
            variant="ghost"
            @click="cancelPostedModalOpen = false"
          />
          <UButton
            :label="t('staff.cancelPostedInvoiceConfirm')"
            color="error"
            :loading="cancellingPosted"
            @click="submitCancelPostedInvoice"
          />
        </div>
      </template>
    </UModal>
  </div>
</template>
