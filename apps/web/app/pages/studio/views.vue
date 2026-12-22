<script setup lang="ts">
import type { TableColumn, TabsItem } from '@nuxt/ui';
import { z } from 'zod';
import { ApiError } from '~/composables/useApi';
import type { MenuNode } from '~/composables/useAuthStore';

definePageMeta({
  layout: 'app',
  middleware: ['auth', 'admin', 'company-context'],
});

useSeoMeta({
  title: 'Views, Buttons & Menus — Studio — SAMUD ERP',
});

interface ViewNode {
  tag: string;
  attrs?: Record<string, unknown>;
  children?: ViewNode[];
}

interface FieldInfo {
  type: string;
  string: string;
  required: boolean;
  readonly: boolean;
  help?: string;
  selection?: ReadonlyArray<readonly [string, string]>;
  comodel?: string;
}

type StudioViewType = 'list' | 'form' | 'search' | 'kanban' | 'pivot' | 'graph' | 'calendar';

interface ResolvedViewResponse {
  xmlId: string | null;
  model: string;
  type: StudioViewType;
  arch: ViewNode;
  fields: Record<string, FieldInfo>;
}

interface StudioModelSummary {
  name: string;
  description?: string | null;
}

interface StudioModelsResponse {
  models: StudioModelSummary[];
}

interface ViewFieldItem {
  name: string;
  label: string;
  type: string;
  visible: boolean;
}

interface IrButtonRecord {
  id: number;
  name?: string | null;
  model_name: string;
  action?: string | null;
  method?: string | null;
  guard?: string | null;
}

interface IrServerActionRecord {
  id: number;
  name?: string | null;
  key: string;
  model_name?: string | null;
  type: string;
  active?: boolean;
}

interface SearchReadResponse<T> {
  records: T[];
  length: number;
}

const VIEW_TYPES = [
  { label: 'Form', value: 'form' },
  { label: 'List', value: 'list' },
  { label: 'Kanban', value: 'kanban' },
  { label: 'Pivot', value: 'pivot' },
  { label: 'Graph', value: 'graph' },
  { label: 'Calendar', value: 'calendar' },
  { label: 'Search', value: 'search' },
] as const;

const SERVER_ACTION_TYPES = [
  { label: 'Update record', value: 'update_record' },
  { label: 'Create record', value: 'create_record' },
  { label: 'Post message', value: 'post_message' },
  { label: 'Call method', value: 'call_method' },
  { label: 'Run transition', value: 'transition' },
  { label: 'Execute code', value: 'script' },
  { label: 'Send webhook', value: 'webhook' },
  { label: 'Send email', value: 'send_mail' },
] as const;

const tabs: TabsItem[] = [
  { label: 'View Designer', value: 'views', icon: 'i-lucide-layout-template', slot: 'views' },
  { label: 'Buttons & Server Actions', value: 'buttons', icon: 'i-lucide-mouse-pointer-click', slot: 'buttons' },
  { label: 'Menus & Window Actions', value: 'menus', icon: 'i-lucide-panel-left', slot: 'menus' },
];
const activeTab = ref('views');

const api = useApi();
const toast = useToast();

// Load Studio models + Menus
const { data: baseData, pending: basePending, error: baseError, refresh: refreshBase } = await useAsyncData(
  'studio-views-base',
  async () => {
    const [modelsRes, menusRes] = await Promise.all([
      api.get<StudioModelsResponse>('/studio/models'),
      api.get<{ menus: MenuNode[] }>('/ui/menus'),
    ]);
    return {
      models: modelsRes.models ?? [],
      menus: menusRes.menus ?? [],
    };
  },
);

const models = computed(() => baseData.value?.models ?? []);
const modelOptions = computed(() =>
  models.value.map((m) => ({
    label: m.description ? `${m.name} (${m.description})` : m.name,
    value: m.name,
  })),
);

// -----------------
// 1. View Designer
// -----------------
const selectedModel = ref<string>('');
const selectedViewType = ref<StudioViewType>('form');
const viewName = ref<string>('');
const viewFields = ref<ViewFieldItem[]>([]);
const viewLoading = ref(false);
const viewSaving = ref(false);
const viewError = ref<string | null>(null);

watch(
  models,
  (list) => {
    if (!selectedModel.value && list.length > 0 && list[0]) {
      selectedModel.value = list[0].name;
    }
  },
  { immediate: true },
);

function defaultViewName(model: string, type: string): string {
  const cleaned = model.replace(/[^a-z0-9_]/g, '_').replace(/^x_/, '');
  return `x_${cleaned}_${type}`.slice(0, 80);
}

function collectArchFieldNames(node: ViewNode, out: string[] = []): string[] {
  if (node.tag === 'field' && typeof node.attrs?.name === 'string') {
    if (!out.includes(node.attrs.name)) {
      out.push(node.attrs.name);
    }
  }
  for (const child of node.children ?? []) {
    collectArchFieldNames(child, out);
  }
  return out;
}

