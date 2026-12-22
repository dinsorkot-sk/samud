<script setup lang="ts">
import type { FormError, TableColumn } from '@nuxt/ui';
import { ApiError } from '~/composables/useApi';

definePageMeta({
  layout: 'app',
  middleware: ['auth', 'admin', 'company-context'],
});

useSeoMeta({
  title: 'Users & Invitations — SAMUD ERP',
});

interface UserRecord {
  id: number;
  name: string;
  login: string;
  active: boolean;
  group_ids: number[];
  company_ids: number[];
}

interface GroupRecord {
  id: number;
  name: string;
  code: string;
}

interface CompanyRecord {
  id: number;
  name: string;
}

interface InvitationResponse {
  id: string;
  status: string;
  expiresAt: string;
}

interface TrackedInvitation {
  id: string;
  email: string;
  role: 'internal' | 'portal';
  companyId: number;
  status: 'queued' | 'resent' | 'revoked';
  expiresAt: string;
}

const api = useApi();
const auth = useAuthStore();
const toast = useToast();
const { formatDate } = useFormatters();

const users = ref<UserRecord[]>([]);
const groups = ref<GroupRecord[]>([]);
const companies = ref<CompanyRecord[]>([]);
const invitations = ref<TrackedInvitation[]>([]);

const loading = ref(false);
const pageError = ref<string | null>(null);

// Invite User Modal
const inviteOpen = ref(false);
const inviteLoading = ref(false);
const inviteError = ref<string | null>(null);
const inviteForm = reactive({
  email: '',
  companyId: undefined as number | undefined,
  role: 'internal' as 'internal' | 'portal',
  password: '',
  code: '',
});

// Manage Invitation Modal (Resend / Revoke)
const manageInviteOpen = ref(false);
const manageInviteAction = ref<'resend' | 'revoke'>('resend');
const manageInviteTargetId = ref('');
const manageInviteTargetEmail = ref<string | null>(null);
const manageInviteLoading = ref(false);
const manageInviteError = ref<string | null>(null);
const manageInviteForm = reactive({
  password: '',
  code: '',
});
const manualInviteId = ref('');

// Edit User Modal
const editOpen = ref(false);
const editUser = ref<UserRecord | null>(null);
const editSaving = ref(false);
const editError = ref<string | null>(null);
const editForm = reactive({
  active: true,
  group_ids: [] as string[],
  company_ids: [] as number[],
});

// Reset Password Sub-form inside Edit User Modal
const resetPasswordLoading = ref(false);
const resetPasswordError = ref<string | null>(null);
const resetPasswordForm = reactive({
  currentPassword: '',
  password: '',
  confirmPassword: '',
});

const userColumns: TableColumn<UserRecord>[] = [
  { accessorKey: 'name', header: 'Name' },
  { accessorKey: 'login', header: 'Login / Email' },
  { accessorKey: 'group_ids', header: 'Groups' },
  { accessorKey: 'company_ids', header: 'Companies' },
  { accessorKey: 'active', header: 'Status' },
  { id: 'actions', header: () => null },
];

const inviteColumns: TableColumn<TrackedInvitation>[] = [
  { accessorKey: 'email', header: 'Email' },
  { accessorKey: 'role', header: 'Role' },
  { accessorKey: 'expiresAt', header: 'Expires' },
  { accessorKey: 'status', header: 'Status' },
  { id: 'actions', header: () => null },
];

const roleOptions = [
  { label: 'Internal User (base.group_user)', value: 'internal' },
  { label: 'Portal User (base.group_portal)', value: 'portal' },
];

const groupMap = computed(() => {
  const map = new Map<number, GroupRecord>();
  for (const g of groups.value) map.set(g.id, g);
  return map;
});

const companyMap = computed(() => {
  const map = new Map<number, CompanyRecord>();
  for (const c of companies.value) map.set(c.id, c);
  return map;
});

const groupCheckboxItems = computed(() =>
  groups.value.map((g) => ({
    label: `${g.name} (${g.code})`,
    value: String(g.id),
  })),
);

