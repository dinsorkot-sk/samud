<script setup lang="ts">
import type { AuthFormField, FormSubmitEvent } from '@nuxt/ui';
import { z } from 'zod';
import { ApiError } from '~/composables/useApi';

definePageMeta({
  layout: 'auth',
  middleware: ['guest'],
});

useSeoMeta({
  title: 'Create Workspace — SAMUD ERP',
  description: 'Create a new SAMUD ERP tenant workspace.',
});

const route = useRoute();
const api = useApi();
const auth = useAuthStore();
const config = useRuntimeConfig();

const baseDomain = computed(() => String(config.public.baseDomain || 'samud.app'));

const VALID_PLANS = new Set(['starter', 'pro', 'enterprise']);
const queryPlan = typeof route.query.plan === 'string' ? route.query.plan.toLowerCase() : '';
const defaultPlan = VALID_PLANS.has(queryPlan) ? queryPlan : 'pro';

const schema = z.object({
  tenant: z
    .string()
    .trim()
    .min(3, 'Workspace slug must be at least 3 characters')
    .max(32, 'Workspace slug must be at most 32 characters')
    .regex(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/, 'Use lowercase letters, numbers, and hyphens only'),
  plan: z.enum(['starter', 'pro', 'enterprise']),
  name: z.string().trim().min(2, 'Admin name must be at least 2 characters'),
  email: z.string().trim().email('Enter a valid email address'),
  password: z
    .string()
    .min(12, 'Password must be at least 12 characters')
    .max(1024, 'Password must be at most 1024 characters'),
});

type SignupSchema = z.output<typeof schema>;

const planOptions = [
  { label: 'Starter (Free)', value: 'starter' },
  { label: 'Pro (14-day trial)', value: 'pro' },
  { label: 'Enterprise', value: 'enterprise' },
];

const fields: AuthFormField[] = [
  {
    name: 'tenant',
    type: 'text',
    label: 'Workspace Slug',
    placeholder: 'acme',
    description: `Your workspace will be available at <slug>.${baseDomain.value}`,
    required: true,
  },
  {
    name: 'plan',
    type: 'select',
    label: 'Plan',
    defaultValue: defaultPlan,
    required: true,
  },
  {
    name: 'name',
    type: 'text',
    label: 'Admin Name',
    placeholder: 'Alice Admin',
    required: true,
  },
  {
    name: 'email',
    type: 'email',
    label: 'Work Email',
    placeholder: 'alice@acme.co',
    required: true,
  },
  {
    name: 'password',
    type: 'password',
    label: 'Password',
    placeholder: 'Minimum 12 characters',
    required: true,
  },
];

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
    if (err instanceof ApiError) {
      if (err.status === 409) {
        errorMessage.value = 'Workspace slug is already taken. Please choose another slug.';
      } else {
        errorMessage.value = err.message;
      }
    } else {
      errorMessage.value = 'Unable to create workspace. Please try again.';
    }
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <UAuthForm
    title="Create your SAMUD workspace"
    description="Set up your isolated ERP tenant and administrator account."
    icon="i-lucide-building-2"
    :schema="schema"
    :fields="fields"
    :loading="loading"
    :submit="{ label: 'Create Workspace', block: true }"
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
        Already have a workspace?
        <ULink to="/login" class="text-primary font-medium">
          Sign in
        </ULink>
      </p>
    </template>
  </UAuthForm>
</template>