async function loadCurrentView() {
  if (!selectedModel.value) return;
  viewError.value = null;
  viewLoading.value = true;
  try {
    const res = await api.get<ResolvedViewResponse>(
      `/ui/view/${encodeURIComponent(selectedModel.value)}/${selectedViewType.value}`,
    );
    viewName.value = res.xmlId?.startsWith('studio.')
      ? res.xmlId.slice('studio.'.length)
      : defaultViewName(selectedModel.value, selectedViewType.value);

    const orderedInArch = collectArchFieldNames(res.arch);
    const allFieldKeys = Object.keys(res.fields ?? {});
    const seen = new Set<string>();
    const nextFields: ViewFieldItem[] = [];

    for (const name of orderedInArch) {
      const info = res.fields[name];
      if (!info) continue;
      seen.add(name);
      nextFields.push({
        name,
        label: info.string || name,
        type: info.type,
        visible: true,
      });
    }

    for (const name of allFieldKeys) {
      if (seen.has(name) || name === 'id') continue;
      const info = res.fields[name];
      if (!info) continue;
      nextFields.push({
        name,
        label: info.string || name,
        type: info.type,
        visible: false,
      });
    }

    viewFields.value = nextFields;
  } catch (err: unknown) {
    viewError.value = err instanceof ApiError ? err.message : 'Unable to load view definition.';
  } finally {
    viewLoading.value = false;
  }
}

watch([selectedModel, selectedViewType], () => {
  if (selectedModel.value) {
    void loadCurrentView();
  }
}, { immediate: true });

function moveField(index: number, delta: -1 | 1) {
  const targetIndex = index + delta;
  if (targetIndex < 0 || targetIndex >= viewFields.value.length) return;
  const copy = [...viewFields.value];
  const current = copy[index];
  const swap = copy[targetIndex];
  if (!current || !swap) return;
  copy[index] = swap;
  copy[targetIndex] = current;
  viewFields.value = copy;
}

const visiblePreviewFields = computed(() =>
  viewFields.value.filter((f) => f.visible),
);

async function onSaveView() {
  if (!selectedModel.value) return;
  viewError.value = null;

  const trimmedName = viewName.value.trim();
  if (!/^x_[a-z0-9_]+$/.test(trimmedName)) {
    viewError.value = 'View name must start with x_ and contain only lowercase letters, numbers, and underscores.';
    return;
  }

  const children: ViewNode[] = visiblePreviewFields.value.map((f) => ({
    tag: 'field',
    attrs: { name: f.name },
  }));

  const arch: ViewNode = selectedViewType.value === 'form'
    ? {
        tag: 'form',
        attrs: {},
        children: [{ tag: 'group', attrs: {}, children }],
      }
    : {
        tag: selectedViewType.value,
        attrs: {},
        children,
      };

  viewSaving.value = true;
  try {
    const res = await api.post<{ xmlId: string }>('/studio/view', {
      model: selectedModel.value,
      name: trimmedName,
      type: selectedViewType.value,
      arch,
    });
    toast.add({
      title: 'View saved',
      description: `${res.xmlId} saved for ${selectedModel.value} (${selectedViewType.value}).`,
      color: 'success',
      icon: 'i-lucide-check-circle',
    });
  } catch (err: unknown) {
    viewError.value = err instanceof ApiError ? err.message : 'Unable to save view.';
  } finally {
    viewSaving.value = false;
  }
}

// -----------------
// 2. Buttons & Server Actions
// -----------------
const buttonsList = ref<IrButtonRecord[]>([]);
const serverActionsList = ref<IrServerActionRecord[]>([]);
const actionsLoading = ref(false);
const actionsError = ref<string | null>(null);

async function loadButtonsAndActions() {
  actionsError.value = null;
  actionsLoading.value = true;
  try {
    const [btnRes, actRes] = await Promise.all([
      api.post<SearchReadResponse<IrButtonRecord>>('/model/ir.button/search_read', {
        fields: ['id', 'name', 'model_name', 'action', 'method', 'guard'],
        limit: 100,
      }),
      api.post<SearchReadResponse<IrServerActionRecord>>('/model/ir.actions.server/search_read', {
        fields: ['id', 'name', 'key', 'model_name', 'type', 'active'],
        limit: 100,
      }),
    ]);
    buttonsList.value = btnRes.records ?? [];
    serverActionsList.value = actRes.records ?? [];
  } catch (err: unknown) {
    actionsError.value = err instanceof ApiError ? err.message : 'Unable to load buttons and server actions.';
  } finally {
    actionsLoading.value = false;
  }
}

onMounted(() => {
  void loadButtonsAndActions();
});

const buttonColumns: TableColumn<IrButtonRecord>[] = [
  { accessorKey: 'name', header: 'Label' },
  { accessorKey: 'model_name', header: 'Model' },
  { accessorKey: 'action', header: 'Server Action' },
  { accessorKey: 'method', header: 'Method' },
  { id: 'actions', header: () => null },
];

const serverActionColumns: TableColumn<IrServerActionRecord>[] = [
  { accessorKey: 'key', header: 'Key' },
  { accessorKey: 'name', header: 'Name' },
  { accessorKey: 'model_name', header: 'Model' },
  { accessorKey: 'type', header: 'Type' },
  { id: 'actions', header: () => null },
];

