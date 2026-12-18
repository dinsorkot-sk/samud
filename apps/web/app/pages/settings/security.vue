<script setup lang="ts">
import type { FormError, TableColumn } from '@nuxt/ui';
import { ApiError } from '~/composables/useApi';

definePageMeta({
  layout: 'app',
  middleware: ['auth', 'company-context'],
});

interface ApiKeyItem {
  id: number;
  name: string;
  expiresAt: string;
  status: 'active' | 'revoked';
}

interface CreateApiKeyResponse {
  id: number;
  name: string;
  token: string;
  expiresAt: string;
}

const api = useApi();
const auth = useAuthStore();
const toast = useToast();
const { formatDate } = useFormatters();

// Change Password
const passwordForm = reactive({
  currentPassword: '',
  newPassword: '',
  confirmPassword: '',
});
const passwordLoading = ref(false);
const passwordError = ref<string | null>(null);

function validatePasswordForm(): FormError[] {
  const errors: FormError[] = [];
  if (!passwordForm.currentPassword) {
    errors.push({ name: 'currentPassword', message: 'Current password is required.' });
  }
  if (!passwordForm.newPassword) {
    errors.push({ name: 'newPassword', message: 'New password is required.' });
  } else if (passwordForm.newPassword.length < 12) {
    errors.push({ name: 'newPassword', message: 'New password must be at least 12 characters.' });
  }
  if (!passwordForm.confirmPassword) {
    errors.push({ name: 'confirmPassword', message: 'Please confirm your new password.' });
  } else if (passwordForm.newPassword && passwordForm.confirmPassword !== passwordForm.newPassword) {
    errors.push({ name: 'confirmPassword', message: 'Passwords do not match.' });
  }
  return errors;
}

async function onChangePassword() {
  passwordError.value = null;
  passwordLoading.value = true;
  try {
    await api.post('/auth/password', {
      currentPassword: passwordForm.currentPassword,
      newPassword: passwordForm.newPassword,
    });
    toast.add({
      title: 'Password updated',
      description: 'All sessions were signed out. Please sign in with your new password.',
      color: 'success',
      icon: 'i-lucide-check-circle',
    });
    auth.clearSession();
    await navigateTo('/login');
  } catch (err: unknown) {
    passwordError.value = err instanceof ApiError
      ? err.message
      : 'Unable to update password. Please check your current password.';
  } finally {
    passwordLoading.value = false;
  }
}

// API Keys
const apiKeys = ref<ApiKeyItem[]>([]);
const createKeyForm = reactive({
  name: '',
  expiresInDays: 90,
  password: '',
});
const createKeyLoading = ref(false);
const createKeyError = ref<string | null>(null);

const tokenModalOpen = ref(false);
const issuedToken = ref<CreateApiKeyResponse | null>(null);

const revokeModalOpen = ref(false);
const revokeTargetId = ref<number | null>(null);
const revokeTargetName = ref<string | null>(null);
const revokeByIdInput = ref('');
const revokeLoading = ref(false);
const revokeError = ref<string | null>(null);

const columns: TableColumn<ApiKeyItem>[] = [
  { accessorKey: 'id', header: 'ID' },
  { accessorKey: 'name', header: 'Name' },
  { accessorKey: 'expiresAt', header: 'Expires' },
  { accessorKey: 'status', header: 'Status' },
  { id: 'actions', header: () => null },
];

function validateCreateKeyForm(): FormError[] {
  const errors: FormError[] = [];
  const name = createKeyForm.name.trim();
  if (!name) {
    errors.push({ name: 'name', message: 'Key name is required.' });
  } else if (name.length > 80) {
    errors.push({ name: 'name', message: 'Key name must be 80 characters or fewer.' });
  }
  const days = Number(createKeyForm.expiresInDays);
  if (!Number.isInteger(days) || days < 1 || days > 365) {
    errors.push({ name: 'expiresInDays', message: 'Expiry must be between 1 and 365 days.' });
  }
  if (!createKeyForm.password) {
    errors.push({ name: 'password', message: 'Current password is required to create a key.' });
  }
  return errors;
}

