<script setup lang="ts">
import type { FormError, TableColumn } from '@nuxt/ui';
import { ApiError } from '~/composables/useApi';

definePageMeta({
  layout: 'app',
  middleware: ['auth', 'admin', 'company-context'],
});

useSeoMeta({
  title: 'Roles & Access Control — SAMUD ERP',
});

interface GroupRecord {
  id: number;
  name: string;
  code: string;
  implied_ids?: number[];
}

interface ModelAccessRecord {
  id: number;
  name: string;
  model_name: string;
  group_id: number | [number, string];
  perm_read: boolean;
  perm_write: boolean;
  perm_create: boolean;
  perm_unlink: boolean;
  active: boolean;
}

interface RecordRuleRecord {
  id: number;
  name: string;
  model_name: string;
  group_ids?: number[];
  domain_force?: string | null;
  perm_read: boolean;
  perm_write: boolean;
  perm_create: boolean;
  perm_unlink: boolean;
  active: boolean;
}

interface StudioModelItem {
  name: string;
  description?: string;
}

type RecordScopePreset = 'all' | 'company' | 'own' | 'custom';

interface PermissionRow {
  model_name: string;
  aclId: number | null;
  aclName: string;
  perm_read: boolean;
  perm_create: boolean;
  perm_write: boolean;
  perm_unlink: boolean;
  ruleId: number | null;
  scope: RecordScopePreset;
  original: {
    perm_read: boolean;
    perm_create: boolean;
    perm_write: boolean;
    perm_unlink: boolean;
    scope: RecordScopePreset;
  };
}

const SCOPE_OPTIONS: { label: string; value: RecordScopePreset }[] = [
  { label: 'All records', value: 'all' },
  { label: 'Company only', value: 'company' },
  { label: 'Own records', value: 'own' },
];

const SYSTEM_GROUP_CODES = new Set([
  'base.group_system',
  'base.group_erp_manager',
  'base.group_user',
  'base.group_portal',
]);

const api = useApi();
const toast = useToast();

const groups = ref<GroupRecord[]>([]);
const selectedGroupId = ref<number | undefined>(undefined);
const rows = ref<PermissionRow[]>([]);
const knownModels = ref<string[]>([]);

const loadingGroups = ref(false);
const loadingMatrix = ref(false);
const saving = ref(false);
const pageError = ref<string | null>(null);
const saveError = ref<string | null>(null);

// New Role Group Modal
const createGroupOpen = ref(false);
const createGroupLoading = ref(false);
const createGroupError = ref<string | null>(null);
const createGroupForm = reactive({
  name: '',
  code: '',
});

// Add Model Access Modal
const addModelOpen = ref(false);
const addModelError = ref<string | null>(null);
const addModelForm = reactive({
  model_name: '',
  scope: 'company' as RecordScopePreset,
});

// Elevated Permission Confirmation Modal
const confirmElevatedOpen = ref(false);
const elevatedSummary = ref<string[]>([]);

const columns: TableColumn<PermissionRow>[] = [
  { accessorKey: 'model_name', header: 'Model' },
  { accessorKey: 'perm_read', header: 'Read' },
  { accessorKey: 'perm_create', header: 'Create' },
  { accessorKey: 'perm_write', header: 'Write' },
  { accessorKey: 'perm_unlink', header: 'Unlink' },
  { accessorKey: 'scope', header: 'Record Scope' },
];

const selectedGroup = computed(() =>
  groups.value.find((g) => g.id === selectedGroupId.value) ?? null,
);

/** rows can only be added to a group whose permissions are on screen */
const matrixReady = computed(() => !loadingGroups.value && !loadingMatrix.value && selectedGroup.value !== null);

const isSystemGroup = computed(() => {
  const code = selectedGroup.value?.code ?? '';
  return SYSTEM_GROUP_CODES.has(code) || code.startsWith('base.');
});

const groupSelectItems = computed(() =>
  groups.value.map((g) => ({
    label: `${g.name} (${g.code})`,
    value: g.id,
  })),
);

const availableModelSuggestions = computed(() => {
  const used = new Set(rows.value.map((r) => r.model_name));
  return knownModels.value.filter((m) => !used.has(m));
});

const dirtyRows = computed(() =>
  rows.value.filter(
    (r) =>
      r.perm_read !== r.original.perm_read
      || r.perm_create !== r.original.perm_create
      || r.perm_write !== r.original.perm_write
      || r.perm_unlink !== r.original.perm_unlink
      || r.scope !== r.original.scope
      || r.aclId === null,
  ),
);