const createButtonOpen = ref(false);
const createButtonLoading = ref(false);
const createButtonError = ref<string | null>(null);
const buttonForm = reactive({
  name: '',
  model_name: '',
  action: '',
  method: '',
  guard: '',
});

const buttonSchema = z.object({
  name: z.string().trim().min(1, 'Button label is required.'),
  model_name: z.string().trim().min(1, 'Model is required.'),
  action: z.string().optional(),
  method: z.string().optional(),
  guard: z.string().optional(),
});

async function onCreateButton() {
  createButtonError.value = null;
  if (!buttonForm.action.trim() && !buttonForm.method.trim()) {
    createButtonError.value = 'Provide either a Server Action key or a Model Method.';
    return;
  }
  createButtonLoading.value = true;
  try {
    await api.post('/model/ir.button/create', {
      values: {
        name: buttonForm.name.trim(),
        model_name: buttonForm.model_name.trim(),
        ...(buttonForm.action.trim() ? { action: buttonForm.action.trim() } : {}),
        ...(buttonForm.method.trim() ? { method: buttonForm.method.trim() } : {}),
        ...(buttonForm.guard.trim() ? { guard: buttonForm.guard.trim() } : {}),
      },
    });
    toast.add({ title: 'Button created', color: 'success', icon: 'i-lucide-check-circle' });
    buttonForm.name = '';
    buttonForm.action = '';
    buttonForm.method = '';
    buttonForm.guard = '';
    createButtonOpen.value = false;
    await loadButtonsAndActions();
  } catch (err: unknown) {
    createButtonError.value = err instanceof ApiError ? err.message : 'Unable to create button.';
  } finally {
    createButtonLoading.value = false;
  }
}

const createActionOpen = ref(false);
const createActionLoading = ref(false);
const createActionError = ref<string | null>(null);
const actionForm = reactive({
  key: '',
  name: '',
  model_name: '',
  type: 'update_record' as (typeof SERVER_ACTION_TYPES)[number]['value'],
  values_json: '',
  message: '',
  method: '',
});

const actionSchema = z.object({
  key: z.string().trim().min(1, 'Action key is required.'),
  name: z.string().optional(),
  model_name: z.string().trim().min(1, 'Model is required.'),
  type: z.string().min(1),
});

async function onCreateServerAction() {
  createActionError.value = null;
  createActionLoading.value = true;
  try {
    await api.post('/model/ir.actions.server/create', {
      values: {
        key: actionForm.key.trim(),
        ...(actionForm.name.trim() ? { name: actionForm.name.trim() } : {}),
        model_name: actionForm.model_name.trim(),
        type: actionForm.type,
        ...(actionForm.values_json.trim() ? { values_json: actionForm.values_json.trim() } : {}),
        ...(actionForm.message.trim() ? { message: actionForm.message.trim() } : {}),
        ...(actionForm.method.trim() ? { method: actionForm.method.trim() } : {}),
        active: true,
      },
    });
    toast.add({ title: 'Server action created', color: 'success', icon: 'i-lucide-check-circle' });
    actionForm.key = '';
    actionForm.name = '';
    actionForm.values_json = '';
    actionForm.message = '';
    actionForm.method = '';
    createActionOpen.value = false;
    await loadButtonsAndActions();
  } catch (err: unknown) {
    createActionError.value = err instanceof ApiError ? err.message : 'Unable to create server action.';
  } finally {
    createActionLoading.value = false;
  }
}

const deleteTarget = ref<{ model: 'ir.button' | 'ir.actions.server'; id: number; label: string } | null>(null);
const deleteLoading = ref(false);
const deleteError = ref<string | null>(null);

async function confirmDeleteRecord() {
  if (!deleteTarget.value) return;
  deleteError.value = null;
  deleteLoading.value = true;
  try {
    await api.post(`/model/${deleteTarget.value.model}/unlink`, {
      ids: [deleteTarget.value.id],
    });
    toast.add({ title: 'Deleted', description: `${deleteTarget.value.label} removed.`, color: 'success' });
    deleteTarget.value = null;
    await loadButtonsAndActions();
  } catch (err: unknown) {
    deleteError.value = err instanceof ApiError ? err.message : 'Unable to delete record.';
  } finally {
    deleteLoading.value = false;
  }
}

// -----------------
// 3. Menus & Window Actions
// -----------------
interface FlatMenuRow {
  xmlId: string;
  name: string;
  action?: string;
  sequence: number;
  slug: string;
  depth: number;
}

function flattenMenus(nodes: MenuNode[], depth = 0, out: FlatMenuRow[] = []): FlatMenuRow[] {
  for (const node of nodes) {
    out.push({
      xmlId: node.xmlId,
      name: node.name,
      action: node.action,
      sequence: node.sequence,
      slug: node.slug,
      depth,
    });
    if (node.children?.length) {
      flattenMenus(node.children, depth + 1, out);
    }
  }
  return out;
}