const companySelectItems = computed(() =>
  companies.value.map((c) => ({
    label: c.name,
    value: c.id,
  })),
);

function formatGroupNames(ids: number[] | undefined): string {
  if (!ids || ids.length === 0) return 'None';
  return ids.map((id) => groupMap.value.get(id)?.name ?? `#${id}`).join(', ');
}

function formatCompanyNames(ids: number[] | undefined): string {
  if (!ids || ids.length === 0) return 'None';
  return ids.map((id) => companyMap.value.get(id)?.name ?? `Company #${id}`).join(', ');
}

async function loadData() {
  loading.value = true;
  pageError.value = null;
  try {
    const [usersRes, groupsRes, companiesRes] = await Promise.all([
      api.post<{ records: UserRecord[] }>('/model/res.users/search_read', {
        domain: [],
        fields: ['id', 'name', 'login', 'active', 'group_ids', 'company_ids'],
        limit: 200,
      }),
      api.post<{ records: GroupRecord[] }>('/model/res.groups/search_read', {
        domain: [],
        fields: ['id', 'name', 'code'],
        limit: 200,
      }),
      api.post<{ records: CompanyRecord[] }>('/model/res.company/search_read', {
        domain: [],
        fields: ['id', 'name'],
        limit: 200,
      }),
    ]);

    users.value = usersRes.records ?? [];
    groups.value = groupsRes.records ?? [];
    companies.value = companiesRes.records ?? [];

    if (inviteForm.companyId === undefined) {
      inviteForm.companyId = auth.activeCompany.value ?? companies.value[0]?.id;
    }
  } catch (err: unknown) {
    pageError.value = err instanceof ApiError
      ? err.message
      : 'Unable to load users and groups.';
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  void loadData();
});

function openInviteModal() {
  inviteError.value = null;
  inviteForm.email = '';
  inviteForm.companyId = auth.activeCompany.value ?? companies.value[0]?.id;
  inviteForm.role = 'internal';
  inviteForm.password = '';
  inviteForm.code = '';
  inviteOpen.value = true;
}

function validateInviteForm(): FormError[] {
  const errors: FormError[] = [];
  const email = inviteForm.email.trim();
  if (!email) {
    errors.push({ name: 'email', message: 'Email address is required.' });
  } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    errors.push({ name: 'email', message: 'Enter a valid email address.' });
  }
  if (!inviteForm.companyId) {
    errors.push({ name: 'companyId', message: 'Select a company.' });
  }
  if (!inviteForm.password) {
    errors.push({ name: 'password', message: 'Your admin password is required to send an invitation.' });
  }
  if (inviteForm.code && !/^\d{6}$/.test(inviteForm.code.trim())) {
    errors.push({ name: 'code', message: 'TOTP code must be 6 digits.' });
  }
  return errors;
}

async function onInviteSubmit() {
  if (!inviteForm.companyId) return;
  inviteError.value = null;
  inviteLoading.value = true;
  try {
    const payload: Record<string, unknown> = {
      email: inviteForm.email.trim().toLowerCase(),
      companyId: inviteForm.companyId,
      role: inviteForm.role,
      password: inviteForm.password,
    };
    if (inviteForm.code.trim()) {
      payload.code = inviteForm.code.trim();
    }

    const res = await api.post<InvitationResponse>('/auth/invitations', payload);
    invitations.value = [
      {
        id: res.id,
        email: inviteForm.email.trim().toLowerCase(),
        role: inviteForm.role,
        companyId: inviteForm.companyId,
        status: 'queued',
        expiresAt: res.expiresAt,
      },
      ...invitations.value,
    ];

    toast.add({
      title: 'Invitation sent',
      description: `Invited ${inviteForm.email.trim().toLowerCase()} as ${inviteForm.role}.`,
      color: 'success',
      icon: 'i-lucide-mail-check',
    });
    inviteOpen.value = false;
  } catch (err: unknown) {
    inviteError.value = err instanceof ApiError
      ? err.message
      : 'Unable to send invitation.';
  } finally {
    inviteLoading.value = false;
  }
}

