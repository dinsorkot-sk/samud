<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui';
import { ApiError } from '~/composables/useApi';

definePageMeta({
  layout: 'app',
  middleware: ['auth', 'admin', 'company-context'],
});

useSeoMeta({
  title: 'Studio Copilot — SAMUD ERP',
});

interface CopilotFieldSpec {
  name: string;
  type: string;
  label?: string;
  required?: boolean;
  comodel?: string;
  selection?: Array<[string, string]>;
}

interface CopilotModelSpec {
  name: string;
  description?: string;
  recName?: string | null;
  fields: CopilotFieldSpec[];
}

interface CopilotViewArchNode {
  tag: string;
  attrs?: Record<string, unknown>;
  children?: CopilotViewArchNode[];
}

interface CopilotViewStepPayload {
  id: string;
  model: string;
  type: 'list' | 'form' | 'search' | 'kanban' | 'pivot' | 'graph' | 'calendar';
  arch: CopilotViewArchNode;
}

interface CopilotMenuStepPayload {
  id?: string;
  name?: string;
  model: string;
  viewTypes?: string[];
  parent?: string;
  sequence?: number;
}

type CopilotRawStep =
  | { model: { name: string; description?: string } }
  | { field: { model: string; name: string; type: string; label?: string; required?: boolean; comodel?: string; selection?: Array<[string, string]> } }
  | { recName: { model: string; field: string | null } }
  | { view: CopilotViewStepPayload }
  | { menu: CopilotMenuStepPayload };

interface CopilotPlanResponse {
  summary: string;
  model: CopilotModelSpec;
  steps: CopilotRawStep[];
}

interface NormalizedStep {
  kind: 'model' | 'field' | 'recName' | 'view' | 'menu';
  label: string;
  endpoint: string;
  payload: Record<string, unknown>;
}

const EXAMPLE_PROMPTS = [
  'Create x_expense with name, partner, date, amount, state',
  'Create x_project_task with title, customer, due_date, hours, done, notes',
  'Create x_asset_request with item_name, partner, qty, price, status',
] as const;

const api = useApi();
const auth = useAuthStore();
const toast = useToast();

const prompt = ref('');
const planLoading = ref(false);
const planError = ref<string | null>(null);
const plan = ref<CopilotPlanResponse | null>(null);

const applyLoading = ref(false);
const applyError = ref<string | null>(null);
const applySuccess = ref(false);
const appliedCount = ref(0);
const currentStepLabel = ref<string | null>(null);
const menuActionPath = ref<string | null>(null);

const fieldColumns: TableColumn<CopilotFieldSpec>[] = [
  { accessorKey: 'name', header: 'Field Name' },
  { accessorKey: 'label', header: 'Label' },
  { accessorKey: 'type', header: 'Type' },
  { accessorKey: 'required', header: 'Required' },
  { id: 'details', header: 'Details' },
];

const normalizedSteps = computed<NormalizedStep[]>(() => {
  if (!plan.value) return [];
  const items: NormalizedStep[] = [];
  for (const step of plan.value.steps) {
    if ('model' in step) {
      items.push({
        kind: 'model',
        label: `Create model ${step.model.name}`,
        endpoint: '/studio/model',
        payload: {
          name: step.model.name,
          ...(step.model.description ? { description: step.model.description } : {}),
        },
      });
    } else if ('field' in step) {
      items.push({
        kind: 'field',
        label: `Add field ${step.field.name} (${step.field.type})`,
        endpoint: '/studio/field',
        payload: { ...step.field },
      });
    } else if ('recName' in step) {
      items.push({
        kind: 'recName',
        label: `Set record name to ${step.recName.field ?? 'default'}`,
        endpoint: '/studio/rec-name',
        payload: { ...step.recName },
      });
    } else if ('view' in step) {
      const viewName = step.view.id.startsWith('x_') ? step.view.id : `x_${step.view.id}`;
      items.push({
        kind: 'view',
        label: `Create ${step.view.type} view ${viewName}`,
        endpoint: '/studio/view',
        payload: {
          model: step.view.model,
          name: viewName,
          type: step.view.type,
          arch: step.view.arch,
        },
      });
    } else if ('menu' in step) {
      items.push({
        kind: 'menu',
        label: `Create menu "${step.menu.name || step.menu.model}"`,
        endpoint: '/studio/menu',
        payload: {
          model: step.menu.model,
          ...(step.menu.name ? { name: step.menu.name } : {}),
          ...(step.menu.viewTypes ? { viewTypes: step.menu.viewTypes } : {}),
          ...(step.menu.parent ? { parent: step.menu.parent } : {}),
          ...(step.menu.sequence !== undefined ? { sequence: step.menu.sequence } : {}),
        },
      });
    }
  }
  return items;
});