function many2oneId(val: number | [number, string] | null | undefined): number | null {
  if (typeof val === 'number') return val;
  if (Array.isArray(val) && typeof val[0] === 'number') return val[0];
  return null;
}

function detectScopePreset(domainForce: string | null | undefined): RecordScopePreset {
  if (!domainForce || !domainForce.trim() || domainForce.trim() === '[]') {
    return 'all';
  }
  if (domainForce.includes('create_uid')) {
    return 'own';
  }
  if (domainForce.includes('company_id') || domainForce.includes('company_ids')) {
    return 'company';
  }
  return 'custom';
}

function domainForPreset(preset: RecordScopePreset): string {
  if (preset === 'company') {
    return JSON.stringify([['company_id', 'in', { $ctx: 'company_ids' }]]);
  }
  if (preset === 'own') {
    return JSON.stringify([['create_uid', '=', { $ctx: 'uid' }]]);
  }
  return '[]';
}

function scopeOptionsForRow(row: PermissionRow) {
  if (row.scope === 'custom') {
    return [...SCOPE_OPTIONS, { label: 'Custom rule', value: 'custom' as const }];
  }
  return SCOPE_OPTIONS;
}

async function loadGroups() {
  loadingGroups.value = true;
  pageError.value = null;
  try {
    const [groupRes, studioRes] = await Promise.all([
      api.post<{ records: GroupRecord[] }>('/model/res.groups/search_read', {
        domain: [],
        fields: ['id', 'name', 'code', 'implied_ids'],
        limit: 200,
      }),
      api.get<{ models?: StudioModelItem[] }>('/studio/models').catch(() => ({ models: [] })),
    ]);

    groups.value = groupRes.records ?? [];
    const studioNames = (studioRes.models ?? []).map((m) => m.name);
    if (studioNames.length > 0) {
      knownModels.value = Array.from(new Set([...knownModels.value, ...studioNames])).sort();
    }

    if (groups.value.length > 0 && selectedGroupId.value === undefined) {
      selectedGroupId.value = groups.value[0]?.id;
    }
  } catch (err: unknown) {
    pageError.value = err instanceof ApiError
      ? err.message
      : 'Unable to load role groups.';
  } finally {
    loadingGroups.value = false;
  }
}

let matrixLoad = 0;

async function loadMatrix(groupId: number) {
  // a slower, earlier load must not replace the rows of a later one
  const load = ++matrixLoad;
  loadingMatrix.value = true;
  saveError.value = null;
  try {
    const [aclRes, ruleRes, allModelsRes] = await Promise.all([
      api.post<{ records: ModelAccessRecord[] }>('/model/ir.model.access/search_read', {
        domain: [['group_id', '=', groupId]],
        fields: ['id', 'name', 'model_name', 'group_id', 'perm_read', 'perm_write', 'perm_create', 'perm_unlink', 'active'],
        limit: 500,
      }),
      api.post<{ records: RecordRuleRecord[] }>('/model/ir.rule/search_read', {
        domain: [],
        fields: ['id', 'name', 'model_name', 'group_ids', 'domain_force', 'perm_read', 'perm_write', 'perm_create', 'perm_unlink', 'active'],
        limit: 500,
      }),
      api.post<{ records: { model_name: string }[] }>('/model/ir.model.access/search_read', {
        domain: [],
        fields: ['model_name'],
        limit: 500,
      }).catch(() => ({ records: [] })),
    ]);
    if (load !== matrixLoad) return;

    const modelSet = new Set(knownModels.value);
    for (const item of allModelsRes.records ?? []) {
      if (item.model_name) modelSet.add(item.model_name);
    }
    knownModels.value = Array.from(modelSet).sort();

    const rulesByModel = new Map<string, RecordRuleRecord>();
    for (const rule of ruleRes.records ?? []) {
      if (rule.active === false) continue;
      const gids = rule.group_ids ?? [];
      if (gids.includes(groupId) && !rulesByModel.has(rule.model_name)) {
        rulesByModel.set(rule.model_name, rule);
      }
    }

    rows.value = (aclRes.records ?? [])
      .filter((acl) => many2oneId(acl.group_id) === groupId)
      .map((acl) => {
        const rule = rulesByModel.get(acl.model_name);
        const scope: RecordScopePreset = rule ? detectScopePreset(rule.domain_force) : 'all';
        return {
          model_name: acl.model_name,
          aclId: acl.id,
          aclName: acl.name,
          perm_read: Boolean(acl.perm_read),
          perm_create: Boolean(acl.perm_create),
          perm_write: Boolean(acl.perm_write),
          perm_unlink: Boolean(acl.perm_unlink),
          ruleId: rule?.id ?? null,
          scope,
          original: {
            perm_read: Boolean(acl.perm_read),
            perm_create: Boolean(acl.perm_create),
            perm_write: Boolean(acl.perm_write),
            perm_unlink: Boolean(acl.perm_unlink),
            scope,
          },
        };
      });
  } catch (err: unknown) {
    if (load !== matrixLoad) return;
    saveError.value = err instanceof ApiError
      ? err.message
      : 'Unable to load permissions for the selected group.';
  } finally {
    if (load === matrixLoad) loadingMatrix.value = false;
  }
}

