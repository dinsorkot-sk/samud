<script setup lang="ts">
import type { FormError } from '@nuxt/ui';
import { ApiError } from '~/composables/useApi';

definePageMeta({
  layout: 'auth',
});

interface EnrollResponse {
  enrollmentId: string;
  secret: string;
  expiresAt: string;
}

interface ConfirmResponse {
  recoveryCodes: string[];
}

const route = useRoute();
const config = useRuntimeConfig();
const auth = useAuthStore();
const api = useApi();
const { tenant } = useTenantResolver();
const toast = useToast();

const recoveryState = useState<string>('samud_recovery_token', () => '');
const recoveryToken = ref('');
const password = ref('');

const enrollment = ref<EnrollResponse | null>(null);
const recoveryCodes = ref<string[]>([]);
const pinDigits = ref<string[]>([]);
const loading = ref(false);
const errorMessage = ref<string | null>(null);

const isRecoveryMode = computed(() => Boolean(recoveryToken.value));
const canStart = computed(() => isRecoveryMode.value || auth.isAuthenticated.value);
const totpCode = computed(() => pinDigits.value.join('').trim());

onMounted(async () => {
  const fromQuery = typeof route.query.recoveryToken === 'string'
    ? route.query.recoveryToken
    : '';
  const fromSession = sessionStorage.getItem('samud_recovery_token') ?? '';
  recoveryToken.value = recoveryState.value || fromSession || fromQuery;

  if (recoveryToken.value) {
    recoveryState.value = recoveryToken.value;
    sessionStorage.setItem('samud_recovery_token', recoveryToken.value);
    await startEnrollment();
  }
});

async function postEnrollEndpoint<T>(path: string, body: Record<string, unknown>): Promise<T> {
  if (isRecoveryMode.value) {
    const baseURL = String(config.public.apiBase || '/api');
    const headers: Record<string, string> = {};
    if (tenant.value) {
      headers['x-samud-tenant'] = tenant.value;
    }
    try {
      return await $fetch<T>(path, {
        baseURL,
        method: 'POST',
        headers,
        body,
      });
    } catch (err: unknown) {
      const fetchErr = err as { status?: number; statusCode?: number; data?: { message?: string } };
      throw new ApiError(
        fetchErr.status ?? fetchErr.statusCode ?? 500,
        fetchErr.data?.message ?? 'Request failed',
      );
    }
  }
  return api.post<T>(path, body, { skipAuthRedirect: true });
}

function validatePasswordStep(): FormError[] {
  const errors: FormError[] = [];
  if (!password.value) {
    errors.push({ name: 'password', message: 'Current password is required.' });
  }
  return errors;
}

function validateCodeStep(): FormError[] {
  const errors: FormError[] = [];
  if (!/^[0-9]{6}$/.test(totpCode.value)) {
    errors.push({ name: 'pin', message: 'Enter the 6-digit code from your authenticator app.' });
  }
  return errors;
}

async function startEnrollment() {
  errorMessage.value = null;
  loading.value = true;
  try {
    const payload = isRecoveryMode.value
      ? { recoveryToken: recoveryToken.value }
      : { password: password.value };
    enrollment.value = await postEnrollEndpoint<EnrollResponse>('/auth/mfa/enroll', payload);
  } catch (err: unknown) {
    errorMessage.value = err instanceof ApiError
      ? err.message
      : 'Unable to start authenticator enrollment.';
  } finally {
    loading.value = false;
  }
}

async function confirmEnrollment() {
  if (!enrollment.value) return;
  errorMessage.value = null;
  loading.value = true;
  try {
    const payload = isRecoveryMode.value
      ? {
          enrollmentId: enrollment.value.enrollmentId,
          code: totpCode.value,
          recoveryToken: recoveryToken.value,
        }
      : {
          enrollmentId: enrollment.value.enrollmentId,
          code: totpCode.value,
          password: password.value,
        };
    const response = await postEnrollEndpoint<ConfirmResponse>('/auth/mfa/confirm', payload);
    recoveryCodes.value = response.recoveryCodes;

    recoveryState.value = '';
    if (import.meta.client) {
      sessionStorage.removeItem('samud_recovery_token');
    }
    auth.clearSession();
  } catch (err: unknown) {
    errorMessage.value = err instanceof ApiError
      ? err.message
      : 'Invalid verification code. Please try again.';
  } finally {
    loading.value = false;
  }
}