const proposedViews = computed(() => {
  if (!plan.value) return [];
  return plan.value.steps
    .filter((s): s is { view: CopilotViewStepPayload } => 'view' in s)
    .map((s) => ({
      ...s.view,
      fieldNames: extractArchFields(s.view.arch),
    }));
});

const proposedMenu = computed<CopilotMenuStepPayload | null>(() => {
  if (!plan.value) return null;
  const menuStep = plan.value.steps.find((s): s is { menu: CopilotMenuStepPayload } => 'menu' in s);
  return menuStep?.menu ?? null;
});

const appActionRoute = computed(() => {
  if (menuActionPath.value) return `/app/${menuActionPath.value}`;
  if (!plan.value) return '/app';
  return `/app/studio.action_app_${plan.value.model.name}`;
});

const studioModelRoute = computed(() => {
  if (!plan.value) return '/studio/models';
  return `/studio/models/${encodeURIComponent(plan.value.model.name)}`;
});

const applyProgressPercent = computed(() => {
  const total = normalizedSteps.value.length;
  if (total === 0) return 0;
  return Math.round((appliedCount.value / total) * 100);
});

function extractArchFields(node: CopilotViewArchNode | undefined): string[] {
  if (!node) return [];
  const names: string[] = [];
  if (node.tag === 'field' && typeof node.attrs?.name === 'string') {
    names.push(node.attrs.name);
  }
  for (const child of node.children ?? []) {
    names.push(...extractArchFields(child));
  }
  return names;
}

function formatFieldDetails(field: CopilotFieldSpec): string {
  if (field.comodel) return `Relation: ${field.comodel}`;
  if (field.selection && field.selection.length > 0) {
    return `Choices: ${field.selection.map(([val, lbl]) => `${lbl} (${val})`).join(', ')}`;
  }
  return '—';
}

function selectExample(example: string): void {
  prompt.value = example;
  planError.value = null;
}

async function generatePlan(): Promise<void> {
  const trimmed = prompt.value.trim();
  if (!trimmed) {
    planError.value = 'Enter a description of the model and fields you want to create.';
    return;
  }
  if (trimmed.length > 2000) {
    planError.value = 'Prompt must be 2,000 characters or fewer.';
    return;
  }

  planError.value = null;
  applyError.value = null;
  applySuccess.value = false;
  appliedCount.value = 0;
  currentStepLabel.value = null;
  menuActionPath.value = null;
  planLoading.value = true;

  try {
    plan.value = await api.post<CopilotPlanResponse>('/studio/copilot/plan', {
      prompt: trimmed,
    });
  } catch (err: unknown) {
    planError.value = err instanceof ApiError
      ? err.message
      : 'Unable to generate a Studio plan right now. Please try again.';
  } finally {
    planLoading.value = false;
  }
}

async function applyPlan(): Promise<void> {
  const steps = normalizedSteps.value;
  if (!plan.value || steps.length === 0) return;

  applyLoading.value = true;
  applyError.value = null;
  applySuccess.value = false;
  appliedCount.value = 0;

  try {
    for (const step of steps) {
      currentStepLabel.value = step.label;
      const response = await api.post<{ action?: string }>(step.endpoint, step.payload);
      if (step.kind === 'menu' && typeof response?.action === 'string' && response.action) {
        menuActionPath.value = response.action;
      }
      appliedCount.value += 1;
    }

    currentStepLabel.value = 'Refreshing workspace menus...';
    await auth.fetchMenus();

    applySuccess.value = true;
    currentStepLabel.value = null;
    toast.add({
      title: 'Studio app created',
      description: `${plan.value.model.name} is ready with fields, views, and workspace menu.`,
      color: 'success',
      icon: 'i-lucide-check-circle-2',
    });
  } catch (err: unknown) {
    const stepText = currentStepLabel.value ? ` during "${currentStepLabel.value}"` : '';
    applyError.value = err instanceof ApiError
      ? `Failed${stepText}: ${err.message}`
      : `Failed${stepText}. You can inspect the model in Studio or retry.`;
  } finally {
    applyLoading.value = false;
  }
}
</script>