watch(selectedGroupId, (nextId) => {
  if (typeof nextId === 'number') {
    void loadMatrix(nextId);
  } else {
    rows.value = [];
  }
});

onMounted(() => {
  void loadGroups();
});

function validateCreateGroup(): FormError[] {
  const errors: FormError[] = [];
  if (!createGroupForm.name.trim()) {
    errors.push({ name: 'name', message: 'Group name is required.' });
  }
  const code = createGroupForm.code.trim();
  if (!code) {
    errors.push({ name: 'code', message: 'Group code is required (e.g. x_sales.user).' });
  } else if (!/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/.test(code)) {
    errors.push({ name: 'code', message: 'Code must match module.group_name (lowercase letters, digits, underscores).' });
  }
  return errors;
}

async function onCreateGroup() {
  createGroupError.value = null;
  createGroupLoading.value = true;
  try {
    const res = await api.post<{ ids: number[] }>('/model/res.groups/create', {
      values: {
        name: createGroupForm.name.trim(),
        code: createGroupForm.code.trim(),
      },
    });
    const newId = res.ids?.[0];
    toast.add({
      title: 'Role group created',
      description: `${createGroupForm.name.trim()} (${createGroupForm.code.trim()})`,
      color: 'success',
      icon: 'i-lucide-check-circle',
    });
    createGroupForm.name = '';
    createGroupForm.code = '';
    // switch first: a model added while the page still shows the earlier group would be lost
    if (typeof newId === 'number') selectedGroupId.value = newId;
    createGroupOpen.value = false;
    await loadGroups();
  } catch (err: unknown) {
    createGroupError.value = err instanceof ApiError
      ? err.message
      : 'Unable to create role group.';
  } finally {
    createGroupLoading.value = false;
  }
}

function openAddModel() {
  addModelError.value = null;
  addModelForm.model_name = availableModelSuggestions.value[0] ?? '';
  addModelForm.scope = 'company';
  addModelOpen.value = true;
}

function validateAddModel(): FormError[] {
  const errors: FormError[] = [];
  const model = addModelForm.model_name.trim();
  if (!model) {
    errors.push({ name: 'model_name', message: 'Model technical name is required.' });
  } else if (!/^[a-z][a-z0-9_.]*$/.test(model)) {
    errors.push({ name: 'model_name', message: 'Use lowercase letters, digits, dots, or underscores.' });
  } else if (rows.value.some((r) => r.model_name === model)) {
    errors.push({ name: 'model_name', message: 'This model is already in the matrix for this group.' });
  }
  return errors;
}

function onAddModelRow() {
  addModelError.value = null;
  const model = addModelForm.model_name.trim();
  rows.value = [
    ...rows.value,
    {
      model_name: model,
      aclId: null,
      aclName: `${selectedGroup.value?.code ?? 'group'}_${model}`,
      perm_read: true,
      perm_create: false,
      perm_write: false,
      perm_unlink: false,
      ruleId: null,
      scope: addModelForm.scope,
      original: {
        perm_read: false,
        perm_create: false,
        perm_write: false,
        perm_unlink: false,
        scope: addModelForm.scope,
      },
    },
  ];
  addModelOpen.value = false;
}