function promptManageInvite(action: 'resend' | 'revoke', id: string, email: string | null = null) {
  manageInviteError.value = null;
  manageInviteAction.value = action;
  manageInviteTargetId.value = id;
  manageInviteTargetEmail.value = email;
  manageInviteForm.password = '';
  manageInviteForm.code = '';
  manageInviteOpen.value = true;
}

function promptManageById(action: 'resend' | 'revoke') {
  const id = manualInviteId.value.trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    manageInviteError.value = 'Enter a valid invitation UUID.';
    return;
  }
  promptManageInvite(action, id, null);
}

function validateManageInvite(): FormError[] {
  const errors: FormError[] = [];
  if (!manageInviteForm.password) {
    errors.push({ name: 'password', message: 'Your admin password is required.' });
  }
  if (manageInviteForm.code && !/^\d{6}$/.test(manageInviteForm.code.trim())) {
    errors.push({ name: 'code', message: 'TOTP code must be 6 digits.' });
  }
  return errors;
}

async function onManageInviteSubmit() {
  manageInviteError.value = null;
  manageInviteLoading.value = true;
  try {
    const payload: Record<string, unknown> = {
      password: manageInviteForm.password,
    };
    if (manageInviteForm.code.trim()) {
      payload.code = manageInviteForm.code.trim();
    }

    const endpoint = manageInviteAction.value === 'resend'
      ? `/auth/invitations/${manageInviteTargetId.value}/resend`
      : `/auth/invitations/${manageInviteTargetId.value}/revoke`;

    const res = await api.post<Partial<InvitationResponse>>(endpoint, payload);

    if (manageInviteAction.value === 'resend') {
      invitations.value = invitations.value.map((inv) =>
        inv.id === manageInviteTargetId.value
          ? {
              ...inv,
              id: res.id ?? inv.id,
              status: 'resent',
              expiresAt: res.expiresAt ?? inv.expiresAt,
            }
          : inv,
      );
      toast.add({
        title: 'Invitation resent',
        color: 'success',
        icon: 'i-lucide-send',
      });
    } else {
      invitations.value = invitations.value.map((inv) =>
        inv.id === manageInviteTargetId.value ? { ...inv, status: 'revoked' } : inv,
      );
      toast.add({
        title: 'Invitation revoked',
        color: 'success',
        icon: 'i-lucide-ban',
      });
    }
    manageInviteOpen.value = false;
  } catch (err: unknown) {
    manageInviteError.value = err instanceof ApiError
      ? err.message
      : `Unable to ${manageInviteAction.value} invitation.`;
  } finally {
    manageInviteLoading.value = false;
  }
}

function openEditUser(user: UserRecord) {
  editUser.value = user;
  editError.value = null;
  editForm.active = Boolean(user.active);
  editForm.group_ids = (user.group_ids ?? []).map((id) => String(id));
  editForm.company_ids = [...(user.company_ids ?? [])];

  resetPasswordError.value = null;
  resetPasswordForm.currentPassword = '';
  resetPasswordForm.password = '';
  resetPasswordForm.confirmPassword = '';

  editOpen.value = true;
}

async function onSaveUser() {
  if (!editUser.value) return;
  editError.value = null;
  editSaving.value = true;
  try {
    await api.post('/model/res.users/write', {
      ids: [editUser.value.id],
      values: {
        active: editForm.active,
        group_ids: editForm.group_ids.map((id) => Number(id)),
        company_ids: editForm.company_ids,
      },
    });
    toast.add({
      title: 'User updated',
      description: `Saved access and companies for ${editUser.value.name}.`,
      color: 'success',
      icon: 'i-lucide-check-circle',
    });
    editOpen.value = false;
    await loadData();
  } catch (err: unknown) {
    editError.value = err instanceof ApiError
      ? err.message
      : 'Unable to update user.';
  } finally {
    editSaving.value = false;
  }
}

