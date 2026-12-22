<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui';
import { z } from 'zod';
import { ApiError } from '~/composables/useApi';

definePageMeta({
  layout: 'app',
  middleware: ['auth', 'admin', 'company-context'],
});

useSeoMeta({
  title: 'Studio Models — SAMUD ERP',
});

interface StudioFieldSummary {
  name: string;
  type: string;
  string?: string;
}

interface StudioModelSummary {
  name: string;
  description?: string | null;
  recName?: string | null;
  fields: StudioFieldSummary[];
}

interface StudioModelsResponse {
  models: StudioModelSummary[];
}

interface StudioMixinsResponse {
  available: Array<{ name: string; description: string }>;
  attached: Array<{ model: string; mixin: string }>;
}

const api = useApi();
const toast = useToast();

const { data, pending, error, refresh } = await useAsyncData(
  'studio-models-directory',
  async () => {
    const [modelsRes, mixinsRes] = await Promise.all([
      api.get<StudioModelsResponse>('/studio/models'),
      api.get<StudioMixinsResponse>('/studio/mixins'),
    ]);
    return {
      models: modelsRes.models ?? [],
      attachedMixins: mixinsRes.attached ?? [],
    };
  },
);

const mixinsByModel = computed<Record<string, string[]>>(() => {
  const map: Record<string, string[]> = {};
  for (const item of data.value?.attachedMixins ?? []) {
    (map[item.model] ??= []).push(item.mixin);
  }
  return map;
});

const models = computed(() =>
  (data.value?.models ?? []).map((m) => ({
    ...m,
    mixins: mixinsByModel.value[m.name] ?? [],
  })),
);

type ModelRow = (typeof models.value)[number];

const columns: TableColumn<ModelRow>[] = [
  { accessorKey: 'name', header: 'Model Name' },
  { accessorKey: 'description', header: 'Label' },
  { accessorKey: 'mixins', header: 'Mixins' },
  { id: 'fields', header: 'Fields' },
  { id: 'actions', header: () => null },
];

const createModalOpen = ref(false);
const createLoading = ref(false);
const createError = ref<string | null>(null);

const createSchema = z.object({
  name: z
    .string()
    .regex(/^x_[a-z0-9_]+$/, 'Model name must start with x_ and contain only lowercase letters, numbers, and underscores.')
    .max(63, 'Model name must be 63 characters or fewer.'),
  description: z
    .string()
    .max(200, 'Label must be 200 characters or fewer.')
    .optional(),
  draft: z.boolean().optional(),
});

const createForm = reactive({
  name: '',
  description: '',
  draft: false,
});

function openCreateModal() {
  createError.value = null;
  createModalOpen.value = true;
}

async function onCreateModel() {
  createError.value = null;
  createLoading.value = true;
  try {
    const payload = {
      name: createForm.name.trim(),
      ...(createForm.description.trim() ? { description: createForm.description.trim() } : {}),
      ...(createForm.draft ? { draft: true } : {}),
    };
    const res = await api.post<{ model: string; draft?: boolean; revisionId?: number }>('/studio/model', payload);
    toast.add({
      title: res.draft ? 'Draft model staged' : 'Model created',
      description: res.draft
        ? `${res.model} staged in draft revision #${res.revisionId}.`
        : `${res.model} is ready to design.`,
      color: 'success',
      icon: 'i-lucide-check-circle',
    });
    createForm.name = '';
    createForm.description = '';
    createForm.draft = false;
    createModalOpen.value = false;
    await refresh();
  } catch (err: unknown) {
    createError.value = err instanceof ApiError
      ? err.message
      : 'Unable to create model. Please check your inputs and try again.';
  } finally {
    createLoading.value = false;
  }
}
</script>

