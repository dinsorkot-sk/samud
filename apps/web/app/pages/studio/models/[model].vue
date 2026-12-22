<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui';
import { z } from 'zod';
import { ApiError } from '~/composables/useApi';

definePageMeta({
  layout: 'app',
  middleware: ['auth', 'admin', 'company-context'],
});

const route = useRoute();
const modelName = computed(() => decodeURIComponent(String(route.params.model ?? '')));

useSeoMeta({
  title: () => `${modelName.value} — Studio Model Designer — SAMUD ERP`,
});

interface StudioFieldItem {
  name: string;
  type: string;
  string?: string;
  comodel?: string;
  required?: boolean;
  readonly?: boolean;
  unique?: boolean;
  index?: boolean;
  tracking?: boolean;
  companyDependent?: boolean;
  currencyField?: string;
  computeExpr?: string;
  defaultExpr?: string;
  ondelete?: string;
  writeGroups?: string[];
}

interface StudioModelItem {
  name: string;
  description?: string | null;
  recName?: string | null;
  fields: StudioFieldItem[];
}

interface StudioModelsResponse {
  models: StudioModelItem[];
}

interface StudioMixinsResponse {
  available: Array<{ name: string; description: string }>;
  attached: Array<{ model: string; mixin: string }>;
}

interface RevisionSummary {
  id: number;
  status: 'draft' | 'published' | 'discarded' | string;
  baseRevisionId: number | null;
  authorId: number | null;
  summary: string | null;
  createdAt: string;
  publishedAt: string | null;
}

interface RevisionsResponse {
  activeRevisionId: number | null;
  revisions: RevisionSummary[];
}

const FIELD_TYPES = [
  'char',
  'text',
  'integer',
  'float',
  'monetary',
  'boolean',
  'date',
  'datetime',
  'selection',
  'json',
  'many2one',
  'one2many',
  'many2many',
  'reference',
] as const;

const ONDELETE_OPTIONS = [
  { label: 'Set Null', value: 'set null' },
  { label: 'Cascade', value: 'cascade' },
  { label: 'Restrict', value: 'restrict' },
];

const api = useApi();
const toast = useToast();
const { formatDate } = useFormatters();

const { data, pending, error, refresh } = await useAsyncData(
  () => `studio-model-${modelName.value}`,
  async () => {
    const [modelsRes, mixinsRes, revisionsRes] = await Promise.all([
      api.get<StudioModelsResponse>('/studio/models'),
      api.get<StudioMixinsResponse>('/studio/mixins'),
      api.get<RevisionsResponse>('/studio/revisions'),
    ]);
    return {
      models: modelsRes.models ?? [],
      availableMixins: mixinsRes.available ?? [],
      attachedMixins: mixinsRes.attached ?? [],
      activeRevisionId: revisionsRes.activeRevisionId ?? null,
      revisions: revisionsRes.revisions ?? [],
    };
  },
  { watch: [modelName] },
);

const currentModel = computed(() =>
  (data.value?.models ?? []).find((m) => m.name === modelName.value) ?? null,
);

const fields = computed(() => currentModel.value?.fields ?? []);

const attachedMixins = computed(() =>
  (data.value?.attachedMixins ?? [])
    .filter((item) => item.model === modelName.value)
    .map((item) => item.mixin),
);

const availableMixinsToAttach = computed(() => {
  const attachedSet = new Set(attachedMixins.value);
  return (data.value?.availableMixins ?? [])
    .filter((m) => !attachedSet.has(m.name))
    .map((m) => ({
      label: m.description && m.description !== m.name ? `${m.name} (${m.description})` : m.name,
      value: m.name,
    }));
});

const modelOptions = computed(() =>
  (data.value?.models ?? []).map((m) => ({
    label: m.description ? `${m.name} (${m.description})` : m.name,
    value: m.name,
  })),
);

// rec_name selector
const selectedRecName = ref<string>('__default__');
const recNameSaving = ref(false);
const recNameError = ref<string | null>(null);

