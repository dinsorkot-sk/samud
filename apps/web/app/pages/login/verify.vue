<script setup lang="ts">
import type { FormError } from '@nuxt/ui';
import { authErrorText } from '~/utils/authError';

definePageMeta({
  layout: 'auth',
  middleware: ['guest'],
});

interface VerifyResponse {
  tokenType: string;
  accessToken: string;
  expiresAt: string;
}

const route = useRoute();
const auth = useAuthStore();
const api = useApi();
const { t, locale } = useI18n();

const challengeState = useState<string>('samud_mfa_challenge', () => '');
const redirectState = useState<string>('samud_mfa_redirect', () => '/app');

const challengeToken = ref('');
const formState = reactive<{ pin: string[] }>({
  pin: [],
});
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

const code = computed(() => formState.pin.join('').trim());

function validate(): FormError[] {
  const errors: FormError[] = [];
  if (!/^[0-9]{6}$/.test(code.value)) {
    errors.push({ name: 'pin', message: t('auth.verifyDesc') });
  }
  return errors;
}

async function submitVerify() {
  if (!challengeToken.value) return;
  errorMessage.value = null;
  loading.value = true;

  try {
    const response = await api.post<VerifyResponse>(
      '/auth/login/verify',
      {
        challengeToken: challengeToken.value,
        code: code.value,
      },
      { skipAuthRedirect: true },
    );

    const savedRedirect = import.meta.client
      ? sessionStorage.getItem('samud_mfa_redirect')
      : null;
    const target = redirectState.value || savedRedirect || '/app';
    const safeTarget = target.startsWith('/') && !target.startsWith('//') ? target : '/app';

    challengeState.value = '';
    redirectState.value = '/app';
    if (import.meta.client) {
      sessionStorage.removeItem('samud_mfa_challenge');
      sessionStorage.removeItem('samud_mfa_redirect');
    }

    auth.setToken(response.accessToken);
    await navigateTo(safeTarget);
  } catch (err: unknown) {
    errorMessage.value = authErrorText(err, locale.value, t('auth.badCode'), t('auth.verifyFailed'));
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <div class="flex flex-col gap-5">
    <div class="text-center">
      <UIcon name="i-lucide-shield-check" class="size-8 text-primary mx-auto mb-2" />
      <h1 class="text-xl font-semibold">{{ t('auth.verifyTitle') }}</h1>
      <p class="text-sm text-muted mt-1">
        {{ t('auth.verifyDesc') }}
      </p>
    </div>

    <template v-if="!challengeToken">
      <UAlert
        color="warning"
        variant="subtle"
        icon="i-lucide-alert-triangle"
        :title="t('auth.sessionMissing')"
        :description="t('auth.sessionMissingDesc')"
      />
      <UButton to="/login" :label="t('auth.backToSignIn')" block />
    </template>

    <UForm
      v-else
      :state="formState"
      :validate="validate"
      class="flex flex-col gap-4"
      @submit="submitVerify"
    >
      <UFormField name="pin" :label="t('auth.verifyCode')" required>
        <div class="flex justify-center pt-1">
          <UPinInput
            v-model="formState.pin"
            :length="6"
            otp
            autofocus
            size="lg"
            placeholder="0"
            @complete="submitVerify"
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
        :label="t('auth.verifySubmit')"
        :loading="loading"
        block
      />

      <div class="flex items-center justify-between text-sm pt-1">
        <ULink to="/login/recover" class="text-primary font-medium">
          {{ t('auth.useRecovery') }}
        </ULink>
        <ULink to="/login" class="text-muted hover:text-default">
          {{ t('auth.backToSignIn') }}
        </ULink>
      </div>
    </UForm>
  </div>
</template>