function validateResetPassword(): FormError[] {
  const errors: FormError[] = [];
  if (!resetPasswordForm.currentPassword) {
    errors.push({ name: 'currentPassword', message: 'Your current admin password is required.' });
  }
  if (!resetPasswordForm.password) {
    errors.push({ name: 'password', message: 'New password is required.' });
  } else if (resetPasswordForm.password.length < 12) {
    errors.push({ name: 'password', message: 'Password must be at least 12 characters.' });
  }
  if (resetPasswordForm.confirmPassword !== resetPasswordForm.password) {
    errors.push({ name: 'confirmPassword', message: 'Passwords do not match.' });
  }
  return errors;
}

async function onResetUserPassword() {
  if (!editUser.value) return;
  resetPasswordError.value = null;
  resetPasswordLoading.value = true;
  try {
    await api.post(`/auth/users/${editUser.value.id}/password`, {
      currentPassword: resetPasswordForm.currentPassword,
      password: resetPasswordForm.password,
    });
    toast.add({
      title: 'Password reset',
      description: `Updated password for ${editUser.value.name}.`,
      color: 'success',
      icon: 'i-lucide-key-round',
    });
    resetPasswordForm.currentPassword = '';
    resetPasswordForm.password = '';
    resetPasswordForm.confirmPassword = '';
  } catch (err: unknown) {
    resetPasswordError.value = err instanceof ApiError
      ? err.message
      : 'Unable to reset user password.';
  } finally {
    resetPasswordLoading.value = false;
  }
}
</script>

