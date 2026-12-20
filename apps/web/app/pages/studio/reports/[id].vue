<script setup lang="ts">
import {
  REPORT_PAPER_SIZES,
  parseReportEditorMode,
  useReportEditor,
  type ReportEditorMode,
} from '~/composables/useReportEditor';

definePageMeta({
  layout: 'app',
  middleware: ['auth', 'admin', 'company-context'],
});

const route = useRoute();
const router = useRouter();

const editor = useReportEditor();
const {
  loading,
  loadError,
  editingId,
  saving,
  saveError,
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
  convertLegacyToVisual,
  insertSnippet,
  snippetForField,
  handlePreviewHtml,
  createSampleRecord,
  handleDownloadTestPdf,
} = editor;

useSeoMeta({
  title: () => (formName.value ? `${formName.value} — Report Designer — Nexa ERP` : 'Report Designer — Studio — Nexa ERP'),
});

const allowLeave = ref(false);

async function loadFromRoute(): Promise<void> {
  const idParam = String(route.params.id ?? 'new');
  const queryMode = parseReportEditorMode(route.query.mode);
  await editor.load(idParam, queryMode);
}

await loadFromRoute();

function onSwitchMode(mode: ReportEditorMode): void {
  editor.switchEditorMode(mode);
  void router.replace({ query: { ...route.query, mode } });
}

async function onSave(silent = false): Promise<void> {
  const { id, created } = await editor.save(silent);
  if (created && id) {
    allowLeave.value = true;
    await navigateTo(
      { path: `/studio/reports/${id}`, query: { ...route.query, mode: editorMode.value } },
      { replace: true },
    );
    allowLeave.value = false;
  }
}

onBeforeRouteLeave(() => {
  if (allowLeave.value || !isDirty.value) return true;
  return window.confirm('You have unsaved changes. Leave this page without saving?');
});
</script>

<template>
  <div
    class="flex flex-col w-full"
    :class="editorMode === 'design' ? 'gap-2 p-2 max-w-none' : 'gap-6 p-6 max-w-7xl mx-auto'"
  >
    <UAlert
      v-if="loadError"
      color="error"
      variant="subtle"
      icon="i-lucide-alert-circle"
      title="Unable to load report"
      :description="loadError"
    >
      <template #actions>
        <UButton label="Back to Templates" to="/studio/reports" size="xs" color="neutral" variant="outline" />
        <UButton label="Retry" size="xs" color="error" variant="outline" @click="loadFromRoute" />
      </template>
    </UAlert>

    <div v-else-if="loading" class="py-16 text-center text-sm text-muted">
      Loading report editor...
    </div>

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
            to="/studio/reports"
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
            @click="onSwitchMode('design')"
          >
            Design
          </button>
          <button
            type="button"
            class="px-3 py-1 text-xs font-medium transition-colors"
            :class="editorMode === 'preview' ? 'bg-primary text-white' : 'hover:bg-elevated'"
            @click="onSwitchMode('preview')"
          >
            Preview
          </button>
          <button
            type="button"
            class="px-3 py-1 text-xs font-medium transition-colors"
            :class="editorMode === 'html' ? 'bg-primary text-white' : 'hover:bg-elevated'"
            @click="onSwitchMode('html')"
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
            @click="onSave(false)"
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
          <UButton label="Open HTML Editor" variant="outline" color="neutral" size="sm" @click="onSwitchMode('html')" />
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
        @save="onSave(false)"
        @preview="onSwitchMode('preview')"
        @test-pdf="handleDownloadTestPdf"
        @switch-mode="onSwitchMode"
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
                    @click="onSave(false)"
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

            <div class="mt-5 pt-4 border-t border-default">
              <h3 class="text-sm font-medium mb-3">
                Paper Format &amp; Margins (mm)
              </h3>
              <div class="grid grid-cols-2 sm:grid-cols-6 gap-3 items-end">
                <UFormField label="Paper Size" class="col-span-2">
                  <USelect
                    v-model="formPaperSize"
                    :items="REPORT_PAPER_SIZES"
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
  </div>
</template>