watch(
  () => currentModel.value?.recName,
  (val) => {
    selectedRecName.value = val ?? '__default__';
  },
  { immediate: true },
);

const recNameOptions = computed(() => {
  const textFields = fields.value
    .filter((f) => f.name.startsWith('x_') && (f.type === 'char' || f.type === 'text') && !f.computeExpr)
    .map((f) => ({
      label: f.string ? `${f.name} (${f.string})` : f.name,
      value: f.name,
    }));
  return [{ label: 'Default (ID / system)', value: '__default__' }, ...textFields];
});

async function onSaveRecName() {
  recNameError.value = null;
  recNameSaving.value = true;
  try {
    const field = selectedRecName.value === '__default__' ? null : selectedRecName.value;
    await api.post('/studio/rec-name', {
      model: modelName.value,
      field,
    });
    toast.add({
      title: 'Display name updated',
      description: field ? `rec_name set to ${field}.` : 'rec_name reset to default.',
      color: 'success',
      icon: 'i-lucide-check-circle',
    });
    await refresh();
  } catch (err: unknown) {
    recNameError.value = err instanceof ApiError ? err.message : 'Unable to update rec_name.';
  } finally {
    recNameSaving.value = false;
  }
}

// Mixins attach / detach
const mixinToAttach = ref<string | undefined>(undefined);
const mixinAttachLoading = ref(false);
const mixinError = ref<string | null>(null);

const detachModalOpen = ref(false);
const detachTargetMixin = ref<string | null>(null);
const detachLoading = ref(false);
const detachError = ref<string | null>(null);

async function onAttachMixin() {
  if (!mixinToAttach.value) return;
  mixinError.value = null;
  mixinAttachLoading.value = true;
  try {
    await api.post('/studio/mixin/attach', {
      model: modelName.value,
      mixin: mixinToAttach.value,
    });
    toast.add({
      title: 'Mixin attached',
      description: `${mixinToAttach.value} attached to ${modelName.value}.`,
      color: 'success',
      icon: 'i-lucide-check-circle',
    });
    mixinToAttach.value = undefined;
    await refresh();
  } catch (err: unknown) {
    mixinError.value = err instanceof ApiError ? err.message : 'Unable to attach mixin.';
  } finally {
    mixinAttachLoading.value = false;
  }
}

function promptDetachMixin(mixin: string) {
  detachTargetMixin.value = mixin;
  detachError.value = null;
  detachModalOpen.value = true;
}

async function confirmDetachMixin() {
  if (!detachTargetMixin.value) return;
  detachError.value = null;
  detachLoading.value = true;
  try {
    await api.post('/studio/mixin/detach', {
      model: modelName.value,
      mixin: detachTargetMixin.value,
      confirmDestructive: true,
    });
    toast.add({
      title: 'Mixin detached',
      description: `${detachTargetMixin.value} was detached and its columns dropped.`,
      color: 'success',
      icon: 'i-lucide-check-circle',
    });
    detachModalOpen.value = false;
    detachTargetMixin.value = null;
    await refresh();
  } catch (err: unknown) {
    detachError.value = err instanceof ApiError ? err.message : 'Unable to detach mixin.';
  } finally {
    detachLoading.value = false;
  }
}

// Fields table
const fieldColumns: TableColumn<StudioFieldItem>[] = [
  { accessorKey: 'name', header: 'Field' },
  { accessorKey: 'string', header: 'Label' },
  { accessorKey: 'type', header: 'Type' },
  { id: 'flags', header: 'Flags' },
];

function fieldFlags(field: StudioFieldItem): string[] {
  const flags: string[] = [];
  if (currentModel.value?.recName === field.name) flags.push('rec_name');
  if (field.required) flags.push('required');
  if (field.readonly) flags.push('readonly');
  if (field.unique) flags.push('unique');
  if (field.index) flags.push('index');
  if (field.tracking) flags.push('tracking');
  if (field.companyDependent) flags.push('companyDependent');
  if (field.comodel) flags.push(`comodel:${field.comodel}`);
  if (field.computeExpr) flags.push('computed');
  if (field.defaultExpr) flags.push('defaultExpr');
  return flags;
}