function collectElevatedChanges(): string[] {
  const warnings: string[] = [];
  if (isSystemGroup.value && dirtyRows.value.length > 0) {
    warnings.push(`Modifying permissions on system-protected group "${selectedGroup.value?.code}".`);
  }
  for (const row of dirtyRows.value) {
    const granted: string[] = [];
    if (row.perm_create && !row.original.perm_create) granted.push('Create');
    if (row.perm_write && !row.original.perm_write) granted.push('Write');
    if (row.perm_unlink && !row.original.perm_unlink) granted.push('Unlink');
    if (granted.length > 0) {
      warnings.push(`${row.model_name}: granting ${granted.join(', ')}`);
    }
    if (row.scope === 'all' && row.original.scope !== 'all') {
      warnings.push(`${row.model_name}: widening record scope to All records`);
    }
  }
  return warnings;
}

function requestSavePermissions() {
  saveError.value = null;
  if (dirtyRows.value.length === 0) return;

  const warnings = collectElevatedChanges();
  if (warnings.length > 0) {
    elevatedSummary.value = warnings;
    confirmElevatedOpen.value = true;
    return;
  }

  void commitPermissions();
}

async function commitPermissions() {
  const group = selectedGroup.value;
  if (!group) return;

  saving.value = true;
  saveError.value = null;
  try {
    for (const row of dirtyRows.value) {
      const aclChanged =
        row.aclId === null
        || row.perm_read !== row.original.perm_read
        || row.perm_create !== row.original.perm_create
        || row.perm_write !== row.original.perm_write
        || row.perm_unlink !== row.original.perm_unlink;

      if (aclChanged) {
        if (row.aclId === null) {
          await api.post('/model/ir.model.access/create', {
            values: {
              name: row.aclName || `${group.code}_${row.model_name}`,
              model_name: row.model_name,
              group_id: group.id,
              perm_read: row.perm_read,
              perm_create: row.perm_create,
              perm_write: row.perm_write,
              perm_unlink: row.perm_unlink,
              active: true,
            },
          });
        } else {
          await api.post('/model/ir.model.access/write', {
            ids: [row.aclId],
            values: {
              perm_read: row.perm_read,
              perm_create: row.perm_create,
              perm_write: row.perm_write,
              perm_unlink: row.perm_unlink,
            },
          });
        }
      }

      if (row.scope !== row.original.scope && row.scope !== 'custom') {
        const domainForce = domainForPreset(row.scope);
        if (row.scope === 'all') {
          if (row.ruleId !== null) {
            await api.post('/model/ir.rule/write', {
              ids: [row.ruleId],
              values: {
                domain_force: '[]',
                active: false,
              },
            });
          }
        } else if (row.ruleId !== null) {
          await api.post('/model/ir.rule/write', {
            ids: [row.ruleId],
            values: {
              domain_force: domainForce,
              active: true,
            },
          });
        } else {
          await api.post('/model/ir.rule/create', {
            values: {
              name: `${group.code}_${row.model_name}_${row.scope}`,
              model_name: row.model_name,
              group_ids: [group.id],
              domain_force: domainForce,
              perm_read: true,
              perm_write: true,
              perm_create: true,
              perm_unlink: true,
              active: true,
            },
          });
        }
      }
    }

    confirmElevatedOpen.value = false;
    toast.add({
      title: 'Permissions saved',
      description: `Updated access rules for ${group.name}.`,
      color: 'success',
      icon: 'i-lucide-shield-check',
    });
    await loadMatrix(group.id);
  } catch (err: unknown) {
    saveError.value = err instanceof ApiError
      ? err.message
      : 'Unable to save permissions. Unsaved edits have been preserved.';
    confirmElevatedOpen.value = false;
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div class="space-y-6">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <h1 class="text-2xl font-semibold tracking-tight">Roles & Access Control</h1>
      <div class="flex items-center gap-2">
        <UButton
          label="New Role Group"
          icon="i-lucide-plus"
          color="primary"
          @click="createGroupOpen = true"
        />
      </div>
    </div>
        <UAlert
          v-if="pageError"
          color="error"
          variant="subtle"
          icon="i-lucide-alert-circle"
          title="Unable to load roles"
          :description="pageError"
        >
          <template #actions>
            <UButton
              label="Retry"
              color="error"
              variant="outline"
              size="xs"
              @click="loadGroups()"
            />
          </template>
        </UAlert>

        <UCard>
          <div class="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
            <div class="flex-1 max-w-md space-y-1.5">
              <label for="role-group-select" class="block text-sm font-medium">
                Role Group
              </label>
              <USelectMenu
                id="role-group-select"
                v-model="selectedGroupId"
                :items="groupSelectItems"
                value-key="value"
                label-key="label"
                :loading="loadingGroups"
                placeholder="Select a role group"
                class="w-full"
              />
            </div>

            <div class="flex flex-wrap items-center gap-2">
              <UBadge
                v-if="isSystemGroup"
                label="System-protected group"
                color="warning"
                variant="subtle"
                icon="i-lucide-shield-alert"
              />
              <UButton
                v-if="selectedGroup"
                label="Add Model"
                icon="i-lucide-plus"
                color="neutral"
                variant="outline"
                :disabled="!matrixReady"
                @click="openAddModel"
              />
              <UButton
                label="Save Permissions"
                icon="i-lucide-save"
                color="primary"
                :disabled="dirtyRows.length === 0 || !selectedGroup"
                :loading="saving"
                @click="requestSavePermissions"
              />
            </div>
          </div>
        </UCard>

        <UAlert
          v-if="isSystemGroup"
          color="warning"
          variant="subtle"
          icon="i-lucide-shield-alert"
          title="System-protected group"
          description="Changes to built-in base groups affect core platform security and require confirmation."
        />

        <UAlert
          v-if="saveError"
          color="error"
          variant="subtle"
          icon="i-lucide-alert-circle"
          title="Failed to save permissions"
          :description="saveError"
        />

        <UEmpty
          v-if="!loadingMatrix && selectedGroup && rows.length === 0"
          icon="i-lucide-shield"
          title="No model permissions configured"
          description="Add a model to grant Read, Create, Write, or Unlink access for this role group."
        >
          <template #actions>
            <UButton
              label="Add Model"
              icon="i-lucide-plus"
              :disabled="!matrixReady"
              @click="openAddModel"
            />
          </template>
        </UEmpty>

        <template v-else>
          <!-- Desktop Matrix -->
          <div class="hidden md:block">
            <UCard>
              <UTable
                :data="rows"
                :columns="columns"
                :loading="loadingMatrix"
              >
                <template #model_name-cell="{ row }">
                  <div class="flex items-center gap-2">
                    <span class="font-mono text-sm font-medium">{{ row.original.model_name }}</span>
                    <UBadge
                      v-if="row.original.aclId === null"
                      label="New"
                      color="info"
                      variant="subtle"
                      size="xs"
                    />
                  </div>
                </template>

                <template #perm_read-cell="{ row }">
                  <UCheckbox
                    v-model="row.original.perm_read"
                    :aria-label="`Read ${row.original.model_name}`"
                  />
                </template>

                <template #perm_create-cell="{ row }">
                  <UCheckbox
                    v-model="row.original.perm_create"
                    :aria-label="`Create ${row.original.model_name}`"
                  />
                </template>

                <template #perm_write-cell="{ row }">
                  <UCheckbox
                    v-model="row.original.perm_write"
                    :aria-label="`Write ${row.original.model_name}`"
                  />
                </template>

                <template #perm_unlink-cell="{ row }">
                  <UCheckbox
                    v-model="row.original.perm_unlink"
                    :aria-label="`Unlink ${row.original.model_name}`"
                  />
                </template>

                <template #scope-cell="{ row }">
                  <USelect
                    v-model="row.original.scope"
                    :items="scopeOptionsForRow(row.original)"
                    value-key="value"
                    label-key="label"
                    size="sm"
                    class="w-44"
                    :aria-label="`Record scope for ${row.original.model_name}`"
                  />
                </template>
              </UTable>
            </UCard>
          </div>

          <!-- Mobile Per-Model Cards -->
          <div class="flex flex-col gap-3 md:hidden">
            <UCard v-for="row in rows" :key="row.model_name">
              <template #header>
                <div class="flex items-center justify-between gap-2">
                  <span class="font-mono text-sm font-semibold">{{ row.model_name }}</span>
                  <UBadge
                    v-if="row.aclId === null"
                    label="New"
                    color="info"
                    variant="subtle"
                    size="xs"
                  />
                </div>
              </template>

              <div class="space-y-4">
                <div class="grid grid-cols-2 gap-3">
                  <UCheckbox v-model="row.perm_read" label="Read" />
                  <UCheckbox v-model="row.perm_create" label="Create" />
                  <UCheckbox v-model="row.perm_write" label="Write" />
                  <UCheckbox v-model="row.perm_unlink" label="Unlink" />
                </div>

                <UFormField label="Record Scope">
                  <USelect
                    v-model="row.scope"
                    :items="scopeOptionsForRow(row)"
                    value-key="value"
                    label-key="label"
                    class="w-full"
                  />
                </UFormField>
              </div>
            </UCard>
          </div>
        </template>
  </div>

  <!-- New Role Group Modal -->
  <UModal
    v-model:open="createGroupOpen"
    title="New Role Group"
    description="Create a security group to assign model permissions and record rules."
  >
    <template #body>
      <UForm
        id="create-group-form"
        :state="createGroupForm"
        :validate="validateCreateGroup"
        class="space-y-4"
        @submit="onCreateGroup"
      >
        <UFormField name="name" label="Group Name" required>
          <UInput
            v-model="createGroupForm.name"
            placeholder="Sales / User"
            class="w-full"
          />
        </UFormField>

        <UFormField name="code" label="Group Code" hint="Format: module.group_name" required>
          <UInput
            v-model="createGroupForm.code"
            placeholder="x_sales.user"
            class="w-full font-mono"
          />
        </UFormField>

        <UAlert
          v-if="createGroupError"
          color="error"
          variant="subtle"
          icon="i-lucide-alert-circle"
          :title="createGroupError"
        />
      </UForm>
    </template>

    <template #footer>
      <div class="flex justify-end gap-2 w-full">
        <UButton
          label="Cancel"
          color="neutral"
          variant="ghost"
          :disabled="createGroupLoading"
          @click="createGroupOpen = false"
        />
        <UButton
          type="submit"
          form="create-group-form"
          label="Create Group"
          :loading="createGroupLoading"
        />
      </div>
    </template>
  </UModal>

  <!-- Add Model Access Modal -->
  <UModal
    v-model:open="addModelOpen"
    title="Add Model Access"
    description="Add a model row to configure CRUD permissions and record scope for this group."
  >
    <template #body>
      <UForm
        id="add-model-form"
        :state="addModelForm"
        :validate="validateAddModel"
        class="space-y-4"
        @submit="onAddModelRow"
      >
        <UFormField name="model_name" label="Model Technical Name" required>
          <UInput
            v-model="addModelForm.model_name"
            placeholder="x_sale_order"
            list="known-models-list"
            class="w-full font-mono"
          />
          <datalist id="known-models-list">
            <option v-for="m in availableModelSuggestions" :key="m" :value="m" />
          </datalist>
        </UFormField>

        <UFormField name="scope" label="Initial Record Scope">
          <USelect
            v-model="addModelForm.scope"
            :items="SCOPE_OPTIONS"
            value-key="value"
            label-key="label"
            class="w-full"
          />
        </UFormField>

        <UAlert
          v-if="addModelError"
          color="error"
          variant="subtle"
          icon="i-lucide-alert-circle"
          :title="addModelError"
        />
      </UForm>
    </template>

    <template #footer>
      <div class="flex justify-end gap-2 w-full">
        <UButton
          label="Cancel"
          color="neutral"
          variant="ghost"
          @click="addModelOpen = false"
        />
        <UButton
          type="submit"
          form="add-model-form"
          label="Add to Matrix"
        />
      </div>
    </template>
  </UModal>

  <!-- Elevated Permission Confirmation Modal -->
  <UModal
    v-model:open="confirmElevatedOpen"
    title="Confirm Elevated Permission Changes"
    description="You are granting write, create, delete, or broader record access."
  >
    <template #body>
      <div class="space-y-3">
        <UAlert
          color="warning"
          variant="subtle"
          icon="i-lucide-alert-triangle"
          title="Review security impact before applying"
        />
        <ul class="list-disc pl-5 text-sm space-y-1">
          <li v-for="(item, idx) in elevatedSummary" :key="idx">
            {{ item }}
          </li>
        </ul>
      </div>
    </template>

    <template #footer>
      <div class="flex justify-end gap-2 w-full">
        <UButton
          label="Cancel"
          color="neutral"
          variant="ghost"
          :disabled="saving"
          @click="confirmElevatedOpen = false"
        />
        <UButton
          label="Confirm & Save"
          color="warning"
          :loading="saving"
          @click="commitPermissions"
        />
      </div>
    </template>
  </UModal>
</template>
