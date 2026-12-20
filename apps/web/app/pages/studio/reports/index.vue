<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui';
import { ApiError } from '~/composables/useApi';
import type { FieldInfo, PaperFormatConfig, ReportRecord } from '~/composables/useReportEditor';
import {
  compileReportDesign,
  createDefaultDesign,
  createPresetDesign,
  isValidReportDesign,
  type ReportDesign,
} from '~/utils/reportDesigner';

definePageMeta({
  layout: 'app',
  middleware: ['auth', 'admin', 'company-context'],
});

useSeoMeta({
  title: 'Report Designer — Studio — Nexa ERP',
});

const api = useApi();
const toast = useToast();

const reports = ref<ReportRecord[]>([]);
const listLoading = ref(true);
const listError = ref<string | null>(null);
const searchQuery = ref('');
const supportsDesignJson = ref(true);
const convertingAll = ref(false);

const deleteTarget = ref<ReportRecord | null>(null);
const deleteLoading = ref(false);
const deleteError = ref<string | null>(null);

const legacyReports = computed(() =>
  reports.value.filter((r) => !isValidReportDesign(r.design_json)),
);

const filteredReports = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  if (!q) return reports.value;
  return reports.value.filter(
    (r) => r.name.toLowerCase().includes(q) || r.model_name.toLowerCase().includes(q),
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

    const reportsRes = await fetchReports(supportsDesignJson.value).catch((err: unknown) => {
      if (supportsDesignJson.value && err instanceof ApiError && /design_json/i.test(err.message)) {
        supportsDesignJson.value = false;
        return fetchReports(false);
      }
      throw err;
    });
    reports.value = reportsRes.records ?? [];
  } catch (err: unknown) {
    listError.value = err instanceof ApiError ? err.message : 'Unable to load report templates.';
  } finally {
    listLoading.value = false;
  }
}

await loadInitial();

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

async function confirmDelete(): Promise<void> {
  if (!deleteTarget.value) return;
  deleteLoading.value = true;
  deleteError.value = null;
  try {
    await api.post('/model/ir.actions.report/unlink', {
      ids: [deleteTarget.value.id],
    });
    const deletedName = deleteTarget.value.name;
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
  <div class="flex flex-col w-full gap-6 p-6 max-w-7xl mx-auto">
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
          label="New Report Template"
          icon="i-lucide-plus"
          color="primary"
          size="sm"
          data-testid="new-report-btn"
          to="/studio/reports/new"
        />
      </div>
    </div>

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
            to="/studio/reports/new"
          />
        </template>
      </UEmpty>

      <UTable v-else :data="filteredReports" :columns="reportColumns">
        <template #name-cell="{ row }">
          <div class="flex items-center gap-2">
            <NuxtLink
              :to="`/studio/reports/${row.original.id}`"
              class="font-medium text-left hover:underline text-primary"
            >
              {{ row.original.name }}
            </NuxtLink>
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
              :to="`/studio/reports/${row.original.id}`"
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