// Add Field Modal
const addFieldOpen = ref(false);
const addFieldLoading = ref(false);
const addFieldError = ref<string | null>(null);

interface SelectionOptionRow {
  key: string;
  label: string;
}

const fieldForm = reactive({
  name: '',
  label: '',
  type: 'char' as (typeof FIELD_TYPES)[number],
  comodel: '',
  inverseName: '',
  ondelete: 'set null' as 'cascade' | 'set null' | 'restrict',
  currencyField: 'currency_id',
  selection: [{ key: 'draft', label: 'Draft' }] as SelectionOptionRow[],
  required: false,
  readonly: false,
  unique: false,
  index: false,
  tracking: false,
  companyDependent: false,
  defaultExpr: '',
  computeExpr: '',
  writeGroupsText: '',
  groupsText: '',
});

const isRelationType = computed(() =>
  fieldForm.type === 'many2one' || fieldForm.type === 'one2many' || fieldForm.type === 'many2many',
);

const fieldFormSchema = z.object({
  name: z
    .string()
    .regex(/^x_[a-z0-9_]+$/, 'Field name must start with x_ and contain only lowercase letters, numbers, and underscores.')
    .max(63, 'Field name must be 63 characters or fewer.'),
  label: z.string().max(120, 'Label must be 120 characters or fewer.').optional(),
  type: z.enum(FIELD_TYPES),
  comodel: z.string().optional(),
  inverseName: z.string().optional(),
  ondelete: z.enum(['cascade', 'set null', 'restrict']).optional(),
  currencyField: z.string().optional(),
  required: z.boolean().optional(),
  readonly: z.boolean().optional(),
  unique: z.boolean().optional(),
  index: z.boolean().optional(),
  tracking: z.boolean().optional(),
  companyDependent: z.boolean().optional(),
  defaultExpr: z.string().max(10_000).optional(),
  computeExpr: z.string().max(10_000).optional(),
  writeGroupsText: z.string().optional(),
  groupsText: z.string().optional(),
}).superRefine((val, ctx) => {
  if (['many2one', 'one2many', 'many2many'].includes(val.type) && !val.comodel?.trim()) {
    ctx.addIssue({ code: 'custom', path: ['comodel'], message: 'Relation fields require a related model.' });
  }
  if (val.type === 'one2many' && !val.inverseName?.trim()) {
    ctx.addIssue({ code: 'custom', path: ['inverseName'], message: 'One2many fields require the inverse many2one field name.' });
  }
  if (val.type === 'one2many' && (val.computeExpr?.trim() || val.defaultExpr?.trim() || val.required)) {
    ctx.addIssue({ code: 'custom', path: ['type'], message: 'One2many fields cannot be computed, defaulted, or required.' });
  }
});