async function onCreateApiKey() {
  createKeyError.value = null;
  createKeyLoading.value = true;
  try {
    const result = await api.post<CreateApiKeyResponse>('/auth/api-keys', {
      name: createKeyForm.name.trim(),
      expiresInDays: Number(createKeyForm.expiresInDays),
      password: createKeyForm.password,
    });
    apiKeys.value = [
      {
        id: result.id,
        name: result.name,
        expiresAt: result.expiresAt,
        status: 'active',
      },
      ...apiKeys.value,
    ];
    issuedToken.value = result;
    tokenModalOpen.value = true;
    createKeyForm.name = '';
    createKeyForm.password = '';
  } catch (err: unknown) {
    createKeyError.value = err instanceof ApiError
      ? err.message
      : 'Unable to create API key.';
  } finally {
    createKeyLoading.value = false;
  }
}

function promptRevoke(id: number, name: string | null = null) {
  revokeError.value = null;
  revokeTargetId.value = id;
  revokeTargetName.value = name;
  revokeModalOpen.value = true;
}

function promptRevokeById() {
  const parsed = Number(revokeByIdInput.value.trim());
  if (!Number.isInteger(parsed) || parsed <= 0) {
    revokeError.value = 'Enter a valid numeric API key ID.';
    return;
  }
  promptRevoke(parsed, null);
}

async function confirmRevoke() {
  if (revokeTargetId.value === null) return;
  revokeError.value = null;
  revokeLoading.value = true;
  try {
    await api.post(`/auth/api-keys/${revokeTargetId.value}/revoke`, {});
    apiKeys.value = apiKeys.value.map((item) =>
      item.id === revokeTargetId.value ? { ...item, status: 'revoked' } : item,
    );
    toast.add({
      title: `API key #${revokeTargetId.value} revoked`,
      color: 'success',
      icon: 'i-lucide-shield-off',
    });
    revokeModalOpen.value = false;
    revokeTargetId.value = null;
    revokeTargetName.value = null;
    revokeByIdInput.value = '';
  } catch (err: unknown) {
    revokeError.value = err instanceof ApiError
      ? err.message
      : 'Unable to revoke API key.';
  } finally {
    revokeLoading.value = false;
  }
}

async function copyToken(token: string) {
  if (!import.meta.client || !navigator.clipboard) return;
  await navigator.clipboard.writeText(token);
  toast.add({
    title: 'API key copied',
    color: 'success',
    icon: 'i-lucide-check',
  });
}
</script>