const flatMenus = computed(() => flattenMenus(baseData.value?.menus ?? []));

const menuColumns: TableColumn<FlatMenuRow>[] = [
  { accessorKey: 'name', header: 'Menu Name' },
  { accessorKey: 'xmlId', header: 'XML ID' },
  { accessorKey: 'action', header: 'Action' },
  { accessorKey: 'sequence', header: 'Sequence' },
];

const parentMenuOptions = computed(() => [
  { label: 'Top-level (Root)', value: '__root__' },
  ...flatMenus.value.map((m) => ({
    label: `${'— '.repeat(m.depth)}${m.name} (${m.xmlId})`,
    value: m.xmlId,
  })),
]);

const menuModalOpen = ref(false);
const menuCreateLoading = ref(false);
const menuCreateError = ref<string | null>(null);

const menuForm = reactive({
  model: '',
  name: '',
  parent: '__root__',
  sequence: 50,
  groupsText: '',
  viewList: true,
  viewForm: true,
  viewSearch: false,
});

const menuSchema = z.object({
  model: z.string().trim().min(1, 'Model is required.'),
  name: z.string().trim().max(120).optional(),
  sequence: z.coerce.number().int().min(0).max(10_000).optional(),
});

function openMenuModal() {
  menuCreateError.value = null;
  if (!menuForm.model && selectedModel.value) {
    menuForm.model = selectedModel.value;
  }
  menuModalOpen.value = true;
}

async function onCreateMenu() {
  menuCreateError.value = null;
  const viewTypes: Array<'list' | 'form' | 'search'> = [];
  if (menuForm.viewList) viewTypes.push('list');
  if (menuForm.viewForm) viewTypes.push('form');
  if (menuForm.viewSearch) viewTypes.push('search');
  if (viewTypes.length === 0) {
    menuCreateError.value = 'Select at least one view type.';
    return;
  }

  menuCreateLoading.value = true;
  try {
    const groups = menuForm.groupsText
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const payload: Record<string, unknown> = {
      model: menuForm.model.trim(),
      viewTypes,
      sequence: Number(menuForm.sequence) || 50,
    };
    if (menuForm.name.trim()) payload.name = menuForm.name.trim();
    if (menuForm.parent && menuForm.parent !== '__root__') payload.parent = menuForm.parent;
    if (groups.length > 0) payload.groups = groups;

    const res = await api.post<{ menu: string; action: string }>('/studio/menu', payload);
    toast.add({
      title: 'Menu & Window Action created',
      description: `Menu ${res.menu} wired to action ${res.action}.`,
      color: 'success',
      icon: 'i-lucide-check-circle',
    });
    menuForm.name = '';
    menuForm.groupsText = '';
    menuModalOpen.value = false;
    await refreshBase();
  } catch (err: unknown) {
    menuCreateError.value = err instanceof ApiError ? err.message : 'Unable to create menu item.';
  } finally {
    menuCreateLoading.value = false;
  }
}
</script>

