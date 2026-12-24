<script setup lang="ts">
import type { AuthFormField, FormError, FormSubmitEvent } from '@nuxt/ui';
import { authErrorText } from '~/utils/authError';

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
const { t, locale } = useI18n();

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

const fields = computed<AuthFormField[]>(() => [
  {
    name: 'recoveryCode',
    type: 'text',
    label: t('auth.recoveryCode'),
    placeholder: t('auth.recoveryHint'),
    required: true,
    autocomplete: 'one-time-code',
  },
]);

function validate(state: Partial<RecoverFormState>): FormError[] {
  const errors: FormError[] = [];
  const trimmed = state.recoveryCode?.trim() ?? '';
  if (!trimmed) {
    errors.push({ name: 'recoveryCode', message: t('auth.recoveryRequired') });
  } else if (!/^[A-Za-z0-9_-]{43}$/.test(trimmed)) {
    errors.push({
      name: 'recoveryCode',
      message: t('auth.recoveryFormat'),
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
    errorMessage.value = authErrorText(err, locale.value, t('auth.badCode'), t('auth.recoverFailed'));
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <div v-if="!challengeToken" class="flex flex-col gap-4">
    <div class="text-center">
      <UIcon name="i-lucide-key-round" class="size-8 text-primary mx-auto mb-2" />
      <h1 class="text-xl font-semibold">{{ t('auth.recoverTitle') }}</h1>
    </div>
    <UAlert
      color="warning"
      variant="subtle"
      icon="i-lucide-alert-triangle"
      :title="t('auth.sessionMissing')"
      :description="t('auth.sessionMissingDesc')"
    />
    <UButton to="/login" :label="t('auth.backToSignIn')" block />
  </div>

  <UAuthForm
    v-else
    :title="t('auth.recoverTitle')"
    :description="t('auth.recoverDesc')"
    icon="i-lucide-key-round"
    :fields="fields"
    :validate="validate"
    :loading="loading"
    :submit="{ label: t('auth.recoverSubmit'), block: true }"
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
          {{ t('auth.useAuthenticator') }}
        </ULink>
        <ULink to="/login" class="text-muted hover:text-default">
          {{ t('auth.backToSignIn') }}
        </ULink>
      </div>
    </template>
  </UAuthForm>
</template>