function parseGroupCodes(raw: string): string[] {
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function addSelectionOption() {
  fieldForm.selection.push({ key: '', label: '' });
}

function removeSelectionOption(idx: number) {
  if (fieldForm.selection.length > 1) {
    fieldForm.selection.splice(idx, 1);
  }
}

function openAddFieldModal() {
  addFieldError.value = null;
  addFieldOpen.value = true;
}

function resetFieldForm() {
  fieldForm.name = '';
  fieldForm.label = '';
  fieldForm.type = 'char';
  fieldForm.comodel = '';
  fieldForm.inverseName = '';
  fieldForm.ondelete = 'set null';
  fieldForm.currencyField = 'currency_id';
  fieldForm.selection = [{ key: 'draft', label: 'Draft' }];
  fieldForm.required = false;
  fieldForm.readonly = false;
  fieldForm.unique = false;
  fieldForm.index = false;
  fieldForm.tracking = false;
  fieldForm.companyDependent = false;
  fieldForm.defaultExpr = '';
  fieldForm.computeExpr = '';
  fieldForm.writeGroupsText = '';
  fieldForm.groupsText = '';
}

async function onCreateField() {
  addFieldError.value = null;

  if (fieldForm.type === 'selection') {
    const validPairs = fieldForm.selection.filter((row) => row.key.trim() && row.label.trim());
    if (validPairs.length === 0) {
      addFieldError.value = 'Selection fields require at least one key/label pair.';
      return;
    }
  }

  addFieldLoading.value = true;
  try {
    const payload: Record<string, unknown> = {
      model: modelName.value,
      name: fieldForm.name.trim(),
      type: fieldForm.type,
    };

    if (fieldForm.label.trim()) payload.label = fieldForm.label.trim();
    if (fieldForm.required) payload.required = true;
    if (fieldForm.readonly) payload.readonly = true;
    if (fieldForm.unique) payload.unique = true;
    if (fieldForm.index) payload.index = true;
    if (fieldForm.tracking) payload.tracking = true;
    if (fieldForm.companyDependent) payload.companyDependent = true;

    if (isRelationType.value) {
      payload.comodel = fieldForm.comodel.trim();
      if (fieldForm.type === 'one2many') {
        payload.inverseName = fieldForm.inverseName.trim();
      } else if (fieldForm.type === 'many2one') {
        payload.ondelete = fieldForm.ondelete;
      }
    }

    if (fieldForm.type === 'selection') {
      payload.selection = fieldForm.selection
        .filter((row) => row.key.trim() && row.label.trim())
        .map((row) => [row.key.trim(), row.label.trim()]);
    }

    if (fieldForm.type === 'monetary' && fieldForm.currencyField.trim()) {
      payload.currencyField = fieldForm.currencyField.trim();
    }

    if (fieldForm.defaultExpr.trim()) {
      payload.defaultExpr = fieldForm.defaultExpr.trim();
    }

    if (fieldForm.computeExpr.trim()) {
      payload.computeExpr = fieldForm.computeExpr.trim();
      const computedGroups = parseGroupCodes(fieldForm.groupsText);
      if (computedGroups.length > 0) {
        payload.groups = computedGroups;
      }
    }

    const writeGroups = parseGroupCodes(fieldForm.writeGroupsText);
    if (writeGroups.length > 0) {
      payload.writeGroups = writeGroups;
    }

    await api.post('/studio/field', payload);
    toast.add({
      title: 'Field added',
      description: `${payload.name} added to ${modelName.value}.`,
      color: 'success',
      icon: 'i-lucide-check-circle',
    });
    resetFieldForm();
    addFieldOpen.value = false;
    await refresh();
  } catch (err: unknown) {
    // Preserve all unsaved form inputs on 422 / validation errors
    addFieldError.value = err instanceof ApiError
      ? err.message
      : 'Unable to create field. Please review your configuration.';
  } finally {
    addFieldLoading.value = false;
  }
}

// Revisions Modal
const revisionsOpen = ref(false);
const revisionActionLoadingId = ref<number | null>(null);
const revisionError = ref<string | null>(null);
const confirmDestructiveRollback = ref(false);

async function onRollbackRevision(revId: number) {
  revisionError.value = null;
  revisionActionLoadingId.value = revId;
  try {
    await api.post(`/studio/revisions/${revId}/rollback`, {
      confirmDestructive: confirmDestructiveRollback.value,
    });
    toast.add({
      title: 'Rolled back',
      description: `Metadata rolled back to revision #${revId}.`,
      color: 'success',
      icon: 'i-lucide-rotate-ccw',
    });
    await refresh();
  } catch (err: unknown) {
    revisionError.value = err instanceof ApiError ? err.message : 'Unable to roll back revision.';
  } finally {
    revisionActionLoadingId.value = null;
  }
}

async function onDiscardRevision(revId: number) {
  revisionError.value = null;
  revisionActionLoadingId.value = revId;
  try {
    await api.post(`/studio/revisions/${revId}/discard`);
    toast.add({
      title: 'Draft discarded',
      description: `Draft revision #${revId} was discarded.`,
      color: 'success',
      icon: 'i-lucide-trash-2',
    });
    await refresh();
  } catch (err: unknown) {
    revisionError.value = err instanceof ApiError ? err.message : 'Unable to discard draft revision.';
  } finally {
    revisionActionLoadingId.value = null;
  }
}
</script>

<template>
  <div class="max-w-6xl space-y-6">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="flex items-center gap-2 min-w-0">
        <UButton
          label="Models"
          to="/studio/models"
          icon="i-lucide-arrow-left"
          color="neutral"
          variant="ghost"
          size="sm"
        />
        <h1 class="text-2xl font-semibold tracking-tight truncate">
          {{ currentModel?.description ? `${modelName} (${currentModel.description})` : modelName }}
        </h1>
      </div>

      <div class="flex items-center gap-2">
        <UButton
          label="Revisions"
          icon="i-lucide-history"
          color="neutral"
          variant="outline"
          @click="revisionsOpen = true"
        />
        <UButton
          label="Add Field"
          icon="i-lucide-plus"
          color="primary"
          @click="openAddFieldModal"
        />
      </div>
    </div>
        <UAlert
          v-if="error"
          color="error"
          variant="subtle"
          icon="i-lucide-alert-circle"
          title="Unable to load model details"
          :description="error.message || 'Please try again.'"
        >
          <template #actions>
            <UButton label="Retry" color="error" variant="outline" size="xs" @click="refresh()" />
          </template>
        </UAlert>

        <UAlert
          v-else-if="!pending && !currentModel"
          color="warning"
          variant="subtle"
          icon="i-lucide-alert-triangle"
          title="Model not found"
          :description="`Custom model '${modelName}' was not found in Studio metadata.`"
        >
          <template #actions>
            <UButton label="Back to Models" to="/studio/models" color="warning" variant="outline" size="xs" />
          </template>
        </UAlert>

        <template v-else-if="currentModel">
          <!-- Model Settings: rec_name & Mixins -->
          <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <UCard>
              <template #header>
                <h3 class="text-sm font-semibold">Display Name (rec_name)</h3>
              </template>
              <div class="space-y-3">
                <div class="flex items-center gap-2">
                  <USelect
                    v-model="selectedRecName"
                    :items="recNameOptions"
                    class="flex-1"
                  />
                  <UButton
                    label="Save"
                    color="primary"
                    variant="outline"
                    :loading="recNameSaving"
                    @click="onSaveRecName"
                  />
                </div>
                <UAlert
                  v-if="recNameError"
                  color="error"
                  variant="subtle"
                  icon="i-lucide-alert-circle"
                  :title="recNameError"
                />
              </div>
            </UCard>

            <UCard>
              <template #header>
                <h3 class="text-sm font-semibold">Mixins</h3>
              </template>
              <div class="space-y-3">
                <div v-if="attachedMixins.length > 0" class="flex flex-wrap gap-2">
                  <UBadge
                    v-for="mixin in attachedMixins"
                    :key="mixin"
                    color="neutral"
                    variant="subtle"
                    class="flex items-center gap-1"
                  >
                    <span>{{ mixin }}</span>
                    <UButton
                      icon="i-lucide-x"
                      size="xs"
                      color="error"
                      variant="ghost"
                      :aria-label="`Detach ${mixin}`"
                      @click="promptDetachMixin(mixin)"
                    />
                  </UBadge>
                </div>
                <p v-else class="text-xs text-muted">No mixins attached.</p>

                <div v-if="availableMixinsToAttach.length > 0" class="flex items-center gap-2">
                  <USelect
                    v-model="mixinToAttach"
                    :items="availableMixinsToAttach"
                    placeholder="Select a mixin..."
                    class="flex-1"
                  />
                  <UButton
                    label="Attach"
                    icon="i-lucide-plus"
                    color="neutral"
                    variant="outline"
                    :disabled="!mixinToAttach"
                    :loading="mixinAttachLoading"
                    @click="onAttachMixin"
                  />
                </div>

                <UAlert
                  v-if="mixinError"
                  color="error"
                  variant="subtle"
                  icon="i-lucide-alert-circle"
                  :title="mixinError"
                />
              </div>
            </UCard>
          </div>

          <!-- Fields List -->
          <UCard>
            <template #header>
              <div class="flex items-center justify-between">
                <h3 class="text-sm font-semibold">Fields ({{ fields.length }})</h3>
              </div>
            </template>

            <UEmpty
              v-if="fields.length === 0"
              icon="i-lucide-list-plus"
              title="No fields yet"
              description="Add custom fields to define the schema for this model."
            >
              <template #actions>
                <UButton label="Add Field" icon="i-lucide-plus" @click="openAddFieldModal" />
              </template>
            </UEmpty>

            <template v-else>
              <div class="hidden sm:block">
                <UTable :data="fields" :columns="fieldColumns" :loading="pending">
                  <template #name-cell="{ row }">
                    <code class="text-sm font-mono font-medium">{{ row.original.name }}</code>
                  </template>
                  <template #string-cell="{ row }">
                    <span>{{ row.original.string || '—' }}</span>
                  </template>
                  <template #type-cell="{ row }">
                    <UBadge color="info" variant="subtle" size="sm">
                      {{ row.original.type }}
                    </UBadge>
                  </template>
                  <template #flags-cell="{ row }">
                    <div class="flex flex-wrap gap-1">
                      <UBadge
                        v-for="flag in fieldFlags(row.original)"
                        :key="flag"
                        color="neutral"
                        variant="subtle"
                        size="xs"
                      >
                        {{ flag }}
                      </UBadge>
                    </div>
                  </template>
                </UTable>
              </div>

              <div class="flex flex-col gap-3 sm:hidden">
                <UCard v-for="field in fields" :key="field.name">
                  <div class="flex items-start justify-between gap-2">
                    <div>
                      <code class="text-sm font-mono font-semibold">{{ field.name }}</code>
                      <p class="text-xs text-muted">{{ field.string || 'No label' }}</p>
                    </div>
                    <UBadge color="info" variant="subtle" size="sm">
                      {{ field.type }}
                    </UBadge>
                  </div>
                  <div v-if="fieldFlags(field).length > 0" class="mt-2 flex flex-wrap gap-1">
                    <UBadge
                      v-for="flag in fieldFlags(field)"
                      :key="flag"
                      color="neutral"
                      variant="subtle"
                      size="xs"
                    >
                      {{ flag }}
                    </UBadge>
                  </div>
                </UCard>
              </div>
            </template>
          </UCard>
        </template>
  </div>

  <!-- Add Field Modal -->
  <UModal
    v-model:open="addFieldOpen"
    title="Add Studio Field"
    description="Define a custom field on this model."
    :ui="{ content: 'sm:max-w-2xl' }"
  >
    <template #body>
      <UForm
        :schema="fieldFormSchema"
        :state="fieldForm"
        class="space-y-4"
        @submit="onCreateField"
      >
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <UFormField label="Field Name" name="name" required hint="Must start with x_">
            <UInput v-model="fieldForm.name" placeholder="x_customer_ref" class="w-full font-mono" />
          </UFormField>

          <UFormField label="Label" name="label">
            <UInput v-model="fieldForm.label" placeholder="Customer Reference" class="w-full" />
          </UFormField>
        </div>

        <UFormField label="Field Type" name="type" required>
          <USelect
            v-model="fieldForm.type"
            :items="FIELD_TYPES.map((t) => ({ label: t, value: t }))"
            class="w-full"
          />
        </UFormField>

        <!-- Conditional: Relation fields -->
        <div v-if="isRelationType" class="p-3 rounded-lg border border-default space-y-3">
          <p class="text-xs font-semibold uppercase tracking-wide text-muted">Relation Settings</p>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <UFormField label="Related Model (comodel)" name="comodel" required>
              <UInput
                v-model="fieldForm.comodel"
                list="studio-comodel-list"
                placeholder="res.partner or x_custom"
                class="w-full font-mono"
              />
              <datalist id="studio-comodel-list">
                <option v-for="opt in modelOptions" :key="opt.value" :value="opt.value">
                  {{ opt.label }}
                </option>
              </datalist>
            </UFormField>

            <UFormField
              v-if="fieldForm.type === 'one2many'"
              label="Inverse Many2one Field"
              name="inverseName"
              required
            >
              <UInput v-model="fieldForm.inverseName" placeholder="x_order_id" class="w-full font-mono" />
            </UFormField>

            <UFormField
              v-if="fieldForm.type === 'many2one'"
              label="On Delete"
              name="ondelete"
            >
              <USelect v-model="fieldForm.ondelete" :items="ONDELETE_OPTIONS" class="w-full" />
            </UFormField>
          </div>
        </div>

        <!-- Conditional: Selection options -->
        <div v-if="fieldForm.type === 'selection'" class="p-3 rounded-lg border border-default space-y-3">
          <div class="flex items-center justify-between">
            <p class="text-xs font-semibold uppercase tracking-wide text-muted">Selection Options</p>
            <UButton
              label="Add Option"
              icon="i-lucide-plus"
              size="xs"
              color="neutral"
              variant="outline"
              @click="addSelectionOption"
            />
          </div>
          <div v-for="(opt, idx) in fieldForm.selection" :key="idx" class="flex items-center gap-2">
            <UInput v-model="opt.key" placeholder="key (e.g. draft)" class="flex-1 font-mono" />
            <UInput v-model="opt.label" placeholder="Label (e.g. Draft)" class="flex-1" />
            <UButton
              icon="i-lucide-trash-2"
              size="xs"
              color="error"
              variant="ghost"
              :disabled="fieldForm.selection.length <= 1"
              @click="removeSelectionOption(idx)"
            />
          </div>
        </div>

        <!-- Conditional: Monetary currencyField -->
        <UFormField
          v-if="fieldForm.type === 'monetary'"
          label="Currency Field"
          name="currencyField"
        >
          <UInput v-model="fieldForm.currencyField" placeholder="currency_id" class="w-full font-mono" />
        </UFormField>

        <!-- Flags -->
        <div class="grid grid-cols-2 sm:grid-cols-3 gap-3 pt-1">
          <UCheckbox v-model="fieldForm.required" label="Required" />
          <UCheckbox v-model="fieldForm.readonly" label="Readonly" />
          <UCheckbox v-model="fieldForm.unique" label="Unique" />
          <UCheckbox v-model="fieldForm.index" label="Indexed" />
          <UCheckbox v-model="fieldForm.tracking" label="Track changes" />
          <UCheckbox v-model="fieldForm.companyDependent" label="Company-dependent" />
        </div>

        <!-- Expressions & Groups -->
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <UFormField label="Default Expression (defaultExpr)" name="defaultExpr">
            <UInput v-model="fieldForm.defaultExpr" placeholder="'draft'" class="w-full font-mono" />
          </UFormField>

          <UFormField label="Compute Expression (computeExpr)" name="computeExpr">
            <UInput v-model="fieldForm.computeExpr" placeholder="record.x_qty * record.x_price" class="w-full font-mono" />
          </UFormField>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <UFormField label="Write Groups (comma-separated)" name="writeGroupsText">
            <UInput v-model="fieldForm.writeGroupsText" placeholder="base.group_system" class="w-full font-mono" />
          </UFormField>

          <UFormField
            v-if="fieldForm.computeExpr.trim().length > 0"
            label="Read Groups (computed field only)"
            name="groupsText"
          >
            <UInput v-model="fieldForm.groupsText" placeholder="base.group_user" class="w-full font-mono" />
          </UFormField>
        </div>

        <UAlert
          v-if="addFieldError"
          color="error"
          variant="subtle"
          icon="i-lucide-alert-circle"
          :title="addFieldError"
        />

        <div class="flex justify-end gap-2 pt-2">
          <UButton label="Cancel" color="neutral" variant="ghost" @click="addFieldOpen = false" />
          <UButton type="submit" label="Add Field" icon="i-lucide-plus" :loading="addFieldLoading" />
        </div>
      </UForm>
    </template>
  </UModal>

  <!-- Detach Mixin Confirmation Modal -->
  <UModal
    v-model:open="detachModalOpen"
    title="Detach Mixin"
    :description="`Detach '${detachTargetMixin}' from '${modelName}'?`"
  >
    <template #body>
      <div class="space-y-4">
        <UAlert
          color="warning"
          variant="subtle"
          icon="i-lucide-alert-triangle"
          title="Destructive schema change"
          description="Detaching a mixin drops the database columns it contributed to this model and permanently deletes their stored values."
        />

        <UAlert
          v-if="detachError"
          color="error"
          variant="subtle"
          icon="i-lucide-alert-circle"
          :title="detachError"
        />

        <div class="flex justify-end gap-2">
          <UButton label="Cancel" color="neutral" variant="ghost" @click="detachModalOpen = false" />
          <UButton
            label="Detach Mixin"
            color="error"
            :loading="detachLoading"
            @click="confirmDetachMixin"
          />
        </div>
      </div>
    </template>
  </UModal>

  <!-- Revisions Modal -->
  <UModal
    v-model:open="revisionsOpen"
    title="Metadata Revisions"
    description="Roll back to a previous published revision or discard an open draft."
    :ui="{ content: 'sm:max-w-2xl' }"
  >
    <template #body>
      <div class="space-y-4">
        <UCheckbox
          v-model="confirmDestructiveRollback"
          label="Allow destructive schema changes on rollback (drop fields/tables added after target revision)"
        />

        <UAlert
          v-if="revisionError"
          color="error"
          variant="subtle"
          icon="i-lucide-alert-circle"
          :title="revisionError"
        />

        <UEmpty
          v-if="(data?.revisions ?? []).length === 0"
          icon="i-lucide-history"
          title="No revisions recorded"
          description="Metadata revisions appear here as you stage drafts or publish Studio changes."
        />

        <div v-else class="space-y-2 max-h-96 overflow-y-auto">
          <UCard v-for="rev in data?.revisions ?? []" :key="rev.id">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="space-y-1">
                <div class="flex items-center gap-2">
                  <span class="font-mono text-sm font-semibold">#{{ rev.id }}</span>
                  <UBadge
                    :color="rev.status === 'published' ? 'success' : rev.status === 'draft' ? 'warning' : 'neutral'"
                    variant="subtle"
                    size="xs"
                  >
                    {{ rev.status }}
                  </UBadge>
                  <UBadge
                    v-if="rev.id === data?.activeRevisionId"
                    color="primary"
                    variant="solid"
                    size="xs"
                  >
                    Active
                  </UBadge>
                </div>
                <p class="text-xs text-muted">
                  {{ rev.summary || 'No summary' }} · Created {{ formatDate(rev.createdAt) }}
                </p>
              </div>

              <div class="flex items-center gap-2">
                <UButton
                  v-if="rev.status === 'draft'"
                  label="Discard"
                  color="error"
                  variant="outline"
                  size="xs"
                  :loading="revisionActionLoadingId === rev.id"
                  @click="onDiscardRevision(rev.id)"
                />
                <UButton
                  v-if="rev.status === 'published' && rev.id !== data?.activeRevisionId"
                  label="Rollback"
                  color="warning"
                  variant="outline"
                  size="xs"
                  :loading="revisionActionLoadingId === rev.id"
                  @click="onRollbackRevision(rev.id)"
                />
              </div>
            </div>
          </UCard>
        </div>
      </div>
    </template>
  </UModal>
</template>
