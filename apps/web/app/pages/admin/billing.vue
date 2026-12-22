<script setup lang="ts">
definePageMeta({
  layout: 'app',
  middleware: ['auth', 'admin', 'company-context'],
});

useSeoMeta({
  title: 'Plan & Billing — SAMUD ERP',
});

interface LicenseInfo {
  edition: string;
  source: 'license_key' | 'saas_plan' | 'default';
  holder: string;
  licenseId: string | null;
  features: string[];
  issuedAt: string | null;
  expiresAt: string | null;
  inGracePeriod: boolean;
  expired: boolean;
}

interface PlatformTenantResponse {
  slug: string;
  name: string;
  plan: string;
  status: 'active' | 'trial' | 'suspended' | string;
  trialEndsAt?: string | null;
  limits: {
    users: number | null;
    companies: number | null;
  };
  usage: {
    users: number;
    companies: number;
  };
  license?: LicenseInfo;
}

const api = useApi();
const toast = useToast();
const { formatNumber, formatDate } = useFormatters();

const licenseKeyInput = ref('');
const activating = ref(false);
const activateError = ref<string | null>(null);

async function onActivateLicense(): Promise<void> {
  const key = licenseKeyInput.value.trim();
  if (!key) return;
  activating.value = true;
  activateError.value = null;
  try {
    await api.post('/platform/license/activate', { key }, { skipAuthRedirect: true });
    licenseKeyInput.value = '';
    toast.add({
      title: 'License activated',
      description: 'Workspace entitlements have been updated.',
      color: 'success',
    });
    await refresh();
  } catch (err: unknown) {
    activateError.value = err instanceof Error ? err.message : 'Unable to activate license key.';
  } finally {
    activating.value = false;
  }
}

const { data, pending, error, refresh } = await useAsyncData<PlatformTenantResponse>(
  'platform-tenant',
  () => api.get<PlatformTenantResponse>('/platform/tenant'),
);

const planLabel = computed(() => {
  const plan = (data.value?.plan || 'starter').toLowerCase();
  if (plan === 'pro') return 'Pro';
  if (plan === 'enterprise') return 'Enterprise';
  return 'Starter';
});

const statusBadge = computed<{
  label: string;
  color: 'success' | 'warning' | 'error' | 'neutral';
}>(() => {
  const status = (data.value?.status || '').toLowerCase();
  if (status === 'suspended') {
    return { label: 'Suspended', color: 'error' };
  }
  if (status === 'trial') {
    return { label: 'Trial', color: 'warning' };
  }
  if (status === 'active') {
    return { label: 'Active', color: 'success' };
  }
  return { label: data.value?.status || 'Unknown', color: 'neutral' };
});

function computeProgressMax(limit: number | null | undefined, current: number): number {
  if (typeof limit === 'number' && limit > 0) {
    return limit;
  }
  return Math.max(current, 1);
}

function formatUsageText(current: number, limit: number | null | undefined): string {
  const currentText = formatNumber(current, 0);
  if (typeof limit === 'number' && limit > 0) {
    return `${currentText} / ${formatNumber(limit, 0)}`;
  }
  return `${currentText} / Unlimited`;
}
</script>

