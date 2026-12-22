<script setup lang="ts">
import type { AuthFormField, FormError, FormSubmitEvent } from '@nuxt/ui';
import { ApiError } from '~/composables/useApi';

definePageMeta({
  layout: 'auth',
  middleware: ['guest'],
});

interface RecoverFormState {
  recoveryCode: string;
}

type RecoverResponse =
  | { recoveryToken: string; expiresAt: string }
  | { tokenType: string; accessToken: string; expiresAt: string };

const route = useRoute();
const auth = useAuthStore();
const api = useApi();

const challengeState = useState<string>('samud_mfa_challenge', () => '');
const challengeToken = ref('');
const loading = ref(false);
const errorMessage = ref<string | null>(null);

onMounted(() => {
  const fromQuery = typeof route.query.challengeToken === 'string'
    ? route.query.challengeToken
    : '';
  const fromSession = sessionStorage.getItem('samud_mfa_challenge') ?? '';
  challengeToken.value = challengeState.value || fromSession || fromQuery;
  if (challengeToken.value) {
    challengeState.value = challengeToken.value;
    sessionStorage.setItem('samud_mfa_challenge', challengeToken.value);
  }
});

const fields: AuthFormField[] = [
  {
    name: 'recoveryCode',
    type: 'text',
    label: 'Recovery code',
    placeholder: 'Paste your 43-character recovery code',
    required: true,
    autocomplete: 'one-time-code',
  },
];

function validate(state: Partial<RecoverFormState>): FormError[] {
  const errors: FormError[] = [];
  const trimmed = state.recoveryCode?.trim() ?? '';
  if (!trimmed) {
    errors.push({ name: 'recoveryCode', message: 'Recovery code is required.' });
  } else if (!/^[A-Za-z0-9_-]{43}$/.test(trimmed)) {
    errors.push({
      name: 'recoveryCode',
      message: 'Enter a valid 43-character recovery code.',
    });
  }
  return errors;
}

async function onSubmit(event: FormSubmitEvent<RecoverFormState>) {
  if (!challengeToken.value) return;
  errorMessage.value = null;
  loading.value = true;

  try {
    const response = await api.post<RecoverResponse>(
      '/auth/login/recover',
      {
        challengeToken: challengeToken.value,
        recoveryCode: event.data.recoveryCode.trim(),
      },
      { skipAuthRedirect: true },
    );

    challengeState.value = '';
    if (import.meta.client) {
      sessionStorage.removeItem('samud_mfa_challenge');
    }

    if ('accessToken' in response) {
      auth.setToken(response.accessToken);
      await navigateTo('/app');
      return;
    }

    const recoveryState = useState<string>('samud_recovery_token', () => '');
    recoveryState.value = response.recoveryToken;
    if (import.meta.client) {
      sessionStorage.setItem('samud_recovery_token', response.recoveryToken);
    }
    await navigateTo('/mfa/enroll');
  } catch (err: unknown) {
    if (err instanceof ApiError) {
      errorMessage.value = err.message;
    } else {
      errorMessage.value = 'Recovery failed. Please verify your recovery code.';
    }
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <div v-if="!challengeToken" class="flex flex-col gap-4">
    <div class="text-center">
      <UIcon name="i-lucide-key-round" class="size-8 text-primary mx-auto mb-2" />
      <h1 class="text-xl font-semibold">Account recovery</h1>
    </div>
    <UAlert
      color="warning"
      variant="subtle"
      icon="i-lucide-alert-triangle"
      title="Verification session missing"
      description="Your sign-in challenge has expired or was not found. Please sign in again."
    />
    <UButton to="/login" label="Back to sign in" block />
  </div>

  <UAuthForm
    v-else
    title="Account recovery"
    description="Enter one of your 43-character recovery codes. You will be asked to enroll a new authenticator afterwards."
    icon="i-lucide-key-round"
    :fields="fields"
    :validate="validate"
    :loading="loading"
    :submit="{ label: 'Recover account', block: true }"
    @submit="onSubmit"
  >
    <template #validation>
      <UAlert
        v-if="errorMessage"
        color="error"
        variant="subtle"
        icon="i-lucide-alert-circle"
        :title="errorMessage"
      />
    </template>

    <template #footer>
      <div class="flex items-center justify-between text-sm">
        <ULink to="/login/verify" class="text-primary font-medium">
          Use authenticator code
        </ULink>
        <ULink to="/login" class="text-muted hover:text-default">
          Back to sign in
        </ULink>
      </div>
    </template>
  </UAuthForm>
</template>