<template>
  <div class="flex flex-col gap-6">
    <div>
      <h1 class="text-2xl font-semibold">Security Settings</h1>
      <p class="text-sm text-muted mt-1">
        Manage your password, two-factor authentication, and API keys.
      </p>
    </div>

    <UCard>
      <template #header>
        <div class="flex items-center justify-between gap-4">
          <div>
            <h2 class="text-base font-semibold">Change Password</h2>
            <p class="text-xs text-muted mt-0.5">
              Updating your password signs out all active sessions and revokes existing API keys.
            </p>
          </div>
        </div>
      </template>

      <UForm
        :state="passwordForm"
        :validate="validatePasswordForm"
        class="flex flex-col gap-4 max-w-md"
        @submit="onChangePassword"
      >
        <UFormField name="currentPassword" label="Current password" required>
          <UInput
            v-model="passwordForm.currentPassword"
            type="password"
            autocomplete="current-password"
            class="w-full"
          />
        </UFormField>

        <UFormField name="newPassword" label="New password" hint="Min 12 characters" required>
          <UInput
            v-model="passwordForm.newPassword"
            type="password"
            autocomplete="new-password"
            class="w-full"
          />
        </UFormField>

        <UFormField name="confirmPassword" label="Confirm new password" required>
          <UInput
            v-model="passwordForm.confirmPassword"
            type="password"
            autocomplete="new-password"
            class="w-full"
          />
        </UFormField>

        <UAlert
          v-if="passwordError"
          color="error"
          variant="subtle"
          icon="i-lucide-alert-circle"
          :title="passwordError"
        />

        <div>
          <UButton
            type="submit"
            label="Update password"
            :loading="passwordLoading"
          />
        </div>
      </UForm>
    </UCard>

    <UCard>
      <template #header>
        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 class="text-base font-semibold">Two-Factor Authentication</h2>
            <p class="text-xs text-muted mt-0.5">
              Enroll or rotate your TOTP authenticator app and recovery codes.
            </p>
          </div>
          <UButton
            to="/mfa/enroll"
            label="Configure 2FA"
            icon="i-lucide-shield-check"
            color="neutral"
            variant="outline"
          />
        </div>
      </template>
    </UCard>

    <UCard>
      <template #header>
        <div>
          <h2 class="text-base font-semibold">API Keys</h2>
          <p class="text-xs text-muted mt-0.5">
            Create personal API keys for programmatic access. Tokens are shown only once at creation.
          </p>
        </div>
      </template>

      <div class="flex flex-col gap-6">
        <UForm
          :state="createKeyForm"
          :validate="validateCreateKeyForm"
          class="grid grid-cols-1 sm:grid-cols-3 gap-4 items-end"
          @submit="onCreateApiKey"
        >
          <UFormField name="name" label="Key name" required>
            <UInput
              v-model="createKeyForm.name"
              placeholder="CI deploy script"
              class="w-full"
            />
          </UFormField>

          <UFormField name="expiresInDays" label="Expires in (days)" required>
            <UInput
              v-model.number="createKeyForm.expiresInDays"
              type="number"
              :min="1"
              :max="365"
              class="w-full"
            />
          </UFormField>

          <UFormField name="password" label="Current password" required>
            <UInput
              v-model="createKeyForm.password"
              type="password"
              placeholder="Confirm password"
              autocomplete="current-password"
              class="w-full"
            />
          </UFormField>

          <div class="sm:col-span-3 flex flex-col gap-3">
            <UAlert
              v-if="createKeyError"
              color="error"
              variant="subtle"
              icon="i-lucide-alert-circle"
              :title="createKeyError"
            />
            <div>
              <UButton
                type="submit"
                label="Create API key"
                icon="i-lucide-key"
                :loading="createKeyLoading"
              />
            </div>
          </div>
        </UForm>

        <USeparator />

        <div class="flex flex-col gap-3">
          <h3 class="text-sm font-medium">Keys created in this session</h3>

          <UEmpty
            v-if="apiKeys.length === 0"
            icon="i-lucide-key-round"
            title="No API keys created yet"
            description="Create a new API key above to view its ID and status here."
          />

          <template v-else>
            <div class="hidden sm:block">
              <UTable :data="apiKeys" :columns="columns">
                <template #expiresAt-cell="{ row }">
                  {{ formatDate(row.original.expiresAt) }}
                </template>
                <template #status-cell="{ row }">
                  <UBadge
                    :color="row.original.status === 'active' ? 'success' : 'neutral'"
                    variant="subtle"
                  >
                    {{ row.original.status === 'active' ? 'Active' : 'Revoked' }}
                  </UBadge>
                </template>
                <template #actions-cell="{ row }">
                  <div class="flex justify-end">
                    <UButton
                      v-if="row.original.status === 'active'"
                      label="Revoke"
                      color="error"
                      variant="ghost"
                      size="xs"
                      @click="promptRevoke(row.original.id, row.original.name)"
                    />
                  </div>
                </template>
              </UTable>
            </div>

            <div class="flex flex-col gap-2 sm:hidden">
              <UCard v-for="item in apiKeys" :key="item.id">
                <div class="flex items-start justify-between gap-2">
                  <div>
                    <p class="font-medium text-sm">{{ item.name }}</p>
                    <p class="text-xs text-muted">
                      ID #{{ item.id }} · Expires {{ formatDate(item.expiresAt) }}
                    </p>
                  </div>
                  <UBadge
                    :color="item.status === 'active' ? 'success' : 'neutral'"
                    variant="subtle"
                  >
                    {{ item.status === 'active' ? 'Active' : 'Revoked' }}
                  </UBadge>
                </div>
                <div v-if="item.status === 'active'" class="mt-3">
                  <UButton
                    label="Revoke"
                    color="error"
                    variant="subtle"
                    size="xs"
                    block
                    @click="promptRevoke(item.id, item.name)"
                  />
                </div>
              </UCard>
            </div>
          </template>
        </div>

        <USeparator />

        <div class="flex flex-col gap-2 max-w-sm">
          <label for="revoke-key-id" class="text-sm font-medium">
            Revoke an existing key by ID
          </label>
          <div class="flex gap-2">
            <UInput
              id="revoke-key-id"
              v-model="revokeByIdInput"
              type="number"
              min="1"
              placeholder="Key ID (e.g. 12)"
              class="flex-1"
            />
            <UButton
              label="Revoke"
              color="error"
              variant="outline"
              @click="promptRevokeById"
            />
          </div>
          <UAlert
            v-if="revokeError && !revokeModalOpen"
            color="error"
            variant="subtle"
            icon="i-lucide-alert-circle"
            :title="revokeError"
          />
        </div>
      </div>
    </UCard>

    <UModal
      v-model:open="tokenModalOpen"
      title="API key created"
      description="Copy your personal API key now. For security, it will not be shown again."
    >
      <template #body>
        <div v-if="issuedToken" class="flex flex-col gap-4">
          <UAlert
            color="warning"
            variant="subtle"
            icon="i-lucide-alert-triangle"
            title="Store this token securely"
            description="You will not be able to view this token after closing this dialog."
          />

          <div class="p-3 rounded-lg bg-elevated border border-default flex items-center justify-between gap-2">
            <code class="text-xs font-mono break-all select-all">
              {{ issuedToken.token }}
            </code>
            <UButton
              icon="i-lucide-copy"
              label="Copy"
              size="xs"
              color="neutral"
              variant="outline"
              @click="copyToken(issuedToken.token)"
            />
          </div>

          <p class="text-xs text-muted">
            Key #{{ issuedToken.id }} ({{ issuedToken.name }}) · Expires {{ formatDate(issuedToken.expiresAt) }}
          </p>
        </div>
      </template>

      <template #footer>
        <div class="flex justify-end w-full">
          <UButton label="Done" @click="tokenModalOpen = false" />
        </div>
      </template>
    </UModal>

    <UModal
      v-model:open="revokeModalOpen"
      title="Revoke API key"
      description="This action cannot be undone. Any integrations using this key will immediately lose access."
    >
      <template #body>
        <div class="flex flex-col gap-3">
          <p class="text-sm">
            Are you sure you want to revoke API key
            <span class="font-semibold">
              #{{ revokeTargetId }}<template v-if="revokeTargetName"> ({{ revokeTargetName }})</template>
            </span>?
          </p>
          <UAlert
            v-if="revokeError"
            color="error"
            variant="subtle"
            icon="i-lucide-alert-circle"
            :title="revokeError"
          />
        </div>
      </template>

      <template #footer>
        <div class="flex justify-end gap-2 w-full">
          <UButton
            label="Cancel"
            color="neutral"
            variant="ghost"
            :disabled="revokeLoading"
            @click="revokeModalOpen = false"
          />
          <UButton
            label="Revoke key"
            color="error"
            :loading="revokeLoading"
            @click="confirmRevoke"
          />
        </div>
      </template>
    </UModal>
  </div>
</template>