<template>
  <div class="space-y-6">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <h1 class="text-2xl font-semibold tracking-tight">Users & Invitations</h1>
      <div class="flex items-center gap-2">
        <UButton
          label="Refresh"
          icon="i-lucide-refresh-cw"
          color="neutral"
          variant="ghost"
          :loading="loading"
          @click="loadData()"
        />
        <UButton
          label="Invite User"
          icon="i-lucide-user-plus"
          color="primary"
          @click="openInviteModal"
        />
      </div>
    </div>
        <UAlert
          v-if="pageError"
          color="error"
          variant="subtle"
          icon="i-lucide-alert-circle"
          title="Unable to load users"
          :description="pageError"
        >
          <template #actions>
            <UButton
              label="Retry"
              color="error"
              variant="outline"
              size="xs"
              @click="loadData()"
            />
          </template>
        </UAlert>

        <!-- Users List -->
        <UCard>
          <template #header>
            <div class="flex items-center justify-between gap-2">
              <h2 class="text-base font-semibold">Workspace Users</h2>
              <span class="text-xs text-muted">{{ users.length }} total</span>
            </div>
          </template>

          <UEmpty
            v-if="!loading && users.length === 0"
            icon="i-lucide-users"
            title="No users found"
            description="Invite team members or portal users to get started."
          >
            <template #actions>
              <UButton
                label="Invite User"
                icon="i-lucide-user-plus"
                @click="openInviteModal"
              />
            </template>
          </UEmpty>

          <template v-else>
            <div class="hidden md:block">
              <UTable :data="users" :columns="userColumns" :loading="loading">
                <template #group_ids-cell="{ row }">
                  <span class="text-sm text-muted">{{ formatGroupNames(row.original.group_ids) }}</span>
                </template>
                <template #company_ids-cell="{ row }">
                  <span class="text-sm text-muted">{{ formatCompanyNames(row.original.company_ids) }}</span>
                </template>
                <template #active-cell="{ row }">
                  <UBadge
                    :label="row.original.active ? 'Active' : 'Inactive'"
                    :color="row.original.active ? 'success' : 'neutral'"
                    variant="subtle"
                  />
                </template>
                <template #actions-cell="{ row }">
                  <div class="flex justify-end">
                    <UButton
                      label="Edit"
                      icon="i-lucide-pencil"
                      size="xs"
                      color="neutral"
                      variant="outline"
                      @click="openEditUser(row.original)"
                    />
                  </div>
                </template>
              </UTable>
            </div>

            <div class="flex flex-col gap-3 md:hidden">
              <UCard v-for="user in users" :key="user.id">
                <div class="flex items-start justify-between gap-2">
                  <div class="min-w-0">
                    <p class="font-medium text-sm truncate">{{ user.name }}</p>
                    <p class="text-xs text-muted truncate">{{ user.login }}</p>
                  </div>
                  <UBadge
                    :label="user.active ? 'Active' : 'Inactive'"
                    :color="user.active ? 'success' : 'neutral'"
                    variant="subtle"
                  />
                </div>
                <div class="mt-3 text-xs text-muted space-y-1">
                  <p><span class="font-medium text-default">Groups:</span> {{ formatGroupNames(user.group_ids) }}</p>
                  <p><span class="font-medium text-default">Companies:</span> {{ formatCompanyNames(user.company_ids) }}</p>
                </div>
                <div class="mt-3">
                  <UButton
                    label="Edit User"
                    icon="i-lucide-pencil"
                    size="xs"
                    color="neutral"
                    variant="outline"
                    block
                    @click="openEditUser(user)"
                  />
                </div>
              </UCard>
            </div>
          </template>
        </UCard>

        <!-- Invitations -->
        <UCard>
          <template #header>
            <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <h2 class="text-base font-semibold">Pending Invitations</h2>
                <p class="text-xs text-muted mt-0.5">
                  Resend or revoke invitations sent in this session, or manage an invitation by ID.
                </p>
              </div>
              <UButton
                label="New Invitation"
                icon="i-lucide-mail-plus"
                size="xs"
                color="primary"
                variant="outline"
                @click="openInviteModal"
              />
            </div>
          </template>

          <div class="space-y-4">
            <UEmpty
              v-if="invitations.length === 0"
              icon="i-lucide-mail"
              title="No invitations sent in this session"
              description="Send an invitation above or enter an invitation UUID below to resend or revoke it."
            />

            <template v-else>
              <div class="hidden md:block">
                <UTable :data="invitations" :columns="inviteColumns">
                  <template #role-cell="{ row }">
                    <UBadge
                      :label="row.original.role === 'internal' ? 'Internal' : 'Portal'"
                      color="info"
                      variant="subtle"
                    />
                  </template>
                  <template #expiresAt-cell="{ row }">
                    {{ formatDate(row.original.expiresAt) }}
                  </template>
                  <template #status-cell="{ row }">
                    <UBadge
                      :label="row.original.status === 'revoked' ? 'Revoked' : row.original.status === 'resent' ? 'Resent' : 'Invited'"
                      :color="row.original.status === 'revoked' ? 'neutral' : 'warning'"
                      variant="subtle"
                    />
                  </template>
                  <template #actions-cell="{ row }">
                    <div v-if="row.original.status !== 'revoked'" class="flex justify-end gap-2">
                      <UButton
                        label="Resend"
                        size="xs"
                        color="neutral"
                        variant="outline"
                        @click="promptManageInvite('resend', row.original.id, row.original.email)"
                      />
                      <UButton
                        label="Revoke"
                        size="xs"
                        color="error"
                        variant="ghost"
                        @click="promptManageInvite('revoke', row.original.id, row.original.email)"
                      />
                    </div>
                  </template>
                </UTable>
              </div>

              <div class="flex flex-col gap-3 md:hidden">
                <UCard v-for="inv in invitations" :key="inv.id">
                  <div class="flex items-start justify-between gap-2">
                    <div class="min-w-0">
                      <p class="font-medium text-sm truncate">{{ inv.email }}</p>
                      <p class="text-xs text-muted">
                        {{ inv.role }} · Expires {{ formatDate(inv.expiresAt) }}
                      </p>
                    </div>
                    <UBadge
                      :label="inv.status === 'revoked' ? 'Revoked' : inv.status === 'resent' ? 'Resent' : 'Invited'"
                      :color="inv.status === 'revoked' ? 'neutral' : 'warning'"
                      variant="subtle"
                    />
                  </div>
                  <div v-if="inv.status !== 'revoked'" class="mt-3 flex gap-2">
                    <UButton
                      label="Resend"
                      size="xs"
                      color="neutral"
                      variant="outline"
                      class="flex-1"
                      @click="promptManageInvite('resend', inv.id, inv.email)"
                    />
                    <UButton
                      label="Revoke"
                      size="xs"
                      color="error"
                      variant="subtle"
                      class="flex-1"
                      @click="promptManageInvite('revoke', inv.id, inv.email)"
                    />
                  </div>
                </UCard>
              </div>
            </template>

            <USeparator />

            <div class="flex flex-col gap-2 max-w-lg">
              <label for="manual-invite-id" class="text-sm font-medium">
                Manage existing invitation by ID
              </label>
              <div class="flex flex-col sm:flex-row gap-2">
                <UInput
                  id="manual-invite-id"
                  v-model="manualInviteId"
                  placeholder="Invitation UUID"
                  class="flex-1 font-mono"
                />
                <div class="flex gap-2">
                  <UButton
                    label="Resend"
                    color="neutral"
                    variant="outline"
                    @click="promptManageById('resend')"
                  />
                  <UButton
                    label="Revoke"
                    color="error"
                    variant="outline"
                    @click="promptManageById('revoke')"
                  />
                </div>
              </div>
              <UAlert
                v-if="manageInviteError && !manageInviteOpen"
                color="error"
                variant="subtle"
                icon="i-lucide-alert-circle"
                :title="manageInviteError"
              />
            </div>
          </div>
        </UCard>
  </div>

  <!-- Invite User Modal -->
  <UModal
    v-model:open="inviteOpen"
    title="Invite User"
    description="Send an email invitation to join this workspace."
  >
    <template #body>
      <UForm
        id="invite-user-form"
        :state="inviteForm"
        :validate="validateInviteForm"
        class="space-y-4"
        @submit="onInviteSubmit"
      >
        <UFormField name="email" label="Email Address" required>
          <UInput
            v-model="inviteForm.email"
            type="email"
            placeholder="colleague@company.com"
            class="w-full"
          />
        </UFormField>

        <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <UFormField name="companyId" label="Default Company" required>
            <USelect
              v-model="inviteForm.companyId"
              :items="companySelectItems"
              value-key="value"
              label-key="label"
              placeholder="Select company"
              class="w-full"
            />
          </UFormField>

          <UFormField name="role" label="Role" required>
            <USelect
              v-model="inviteForm.role"
              :items="roleOptions"
              value-key="value"
              label-key="label"
              class="w-full"
            />
          </UFormField>
        </div>

        <UFormField name="password" label="Your Admin Password" required>
          <UInput
            v-model="inviteForm.password"
            type="password"
            autocomplete="current-password"
            class="w-full"
          />
        </UFormField>

        <UFormField name="code" label="2FA Code (optional)" hint="Required if MFA is enabled on your account">
          <UInput
            v-model="inviteForm.code"
            inputmode="numeric"
            maxlength="6"
            placeholder="123456"
            class="w-full font-mono"
          />
        </UFormField>

        <UAlert
          v-if="inviteError"
          color="error"
          variant="subtle"
          icon="i-lucide-alert-circle"
          :title="inviteError"
        />
      </UForm>
    </template>

    <template #footer>
      <div class="flex justify-end gap-2 w-full">
        <UButton
          label="Cancel"
          color="neutral"
          variant="ghost"
          :disabled="inviteLoading"
          @click="inviteOpen = false"
        />
        <UButton
          type="submit"
          form="invite-user-form"
          label="Send Invitation"
          :loading="inviteLoading"
        />
      </div>
    </template>
  </UModal>

  <!-- Manage Invitation (Resend / Revoke) Modal -->
  <UModal
    v-model:open="manageInviteOpen"
    :title="manageInviteAction === 'resend' ? 'Resend Invitation' : 'Revoke Invitation'"
    :description="
      manageInviteAction === 'resend'
        ? 'Generate a fresh invitation link and re-send the email.'
        : 'Immediately invalidate this invitation link.'
    "
  >
    <template #body>
      <UForm
        id="manage-invite-form"
        :state="manageInviteForm"
        :validate="validateManageInvite"
        class="space-y-4"
        @submit="onManageInviteSubmit"
      >
        <p class="text-sm text-muted">
          Target:
          <span class="font-medium text-default">
            {{ manageInviteTargetEmail || manageInviteTargetId }}
          </span>
        </p>

        <UFormField name="password" label="Your Admin Password" required>
          <UInput
            v-model="manageInviteForm.password"
            type="password"
            autocomplete="current-password"
            class="w-full"
          />
        </UFormField>

        <UFormField name="code" label="2FA Code (optional)">
          <UInput
            v-model="manageInviteForm.code"
            inputmode="numeric"
            maxlength="6"
            placeholder="123456"
            class="w-full font-mono"
          />
        </UFormField>

        <UAlert
          v-if="manageInviteError"
          color="error"
          variant="subtle"
          icon="i-lucide-alert-circle"
          :title="manageInviteError"
        />
      </UForm>
    </template>

    <template #footer>
      <div class="flex justify-end gap-2 w-full">
        <UButton
          label="Cancel"
          color="neutral"
          variant="ghost"
          :disabled="manageInviteLoading"
          @click="manageInviteOpen = false"
        />
        <UButton
          type="submit"
          form="manage-invite-form"
          :label="manageInviteAction === 'resend' ? 'Resend Invitation' : 'Revoke Invitation'"
          :color="manageInviteAction === 'resend' ? 'primary' : 'error'"
          :loading="manageInviteLoading"
        />
      </div>
    </template>
  </UModal>

  <!-- Edit User Modal -->
  <UModal
    v-model:open="editOpen"
    :title="editUser ? `Edit User: ${editUser.name}` : 'Edit User'"
    :description="editUser?.login"
  >
    <template #body>
      <div v-if="editUser" class="space-y-6">
        <div class="space-y-4">
          <UCheckbox v-model="editForm.active" label="User account is active" />

          <UFormField label="Allowed Companies">
            <USelectMenu
              v-model="editForm.company_ids"
              :items="companySelectItems"
              value-key="value"
              label-key="label"
              multiple
              placeholder="Select allowed companies"
              class="w-full"
            />
          </UFormField>

          <UFormField label="Security Groups">
            <UCheckboxGroup
              v-model="editForm.group_ids"
              :items="groupCheckboxItems"
            />
          </UFormField>

          <UAlert
            v-if="editError"
            color="error"
            variant="subtle"
            icon="i-lucide-alert-circle"
            :title="editError"
          />

          <div class="flex justify-end">
            <UButton
              label="Save User Access"
              icon="i-lucide-save"
              :loading="editSaving"
              @click="onSaveUser"
            />
          </div>
        </div>

        <USeparator />

        <!-- Reset Password Sub-form -->
        <UForm
          :state="resetPasswordForm"
          :validate="validateResetPassword"
          class="space-y-4"
          @submit="onResetUserPassword"
        >
          <div>
            <h3 class="text-sm font-semibold">Reset User Password</h3>
            <p class="text-xs text-muted">
              Enter your own admin password to set a new password for {{ editUser.name }}.
            </p>
          </div>

          <UFormField name="currentPassword" label="Your Admin Password" required>
            <UInput
              v-model="resetPasswordForm.currentPassword"
              type="password"
              autocomplete="current-password"
              class="w-full"
            />
          </UFormField>

          <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <UFormField name="password" label="New Password" required>
              <UInput
                v-model="resetPasswordForm.password"
                type="password"
                autocomplete="new-password"
                class="w-full"
              />
            </UFormField>

            <UFormField name="confirmPassword" label="Confirm Password" required>
              <UInput
                v-model="resetPasswordForm.confirmPassword"
                type="password"
                autocomplete="new-password"
                class="w-full"
              />
            </UFormField>
          </div>

          <UAlert
            v-if="resetPasswordError"
            color="error"
            variant="subtle"
            icon="i-lucide-alert-circle"
            :title="resetPasswordError"
          />

          <div class="flex justify-end">
            <UButton
              type="submit"
              label="Reset Password"
              color="warning"
              variant="outline"
              icon="i-lucide-key-round"
              :loading="resetPasswordLoading"
            />
          </div>
        </UForm>
      </div>
    </template>

    <template #footer>
      <div class="flex justify-end w-full">
        <UButton
          label="Close"
          color="neutral"
          variant="ghost"
          @click="editOpen = false"
        />
      </div>
    </template>
  </UModal>
</template>