async function copyText(text: string, label: string) {
  if (!import.meta.client || !navigator.clipboard) return;
  await navigator.clipboard.writeText(text);
  toast.add({
    title: `${label} copied`,
    color: 'success',
    icon: 'i-lucide-check',
  });
}
</script>

<template>
  <div class="flex flex-col gap-5">
    <div class="text-center">
      <UIcon name="i-lucide-shield-plus" class="size-8 text-primary mx-auto mb-2" />
      <h1 class="text-xl font-semibold">Set up two-factor authentication</h1>
      <p class="text-sm text-muted mt-1">
        Protect your account with a TOTP authenticator app.
      </p>
    </div>

    <template v-if="!canStart && recoveryCodes.length === 0">
      <UAlert
        color="warning"
        variant="subtle"
        icon="i-lucide-alert-triangle"
        title="Sign in required"
        description="Sign in to your account or use a recovery code to enroll a new authenticator."
      />
      <UButton to="/login" label="Go to sign in" block />
    </template>

    <template v-else-if="recoveryCodes.length > 0">
      <UAlert
        color="success"
        variant="subtle"
        icon="i-lucide-check-circle"
        title="Two-factor authentication enabled"
        description="Save these 8 recovery codes in a safe place. Each code can be used once if you lose access to your authenticator."
      />

      <div class="grid grid-cols-1 sm:grid-cols-2 gap-2 p-3 rounded-lg bg-elevated border border-default font-mono text-xs">
        <div
          v-for="item in recoveryCodes"
          :key="item"
          class="px-2 py-1 rounded bg-default text-center select-all truncate"
        >
          {{ item }}
        </div>
      </div>

      <UButton
        label="Copy recovery codes"
        icon="i-lucide-copy"
        color="neutral"
        variant="outline"
        block
        @click="copyText(recoveryCodes.join('\n'), 'Recovery codes')"
      />

      <UButton
        to="/login"
        label="Continue to sign in"
        block
      />
    </template>

    <template v-else-if="!enrollment">
      <UAlert
        v-if="errorMessage"
        color="error"
        variant="subtle"
        icon="i-lucide-alert-circle"
        :title="errorMessage"
      />

      <UForm
        v-if="!isRecoveryMode"
        :state="{ password }"
        :validate="validatePasswordStep"
        class="flex flex-col gap-4"
        @submit="startEnrollment"
      >
        <UFormField name="password" label="Confirm current password" required>
          <UInput
            v-model="password"
            type="password"
            placeholder="Enter your password"
            autocomplete="current-password"
            class="w-full"
          />
        </UFormField>

        <UButton
          type="submit"
          label="Generate authenticator secret"
          :loading="loading"
          block
        />
      </UForm>

      <UButton
        v-else
        label="Retry authenticator setup"
        :loading="loading"
        block
        @click="startEnrollment"
      />
    </template>

    <template v-else>
      <div class="flex flex-col gap-2 p-3 rounded-lg bg-elevated border border-default">
        <div class="flex items-center justify-between gap-2">
          <span class="text-xs font-medium text-muted uppercase tracking-wide">
            Authenticator Secret
          </span>
          <UButton
            size="xs"
            color="neutral"
            variant="ghost"
            icon="i-lucide-copy"
            label="Copy"
            @click="copyText(enrollment.secret, 'Secret')"
          />
        </div>
        <code class="text-sm font-mono break-all select-all">
          {{ enrollment.secret }}
        </code>
        <p class="text-xs text-muted">
          Add this setup key to your authenticator app, then enter the 6-digit code below.
        </p>
      </div>

      <UForm
        :state="{ pin: pinDigits }"
        :validate="validateCodeStep"
        class="flex flex-col gap-4"
        @submit="confirmEnrollment"
      >
        <UFormField name="pin" label="Verification code" required>
          <div class="flex justify-center pt-1">
            <UPinInput
              v-model="pinDigits"
              :length="6"
              otp
              autofocus
              size="lg"
              placeholder="0"
              @complete="confirmEnrollment"
            />
          </div>
        </UFormField>

        <UAlert
          v-if="errorMessage"
          color="error"
          variant="subtle"
          icon="i-lucide-alert-circle"
          :title="errorMessage"
        />

        <UButton
          type="submit"
          label="Confirm and enable 2FA"
          :loading="loading"
          block
        />
      </UForm>
    </template>
  </div>
</template>
