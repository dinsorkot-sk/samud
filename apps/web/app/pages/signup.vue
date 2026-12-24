<script setup lang="ts">
import type { AuthFormField, FormSubmitEvent } from '@nuxt/ui';
import { z } from 'zod';
import { ApiError } from '~/composables/useApi';
import { authErrorText } from '~/utils/authError';

definePageMeta({
  layout: 'auth',
  middleware: [
    'guest',
    // hides the page only; the server must block POST /platform/signup itself
    () => (useRuntimeConfig().public.signupOpen ? undefined : navigateTo('/login')),
  ],
});

const { t, locale } = useI18n();

useSeoMeta({
  title: () => `${t('auth.signupPage')} — SAMUD ERP`,
  description: () => t('auth.signupDesc'),
});

const route = useRoute();
const api = useApi();
const auth = useAuthStore();
const config = useRuntimeConfig();

const baseDomain = computed(() => String(config.public.baseDomain || 'samud.app'));

const VALID_PLANS = new Set(['starter', 'pro', 'enterprise']);
const queryPlan = typeof route.query.plan === 'string' ? route.query.plan.toLowerCase() : '';
const defaultPlan = VALID_PLANS.has(queryPlan) ? queryPlan : 'pro';

const schema = computed(() => z.object({
  tenant: z
    .string()
    .trim()
    .min(3, t('auth.slugMin'))
    .max(32, t('auth.slugMax'))
    .regex(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/, t('auth.slugFormat')),
  plan: z.enum(['starter', 'pro', 'enterprise']),
  name: z.string().trim().min(2, t('auth.adminNameMin')),
  email: z.string().trim().email(t('auth.emailFormat')),
  password: z
    .string()
    .min(12, t('auth.passwordMin'))
    .max(1024, t('auth.passwordMax')),
}));

type SignupSchema = z.output<typeof schema.value>;

const planOptions = computed(() => [
  { label: t('auth.planStarter'), value: 'starter' },
  { label: t('auth.planPro'), value: 'pro' },
  { label: t('auth.planEnterprise'), value: 'enterprise' },
]);

const fields = computed<AuthFormField[]>(() => [
  {
    name: 'tenant',
    type: 'text',
    label: t('auth.slug'),
    placeholder: t('auth.slugHint'),
    description: t('auth.slugDesc', { domain: baseDomain.value }),
    required: true,
  },
  {
    name: 'plan',
    type: 'select',
    label: t('auth.plan'),
    defaultValue: defaultPlan,
    required: true,
  },
  {
    name: 'name',
    type: 'text',
    label: t('auth.adminName'),
    placeholder: t('auth.adminNameHint'),
    required: true,
  },
  {
    name: 'email',
    type: 'email',
    label: t('auth.email'),
    placeholder: 'you@company.com',
    required: true,
  },
  {
    name: 'password',
    type: 'password',
    label: t('auth.password'),
    placeholder: t('auth.newPasswordHint'),
    required: true,
  },
]);

interface SignupResponse {
  tokenType: string;
  accessToken: string;
  expiresAt: string;
  tenant: string;
  plan: string;
}

const loading = ref(false);
const errorMessage = ref<string | null>(null);

async function onSubmit(event: FormSubmitEvent<SignupSchema>): Promise<void> {
  errorMessage.value = null;
  loading.value = true;

  try {
    const payload = event.data;
    const response = await api.post<SignupResponse>(
      '/platform/signup',
      {
        tenant: payload.tenant.toLowerCase(),
        plan: payload.plan,
        name: payload.name,
        email: payload.email,
        password: payload.password,
        // the company's documents are dated in the owner's time zone (changeable in company settings)
        tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
      },
      {
        headers: {
          'x-samud-tenant': payload.tenant.toLowerCase(),
        },
        skipAuthRedirect: true,
      },
    );

    auth.setToken(response.accessToken);
    await navigateTo('/app');
  } catch (err: unknown) {
    errorMessage.value = err instanceof ApiError && err.status === 409
      ? t('auth.slugTaken')
      : authErrorText(err, locale.value, t('auth.signupFailed'), t('auth.signupFailed'));
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <UAuthForm
    :title="t('auth.signupTitle')"
    :description="t('auth.signupDesc')"
    icon="i-lucide-building-2"
    :schema="schema"
    :fields="fields"
    :loading="loading"
    :submit="{ label: t('auth.signupSubmit'), block: true }"
    @submit="onSubmit"
  >
    <template #plan-field="{ state }">
      <USelect
        v-model="state.plan"
        :items="planOptions"
        value-key="value"
        class="w-full"
      />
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

    <template #footer>
      <p class="text-sm text-center text-muted">
        {{ t('auth.haveWorkspace') }}
        <ULink to="/login" class="text-primary font-medium">
          {{ t('common.signIn') }}
        </ULink>
      </p>
    </template>
  </UAuthForm>
</template>