<template>
  <div class="space-y-6">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="flex items-center gap-2">
        <UButton
          label="Models"
          to="/studio/models"
          icon="i-lucide-arrow-left"
          color="neutral"
          variant="ghost"
          size="sm"
        />
        <h1 class="text-2xl font-semibold tracking-tight">Studio Views, Buttons & Menus</h1>
      </div>
    </div>
        <UAlert
          v-if="baseError"
          color="error"
          variant="subtle"
          icon="i-lucide-alert-circle"
          title="Unable to load Studio metadata"
          :description="baseError.message || 'Please try again.'"
        >
          <template #actions>
            <UButton label="Retry" color="error" variant="outline" size="xs" @click="refreshBase()" />
          </template>
        </UAlert>

        <UTabs v-model="activeTab" :items="tabs" class="w-full">
          <!-- TAB 1: VIEW DESIGNER -->
          <template #views>
            <div class="pt-4 space-y-6">
              <UEmpty
                v-if="!basePending && models.length === 0"
                icon="i-lucide-layout-template"
                title="No custom models available"
                description="Create a custom Studio model first before designing its views."
              >
                <template #actions>
                  <UButton label="Go to Studio Models" to="/studio/models" color="primary" />
                </template>
              </UEmpty>

              <template v-else>
                <UCard>
                  <div class="grid grid-cols-1 sm:grid-cols-3 gap-4 items-end">
                    <UFormField label="Model">
                      <USelect v-model="selectedModel" :items="modelOptions" class="w-full" />
                    </UFormField>

                    <UFormField label="View Type">
                      <USelect v-model="selectedViewType" :items="[...VIEW_TYPES]" class="w-full" />
                    </UFormField>

                    <UFormField label="Studio View Name" hint="Starts with x_">
                      <UInput v-model="viewName" placeholder="x_order_form" class="w-full font-mono" />
                    </UFormField>
                  </div>
                </UCard>

                <UAlert
                  v-if="viewError"
                  color="error"
                  variant="subtle"
                  icon="i-lucide-alert-circle"
                  :title="viewError"
                />

                <!-- 2-column on desktop, stacked preview below editor on mobile -->
                <div class="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
                  <!-- Editor -->
                  <UCard>
                    <template #header>
                      <div class="flex items-center justify-between gap-2">
                        <h3 class="text-sm font-semibold">Fields in View</h3>
                        <UButton
                          label="Save View"
                          icon="i-lucide-save"
                          size="sm"
                          :loading="viewSaving"
                          :disabled="viewLoading || !selectedModel"
                          @click="onSaveView"
                        />
                      </div>
                    </template>

                    <div v-if="viewLoading" class="py-8 text-center text-sm text-muted">
                      Loading view fields...
                    </div>

                    <UEmpty
                      v-else-if="viewFields.length === 0"
                      icon="i-lucide-list"
                      title="No fields found"
                      description="Add fields to this model first."
                    />

                    <div v-else class="space-y-2">
                      <div
                        v-for="(field, idx) in viewFields"
                        :key="field.name"
                        class="flex items-center justify-between gap-2 p-2 rounded-md border border-default"
                      >
                        <div class="flex items-center gap-2 min-w-0">
                          <UButton
                            icon="i-lucide-arrow-up"
                            size="xs"
                            color="neutral"
                            variant="ghost"
                            :disabled="idx === 0"
                            aria-label="Move field up"
                            @click="moveField(idx, -1)"
                          />
                          <UButton
                            icon="i-lucide-arrow-down"
                            size="xs"
                            color="neutral"
                            variant="ghost"
                            :disabled="idx === viewFields.length - 1"
                            aria-label="Move field down"
                            @click="moveField(idx, 1)"
                          />
                          <div class="min-w-0">
                            <p class="text-sm font-medium truncate">{{ field.label }}</p>
                            <code class="text-xs font-mono text-muted">{{ field.name }} · {{ field.type }}</code>
                          </div>
                        </div>

                        <UCheckbox v-model="field.visible" label="Show" />
                      </div>
                    </div>
                  </UCard>

                  <!-- Live Preview -->
                  <UCard>
                    <template #header>
                      <div class="flex items-center justify-between">
                        <h3 class="text-sm font-semibold">Live Preview ({{ selectedViewType }})</h3>
                        <UBadge color="neutral" variant="subtle" size="xs">
                          {{ visiblePreviewFields.length }} visible
                        </UBadge>
                      </div>
                    </template>

                    <UEmpty
                      v-if="visiblePreviewFields.length === 0"
                      icon="i-lucide-eye-off"
                      title="No visible fields"
                      description="Check one or more fields on the left to preview the layout."
                    />

                    <!-- List Preview -->
                    <div v-else-if="selectedViewType === 'list'" class="overflow-x-auto">
                      <table class="w-full text-sm border-collapse">
                        <thead>
                          <tr class="border-b border-default text-left">
                            <th
                              v-for="f in visiblePreviewFields"
                              :key="f.name"
                              class="py-2 px-3 font-medium text-muted"
                            >
                              {{ f.label }}
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          <tr class="border-b border-default/50">
                            <td
                              v-for="f in visiblePreviewFields"
                              :key="f.name"
                              class="py-2 px-3 text-xs text-muted"
                            >
                              Sample {{ f.type }}
                            </td>
                          </tr>
                        </tbody>
                      </table>
                    </div>

                    <!-- Search Preview -->
                    <div v-else-if="selectedViewType === 'search'" class="space-y-3">
                      <UInput
                        icon="i-lucide-search"
                        placeholder="Search records..."
                        disabled
                        class="w-full"
                      />
                      <div class="flex flex-wrap gap-2">
                        <UBadge
                          v-for="f in visiblePreviewFields"
                          :key="f.name"
                          color="primary"
                          variant="subtle"
                        >
                          {{ f.label }}
                        </UBadge>
                      </div>
                    </div>

                    <!-- Kanban Preview -->
                    <div v-else-if="selectedViewType === 'kanban'" class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div class="rounded-lg border border-default p-3 space-y-2 bg-elevated/30">
                        <div class="flex items-center justify-between text-xs font-semibold">
                          <span>Column A</span>
                          <UBadge label="2" color="neutral" variant="subtle" size="xs" />
                        </div>
                        <UCard>
                          <div class="space-y-1 text-xs">
                            <div
                              v-for="f in visiblePreviewFields.slice(0, 4)"
                              :key="f.name"
                              class="flex justify-between gap-2"
                            >
                              <span class="text-muted">{{ f.label }}</span>
                              <span>{{ f.type }}</span>
                            </div>
                          </div>
                        </UCard>
                      </div>
                      <div class="rounded-lg border border-default p-3 space-y-2 bg-elevated/30">
                        <div class="flex items-center justify-between text-xs font-semibold">
                          <span>Column B</span>
                          <UBadge label="1" color="neutral" variant="subtle" size="xs" />
                        </div>
                        <UCard>
                          <div class="text-xs text-muted">Sample card</div>
                        </UCard>
                      </div>
                    </div>

                    <!-- Pivot / Graph / Calendar Preview -->
                    <div
                      v-else-if="selectedViewType === 'pivot' || selectedViewType === 'graph' || selectedViewType === 'calendar'"
                      class="space-y-3"
                    >
                      <div class="text-xs text-muted">
                        Configured fields for {{ selectedViewType }} view:
                      </div>
                      <div class="flex flex-wrap gap-2">
                        <UBadge
                          v-for="f in visiblePreviewFields"
                          :key="f.name"
                          color="primary"
                          variant="subtle"
                        >
                          {{ f.label }} ({{ f.type }})
                        </UBadge>
                      </div>
                    </div>

                    <!-- Form Preview -->
                    <div v-else class="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      <UFormField
                        v-for="f in visiblePreviewFields"
                        :key="f.name"
                        :label="f.label"
                      >
                        <UCheckbox v-if="f.type === 'boolean'" label="Enabled" disabled />
                        <UTextarea v-else-if="f.type === 'text'" placeholder="Text value" disabled class="w-full" />
                        <UInput v-else :placeholder="f.type" disabled class="w-full" />
                      </UFormField>
                    </div>
                  </UCard>
                </div>
              </template>
            </div>
          </template>

          <!-- TAB 2: BUTTONS & SERVER ACTIONS -->
          <template #buttons>
            <div class="pt-4 space-y-6">
              <UAlert
                v-if="actionsError"
                color="error"
                variant="subtle"
                icon="i-lucide-alert-circle"
                :title="actionsError"
              />

              <!-- Buttons Section -->
              <UCard>
                <template #header>
                  <div class="flex items-center justify-between gap-2">
                    <div>
                      <h3 class="text-sm font-semibold">Buttons (ir.button)</h3>
                      <p class="text-xs text-muted">Bind form/list buttons to server actions or model methods.</p>
                    </div>
                    <UButton
                      label="New Button"
                      icon="i-lucide-plus"
                      size="sm"
                      @click="createButtonOpen = true"
                    />
                  </div>
                </template>

                <UEmpty
                  v-if="!actionsLoading && buttonsList.length === 0"
                  icon="i-lucide-mouse-pointer-click"
                  title="No buttons configured"
                  description="Create a button to trigger a server action or model method."
                />

                <template v-else>
                  <div class="hidden sm:block">
                    <UTable :data="buttonsList" :columns="buttonColumns" :loading="actionsLoading">
                      <template #model_name-cell="{ row }">
                        <code class="text-xs font-mono">{{ row.original.model_name }}</code>
                      </template>
                      <template #actions-cell="{ row }">
                        <div class="flex justify-end">
                          <UButton
                            icon="i-lucide-trash-2"
                            color="error"
                            variant="ghost"
                            size="xs"
                            aria-label="Delete button"
                            @click="deleteTarget = { model: 'ir.button', id: row.original.id, label: row.original.name || `Button #${row.original.id}` }"
                          />
                        </div>
                      </template>
                    </UTable>
                  </div>

                  <div class="flex flex-col gap-2 sm:hidden">
                    <UCard v-for="btn in buttonsList" :key="btn.id">
                      <div class="flex items-start justify-between gap-2">
                        <div>
                          <p class="text-sm font-medium">{{ btn.name || 'Unnamed' }}</p>
                          <code class="text-xs font-mono text-muted">{{ btn.model_name }}</code>
                          <p class="text-xs text-muted mt-1">
                            {{ btn.action ? `Action: ${btn.action}` : `Method: ${btn.method}` }}
                          </p>
                        </div>
                        <UButton
                          icon="i-lucide-trash-2"
                          color="error"
                          variant="ghost"
                          size="xs"
                          @click="deleteTarget = { model: 'ir.button', id: btn.id, label: btn.name || `Button #${btn.id}` }"
                        />
                      </div>
                    </UCard>
                  </div>
                </template>
              </UCard>

              <!-- Server Actions Section -->
              <UCard>
                <template #header>
                  <div class="flex items-center justify-between gap-2">
                    <div>
                      <h3 class="text-sm font-semibold">Server Actions (ir.actions.server)</h3>
                      <p class="text-xs text-muted">Define reusable server-side automation actions.</p>
                    </div>
                    <UButton
                      label="New Server Action"
                      icon="i-lucide-plus"
                      size="sm"
                      color="neutral"
                      variant="outline"
                      @click="createActionOpen = true"
                    />
                  </div>
                </template>

                <UEmpty
                  v-if="!actionsLoading && serverActionsList.length === 0"
                  icon="i-lucide-zap"
                  title="No server actions configured"
                  description="Create a server action to update records, post messages, or run transitions."
                />

                <template v-else>
                  <div class="hidden sm:block">
                    <UTable :data="serverActionsList" :columns="serverActionColumns" :loading="actionsLoading">
                      <template #key-cell="{ row }">
                        <code class="text-xs font-mono">{{ row.original.key }}</code>
                      </template>
                      <template #model_name-cell="{ row }">
                        <code class="text-xs font-mono">{{ row.original.model_name || '—' }}</code>
                      </template>
                      <template #type-cell="{ row }">
                        <UBadge color="info" variant="subtle" size="xs">{{ row.original.type }}</UBadge>
                      </template>
                      <template #actions-cell="{ row }">
                        <div class="flex justify-end">
                          <UButton
                            icon="i-lucide-trash-2"
                            color="error"
                            variant="ghost"
                            size="xs"
                            aria-label="Delete server action"
                            @click="deleteTarget = { model: 'ir.actions.server', id: row.original.id, label: row.original.key }"
                          />
                        </div>
                      </template>
                    </UTable>
                  </div>

                  <div class="flex flex-col gap-2 sm:hidden">
                    <UCard v-for="act in serverActionsList" :key="act.id">
                      <div class="flex items-start justify-between gap-2">
                        <div>
                          <code class="text-xs font-mono font-semibold">{{ act.key }}</code>
                          <p class="text-sm">{{ act.name || act.type }}</p>
                          <p class="text-xs text-muted">{{ act.model_name || 'Global' }} · {{ act.type }}</p>
                        </div>
                        <UButton
                          icon="i-lucide-trash-2"
                          color="error"
                          variant="ghost"
                          size="xs"
                          @click="deleteTarget = { model: 'ir.actions.server', id: act.id, label: act.key }"
                        />
                      </div>
                    </UCard>
                  </div>
                </template>
              </UCard>
            </div>
          </template>

          <!-- TAB 3: MENUS & WINDOW ACTIONS -->
          <template #menus>
            <div class="pt-4 space-y-4">
              <UCard>
                <template #header>
                  <div class="flex items-center justify-between gap-2">
                    <div>
                      <h3 class="text-sm font-semibold">Workspace Menus & Window Actions</h3>
                      <p class="text-xs text-muted">Wire custom Studio models into the workspace sidebar.</p>
                    </div>
                    <UButton
                      label="Add Menu Item"
                      icon="i-lucide-plus"
                      size="sm"
                      @click="openMenuModal"
                    />
                  </div>
                </template>

                <UEmpty
                  v-if="!basePending && flatMenus.length === 0"
                  icon="i-lucide-panel-left"
                  title="No menus configured"
                  description="Add a menu item to expose a Studio model in the workspace sidebar."
                />

                <template v-else>
                  <div class="hidden sm:block">
                    <UTable :data="flatMenus" :columns="menuColumns" :loading="basePending">
                      <template #name-cell="{ row }">
                        <span :style="{ paddingLeft: `${row.original.depth * 16}px` }">
                          {{ row.original.name }}
                        </span>
                      </template>
                      <template #xmlId-cell="{ row }">
                        <code class="text-xs font-mono">{{ row.original.xmlId }}</code>
                      </template>
                      <template #action-cell="{ row }">
                        <code class="text-xs font-mono text-muted">{{ row.original.action || '—' }}</code>
                      </template>
                    </UTable>
                  </div>

                  <div class="flex flex-col gap-2 sm:hidden">
                    <UCard v-for="menu in flatMenus" :key="menu.xmlId">
                      <p class="text-sm font-medium">{{ menu.name }}</p>
                      <code class="text-xs font-mono text-muted">{{ menu.xmlId }}</code>
                      <p class="text-xs text-muted mt-1">
                        Action: {{ menu.action || 'None' }} · Seq {{ menu.sequence }}
                      </p>
                    </UCard>
                  </div>
                </template>
              </UCard>
            </div>
          </template>
        </UTabs>
  </div>

  <!-- Create Button Modal -->
  <UModal v-model:open="createButtonOpen" title="New Button" description="Create an ir.button record.">
    <template #body>
      <UForm :schema="buttonSchema" :state="buttonForm" class="space-y-4" @submit="onCreateButton">
        <UFormField label="Label" name="name" required>
          <UInput v-model="buttonForm.name" placeholder="Confirm" class="w-full" />
        </UFormField>
        <UFormField label="Model" name="model_name" required>
          <UInput v-model="buttonForm.model_name" placeholder="x_sale_order" class="w-full font-mono" />
        </UFormField>
        <UFormField label="Server Action Key" name="action">
          <UInput v-model="buttonForm.action" placeholder="x_confirm_order" class="w-full font-mono" />
        </UFormField>
        <UFormField label="Model Method (if no Server Action)" name="method">
          <UInput v-model="buttonForm.method" placeholder="action_confirm" class="w-full font-mono" />
        </UFormField>
        <UFormField label="Guard Expression (optional)" name="guard">
          <UInput v-model="buttonForm.guard" placeholder="state == 'draft'" class="w-full font-mono" />
        </UFormField>

        <UAlert v-if="createButtonError" color="error" variant="subtle" icon="i-lucide-alert-circle" :title="createButtonError" />

        <div class="flex justify-end gap-2">
          <UButton label="Cancel" color="neutral" variant="ghost" @click="createButtonOpen = false" />
          <UButton type="submit" label="Create Button" :loading="createButtonLoading" />
        </div>
      </UForm>
    </template>
  </UModal>

  <!-- Create Server Action Modal -->
  <UModal v-model:open="createActionOpen" title="New Server Action" description="Create an ir.actions.server record.">
    <template #body>
      <UForm :schema="actionSchema" :state="actionForm" class="space-y-4" @submit="onCreateServerAction">
        <UFormField label="Key" name="key" required>
          <UInput v-model="actionForm.key" placeholder="x_confirm_order" class="w-full font-mono" />
        </UFormField>
        <UFormField label="Name" name="name">
          <UInput v-model="actionForm.name" placeholder="Confirm Order" class="w-full" />
        </UFormField>
        <UFormField label="Model" name="model_name" required>
          <UInput v-model="actionForm.model_name" placeholder="x_sale_order" class="w-full font-mono" />
        </UFormField>
        <UFormField label="Action Type" name="type" required>
          <USelect v-model="actionForm.type" :items="[...SERVER_ACTION_TYPES]" class="w-full" />
        </UFormField>
        <UFormField v-if="actionForm.type === 'update_record' || actionForm.type === 'create_record'" label="Values (JSON)" name="values_json">
          <UTextarea v-model="actionForm.values_json" placeholder='{"x_state": "\x27confirmed\x27"}' class="w-full font-mono" />
        </UFormField>
        <UFormField v-if="actionForm.type === 'post_message'" label="Message (NX-Expr)" name="message">
          <UTextarea v-model="actionForm.message" placeholder="'Order confirmed'" class="w-full font-mono" />
        </UFormField>
        <UFormField v-if="actionForm.type === 'call_method'" label="Method" name="method">
          <UInput v-model="actionForm.method" placeholder="action_confirm" class="w-full font-mono" />
        </UFormField>

        <UAlert v-if="createActionError" color="error" variant="subtle" icon="i-lucide-alert-circle" :title="createActionError" />

        <div class="flex justify-end gap-2">
          <UButton label="Cancel" color="neutral" variant="ghost" @click="createActionOpen = false" />
          <UButton type="submit" label="Create Action" :loading="createActionLoading" />
        </div>
      </UForm>
    </template>
  </UModal>

  <!-- Delete Confirmation Modal -->
  <UModal
    :open="Boolean(deleteTarget)"
    title="Delete Record"
    :description="`Delete ${deleteTarget?.label ?? ''}?`"
    @update:open="(val) => { if (!val) deleteTarget = null; }"
  >
    <template #body>
      <div class="space-y-4">
        <UAlert
          color="warning"
          variant="subtle"
          icon="i-lucide-alert-triangle"
          title="Irreversible action"
          description="This record will be permanently removed."
        />
        <UAlert v-if="deleteError" color="error" variant="subtle" icon="i-lucide-alert-circle" :title="deleteError" />
        <div class="flex justify-end gap-2">
          <UButton label="Cancel" color="neutral" variant="ghost" @click="deleteTarget = null" />
          <UButton label="Delete" color="error" :loading="deleteLoading" @click="confirmDeleteRecord" />
        </div>
      </div>
    </template>
  </UModal>

  <!-- Add Menu Item Modal -->
  <UModal v-model:open="menuModalOpen" title="Add Menu Item" description="Create a window action and sidebar menu entry.">
    <template #body>
      <UForm :schema="menuSchema" :state="menuForm" class="space-y-4" @submit="onCreateMenu">
        <UFormField label="Model" name="model" required>
          <USelect v-model="menuForm.model" :items="modelOptions" class="w-full" />
        </UFormField>

        <UFormField label="Menu Name" name="name" hint="Defaults to model label">
          <UInput v-model="menuForm.name" placeholder="Sales Orders" class="w-full" />
        </UFormField>

        <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <UFormField label="Parent Menu" name="parent">
            <USelect v-model="menuForm.parent" :items="parentMenuOptions" class="w-full" />
          </UFormField>

          <UFormField label="Sequence" name="sequence">
            <UInput v-model="menuForm.sequence" type="number" min="0" max="10000" class="w-full" />
          </UFormField>
        </div>

        <UFormField label="Allowed Groups (comma-separated, optional)" name="groupsText">
          <UInput v-model="menuForm.groupsText" placeholder="base.group_user" class="w-full font-mono" />
        </UFormField>

        <div class="space-y-2">
          <p class="text-sm font-medium">View Types</p>
          <div class="flex flex-wrap gap-4">
            <UCheckbox v-model="menuForm.viewList" label="List" />
            <UCheckbox v-model="menuForm.viewForm" label="Form" />
            <UCheckbox v-model="menuForm.viewSearch" label="Search" />
          </div>
        </div>

        <UAlert v-if="menuCreateError" color="error" variant="subtle" icon="i-lucide-alert-circle" :title="menuCreateError" />

        <div class="flex justify-end gap-2 pt-2">
          <UButton label="Cancel" color="neutral" variant="ghost" @click="menuModalOpen = false" />
          <UButton type="submit" label="Create Menu" icon="i-lucide-plus" :loading="menuCreateLoading" />
        </div>
      </UForm>
    </template>
  </UModal>
</template>
