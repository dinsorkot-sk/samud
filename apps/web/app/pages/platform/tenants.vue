<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui';
import { ApiError } from '~/composables/useApi';

definePageMeta({
  layout: 'app',
  middleware: ['auth', 'admin', 'company-context'],
});

useSeoMeta({
  title: 'Tenant Control Plane — SAMUD ERP',
});

type TenantPlan = 'starter' | 'pro' | 'enterprise';
type TenantStatus = 'active' | 'suspended';

interface PlatformTenantRecord {
  slug: string;
  name: string;
  plan: TenantPlan;
  status: TenantStatus;
  createdAt?: string;
}

interface PlatformTenantsResponse {
  tenants: PlatformTenantRecord[];
}

const PLAN_OPTIONS: { label: string; value: TenantPlan }[] = [
  { label: 'Starter', value: 'starter' },
  { label: 'Pro', value: 'pro' },
  { label: 'Enterprise', value: 'enterprise' },
];

const api = useApi();
const toast = useToast();
const { formatDate } = useFormatters();

const tenants = ref<PlatformTenantRecord[]>([]);
const loading = ref(false);
const unauthorizedError = ref<string | null>(null);
const pageError = ref<string | null>(null);
const updatingPlanSlug = ref<string | null>(null);

// Suspend / Activate confirmation modal
const statusModalOpen = ref(false);
const statusModalTarget = ref<PlatformTenantRecord | null>(null);
const statusModalNext = ref<TenantStatus>('suspended');
const statusModalSubmitting = ref(false);
const statusModalError = ref<string | null>(null);

const columns: TableColumn<PlatformTenantRecord>[] = [
  { accessorKey: 'slug', header: 'Slug' },
  { accessorKey: 'name', header: 'Workspace Name' },
  { accessorKey: 'plan', header: 'Plan' },
  { accessorKey: 'status', header: 'Status' },
  { accessorKey: 'createdAt', header: 'Created' },
  { id: 'actions', header: () => null },
];

async function loadTenants(): Promise<void> {
  loading.value = true;
  unauthorizedError.value = null;
  pageError.value = null;
  try {
    const res = await api.get<PlatformTenantsResponse>('/platform/tenants');
    tenants.value = res.tenants ?? [];
  } catch (err: unknown) {
    if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
      unauthorizedError.value = err.message
        || 'You do not have permission to access the Platform Tenant Control Plane.';
    } else {
      pageError.value = err instanceof ApiError
        ? err.message
        : 'Unable to load platform tenants.';
    }
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  void loadTenants();
});

async function onPlanChange(tenant: PlatformTenantRecord, nextPlan: TenantPlan): Promise<void> {
  if (!nextPlan || nextPlan === tenant.plan) return;
  const previousPlan = tenant.plan;
  updatingPlanSlug.value = tenant.slug;
  tenant.plan = nextPlan;
  try {
    const updated = await api.post<PlatformTenantRecord>(
      `/platform/tenants/${encodeURIComponent(tenant.slug)}/plan`,
      { plan: nextPlan },
    );
    if (updated?.plan) {
      tenant.plan = updated.plan;
    }
    toast.add({
      title: 'Plan updated',
      description: `${tenant.name} (${tenant.slug}) is now on the ${nextPlan} plan.`,
      color: 'success',
    });
  } catch (err: unknown) {
    tenant.plan = previousPlan;
    toast.add({
      title: 'Failed to update plan',
      description: err instanceof ApiError ? err.message : 'Unable to change tenant plan.',
      color: 'error',
    });
  } finally {
    updatingPlanSlug.value = null;
  }
}

function openStatusModal(tenant: PlatformTenantRecord): void {
  statusModalTarget.value = tenant;
  statusModalNext.value = tenant.status === 'active' ? 'suspended' : 'active';
  statusModalError.value = null;
  statusModalOpen.value = true;
}