<template>
  <div class="space-y-6">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <h1 class="text-2xl font-semibold tracking-tight">Plan & Billing</h1>
      <div class="flex items-center gap-2">
        <UButton
          label="Refresh"
          icon="i-lucide-refresh-cw"
          color="neutral"
          variant="ghost"
          :loading="pending"
          @click="refresh()"
        />
        <UButton
          label="Change Plan"
          to="/pricing"
          color="primary"
          trailing-icon="i-lucide-arrow-right"
        />
      </div>
    </div>
        <UAlert
          v-if="error"
          color="error"
          variant="subtle"
          icon="i-lucide-alert-circle"
          title="Unable to load billing details"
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

        <UAlert
          v-else-if="data?.status === 'suspended'"
          color="error"
          variant="subtle"
          icon="i-lucide-shield-alert"
          title="Workspace Suspended"
          description="This tenant workspace is currently suspended. Upgrade your plan or contact support to restore full access."
        />

        <UAlert
          v-else-if="data?.status === 'trial'"
          color="warning"
          variant="subtle"
          icon="i-lucide-clock"
          title="Trial Period Active"
          :description="
            data?.trialEndsAt
              ? `Your trial ends on ${formatDate(data.trialEndsAt)}. Choose a plan before your trial expires.`
              : 'Your workspace is currently on a free trial. Choose a plan anytime from Pricing.'
          "
        />

        <UCard v-if="pending && !data">
          <div class="space-y-4">
            <div class="h-6 w-48 rounded bg-elevated animate-pulse" />
            <div class="h-4 w-full rounded bg-elevated animate-pulse" />
            <div class="h-4 w-2/3 rounded bg-elevated animate-pulse" />
          </div>
        </UCard>

        <UCard v-else-if="data">
          <template #header>
            <div class="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 class="text-lg font-semibold">
                  {{ data.name || data.slug }}
                </h2>
                <p class="text-sm text-muted">
                  Workspace slug: <span class="font-mono">{{ data.slug }}</span>
                </p>
              </div>

              <div class="flex items-center gap-2">
                <UBadge
                  :label="`${planLabel} Plan`"
                  color="primary"
                  variant="subtle"
                />
                <UBadge
                  :label="statusBadge.label"
                  :color="statusBadge.color"
                  variant="subtle"
                />
              </div>
            </div>
          </template>

          <div class="grid gap-6 sm:grid-cols-2">
            <div class="space-y-2">
              <div class="flex items-center justify-between text-sm">
                <span class="font-medium">Users</span>
                <span class="text-muted">
                  {{ formatUsageText(data.usage.users, data.limits.users) }}
                </span>
              </div>
              <UProgress
                :model-value="data.usage.users"
                :max="computeProgressMax(data.limits.users, data.usage.users)"
                aria-label="Users usage"
              />
            </div>

            <div class="space-y-2">
              <div class="flex items-center justify-between text-sm">
                <span class="font-medium">Companies</span>
                <span class="text-muted">
                  {{ formatUsageText(data.usage.companies, data.limits.companies) }}
                </span>
              </div>
              <UProgress
                :model-value="data.usage.companies"
                :max="computeProgressMax(data.limits.companies, data.usage.companies)"
                aria-label="Companies usage"
              />
            </div>
          </div>

          <template #footer>
            <div class="flex flex-wrap items-center justify-between gap-3">
              <p class="text-sm text-muted">
                Need higher user or company limits?
              </p>
              <UButton
                label="Compare & Change Plan"
                to="/pricing"
                color="primary"
                variant="outline"
              />
            </div>
          </template>
        </UCard>

        <!-- Commercial License & Entitlements -->
        <UCard v-if="data">
          <template #header>
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 class="text-base font-semibold">
                  Commercial License &amp; Entitlements
                </h2>
                <p class="text-xs text-muted">
                  Core platform is Apache-2.0; Thai Starter Packs, AI Copilot, and Control Plane are governed by your commercial license.
                </p>
              </div>
              <UBadge
                v-if="data.license"
                :label="data.license.source === 'license_key' ? 'Offline Key (NX1)' : data.license.source === 'saas_plan' ? 'SaaS Plan' : 'Default'"
                color="neutral"
                variant="outline"
                size="xs"
                class="font-mono"
              />
            </div>
          </template>

          <div class="space-y-4">
            <UAlert
              v-if="data.license?.inGracePeriod"
              color="warning"
              variant="subtle"
              icon="i-lucide-clock"
              title="License in grace period"
              description="Your commercial license has expired and is in the 14-day grace period. Please renew to retain Pro/Enterprise entitlements."
            />

            <UAlert
              v-else-if="data.license?.expired"
              color="error"
              variant="subtle"
              icon="i-lucide-alert-triangle"
              title="Commercial license expired"
              description="Entitlements have degraded to Starter limits. Your existing data remains readable and exportable."
            />

            <div v-if="data.license" class="grid gap-4 sm:grid-cols-3 text-sm">
              <div>
                <p class="text-xs text-muted">Holder</p>
                <p class="font-medium">{{ data.license.holder }}</p>
              </div>
              <div>
                <p class="text-xs text-muted">License ID</p>
                <p class="font-mono text-xs">{{ data.license.licenseId || '—' }}</p>
              </div>
              <div>
                <p class="text-xs text-muted">Expires</p>
                <p class="font-medium">{{ data.license.expiresAt ? formatDate(data.license.expiresAt) : 'No expiration' }}</p>
              </div>
            </div>

            <div v-if="data.license" class="space-y-1.5">
              <p class="text-xs text-muted">Enabled Commercial Features</p>
              <div v-if="data.license.features.length > 0" class="flex flex-wrap gap-1.5">
                <UBadge
                  v-for="feat in data.license.features"
                  :key="feat"
                  :label="feat"
                  color="primary"
                  variant="subtle"
                  size="xs"
                  class="font-mono"
                />
              </div>
              <p v-else class="text-xs text-muted">
                Starter edition (Core Apache-2.0 features only).
              </p>
            </div>

            <div class="border-t border-default pt-4 space-y-3">
              <p class="text-sm font-medium">Activate Self-Hosted License Key</p>
              <UAlert
                v-if="activateError"
                color="error"
                variant="subtle"
                icon="i-lucide-alert-circle"
                :title="activateError"
              />
              <form class="flex flex-col sm:flex-row gap-2" @submit.prevent="onActivateLicense">
                <UInput
                  v-model="licenseKeyInput"
                  placeholder="NX1.eyJ..."
                  class="flex-1 font-mono"
                  :disabled="activating"
                />
                <UButton
                  type="submit"
                  label="Activate Key"
                  icon="i-lucide-key-round"
                  color="primary"
                  :loading="activating"
                  :disabled="!licenseKeyInput.trim()"
                />
              </form>
            </div>
          </div>
        </UCard>
      </div>
</template>
