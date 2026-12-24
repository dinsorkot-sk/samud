<script setup lang="ts">
import type { AuthFormField, FormError, FormSubmitEvent } from '@nuxt/ui';
import { authErrorText } from '~/utils/authError';

definePageMeta({
  layout: 'auth',
  middleware: ['guest'],
});

interface LoginFormState {
  tenant: string;
  login: string;
  password: string;
}

type LoginResponse =
  | { tokenType: string; accessToken: string; expiresAt: string }
  | { challengeToken: string; expiresAt?: string };

const route = useRoute();
const config = useRuntimeConfig();
const url = useRequestURL();
const auth = useAuthStore();
const api = useApi();
const { t, locale } = useI18n();
const { tenant, isRootDomain } = useTenantResolver();

const isSubdomainLocked = computed(() => {
  if (isRootDomain.value) return false;
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') {
    return false;
  }
  const baseDomain = String(config.public.baseDomain || 'samud.app').toLowerCase();
  return host.endsWith('.localhost') || host.endsWith(`.${baseDomain}`);
});

const fields = computed<AuthFormField[]>(() => [
  {
    name: 'tenant',
    type: 'text',
    label: t('auth.workspace'),
    placeholder: t('auth.workspaceHint'),
    defaultValue: tenant.value ?? 'default',
    disabled: isSubdomainLocked.value,
    required: true,
    autocomplete: 'organization',
  },
  {
    name: 'login',
    type: 'text',
    label: t('auth.login'),
    placeholder: 'you@company.com',
    required: true,
    autocomplete: 'username',
  },
  {
    name: 'password',
    type: 'password',
    label: t('auth.password'),
    placeholder: t('auth.passwordHint'),
    required: true,
    autocomplete: 'current-password',
  },
]);

const loading = ref(false);
const errorMessage = ref<string | null>(null);

const redirectTarget = computed(() => {
  const raw = route.query.redirect;
  if (typeof raw === 'string' && raw.startsWith('/') && !raw.startsWith('//')) {
    return raw;
  }
  return '/app';
});

function validate(state: Partial<LoginFormState>): FormError[] {
  const errors: FormError[] = [];
  const effectiveTenant = (isSubdomainLocked.value ? tenant.value : state.tenant)?.trim() ?? '';
  if (!effectiveTenant) {
    errors.push({ name: 'tenant', message: t('auth.workspaceRequired') });
  } else if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(effectiveTenant)) {
    errors.push({
      name: 'tenant',
      message: t('auth.workspaceFormat'),
    });
  }
  if (!state.login?.trim()) {
    errors.push({ name: 'login', message: t('auth.loginRequired') });
  }
  if (!state.password) {
    errors.push({ name: 'password', message: t('auth.passwordRequired') });
  }
  return errors;
}

async function onSubmit(event: FormSubmitEvent<LoginFormState>) {
  errorMessage.value = null;
  loading.value = true;

  const effectiveTenant = (
    isSubdomainLocked.value ? tenant.value : event.data.tenant
  )?.trim() || 'default';

  try {
    const response = await api.post<LoginResponse>(
      '/auth/login',
      {
        tenant: effectiveTenant,
        login: event.data.login.trim(),
        password: event.data.password,
      },
      {
        skipAuthRedirect: true,
        headers: { 'x-samud-tenant': effectiveTenant },
      },
    );

    if ('challengeToken' in response) {
      const challengeState = useState<string>('samud_mfa_challenge', () => '');
      const redirectState = useState<string>('samud_mfa_redirect', () => '/app');
      challengeState.value = response.challengeToken;
      redirectState.value = redirectTarget.value;
      if (import.meta.client) {
        sessionStorage.setItem('samud_mfa_challenge', response.challengeToken);
        sessionStorage.setItem('samud_mfa_redirect', redirectTarget.value);
      }
      await navigateTo('/login/verify');
      return;
    }

    auth.setToken(response.accessToken);
    await navigateTo(redirectTarget.value);
  } catch (err: unknown) {
    errorMessage.value = authErrorText(err, locale.value, t('auth.badLogin'), t('auth.signInFailed'));
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <UAuthForm
    :title="t('auth.signInTitle')"
    icon="i-lucide-lock"
    :fields="fields"
    :validate="validate"
    :loading="loading"
    :submit="{ label: t('common.signIn'), block: true }"
    @submit="onSubmit"
  >
    <template #description>
      <template v-if="config.public.signupOpen">
        {{ t('auth.noWorkspace') }}
        <ULink to="/signup" class="text-primary font-medium">
          {{ t('common.signUp') }}
        </ULink>
      </template>
      <template v-else>
        {{ t('auth.signupClosed') }}
      </template>
    </template>

    <template #validation>
      <UAlert
        v-if="errorMessage"
        color="error"
        variant="subtle"
        icon="i-lucide-alert-circle"
        :title="errorMessage"
      />
    </template>
  </UAuthForm>
</template>