async function confirmStatusChange(): Promise<void> {
  const target = statusModalTarget.value;
  if (!target) return;
  statusModalSubmitting.value = true;
  statusModalError.value = null;
  try {
    const updated = await api.post<PlatformTenantRecord>(
      `/platform/tenants/${encodeURIComponent(target.slug)}/status`,
      { status: statusModalNext.value },
    );
    target.status = updated?.status ?? statusModalNext.value;
    statusModalOpen.value = false;
    toast.add({
      title: target.status === 'suspended' ? 'Tenant suspended' : 'Tenant activated',
      description: `${target.name} (${target.slug}) is now ${target.status}.`,
      color: target.status === 'suspended' ? 'warning' : 'success',
    });
  } catch (err: unknown) {
    statusModalError.value = err instanceof ApiError
      ? err.message
      : 'Unable to update tenant status.';
  } finally {
    statusModalSubmitting.value = false;
  }
}

function statusBadgeMeta(status: TenantStatus): { label: string; color: 'success' | 'error' } {
  return status === 'suspended'
    ? { label: 'Suspended', color: 'error' }
    : { label: 'Active', color: 'success' };
}
</script>

<template>
  <div class="space-y-6">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <h1 class="text-2xl font-semibold tracking-tight">Tenant Control Plane</h1>
      <div class="flex items-center gap-2">
        <UButton
          label="Refresh"
          icon="i-lucide-refresh-cw"
          color="neutral"
          variant="ghost"
          :loading="loading"
          @click="loadTenants()"
        />
      </div>
    </div>
        <UAlert
          v-if="unauthorizedError"
          color="warning"
          variant="subtle"
          icon="i-lucide-shield-alert"
          title="Platform administrator access required"
          :description="`${unauthorizedError} Sign in as a system administrator (base.group_system) on the default tenant to manage workspaces.`"
        >
          <template #actions>
            <UButton
              label="Retry"
              color="warning"
              variant="outline"
              size="xs"
              @click="loadTenants()"
            />
          </template>
        </UAlert>

        <UAlert
          v-else-if="pageError"
          color="error"
          variant="subtle"
          icon="i-lucide-alert-circle"
          title="Unable to load tenants"
          :description="pageError"
        >
          <template #actions>
            <UButton
              label="Retry"
              color="error"
              variant="outline"
              size="xs"
              @click="loadTenants()"
            />
          </template>
        </UAlert>

        <UCard v-if="!unauthorizedError">
          <template #header>
            <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <h2 class="text-base font-semibold">Registered Tenants</h2>
                <p class="text-xs text-muted mt-0.5">
                  Manage workspace subscription plans and active or suspended status across the platform.
                </p>
              </div>
              <UBadge
                :label="`${tenants.length} ${tenants.length === 1 ? 'tenant' : 'tenants'}`"
                color="neutral"
                variant="subtle"
              />
            </div>
          </template>

          <div v-if="loading && tenants.length === 0" class="space-y-3">
            <USkeleton class="h-10 w-full" />
            <USkeleton class="h-10 w-full" />
            <USkeleton class="h-10 w-full" />
          </div>

          <UEmpty
            v-else-if="!loading && tenants.length === 0 && !pageError"
            icon="i-lucide-building-2"
            title="No tenants registered"
            description="Tenants provisioned through platform signup will appear here."
          />

          <template v-else-if="tenants.length > 0">
            <!-- Desktop Table -->
            <div class="hidden md:block">
              <UTable :data="tenants" :columns="columns">
                <template #slug-cell="{ row }">
                  <span class="font-mono text-xs font-medium">{{ row.original.slug }}</span>
                </template>
                <template #name-cell="{ row }">
                  <span class="font-medium">{{ row.original.name }}</span>
                </template>
                <template #plan-cell="{ row }">
                  <USelect
                    :model-value="row.original.plan"
                    :items="PLAN_OPTIONS"
                    value-key="value"
                    label-key="label"
                    size="xs"
                    class="w-36"
                    :disabled="updatingPlanSlug === row.original.slug"
                    :aria-label="`Subscription plan for ${row.original.name}`"
                    @update:model-value="(val) => onPlanChange(row.original, val as TenantPlan)"
                  />
                </template>
                <template #status-cell="{ row }">
                  <UBadge
                    :label="statusBadgeMeta(row.original.status).label"
                    :color="statusBadgeMeta(row.original.status).color"
                    variant="subtle"
                  />
                </template>
                <template #createdAt-cell="{ row }">
                  <span class="text-xs text-muted">
                    {{ row.original.createdAt ? formatDate(row.original.createdAt) : '—' }}
                  </span>
                </template>
                <template #actions-cell="{ row }">
                  <div class="flex justify-end">
                    <UButton
                      :label="row.original.status === 'active' ? 'Suspend' : 'Activate'"
                      :icon="row.original.status === 'active' ? 'i-lucide-pause-circle' : 'i-lucide-play-circle'"
                      size="xs"
                      :color="row.original.status === 'active' ? 'error' : 'success'"
                      variant="outline"
                      @click="openStatusModal(row.original)"
                    />
                  </div>
                </template>
              </UTable>
            </div>

            <!-- Mobile Cards -->
            <div class="flex flex-col gap-3 md:hidden">
              <UCard v-for="tenant in tenants" :key="tenant.slug">
                <div class="flex items-start justify-between gap-2">
                  <div class="min-w-0">
                    <p class="font-medium text-sm truncate">{{ tenant.name }}</p>
                    <p class="font-mono text-xs text-muted truncate">{{ tenant.slug }}</p>
                  </div>
                  <UBadge
                    :label="statusBadgeMeta(tenant.status).label"
                    :color="statusBadgeMeta(tenant.status).color"
                    variant="subtle"
                  />
                </div>

                <div class="mt-3 space-y-2">
                  <div class="flex items-center justify-between gap-2">
                    <span class="text-xs text-muted">Plan</span>
                    <USelect
                      :model-value="tenant.plan"
                      :items="PLAN_OPTIONS"
                      value-key="value"
                      label-key="label"
                      size="xs"
                      class="w-36"
                      :disabled="updatingPlanSlug === tenant.slug"
                      :aria-label="`Subscription plan for ${tenant.name}`"
                      @update:model-value="(val) => onPlanChange(tenant, val as TenantPlan)"
                    />
                  </div>
                  <div v-if="tenant.createdAt" class="flex items-center justify-between gap-2 text-xs">
                    <span class="text-muted">Created</span>
                    <span>{{ formatDate(tenant.createdAt) }}</span>
                  </div>
                </div>

                <div class="mt-3">
                  <UButton
                    :label="tenant.status === 'active' ? 'Suspend Tenant' : 'Activate Tenant'"
                    :icon="tenant.status === 'active' ? 'i-lucide-pause-circle' : 'i-lucide-play-circle'"
                    size="xs"
                    :color="tenant.status === 'active' ? 'error' : 'success'"
                    variant="outline"
                    block
                    @click="openStatusModal(tenant)"
                  />
                </div>
              </UCard>
            </div>
          </template>
        </UCard>
  </div>

  <UModal
    v-model:open="statusModalOpen"
    :title="statusModalNext === 'suspended' ? 'Suspend Tenant' : 'Activate Tenant'"
    :description="statusModalTarget ? `${statusModalTarget.name} (${statusModalTarget.slug})` : undefined"
  >
    <template #body>
      <div class="space-y-4">
        <UAlert
          v-if="statusModalError"
          color="error"
          variant="subtle"
          icon="i-lucide-alert-circle"
          title="Status update failed"
          :description="statusModalError"
        />

        <p class="text-sm text-default">
          <template v-if="statusModalNext === 'suspended'">
            Suspending <strong>{{ statusModalTarget?.name }}</strong> will block API and workspace access for its users until reactivated.
          </template>
          <template v-else>
            Activating <strong>{{ statusModalTarget?.name }}</strong> will restore workspace access for its users.
          </template>
        </p>
      </div>
    </template>

    <template #footer>
      <div class="flex justify-end gap-2 w-full">
        <UButton
          label="Cancel"
          color="neutral"
          variant="ghost"
          :disabled="statusModalSubmitting"
          @click="statusModalOpen = false"
        />
        <UButton
          :label="statusModalNext === 'suspended' ? 'Confirm Suspend' : 'Confirm Activate'"
          :color="statusModalNext === 'suspended' ? 'error' : 'success'"
          :loading="statusModalSubmitting"
          @click="confirmStatusChange()"
        />
      </div>
    </template>
  </UModal>
</template>