<template>
  <div class="space-y-6">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <h1 class="text-2xl font-semibold tracking-tight">Studio Models</h1>
      <div class="flex items-center gap-2">
        <UButton
          label="Views & Menus"
          to="/studio/views"
          icon="i-lucide-layout-template"
          color="neutral"
          variant="outline"
        />
        <UButton
          label="New Model"
          icon="i-lucide-plus"
          color="primary"
          @click="openCreateModal"
        />
      </div>
    </div>
        <UAlert
          v-if="error"
          color="error"
          variant="subtle"
          icon="i-lucide-alert-circle"
          title="Unable to load Studio models"
          :description="error.message || 'Please try again.'"
        >
          <template #actions>
            <UButton
              label="Retry"
              color="error"
              variant="outline"
              size="xs"
              @click="refresh()"
            />
          </template>
        </UAlert>

        <UEmpty
          v-else-if="!pending && models.length === 0"
          icon="i-lucide-boxes"
          title="No custom models yet"
          description="Create your first custom Studio model to define fields, mixins, views, and menus."
        >
          <template #actions>
            <UButton
              label="New Model"
              icon="i-lucide-plus"
              color="primary"
              @click="openCreateModal"
            />
          </template>
        </UEmpty>

        <template v-else>
          <div class="hidden sm:block">
            <UTable :data="models" :columns="columns" :loading="pending">
              <template #name-cell="{ row }">
                <code class="text-sm font-mono font-medium">{{ row.original.name }}</code>
              </template>

              <template #description-cell="{ row }">
                <span>{{ row.original.description || '—' }}</span>
              </template>

              <template #mixins-cell="{ row }">
                <div v-if="row.original.mixins.length > 0" class="flex flex-wrap gap-1">
                  <UBadge
                    v-for="mixin in row.original.mixins"
                    :key="mixin"
                    color="neutral"
                    variant="subtle"
                    size="sm"
                  >
                    {{ mixin }}
                  </UBadge>
                </div>
                <span v-else class="text-xs text-muted">None</span>
              </template>

              <template #fields-cell="{ row }">
                <span class="text-sm text-muted">{{ row.original.fields.length }}</span>
              </template>

              <template #actions-cell="{ row }">
                <div class="flex justify-end">
                  <UButton
                    label="Design"
                    trailing-icon="i-lucide-arrow-right"
                    :to="`/studio/models/${encodeURIComponent(row.original.name)}`"
                    color="neutral"
                    variant="outline"
                    size="xs"
                  />
                </div>
              </template>
            </UTable>
          </div>

          <div class="flex flex-col gap-3 sm:hidden">
            <UCard v-for="model in models" :key="model.name">
              <div class="flex items-start justify-between gap-2">
                <div class="space-y-1">
                  <code class="text-sm font-mono font-semibold">{{ model.name }}</code>
                  <p class="text-sm text-muted">
                    {{ model.description || 'No label' }} · {{ model.fields.length }} fields
                  </p>
                </div>
                <UButton
                  label="Design"
                  trailing-icon="i-lucide-arrow-right"
                  :to="`/studio/models/${encodeURIComponent(model.name)}`"
                  color="neutral"
                  variant="outline"
                  size="xs"
                />
              </div>

              <div v-if="model.mixins.length > 0" class="mt-3 flex flex-wrap gap-1">
                <UBadge
                  v-for="mixin in model.mixins"
                  :key="mixin"
                  color="neutral"
                  variant="subtle"
                  size="sm"
                >
                  {{ mixin }}
                </UBadge>
              </div>
            </UCard>
          </div>
        </template>
  </div>

  <UModal
    v-model:open="createModalOpen"
    title="New Studio Model"
    description="Create a custom model with a technical name starting with x_."
  >
    <template #body>
      <UForm
        :schema="createSchema"
        :state="createForm"
        class="space-y-4"
        @submit="onCreateModel"
      >
        <UFormField
          label="Model Name"
          name="name"
          required
          hint="Lowercase alphanumeric & underscore, e.g. x_sale_order"
        >
          <UInput
            v-model="createForm.name"
            placeholder="x_sale_order"
            class="w-full font-mono"
          />
        </UFormField>

        <UFormField label="Label" name="description">
          <UInput
            v-model="createForm.description"
            placeholder="Sales Order"
            class="w-full"
          />
        </UFormField>

        <UCheckbox
          v-model="createForm.draft"
          label="Stage in a draft revision instead of publishing live"
        />

        <UAlert
          v-if="createError"
          color="error"
          variant="subtle"
          icon="i-lucide-alert-circle"
          :title="createError"
        />

        <div class="flex justify-end gap-2 pt-2">
          <UButton
            label="Cancel"
            color="neutral"
            variant="ghost"
            @click="createModalOpen = false"
          />
          <UButton
            type="submit"
            label="Create Model"
            icon="i-lucide-plus"
            :loading="createLoading"
          />
        </div>
      </UForm>
    </template>
  </UModal>
</template>