<template>
  <div class="space-y-6">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <h1 class="text-2xl font-semibold tracking-tight">Studio Copilot</h1>
      <div class="flex items-center gap-2">
        <UButton
          label="Models & Fields"
          to="/studio/models"
          icon="i-lucide-database"
          color="neutral"
          variant="outline"
        />
      </div>
    </div>

    <UCard>
      <template #header>
        <div class="flex items-start justify-between gap-3">
          <div>
            <h2 class="text-base font-semibold">
              Describe your custom app
            </h2>
                <p class="text-sm text-muted">
                  Generate a custom model, typed fields, list &amp; form views, and a workspace menu from plain English.
                </p>
              </div>
              <UBadge
                label="AI Planner"
                icon="i-lucide-sparkles"
                color="primary"
                variant="subtle"
              />
            </div>
          </template>

          <form class="space-y-4" @submit.prevent="generatePlan">
            <UFormField
              label="App specification"
              name="prompt"
              hint="1–2,000 characters"
              required
            >
              <UTextarea
                v-model="prompt"
                :rows="3"
                autoresize
                :maxlength="2000"
                :disabled="planLoading || applyLoading"
                placeholder="e.g. Create x_expense with name, partner, date, amount, state"
                class="w-full"
              />
            </UFormField>

            <div class="space-y-1.5">
              <p class="text-xs font-medium text-muted">
                Quick examples
              </p>
              <div class="flex flex-wrap gap-2">
                <UButton
                  v-for="example in EXAMPLE_PROMPTS"
                  :key="example"
                  :label="example"
                  size="xs"
                  color="neutral"
                  variant="soft"
                  :disabled="planLoading || applyLoading"
                  @click="selectExample(example)"
                />
              </div>
            </div>

            <UAlert
              v-if="planError"
              color="error"
              variant="subtle"
              icon="i-lucide-alert-circle"
              title="Unable to generate plan"
              :description="planError"
            />

            <div class="flex items-center justify-end gap-2">
              <UButton
                type="submit"
                label="Generate Plan"
                icon="i-lucide-sparkles"
                color="primary"
                :loading="planLoading"
                :disabled="applyLoading || !prompt.trim()"
              />
            </div>
          </form>
        </UCard>

        <UEmpty
          v-if="!plan && !planLoading"
          icon="i-lucide-wand-sparkles"
          title="No plan generated yet"
          description="Enter a prompt above or pick an example chip to preview the proposed model, fields, views, and menu."
        />

        <template v-else-if="plan">
          <UAlert
            color="info"
            variant="subtle"
            icon="i-lucide-file-code-2"
            :title="`Proposed Plan: ${plan.model.name}`"
            :description="plan.summary"
          />

          <div class="grid grid-cols-1 gap-4 md:grid-cols-3">
            <UCard>
              <template #header>
                <div class="flex items-center justify-between gap-2">
                  <span class="text-sm font-semibold">Model</span>
                  <UBadge label="Custom" color="neutral" variant="subtle" size="xs" />
                </div>
              </template>
              <dl class="space-y-2 text-sm">
                <div class="flex items-center justify-between gap-2">
                  <dt class="text-muted">Technical name</dt>
                  <dd><code class="font-mono font-medium">{{ plan.model.name }}</code></dd>
                </div>
                <div class="flex items-center justify-between gap-2">
                  <dt class="text-muted">Label</dt>
                  <dd>{{ plan.model.description || plan.model.name }}</dd>
                </div>
                <div class="flex items-center justify-between gap-2">
                  <dt class="text-muted">Record name</dt>
                  <dd><code class="font-mono text-xs">{{ plan.model.recName || 'default' }}</code></dd>
                </div>
              </dl>
            </UCard>

            <UCard>
              <template #header>
                <div class="flex items-center justify-between gap-2">
                  <span class="text-sm font-semibold">Views</span>
                  <UBadge :label="`${proposedViews.length} views`" color="neutral" variant="subtle" size="xs" />
                </div>
              </template>
              <ul v-if="proposedViews.length > 0" class="space-y-2 text-sm">
                <li
                  v-for="view in proposedViews"
                  :key="view.id"
                  class="flex items-start justify-between gap-2"
                >
                  <div class="flex items-center gap-2">
                    <UBadge :label="view.type" color="primary" variant="subtle" size="xs" />
                    <code class="font-mono text-xs">{{ view.id }}</code>
                  </div>
                  <span class="text-xs text-muted text-right">
                    {{ view.fieldNames.length }} fields
                  </span>
                </li>
              </ul>
              <p v-else class="text-sm text-muted">
                No custom views in plan.
              </p>
            </UCard>

            <UCard>
              <template #header>
                <div class="flex items-center justify-between gap-2">
                  <span class="text-sm font-semibold">Menu &amp; Action</span>
                  <UBadge label="Workspace" color="neutral" variant="subtle" size="xs" />
                </div>
              </template>
              <dl v-if="proposedMenu" class="space-y-2 text-sm">
                <div class="flex items-center justify-between gap-2">
                  <dt class="text-muted">Menu label</dt>
                  <dd class="font-medium">{{ proposedMenu.name || plan.model.name }}</dd>
                </div>
                <div class="flex items-center justify-between gap-2">
                  <dt class="text-muted">View modes</dt>
                  <dd>{{ (proposedMenu.viewTypes ?? ['list', 'form']).join(', ') }}</dd>
                </div>
                <div class="flex items-center justify-between gap-2">
                  <dt class="text-muted">Target route</dt>
                  <dd><code class="font-mono text-xs">/app/studio.action_app_{{ plan.model.name }}</code></dd>
                </div>
              </dl>
              <p v-else class="text-sm text-muted">
                No menu entry in plan.
              </p>
            </UCard>
          </div>

          <UCard>
            <template #header>
              <div class="flex items-center justify-between gap-2">
                <h2 class="text-sm font-semibold">
                  Proposed Fields ({{ plan.model.fields.length }})
                </h2>
              </div>
            </template>

            <div class="hidden sm:block">
              <UTable :data="plan.model.fields" :columns="fieldColumns">
                <template #name-cell="{ row }">
                  <code class="text-sm font-mono font-medium">{{ row.original.name }}</code>
                </template>

                <template #label-cell="{ row }">
                  <span>{{ row.original.label || row.original.name }}</span>
                </template>

                <template #type-cell="{ row }">
                  <UBadge :label="row.original.type" color="neutral" variant="subtle" size="sm" />
                </template>

                <template #required-cell="{ row }">
                  <UBadge
                    :label="row.original.required ? 'Required' : 'Optional'"
                    :color="row.original.required ? 'warning' : 'neutral'"
                    variant="subtle"
                    size="xs"
                  />
                </template>

                <template #details-cell="{ row }">
                  <span class="text-xs text-muted">{{ formatFieldDetails(row.original) }}</span>
                </template>
              </UTable>
            </div>

            <div class="flex flex-col gap-3 sm:hidden">
              <UCard v-for="field in plan.model.fields" :key="field.name">
                <div class="flex items-start justify-between gap-2">
                  <div>
                    <code class="text-sm font-mono font-medium">{{ field.name }}</code>
                    <p class="text-sm text-muted">{{ field.label || field.name }}</p>
                  </div>
                  <UBadge :label="field.type" color="neutral" variant="subtle" size="xs" />
                </div>
                <p class="mt-2 text-xs text-muted">
                  {{ field.required ? 'Required' : 'Optional' }} · {{ formatFieldDetails(field) }}
                </p>
              </UCard>
            </div>
          </UCard>

          <UCard>
            <div class="space-y-4">
              <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <h2 class="text-sm font-semibold">
                    Apply to Studio
                  </h2>
                  <p class="text-sm text-muted">
                    Executes {{ normalizedSteps.length }} Studio steps (model, fields, views, menu) and refreshes your workspace navigation.
                  </p>
                </div>

                <UButton
                  label="Apply to Studio"
                  icon="i-lucide-rocket"
                  color="primary"
                  :loading="applyLoading"
                  :disabled="applyLoading || applySuccess || normalizedSteps.length === 0"
                  @click="applyPlan"
                />
              </div>

              <div v-if="applyLoading || appliedCount > 0" class="space-y-2">
                <div class="flex items-center justify-between text-xs text-muted">
                  <span>{{ currentStepLabel || (applySuccess ? 'All steps completed' : 'Progress') }}</span>
                  <span>{{ appliedCount }} / {{ normalizedSteps.length }} ({{ applyProgressPercent }}%)</span>
                </div>
                <UProgress :model-value="appliedCount" :max="normalizedSteps.length || 1" />
              </div>

              <UAlert
                v-if="applyError"
                color="error"
                variant="subtle"
                icon="i-lucide-alert-circle"
                title="Studio apply failed"
                :description="applyError"
              />

              <UAlert
                v-if="applySuccess"
                color="success"
                variant="subtle"
                icon="i-lucide-check-circle-2"
                title="App created in Studio"
                :description="`${plan.model.name} has been created and added to your workspace menu.`"
              >
                <template #actions>
                  <UButton
                    label="Open App"
                    :to="appActionRoute"
                    icon="i-lucide-external-link"
                    color="success"
                    variant="solid"
                    size="xs"
                  />
                  <UButton
                    label="Open in Studio"
                    :to="studioModelRoute"
                    icon="i-lucide-database"
                    color="neutral"
                    variant="outline"
                    size="xs"
                  />
                </template>
              </UAlert>
            </div>
          </UCard>
        </template>
      </div>
</template>
